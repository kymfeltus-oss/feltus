import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { studioCapabilities } from "../src/feltus-code/server/studio-capabilities.mjs";
import { applyChangeSet, resolveChangeSetSelection, reviewChangeSet, undoChangeSet } from "../src/feltus-code/server/change-set.mjs";
import { createFileTools } from "../src/feltus-code/server/file-tools.mjs";
import { createTaskRunner } from "../src/feltus-code/server/task-runner.mjs";
import { buildStudioContext } from "../src/feltus-code/server/studio-context.mjs";
import { createCodeAgent, createWorkspaceTools, looksLikePlaceholderImplementation } from "../src/feltus-code/server/agent.mjs";
import { createFeltusCodeAIGateway } from "../src/feltus-code/server/ai-gateway.mjs";
import { AGENT_STREAM_PING_MS, AGENT_TURN_LIMIT, createAgentEventStream, runCodexAgentLoop, runStudioAgent } from "../src/feltus-code/server/studio-workflow.mjs";
import { createPreviewManager } from "../src/feltus-code/server/preview-manager.mjs";
import { createDockerPreviewLauncher } from "../src/feltus-code/server/docker-preview-runner.mjs";
import { createFeltusCodeHandlers } from "../src/feltus-code/server/routes.mjs";
import { createApplicationStateHandler } from "../src/lib/feltus-application-state-api.js";
import { FeltusAI } from "../src/lib/feltus-ai.js";

const root = path.resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const webSource = readFileSync(path.join(root, "src/feltus-code/web/feltus-code.js"), "utf8");
const webHtml = readFileSync(path.join(root, "src/feltus-code/web/index.html"), "utf8");
const webCss = readFileSync(path.join(root, "src/feltus-code/web/feltus-code.css"), "utf8");
const serverSource = readFileSync(path.join(root, "src/server.js"), "utf8");
const infrastructureSource = readFileSync(path.join(root, "src/lib/feltus-infrastructure-worker.js"), "utf8");

const owner = studioCapabilities({ role: "owner" });
const admin = studioCapabilities({ role: "admin" });
const member = studioCapabilities({ role: "member", permissions: ["read", "write", "builds.trigger"] });
const orgMember = studioCapabilities({ role: "org_member" });
const operator = studioCapabilities({ role: "member", permissions: ["read", "write", "deployments.create"] });
const viewer = studioCapabilities({ role: "viewer", permissions: ["read"] });
assert.equal(owner.canPublishProduction, true);
assert.equal(admin.canManageSchema, true);
assert.equal(member.canEditCode, true);
assert.equal(member.canRunAgent, true);
assert.equal(orgMember.canViewCode, true);
assert.equal(orgMember.canEditCode, false, "organization membership alone must not grant project write access");
assert.equal(operator.canDeployTesting, true);
assert.equal(viewer.canViewCode, true);
assert.equal(viewer.canEditCode, false);
assert.equal(viewer.canUseTerminal, false);
assert.equal(viewer.canApplyAIChanges, false);
console.log("PASS Build Studio Owner, Admin, Member, and Viewer capability enforcement");

const tempParent = await fs.realpath(process.env.FELTUS_TEST_TMPDIR || os.tmpdir());
const tempRootPrefix = ".feltus-build-studio-tests-";
const tempRoot = await fs.mkdtemp(path.join(tempParent, tempRootPrefix));
const validationTempRoot = path.join(tempRoot, "validation-workspaces");
process.on("exit", () => {
  if (path.dirname(tempRoot) === tempParent && path.basename(tempRoot).startsWith(tempRootPrefix)) {
    try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
});
const project = path.join(tempRoot, "project-a");
const otherProject = path.join(tempRoot, "project-b");
await fs.mkdir(project, { recursive: true });
await fs.mkdir(otherProject, { recursive: true });
await fs.writeFile(path.join(project, "app.js"), "export const value = 1;\n");
await fs.writeFile(path.join(project, "rename.js"), "export const renameMe = true;\n");
await fs.writeFile(path.join(project, "delete.js"), "temporary\n");
await fs.writeFile(path.join(project, ".env"), "SECRET=do-not-read\n");
await fs.writeFile(path.join(otherProject, "private.js"), "other project\n");

function git(args) {
  const result = spawnSync("git", args, { cwd: project, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}
git(["init", "--initial-branch=main"]);
git(["config", "user.name", "Build Studio Test"]);
git(["config", "user.email", "studio@localhost"]);
git(["add", "app.js", "rename.js", "delete.js"]);
git(["commit", "-m", "baseline"]);

const localWorkspace = path.join(tempRoot, "local-code-workspace");
await fs.mkdir(localWorkspace, { recursive: true });
await fs.writeFile(path.join(localWorkspace, "index.html"), "<h1>Local Build Studio</h1>\n");
const localGit = args => {
  const result = spawnSync("git", ["-C", localWorkspace, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
};
localGit(["init", "--initial-branch=main"]);
localGit(["config", "user.name", "Build Studio Local Fixture"]);
localGit(["config", "user.email", "studio-local@localhost"]);
localGit(["add", "index.html"]);
localGit(["commit", "-m", "Initialize local CODE fixture"]);

const localCode = createFeltusCodeHandlers({ repoRoot: localWorkspace });
const localGitStatus = await localCode.gitStatus();
const localGitHistory = await localCode.gitLog({ limit: 100 });
assert.match(localGitStatus.stdout, /^## main\s*$/m);
assert.match(localGitHistory.stdout, /Initialize local CODE fixture/);

const placeholderAssetWorkspace = path.join(tempRoot, "placeholder-assets");
await fs.mkdir(placeholderAssetWorkspace, { recursive: true });
await fs.writeFile(path.join(placeholderAssetWorkspace, "index.html"), "<!doctype html><html><body><main><h1>Asset checks</h1></main></body></html>\n");
await fs.writeFile(path.join(placeholderAssetWorkspace, "empty.css"), "/* TODO */\n");
await fs.writeFile(path.join(placeholderAssetWorkspace, "stub.js"), "// TODO\n");
const placeholderAssetCode = createFeltusCodeHandlers({ repoRoot: placeholderAssetWorkspace });
const placeholderAssetFiles = createFileTools({ repoRoot: placeholderAssetWorkspace });
const placeholderAssetSource = await placeholderAssetFiles.inspect("index.html");
for (const assetRef of ["empty.css", "stub.js"]) {
  const htmlWithAsset = `<!doctype html><html><head>${assetRef.endsWith(".css") ? `<link rel="stylesheet" href="${assetRef}">` : ""}</head><body><main><h1>Asset checks</h1>${assetRef.endsWith(".js") ? `<script src="${assetRef}"></script>` : ""}</main></body></html>\n`;
  await assert.rejects(
    () => placeholderAssetCode.validateChangeSet({
      task: "npm-check",
      changeSet: {
        summary: "Reference an existing placeholder asset",
        operations: [{ id: "index", type: "update", path: "index.html", before_sha256: placeholderAssetSource.sha256, content: htmlWithAsset, reason: "Validate referenced assets", agent: "code-agent" }]
      }
    }),
    error => error.code === "AI_CHANGE_SET_PLACEHOLDER_RESPONSE"
  );
}

const emptyWorkspace = path.join(tempRoot, "empty-new-app-workspace");
await fs.mkdir(emptyWorkspace, { recursive: true });
const emptyCode = createFeltusCodeHandlers({ repoRoot: emptyWorkspace });
const emptyInitialized = await emptyCode.gitInitialize();
const emptyInitializedAgain = await emptyCode.gitInitialize();
assert.equal(emptyInitialized.initialized, true, "a new private workspace initializes through existing FELTUS CODE Git tooling");
assert.equal(emptyInitialized.branch, "main");
assert.equal(emptyInitializedAgain.initialized, false, "repeated initialization reuses the same existing workspace");
assert.equal((await emptyCode.gitStatus()).stdout.trim(), "## No commits yet on main", "an empty initialized workspace is valid local Git state");
assert.deepEqual((await emptyCode.listTree({ path: "." })).items, [], "a new workspace starts with an empty project tree");
const genericWorkspace = path.join(tempRoot, "generic-ai-workspace");
await fs.mkdir(genericWorkspace, { recursive: true });
await createFeltusCodeHandlers({ repoRoot: genericWorkspace }).gitInitialize();
const genericApp = { id: randomUUID(), app_name: "Generic Test App", app_type: "web_application" };
const genericFiles = createFileTools({ repoRoot: genericWorkspace });
const genericContext = await buildStudioContext({
  repoRoot: genericWorkspace,
  app: genericApp,
  capabilities: owner,
  prompt: "Create the initial responsive application structure"
});
const backendContext = await buildStudioContext({
  repoRoot: genericWorkspace,
  app: {
    ...genericApp,
    setup_data: {
      platform_services: { selected_service_ids: ["data_sign_in"] },
      backend_functions: [{ name: "lookup_customer" }, { name: "invalid name" }]
    }
  },
  capabilities: owner,
  prompt: "Add realtime customer updates"
});
assert.equal(backendContext.app.realtime, true);
assert.deepEqual(backendContext.app.functions, ["lookup_customer"]);
const structuredRequests = [];
const focusedRequests = [];
let genericCompletion = 0;
const genericAgent = createCodeAgent({
  repoRoot: genericWorkspace,
  fileTools: genericFiles,
  aiGateway: {
    async complete(options) {
      structuredRequests.push(options.responseFormat);
      genericCompletion += 1;
      if (genericCompletion === 1) return { content: JSON.stringify({
        title: "Initial application", summary: "Create a small supported web application", significant: true,
        steps: [{ id: "structure", title: "Create the application structure", agent: "project-agent", status: "planned", details: "Add source, validation, and preview configuration" }],
        pages: ["Home"], components: [], data_models: [], relationships: [], roles: [], permissions: [], apis: [], workflows: [],
        files: [
          { path: "package.json", description: "Define supported validation and preview tasks" },
          { path: "src/app.js", description: "Provide the initial application behavior" }
        ], tests: ["npm run check"], deployment_considerations: []
      }) };
      const userMessage = options.messages.find(message => message.role === "user")?.content || "";
      const target = userMessage.match(/(?:Target file|Required target path): ([^\n]+)/)?.[1];
      const refinement = options.messages.some(message => /refinement pass/i.test(message.content));
      focusedRequests.push({ target, refinement, userMessage });
      const content = target === "package.json"
        ? JSON.stringify({ scripts: { check: "node --check src/app.js", dev: "vite" } }, null, 2) + "\n"
        : "export const applicationReady = true;\n";
      return { content: JSON.stringify({
        summary: `${refinement ? "Refine" : "Generate"} ${target}`,
        operations: [{
          id: target === "package.json" ? "manifest" : "source",
          type: "create",
          path: refinement ? `./${target}` : target,
          content,
          reason: "Implement the focused planned file",
          agent: "code-agent"
        }]
      }) };
    }
  }
});
const genericPlan = await genericAgent.architectPlan({ prompt: "Create the initial responsive application structure", context: genericContext });
assert.deepEqual((await createFeltusCodeHandlers({ repoRoot: genericWorkspace }).listTree({ path: "." })).items, [], "plan-only work does not modify an empty workspace");
const genericProposal = await genericAgent.proposeChangeSet({ prompt: "Implement the approved plan", context: genericContext, plan: genericPlan });
assert.ok(genericProposal.operations.every(operation => operation.type === "create"), "an empty workspace can receive reviewable create operations without a seeded manifest");
assert.deepEqual(focusedRequests.map(request => [request.target, request.refinement]), [
  ["package.json", false],
  ["package.json", true],
  ["src/app.js", false],
  ["src/app.js", true]
], "every build file receives focused generation followed by senior refinement");
assert.deepEqual(genericProposal.operations.map(operation => operation.path), ["package.json", "src/app.js"], "harmless ./ prefixes normalize without changing the planned target");
const genericReview = await reviewChangeSet({ repoRoot: genericWorkspace, changeSet: genericProposal });
assert.equal(genericReview.operations.length, 2, "the initial generated files remain reviewable before application");
await applyChangeSet({ repoRoot: genericWorkspace, changeSet: genericReview });
assert.equal(await genericFiles.read("src/app.js"), "export const applicationReady = true;\n");
const generatedTasks = createTaskRunner({ repoRoot: genericWorkspace });
assert.ok(generatedTasks.list().includes("npm-check"), "validation tasks are detected after the generated manifest is applied");
assert.equal((await generatedTasks.run("npm-check")).code, 0, "the dynamically detected validation runs against generated source");

const coordinatedPaths = ["page-one.html", "styles-one.css", "script-one.js", "page-two.html", "styles-two.css", "script-two.js"];
const coordinationContexts = [];
const coordinatedAgent = createCodeAgent({
  repoRoot: emptyWorkspace,
  fileTools: createFileTools({ repoRoot: emptyWorkspace }),
  aiGateway: {
    async complete(options) {
      const userMessage = options.messages.find(message => message.role === "user")?.content || "";
      const target = userMessage.match(/Target file: ([^\n]+)/)?.[1];
      const refinement = options.messages.some(message => /senior FELTUS Code Agent performing the mandatory refinement pass/i.test(message.content));
      const prior = userMessage.match(/Previously generated files in this proposal:\n([\s\S]*?)\n\nImplementation request:/)?.[1];
      if (!refinement) coordinationContexts.push({ target, prior: prior ? JSON.parse(prior) : [] });
      const content = target === "page-one.html"
        ? `<main><h1>Coordinated page</h1><p>${"Complete implementation content. ".repeat(400)}</p></main>\n`
        : target.endsWith(".css")
          ? ":root { color: #222; }\n"
          : target.endsWith(".js")
            ? 'document.documentElement.dataset.ready = "true";\n'
            : "<main><h1>Coordinated page</h1><p>Complete page content.</p></main>\n";
      return { content: JSON.stringify({
        summary: `Generate ${target}`,
        operations: [{ id: "file", type: "create", path: target, content, reason: "Coordinate generated files", agent: "code-agent" }]
      }) };
    }
  }
});
await coordinatedAgent.proposeChangeSet({
  prompt: "Create coordinated pages and assets",
  context: { editor: { selected_files: [], related_files: [] } },
  plan: { title: "Coordinated files", summary: "Coordinate six planned files", files: coordinatedPaths }
});
assert.equal(coordinationContexts.find(item => item.target === "styles-two.css").prior[0].content.length, 8000, "prior generated file context is capped at 8000 characters");
const lastCoordination = coordinationContexts.find(item => item.target === "script-two.js");
assert.equal(lastCoordination.prior.length, 4, "up to four recent generated files are shared for coordination");
assert.deepEqual(lastCoordination.prior.map(item => item.path), coordinatedPaths.slice(1, 5), "the latest four files, not the earliest files, coordinate the final pass");

const iterativeContext = await buildStudioContext({
  repoRoot: genericWorkspace,
  app: genericApp,
  capabilities: owner,
  prompt: "Update the existing application",
  selectedPaths: ["src/app.js"]
});
const iterativeAgent = createCodeAgent({
  repoRoot: genericWorkspace,
  fileTools: genericFiles,
  aiGateway: { async complete(options) {
    structuredRequests.push(options.responseFormat);
    return { content: JSON.stringify({
      summary: "Update existing source",
      operations: [{ id: "source-update", type: "update", path: "src/app.js", before_sha256: iterativeContext.editor.selected_files[0].sha256, content: "export const applicationReady = 'updated';\n", reason: "Apply the follow-up instruction", agent: "code-agent" }]
    }) };
  } }
});
const iterativeProposal = await iterativeAgent.proposeChangeSet({ prompt: "Update the existing application", context: iterativeContext, plan: genericPlan, mode: "edit" });
await applyChangeSet({ repoRoot: genericWorkspace, changeSet: await reviewChangeSet({ repoRoot: genericWorkspace, changeSet: iterativeProposal }) });
assert.equal(await genericFiles.read("src/app.js"), "export const applicationReady = 'updated';\n", "later prompts update authoritative existing source");
assert.match(await genericFiles.read("package.json"), /"check"/, "iterative work preserves unrelated generated files");
assert.equal(structuredRequests[0], "json");
assert.ok(structuredRequests.slice(1).every(format => format?.name === "feltus_code_change_set"));
assert.deepEqual(structuredRequests[1].schema.properties.operations.items.properties.type.enum, ["create", "update", "rename", "delete"], "the provider schema constrains change operations to the existing safe contract");

let malformedCalls = 0;
const malformedAgent = createCodeAgent({
  repoRoot: emptyWorkspace,
  fileTools: createFileTools({ repoRoot: emptyWorkspace }),
  aiGateway: { async complete() {
    malformedCalls += 1;
    if (malformedCalls === 1) return { content: "{not-json" };
    return { content: JSON.stringify({
      summary: "Focused source",
      operations: [{ id: "valid", type: "create", path: malformedCalls === 3 ? "./src/valid.js" : "src/valid.js", content: "export default true;\n", reason: "Complete source", agent: "code-agent" }]
    }) };
  } }
});
const malformedRecovered = await malformedAgent.proposeChangeSet({
  prompt: "Create a valid module",
  context: { editor: { selected_files: [], related_files: [] } },
  plan: { title: "Valid module", summary: "Create one module", steps: [], files: ["src/valid.js"] }
});
assert.equal(malformedCalls, 3, "malformed generation receives one correction before the required refinement");
assert.equal(malformedRecovered.operations[0].content, "export default true;\n", "short complete source is accepted without a length threshold");

let placeholderRefinementCalls = 0;
const placeholderRefinementAgent = createCodeAgent({
  repoRoot: emptyWorkspace,
  fileTools: createFileTools({ repoRoot: emptyWorkspace }),
  aiGateway: { async complete() {
    placeholderRefinementCalls += 1;

    const content = placeholderRefinementCalls === 3
      ? "/* Responsive styles for desktop, tablet, and mobile devices */\n"
      : "body { margin: 0; color: #222; }\n@media (max-width: 40rem) { body { font-size: 0.95rem; } }\n";

    const path = placeholderRefinementCalls === 1
      ? "wrong-styles.css"
      : "styles.css";

    return { content: JSON.stringify({
      summary: "Focused stylesheet",
      operations: [{ id: "styles", type: "create", path, content, reason: "Complete responsive styles", agent: "code-agent" }]
    }) };
  } }
});
const placeholderRefined = await placeholderRefinementAgent.proposeChangeSet({
  prompt: "Create a responsive stylesheet",
  context: { editor: { selected_files: [], related_files: [] } },
  plan: { title: "Responsive styles", summary: "Create styles", steps: [], files: [{ path: "styles.css", type: "css" }] }
});
assert.equal(placeholderRefinementCalls, 4, "a recovered generation triggers refinement and a comment-only refinement receives one corrective retry");
assert.match(placeholderRefined.operations[0].content, /@media/, "the corrected refinement contains actual responsive implementation");

let invalidTargetCalls = 0;
const invalidTargetAgent = createCodeAgent({
  repoRoot: emptyWorkspace,
  fileTools: createFileTools({ repoRoot: emptyWorkspace }),
  aiGateway: { async complete() {
    invalidTargetCalls += 1;
    return { content: JSON.stringify({
      summary: "Invalid focused response",
      operations: [{
        id: "invalid",
        type: invalidTargetCalls === 1 ? "create" : "update",
        path: invalidTargetCalls === 1 ? "src/unrelated.js" : "src/required.js",
        content: "export default true;\n",
        reason: "Invalid fixture",
        agent: "code-agent"
      }]
    }) };
  } }
});
await assert.rejects(
  () => invalidTargetAgent.proposeChangeSet({
    prompt: "Create the required module",
    context: { editor: { selected_files: [], related_files: [] } },
    plan: { title: "Required module", summary: "Create one module", steps: [], files: ["src/required.js"] }
  }),
  error => error.code === "AI_CHANGE_SET_INVALID_RESPONSE"
);
assert.equal(invalidTargetCalls, 2, "a wrong path followed by a wrong operation type fails after exactly one corrective retry");

let combinedRetryCalls = 0;
const combinedRetryAgent = createCodeAgent({
  repoRoot: genericWorkspace,
  fileTools: genericFiles,
  aiGateway: { async complete() {
    combinedRetryCalls += 1;
    return { content: JSON.stringify({
      summary: "Combined planned create",
      operations: [{
        id: "landing",
        type: "create",
        path: combinedRetryCalls === 1 ? "src/unplanned.html" : "./landing.html",
        content: "<!doctype html><html lang=\"en\"><title>Complete page</title><body><main><h1>Complete page</h1></main></body></html>\n",
        reason: "Create the planned page",
        agent: "code-agent"
      }]
    }) };
  } }
});
const combinedRecovered = await combinedRetryAgent.proposeChangeSet({
  prompt: "Create the planned page",
  context: iterativeContext,
  plan: { title: "Landing page", summary: "Create the page", steps: [], files: [{ path: "landing.html", type: "html" }] },
  mode: "build"
});
assert.equal(combinedRetryCalls, 2, "the combined existing-project path corrects an unplanned path at most once");
assert.equal(combinedRecovered.operations[0].path, "landing.html", "the combined path preserves the exact planned target after harmless prefix normalization");

let placeholderCalls = 0;
const placeholderAgent = createCodeAgent({
  repoRoot: genericWorkspace,
  fileTools: genericFiles,
  aiGateway: { async complete() {
    placeholderCalls += 1;
    return { content: JSON.stringify({
      summary: "Stub update",
      operations: [{ id: "stub", type: "update", path: "src/app.js", before_sha256: iterativeProposal.operations[0].before_sha256, content: "export function render() { throw new Error('Not implemented'); }\n", reason: "Stub fixture", agent: "code-agent" }]
    }) };
  } }
});
await assert.rejects(
  () => placeholderAgent.proposeChangeSet({ prompt: "Update the source", context: iterativeContext, plan: genericPlan, mode: "edit" }),
  error => error.code === "AI_CHANGE_SET_PLACEHOLDER_RESPONSE"
);
assert.equal(placeholderCalls, 2, "obvious stub source is rejected after exactly one corrective retry");
for (const placeholder of [
  "<p>...</p>",
  "<select><option></option></select>",
  "<h2>Service 1</h2>"
]) {
  assert.equal(looksLikePlaceholderImplementation(placeholder), true, `${placeholder} is rejected as placeholder content`);
}
assert.equal(looksLikePlaceholderImplementation("<main><h1>Service details</h1><p>Real service description.</p></main>"), false);

let providerOptions = null;
const structuredGateway = createFeltusCodeAIGateway({
  model: "fixture-model",
  async generate(_prompt, options) { providerOptions = options; return { done: true, response: "{}" }; }
});
await structuredGateway.complete({ messages: [{ role: "user", content: "Return structured output" }], responseFormat: "json" });
assert.equal(providerOptions.format, "json", "the existing AI gateway forwards structured-output requirements to the provider");

const originalFetch = globalThis.fetch;
const originalContextTokens = process.env.FELTUS_AI_CONTEXT_TOKENS;
const ollamaBodies = [];
try {
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    ollamaBodies.push(body);
    if (body.stream === false) return Response.json({ done: true, response: "ok" });
    return new Response('{"response":"ok","done":false}\n{"done":true}\n', {
      status: 200,
      headers: { "content-type": "application/x-ndjson" }
    });
  };
  const ollama = new FeltusAI({ baseUrl: "http://127.0.0.1:11434", model: "fixture" });
  process.env.FELTUS_AI_CONTEXT_TOKENS = "12288";
  await ollama.generate("configured context");
  for await (const _event of ollama.generateStream("configured stream context")) {}
  delete process.env.FELTUS_AI_CONTEXT_TOKENS;
  await ollama.generate("default context");
  for await (const _event of ollama.generateStream("default stream context")) {}
} finally {
  globalThis.fetch = originalFetch;
  if (originalContextTokens === undefined) delete process.env.FELTUS_AI_CONTEXT_TOKENS;
  else process.env.FELTUS_AI_CONTEXT_TOKENS = originalContextTokens;
}
assert.deepEqual(ollamaBodies.map(body => body.options.num_ctx), [12288, 12288, 8192, 8192], "Ollama generation and streaming honor configured context tokens and default to 8192");
console.log("PASS generic per-file generation/refinement, bounded structured-output correction, placeholder rejection, Ollama context, reviewed build, validation, and existing-project iteration");
const alternateBranch = spawnSync("git", ["-C", emptyWorkspace, "checkout", "-b", "integration-check"], { encoding: "utf8", windowsHide: true });
assert.equal(alternateBranch.status, 0, alternateBranch.stderr);
assert.equal((await emptyCode.gitStatus()).stdout.trim(), "## No commits yet on integration-check", "the workspace reports its actual branch when it differs from main");
assert.match(webSource, /No files yet\. Tell FELTUS AI what you want to build\./, "empty project tree tells the user how to start");
console.log("PASS new empty private workspace initializes idempotently, loads an empty tree, and reports local main branch state");

const LOCAL_APP_ID = randomUUID();
const LOCAL_OWNER_ID = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
const localApp = {
  id: LOCAL_APP_ID,
  owner_id: LOCAL_OWNER_ID,
  app_name: "Local CODE fixture",
  app_type: "web_application",
  environment: "development",
  setup_status: "active",
  setup_data: {},
  created_at: "2026-11-06T00:00:00.000Z"
};
let hostedBranchReads = 0;
const localAuthorizationChecks = [];
const localStateHandler = createApplicationStateHandler({
  tableRequest: async table => {
    if (table === "feltus_applications") return { status: 200, data: [localApp] };
    if (table === "feltus_repository_branches") {
      hostedBranchReads += 1;
      return { status: 400, data: { message: "No hosted repository is linked." } };
    }
    return { status: 200, data: [] };
  },
  serviceRequest: async () => ({ status: 200, data: [] }),
  readBody: async request => request.body || {},
  getUser: () => ({ id: LOCAL_OWNER_ID }),
  authorizeApp: async (appId, capability) => {
    localAuthorizationChecks.push({ appId, capability });
    return appId === LOCAL_APP_ID && capability === "canViewCode";
  }
});
async function invokeLocalStateApi(route) {
  const result = { status: null, headers: {}, body: "" };
  await localStateHandler(
    { method: "GET", headers: {} },
    {
      writeHead(status, headers) { result.status = status; result.headers = headers; },
      end(body) { result.body = String(body || ""); }
    },
    new URL(`http://feltus.test/api/apps/${LOCAL_APP_ID}/${route}`)
  );
  return { ...result, json: JSON.parse(result.body || "{}") };
}
const [localStateResponse, localEnvironmentResponse, localBuildResponse, localBlueprintHistoryResponse] = await Promise.all([
  invokeLocalStateApi("state"),
  invokeLocalStateApi("environments"),
  invokeLocalStateApi("builds"),
  invokeLocalStateApi("blueprints")
]);
assert.equal(localStateResponse.status, 200, "Build Studio state loading must succeed without a hosted repository");
assert.equal(localEnvironmentResponse.status, 200, "Build Studio environment loading must succeed without Blueprint history");
assert.equal(localBuildResponse.status, 200, "Build Studio build history loading must succeed without Blueprint history");
assert.equal(localBlueprintHistoryResponse.status, 200, "an authorized app with no Blueprint history must load an empty history");
assert.deepEqual(localBlueprintHistoryResponse.json.blueprints, [], "an unsaved app has an empty Blueprint history");
assert.equal(localAuthorizationChecks.length, 4, "each Build Studio startup API request must authorize the app");
assert.ok(localAuthorizationChecks.every(check => check.appId === LOCAL_APP_ID && check.capability === "canViewCode"));
for (const response of [localStateResponse, localEnvironmentResponse, localBuildResponse, localBlueprintHistoryResponse]) {
  assert.doesNotMatch(response.body, /Blueprint history could not be loaded/, "empty Blueprint history must not show a startup error");
}
assert.equal(hostedBranchReads, 0, "local CODE branch state must not query hosted repository branches");
assert.match(webSource, /async function refreshGitStatus\(\{ prefetched = null \} = \{\}\)[\s\S]*?prefetched \|\| await api\(projectQuery\("\/api\/code\/git\/status"\)\)/, "Git status uses bootstrap data when present and its own route otherwise");
assert.match(webSource, /async function loadCheckpoints\([\s\S]*?api\(projectQuery\("\/api\/code\/git\/log\?limit=100"\)\)/);
assert.match(webSource, /async function loadVersion\(\)[\s\S]*?api\(`\/api\/apps\/\$\{encodeURIComponent\(projectId\)\}\/state`\)[\s\S]*?\/environments[\s\S]*?\/builds/);
assert.match(webSource, /async function loadWorkspace\(\)[\s\S]*?loadVersion\(\)/, "Build Studio startup must continue to load authoritative version state");
const initializeWorkspaceSource = webSource.match(/async function initializeWorkspace\(\)[\s\S]*?\n\}/)?.[0] || "";
assert.match(initializeWorkspaceSource, /action: "initialize"/);
assert.match(initializeWorkspaceSource, /await loadWorkspace\(\)/, "Studio refreshes the workspace after initialization");
assert.doesNotMatch(initializeWorkspaceSource, /seed_local/, "normal workspace initialization never uses the development fixture seeder");
assert.match(initializeWorkspaceSource, /renderFriendlyError\(errorNode, error\)/, "initialization errors keep a friendly message and expandable diagnostics");
assert.match(webSource, /function renderFriendlyError\(node, error\)[\s\S]*technical\.textContent = errorMessage\(error\)/, "technical error codes and request IDs remain available in diagnostics");
assert.match(webSource, /async function loadWorkspace\(\)[\s\S]*?loadTree\(\)[\s\S]*?refreshGitStatus\(\)/, "Studio loads the local project tree and Git status after initialization");
assert.match(webSource, /async function boot\(\)[\s\S]*?await loadWorkspace\(\)/);
assert.ok(webSource.includes('branchLine.match(/^## No commits yet on (.+)$/)'), "an unborn empty repository still displays its reported active branch");
assert.ok(webSource.includes('`Branch: ${branchName || "main"}`'), "the Studio header uses repository metadata and falls back to main only when missing");
assert.match(serverSource, /const app = await authorizedCodeProject\(appId, permission\);[\s\S]*?if \(workspaceRoute\)/, "workspace initialization is protected by the existing app authorization check");
assert.match(serverSource, /function codePermissionForRequest\(route, method\)[\s\S]*?return "canEditCode";/, "workspace POST remains restricted to app editors");
assert.match(localGitStatus.stdout, /^## main$/m, "the local CODE Git API reports the branch initialized by the Git fixture");
console.log("PASS authorized local Build Studio startup succeeds with initialized main workspace, empty Blueprint history, and no hosted repository");

try {
  const files = createFileTools({ repoRoot: project });
  const appHash = await files.hash("app.js");
  const selectedChangeSet = {
    id: "selected-change-set",
    summary: "Update app and add a test",
    operations: [
      { id: "update-app", type: "update", path: "app.js", before_sha256: appHash, content: "export const value = 2;\n", reason: "Update value", agent: "code-agent" },
      { id: "create-test", type: "create", path: "app.test.js", content: "console.log('test');\n", reason: "Add test", agent: "code-agent" },
      { id: "delete-old", type: "delete", path: "delete.js", before_sha256: await files.hash("delete.js"), reason: "Remove old fixture", agent: "project-agent" }
    ]
  };
  const reviewed = await reviewChangeSet({ repoRoot: project, changeSet: selectedChangeSet });
  assert.equal(reviewed.operations.length, 3);
  assert.equal(reviewed.operations[0].before_content, "export const value = 1;\n");
  const allSelected = resolveChangeSetSelection(selectedChangeSet, undefined);
  assert.deepEqual(allSelected.selectedIds, ["update-app", "create-test", "delete-old"], "omitted selection resolves to all operations");
  const exactSelection = resolveChangeSetSelection(selectedChangeSet, ["create-test"]);
  assert.deepEqual(exactSelection.changeSet.operations.map(operation => operation.id), ["create-test"], "explicit selection resolves only selected operations");
  assert.throws(
    () => resolveChangeSetSelection(selectedChangeSet, []),
    error => error.code === "INVALID_CHANGE_SET",
    "an explicitly empty selection is invalid"
  );
  const allApplied = await applyChangeSet({
    repoRoot: project,
    changeSet: selectedChangeSet,
    confirmDestructive: true
  });
  assert.equal(allApplied.applied.length, 3, "omitted selection applies every eligible operation");
  assert.equal(await files.read("app.js"), "export const value = 2;\n");
  assert.equal(await files.read("app.test.js"), "console.log('test');\n");
  await assert.rejects(() => files.read("delete.js"), error => error.code === "ENOENT");
  await undoChangeSet({ repoRoot: project, token: allApplied.undo_token, confirm: true });

  await assert.rejects(
    () => applyChangeSet({ repoRoot: project, changeSet: selectedChangeSet }),
    error => error.code === "CONFIRMATION_REQUIRED"
  );
  const applied = await applyChangeSet({ repoRoot: project, changeSet: selectedChangeSet, selectedIds: ["update-app", "create-test"] });
  assert.equal(await files.read("app.js"), "export const value = 2;\n");
  assert.equal(await files.read("app.test.js"), "console.log('test');\n");
  assert.equal(await files.read("delete.js"), "temporary\n", "unselected deletion must not run");
  const undone = await undoChangeSet({ repoRoot: project, token: applied.undo_token, confirm: true });
  assert.deepEqual(new Set(undone.restored), new Set(["app.js", "app.test.js"]));
  assert.equal(await files.read("app.js"), "export const value = 1;\n");
  await assert.rejects(() => files.read("app.test.js"), error => error.code === "ENOENT");
  await assert.rejects(
    () => applyChangeSet({ repoRoot: project, changeSet: selectedChangeSet, selectedIds: [] }),
    error => error.code === "INVALID_CHANGE_SET"
  );

  const protectedSelection = {
    id: "protected-empty-selection",
    operations: [{ id: "protected-update", type: "create", path: "protected-contract.js", content: "export const contract = true;\n" }]
  };
  assert.throws(
    () => resolveChangeSetSelection(protectedSelection, []),
    error => error.code === "INVALID_CHANGE_SET",
    "an empty selection is rejected before any caller's owner-approval decision"
  );
  const applyRoute = serverSource.match(/if \(route === "\/api\/code\/change-set\/apply" && method === "POST"\)[\s\S]*?if \(route === "\/api\/code\/change-set\/reject"/)?.[0] || "";
  assert.ok(applyRoute.indexOf("resolveChangeSetSelection") >= 0);
  assert.ok(applyRoute.indexOf("resolveChangeSetSelection") < applyRoute.indexOf("classifyChangeSetContracts"));
  assert.ok(applyRoute.indexOf("resolveChangeSetSelection") < applyRoute.indexOf("const exactOwner"));
  assert.match(applyRoute, /changeSet: selectedSet,[\s\S]*selectedIds,/);
  assert.match(applyRoute, /result\.result\.applied\.flatMap/, "activity records are derived from the exact applied operation set");

  const failureChangeSet = {
    id: "partial-apply",
    summary: "Exercise partial apply recovery",
    operations: [
      { id: "first-create", type: "create", path: "rollback-first.js", content: "export const first = true;\n" },
      { id: "second-create", type: "create", path: "rollback-second.js", content: "export const second = true;\n" }
    ]
  };
  const originalApplyError = Object.assign(new Error("synthetic apply failure"), { code: "SYNTHETIC_APPLY_FAILURE" });
  let successfulRollbackError;
  await assert.rejects(
    () => applyChangeSet({
      repoRoot: project,
      changeSet: failureChangeSet,
      beforeApplyOperation: operation => {
        if (operation.id === "second-create") throw originalApplyError;
      },
      beforeRollbackOperation: operation => {
        successfulRollbackError = operation;
      }
    }),
    error => error === originalApplyError && error.recovery?.status === "rollback_complete" && error.recovery.backup_retained === false
  );
  assert.deepEqual(successfulRollbackError && [successfulRollbackError.id], ["first-create"], "only the successful operation is rolled back");
  await assert.rejects(() => files.read("rollback-first.js"), error => error.code === "ENOENT");
  await assert.rejects(
    () => fs.access(path.join(project, ".feltus-code-backups", `${originalApplyError.recovery.recovery_token}.json`)),
    error => error.code === "ENOENT",
    "the recovery backup is removed after successful rollback"
  );

  const rollbackFailureApplyError = Object.assign(new Error("synthetic apply failure"), { code: "SYNTHETIC_APPLY_FAILURE" });
  const rollbackFailureError = Object.assign(new Error("synthetic rollback failure"), { code: "SYNTHETIC_ROLLBACK_FAILURE" });
  await assert.rejects(
    () => applyChangeSet({
      repoRoot: project,
      changeSet: { ...failureChangeSet, id: "rollback-failure" },
      beforeApplyOperation: operation => {
        if (operation.id === "second-create") throw rollbackFailureApplyError;
      },
      beforeRollbackOperation: operation => {
        if (operation.id === "first-create") throw rollbackFailureError;
      }
    }),
    error => error === rollbackFailureApplyError &&
      error.code === "SYNTHETIC_APPLY_FAILURE" &&
      error.recovery?.status === "rollback_failed" &&
      error.recovery.backup_retained === true &&
      error.recovery.uncertain_operations.some(operation => operation.id === "first-create") &&
      error.recovery.rollback_errors.some(item => item.error.code === "SYNTHETIC_ROLLBACK_FAILURE")
  );
  const retainedRecoveryPath = path.join(project, ".feltus-code-backups", `${rollbackFailureApplyError.recovery.recovery_token}.json`);
  const retainedRecovery = JSON.parse(await fs.readFile(retainedRecoveryPath, "utf8"));
  assert.equal(retainedRecovery.recovery.status, "rollback_failed");
  assert.equal(retainedRecovery.recovery.apply_error.code, "SYNTHETIC_APPLY_FAILURE");
  assert.equal(retainedRecovery.recovery.rollback_errors[0].error.code, "SYNTHETIC_ROLLBACK_FAILURE");
  assert.equal(await files.read("rollback-first.js"), "export const first = true;\n", "a failed rollback does not claim the file was reverted");
  await fs.rm(retainedRecoveryPath, { force: true });

  await assert.rejects(
    () => applyChangeSet({ repoRoot: project, changeSet: { summary: "escape", operations: [{ type: "create", path: "../private.js", content: "bad" }] } }),
    error => error.code === "INVALID_REPO_PATH"
  );
  await assert.rejects(
    () => applyChangeSet({ repoRoot: project, changeSet: { summary: "secret", operations: [{ type: "create", path: ".env.local", content: "bad" }] } }),
    error => error.code === "SENSITIVE_FILE_BLOCKED"
  );
  console.log("PASS multi-file review, selected apply, destructive confirmation, reject-by-omission, undo, and path isolation");

  const runner = createTaskRunner({
    repoRoot: project,
    validationTempRoot,
    tasks: {
      "fixture-check": {
        command: process.execPath,
        args: ["-e", "const fs=require('fs');process.exit(fs.readFileSync('app.js','utf8').includes('value = 3')&&fs.existsSync('new.js')?0:1)"]
      }
    }
  });
  const validation = await runner.runAgainstChangeSet("fixture-check", {
    summary: "Validate snapshot",
    operations: [
      { type: "update", path: "app.js", before_sha256: await files.hash("app.js"), content: "export const value = 3;\n" },
      { type: "create", path: "new.js", content: "export default true;\n" }
    ]
  });
  assert.equal(validation.code, 0);
  assert.equal(await files.read("app.js"), "export const value = 1;\n", "snapshot validation must not edit the project");
  await assert.rejects(() => files.read("new.js"), error => error.code === "ENOENT");
  console.log("PASS proposed create/update validation runs in a temporary project snapshot");

  await fs.mkdir(path.join(project, "context", "nested"), { recursive: true });
  await fs.writeFile(path.join(project, "context", "view.js"), "export const view = true;\n");
  await fs.writeFile(path.join(project, "context", "nested", "model.js"), "export const model = true;\n");
  await fs.writeFile(path.join(project, "context", ".env"), "SECRET=folder-context-secret\n");
  const context = await buildStudioContext({
    repoRoot: project,
    app: { id: "11111111-1111-4111-8111-111111111111", app_name: "Test App", app_type: "web_application" },
    capabilities: owner,
    prompt: "Update app value",
    selectedPaths: ["app.js"],
    schema: { models: [{ id: "customers", logical_name: "customers", fields: [] }], relationships: [] },
    preview: { status: "failed", errors: [{ type: "runtime", message: "TOKEN=do-not-leak", source: "app.js" }] },
    recentActions: [{ action_type: "ai.architect.plan", summary: "Plan ready", actor_id: "actor", created_at: new Date().toISOString() }]
  });
  assert.equal(context.editor.current_file, "app.js");
  assert.match(context.editor.selected_files[0].content, /value = 1/);
  assert.doesNotMatch(JSON.stringify(context), /do-not-read/);
  assert.doesNotMatch(JSON.stringify(context), /do-not-leak/);
  assert.equal(context.data.models[0].logical_name, "customers");
  assert.equal(context.recent_activity[0].actor_id, "actor");
  const referencedContext = await buildStudioContext({
    repoRoot: project,
    prompt: "Update the selected feature",
    selectedPaths: ["app.js"],
    contextReferences: [
      { type: "file", path: "rename.js" },
      { type: "folder", path: "context" },
      { type: "codebase" }
    ]
  });
  assert.deepEqual(
    referencedContext.editor.selected_files.map(file => file.path),
    ["rename.js", "context/view.js", "context/nested/model.js", "app.js"],
    "file, nested folder, and active-file references are bounded and included in requested context"
  );
  assert.equal(referencedContext.editor.codebase_requested, true);
  assert.equal(referencedContext.editor.context_references[1].included_files.length, 2);
  assert.doesNotMatch(JSON.stringify(referencedContext), /folder-context-secret/);
  await assert.rejects(
    () => buildStudioContext({ repoRoot: project, contextReferences: [{ type: "folder", path: "../project-b" }] }),
    error => error.code === "INVALID_REPO_PATH"
  );
  await assert.rejects(
    () => buildStudioContext({ repoRoot: project, app: { id: "a" }, selectedPaths: ["../project-b/private.js"] }),
    error => error.code === "INVALID_REPO_PATH"
  );
  console.log("PASS unified context includes selected code, schema, Git, errors, and activity without secrets or cross-project access");

  let completionCall = 0;
  const agent = createCodeAgent({
    repoRoot: project,
    fileTools: files,
    aiGateway: {
      async complete() {
        completionCall += 1;
        if (completionCall === 1) return { content: JSON.stringify({
          title: "Add a page", summary: "Plan page work", significant: true,
          steps: [{ id: "one", title: "Update app", agent: "code-agent", details: "Use current file" }],
          pages: ["Home"], components: [], data_models: [], relationships: [], roles: [], permissions: [], apis: [], workflows: [], files: ["app.js"], tests: ["fixture-check"], deployment_considerations: []
        }) };
        return { content: JSON.stringify({
          summary: "Update app",
          operations: [{ id: "app", type: "update", path: "app.js", before_sha256: context.editor.selected_files[0].sha256, content: "export const value = 4;\n", reason: "Implement plan", agent: "code-agent" }]
        }) };
      }
    }
  });
  const plan = await agent.architectPlan({ prompt: "Add a page", context });
  const proposal = await agent.proposeChangeSet({ prompt: "Build it", context, plan });
  assert.equal(plan.steps[0].agent, "code-agent");
  assert.equal(proposal.operations.length, 1);
  assert.equal(proposal.operations[0].before_sha256, await files.hash("app.js"));
  console.log("PASS App Architect plan delegates to controlled Project/Code change-set work");

  let proposals = 0;
  const workflow = await runStudioAgent({
    prompt: "Repair fixture",
    context,
    model: "fixture",
    task: "fixture-check",
    repairLimit: 2,
    architect: async () => plan,
    propose: async () => { proposals += 1; return proposal; },
    validate: async () => ({ task: "fixture-check", code: 1, stdout: "", stderr: "still failing" })
  });
  assert.equal(proposals, 3, "initial proposal plus exactly two repairs");
  assert.equal(workflow.attempts.length, 3);
  assert.match(workflow.blocker, /allowed repair attempts/);
  console.log("PASS Studio agent stops at the controlled two-repair limit and preserves review state");

  let repairProposalMode = null;
  let repairValidationCalls = 0;
  const repairedWorkflow = await runStudioAgent({
    prompt: "Repair fixture",
    context,
    model: "fixture",
    task: "fixture-check",
    repairLimit: 2,
    architect: async () => plan,
    propose: async options => {
      repairProposalMode = options.mode;
      return proposal;
    },
    validate: async () => {
      repairValidationCalls += 1;
      return { task: "fixture-check", code: repairValidationCalls === 1 ? 1 : 0, stdout: "repaired", stderr: "" };
    }
  });
  assert.equal(repairProposalMode, "fix");
  assert.equal(repairedWorkflow.attempts.length, 2);
  assert.equal(repairedWorkflow.validation.code, 0);
  assert.equal(repairedWorkflow.ready_for_review, true);
  assert.equal(repairedWorkflow.blocker, undefined);
  console.log("PASS bounded repair succeeds after validation failure and returns the repaired change set for review");

  for (const [index, placeholder] of ["<p>...</p>", "<select><option></option></select>", "<h2>Service 1</h2>"].entries()) {
    const placeholderPath = `placeholder-repair-${index}.html`;
    const placeholderChangeSet = {
      summary: "Reject placeholder HTML",
      operations: [{ id: "page", type: "create", path: placeholderPath, content: placeholder, reason: "Test placeholder rejection", agent: "code-agent" }]
    };
    const repairedChangeSet = {
      summary: "Repair placeholder HTML",
      operations: [{ id: "page", type: "create", path: placeholderPath, content: "<!doctype html><html><body><main><h1>Complete page</h1><p>Real content.</p></main></body></html>\n", reason: "Replace placeholder content", agent: "code-agent" }]
    };
    const proposalModes = [];
    const repairedPlaceholder = await runStudioAgent({
      prompt: "Build complete page content",
      context,
      model: "fixture",
      task: "fixture-check",
      plan,
      architect: async () => plan,
      propose: async ({ mode }) => {
        proposalModes.push(mode);
        return mode === "fix" ? repairedChangeSet : placeholderChangeSet;
      },
      validate: ({ task, changeSet }) => localCode.validateChangeSet({ task: "npm-check", changeSet }).then(result => result.result)
    });
    assert.deepEqual(proposalModes, ["build", "fix"], `${placeholder} triggers one automatic repair`);
    assert.equal(repairedPlaceholder.validation.skipped, true, "valid repaired content passes structural checks before the absent npm test script is reported");
    assert.equal(repairedPlaceholder.validation.code, 0);
    assert.equal(repairedPlaceholder.changeSet.operations[0].content, repairedChangeSet.operations[0].content);
  }
  console.log("PASS placeholder markup is rejected and automatically repaired within the validation budget");

  for (const assetPath of ["styles.css", "script.js"]) {
    const assetWorkspace = path.join(tempRoot, `asset-repair-${assetPath.replace(".", "-")}`);
    await fs.mkdir(assetWorkspace, { recursive: true });
    await fs.writeFile(path.join(assetWorkspace, "index.html"), "<!doctype html><html><body><main><h1>Asset page</h1></main></body></html>\n");
    const assetFiles = createFileTools({ repoRoot: assetWorkspace });
    const originalHtml = await assetFiles.inspect("index.html");
    const previousHtml = assetPath.endsWith(".css")
      ? `<!doctype html><html><head><link rel="stylesheet" href="${assetPath}"></head><body><main><h1>Asset page</h1><p>Page content.</p></main></body></html>\n`
      : `<!doctype html><html><body><main><h1>Asset page</h1><p>Page content.</p></main><script src="${assetPath}"></script></body></html>\n`;
    const repairedHtml = previousHtml;
    const previousChangeSet = {
      summary: "Add the page and its local asset",
      operations: [{
        id: "page",
        type: "update",
        path: "index.html",
        before_sha256: originalHtml.sha256,
        content: previousHtml,
        reason: "Reference the planned local asset",
        agent: "code-agent"
      }]
    };
    const assetPlan = { title: "Repair missing asset", summary: "Create referenced asset", files: [{ path: "index.html", operation: "update" }] };
    const assetContext = { editor: { selected_files: [{ path: "index.html", sha256: originalHtml.sha256 }], related_files: [] } };
    const assetAgent = createCodeAgent({
      repoRoot: assetWorkspace,
      fileTools: assetFiles,
      aiGateway: {
        async complete() {
          return { content: JSON.stringify({
            summary: `Repair ${assetPath}`,
            operations: [
              { id: "page", type: "update", path: "index.html", before_sha256: originalHtml.sha256, content: repairedHtml, reason: "Keep the local asset reference", agent: "code-agent" },
              { id: "asset", type: "create", path: assetPath, content: assetPath.endsWith(".css") ? "main { display: block; }\n" : "document.documentElement.dataset.ready = \"true\";\n", reason: "Create the referenced asset", agent: "code-agent" }
            ]
          }) };
        }
      }
    });
    const assetCode = createFeltusCodeHandlers({ repoRoot: assetWorkspace });
    let repairProposalCount = 0;
    const assetRepair = await runStudioAgent({
      prompt: "Build a complete page",
      context: assetContext,
      model: "fixture",
      task: "npm-check",
      plan: assetPlan,
      architect: async () => assetPlan,
      propose: async options => {
        if (options.mode === "build") return previousChangeSet;
        repairProposalCount += 1;
        assert.equal(options.repairValidation.error_code, "MISSING_LOCAL_ASSET");
        return assetAgent.proposeChangeSet({ ...options, plan: assetPlan });
      },
      validate: ({ task, changeSet }) => assetCode.validateChangeSet({ task, changeSet }).then(result => result.result)
    });
    assert.equal(repairProposalCount, 1, `${assetPath} receives one targeted repair`);
    assert.equal(assetRepair.validation.skipped, true, "structural checks run even when this workspace has no npm test script");
    assert.equal(assetRepair.validation.code, 0);
    assert.ok(assetRepair.changeSet.operations.some(operation => operation.type === "create" && operation.path === assetPath), `${assetPath} is created alongside the existing planned HTML update`);
  }
  console.log("PASS missing local CSS and JavaScript assets trigger bounded repair even without an npm test script");

  const localOriginalHtml = await createFileTools({ repoRoot: localWorkspace }).inspect("index.html");
  const autoApplySet = {
    summary: "Apply validated local change",
    operations: [{
      id: "update-index",
      type: "update",
      path: "index.html",
      before_sha256: localOriginalHtml.sha256,
      content: "<!doctype html><html><body><main><h1>Validated page</h1><p>Complete content.</p></main></body></html>\n",
      reason: "Update the page",
      agent: "code-agent"
    }]
  };
  const appliedWorkflow = await runStudioAgent({
    prompt: "Update the page",
    context,
    model: "fixture",
    task: "fixture-check",
    plan,
    architect: async () => plan,
    propose: async () => autoApplySet,
    validate: ({ changeSet }) => localCode.validateChangeSet({ task: "npm-check", changeSet }).then(result => result.result),
    apply: async ({ changeSet }) => (await localCode.applyChangeSet({ changeSet })).result
  });
  assert.ok(appliedWorkflow.applied.undo_token, "successful validation preserves the change-set undo token");
  assert.match(await fs.readFile(path.join(localWorkspace, "index.html"), "utf8"), /Validated page/, "the validated proposal is applied to the workspace");
  await localCode.undoChangeSet({ token: appliedWorkflow.applied.undo_token, confirm: true });
  assert.equal(await fs.readFile(path.join(localWorkspace, "index.html"), "utf8"), localOriginalHtml.content, "the returned undo token restores the exact prior file");
  console.log("PASS validated agent changes apply automatically with the existing backup and undo token");

  await fs.writeFile(path.join(project, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
  const children = [];
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
    children.push(child);
    return child;
  };
  const fetchImpl = async url => new Response(
    String(url).endsWith("/") ? '<html><head></head><body><script type="module" src="/src.js"></script></body></html>' : 'import value from "/module.js";',
    { status: 200, headers: { "content-type": String(url).endsWith("/") ? "text/html" : "text/javascript" } }
  );
  const unavailablePreview = createPreviewManager({ repoRoot: project, fetchImpl, allocate: async () => 4173 });
  assert.equal(unavailablePreview.status().status, "unavailable");
  assert.equal(unavailablePreview.status().available, false);
  await assert.rejects(() => unavailablePreview.start(), error => error.code === "PREVIEW_ISOLATION_UNAVAILABLE");
  const preview = createPreviewManager({
    repoRoot: project,
    launchIsolatedPreview: async options => {
      assert.equal(options.port, 4173);
      assert.equal(options.command, "npm");
      assert.deepEqual(options.args, ["run", "dev", "--ignore-scripts", "--", "--host", "0.0.0.0", "--port", "4173", "--strictPort"]);
      assert.equal(options.env.PORT, "4173");
      assert.equal(options.env.HOST, "0.0.0.0");
      assert.equal(Object.hasOwn(options.env, "OPENAI_API_KEY"), false, "project preview must not inherit server secrets");
      return { child: fakeSpawn(), port: options.port, isolated: true };
    },
    fetchImpl,
    allocate: async () => 4173
  });
  assert.equal((await preview.start()).status, "running");
  const proxied = await preview.proxy("11111111-1111-4111-8111-111111111111", "/");
  assert.match(proxied.body.toString(), /feltus-preview-ready/);
  assert.match(proxied.body.toString(), /preview\/proxy\/11111111-1111-4111-8111-111111111111\/src\.js/);
  preview.recordError({ type: "console", message: "password=hidden-value", source: "/src.js" });
  assert.doesNotMatch(JSON.stringify(preview.status().errors), /hidden-value/);
  preview.recordError({ type: "network", message: "request failed", source: "https://example.test/item?token=private-value" });
  assert.doesNotMatch(JSON.stringify(preview.status().errors), /private-value|\?token=/);
  assert.equal((await preview.restart()).status, "running");
  assert.equal(children.length, 2);
  assert.equal(preview.status().errors.length, 0, "restart clears old errors so repair verification uses fresh results");
  assert.equal(preview.heartbeat().status, "running");
  await preview.stop();
  console.log("PASS preview fails closed without isolation; isolated-runner contract, reload, proxy bridge, browser-error capture, and secret redaction");

  const runnerWorkspaceRoot = path.join(tempRoot, "runner-workspaces");
  const runnerAppId = "11111111-1111-4111-8111-111111111111";
  const runnerProject = path.join(runnerWorkspaceRoot, runnerAppId);
  const scratchRoot = path.join(runnerWorkspaceRoot, ".preview-sandboxes");
  await fs.mkdir(runnerProject, { recursive: true });
  await fs.writeFile(path.join(runnerProject, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }));
  await fs.writeFile(path.join(runnerProject, ".env"), "SUPABASE_SERVICE_ROLE_KEY=must-not-enter-preview\n");
  await fs.mkdir(path.join(runnerProject, ".git"), { recursive: true });
  await fs.writeFile(path.join(runnerProject, ".git", "config"), "private repository metadata\n");
  await fs.writeFile(path.join(runnerProject, "index.html"), "<h1>Preview fixture</h1>\n");
  const dockerCalls = [];
  const dockerRuns = [];
  let dockerWaitMonitor = null;
  const fakeDockerSpawn = (command, args) => {
    assert.equal(command, "docker");
    dockerCalls.push([...args]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
    if (args[0] === "run") {
      dockerRuns.push([...args]);
      queueMicrotask(() => child.emit("close", 0));
    } else if (args[0] === "logs") {
      // Keep the app output stream attached until the container stops.
    } else if (args[0] === "wait") {
      dockerWaitMonitor = child;
    } else if (args[0] === "stop") {
      queueMicrotask(() => {
        child.emit("close", 0);
        dockerWaitMonitor?.stdout.write("0\n");
        dockerWaitMonitor?.emit("close", 0);
      });
    } else queueMicrotask(() => child.emit("close", 0));
    return child;
  };
  const dockerLauncher = createDockerPreviewLauncher({
    workspaceRoot: runnerWorkspaceRoot,
    scratchRoot,
    appId: runnerAppId,
    spawnImpl: fakeDockerSpawn
  });
  const launch = await dockerLauncher({
    repoRoot: runnerProject,
    command: "npm",
    args: ["run", "dev", "--ignore-scripts", "--", "--host", "0.0.0.0", "--port", "4173", "--strictPort"],
    script: "dev",
    port: 4173
  });
  assert.equal(launch.isolated, true);
  assert.equal(dockerRuns.length, 2, "the project and the trusted localhost connection run in separate containers");
  const networks = dockerCalls.filter(args => args[0] === "network" && args[1] === "create");
  const networkCall = networks.find(args => args.includes("--internal"));
  const proxyNetworkCall = networks.find(args => args.includes("--driver"));
  assert.ok(networkCall, "the app gets a private network with no outbound route");
  assert.ok(proxyNetworkCall, "the trusted localhost connection uses a separate host-published network");
  const runCall = dockerRuns.find(args => args.includes("com.feltus.preview.role=app"));
  const proxyRunCall = dockerRuns.find(args => args.includes("com.feltus.preview.role=connection"));
  assert.ok(runCall && proxyRunCall);
  assert.ok(runCall.includes("--cpus") && runCall.includes("--memory") && runCall.includes("--pids-limit"));
  assert.ok(runCall.includes("--cap-drop") && runCall.includes("ALL"));
  assert.ok(runCall.includes("--read-only"));
  assert.ok(!runCall.includes("--privileged"));
  assert.ok(!runCall.includes("--publish"), "user code must not own a host-published port");
  assert.ok(proxyRunCall.some(arg => String(arg).startsWith("127.0.0.1:")), "only the trusted connection publishes a localhost port");
  assert.ok(!runCall.some(arg => /docker\.sock|service.role|coolify|ghcr/i.test(arg)));
  const mountArg = runCall[runCall.indexOf("--mount") + 1];
  assert.match(mountArg, /source=.*preview-[a-f0-9]+,target=\/workspace/);
  const snapshot = mountArg.match(/source=(.*),target=\/workspace/)[1];
  assert.equal(path.dirname(snapshot), scratchRoot);
  assert.equal(await fs.readFile(path.join(snapshot, "index.html"), "utf8"), "<h1>Preview fixture</h1>\n");
  assert.equal(await fs.stat(path.join(snapshot, ".env")).then(() => true, () => false), false, "project secrets must not be copied into Preview");
  assert.equal(await fs.stat(path.join(snapshot, ".git")).then(() => true, () => false), false, "repository metadata must not be copied into Preview");
  assert.ok(!runCall.some(arg => String(arg).includes("SUPABASE_SERVICE_ROLE_KEY")));
  const runEnvironment = runCall.filter((arg, index) => runCall[index - 1] === "--env");
  assert.ok(!runEnvironment.some(value => /SERVICE_ROLE|OPENAI|GITHUB|COOLIFY|GHCR|DATABASE_URL/i.test(value)));
  assert.ok(dockerCalls.some(args => args[0] === "network" && args[1] === "connect" && args.includes(networkCall.at(-1))));
  const closed = new Promise(resolve => launch.child.once("close", resolve));
  launch.child.kill("SIGTERM");
  await closed;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await fs.stat(snapshot).then(() => true, () => false), false, "stopping Preview removes its isolated snapshot");
  const callsBeforeInvalid = dockerCalls.length;
  await assert.rejects(() => dockerLauncher({
    repoRoot: runnerProject,
    command: "npm",
    args: ["run", "dev", "&&", "whoami"],
    script: "dev",
    port: 4173
  }), error => error.code === "PREVIEW_COMMAND_UNSUPPORTED");
  await assert.rejects(() => dockerLauncher({
    repoRoot: otherProject,
    command: "node",
    args: ["server.js"],
    script: "dev",
    port: 4173
  }), error => error.code === "PREVIEW_WORKSPACE_UNSAFE");
  assert.equal(dockerCalls.length, callsBeforeInvalid, "invalid commands and cross-project mounts fail before Docker starts");
  const linkedAppId = "22222222-2222-4222-8222-222222222222";
  const linkedAppPath = path.join(runnerWorkspaceRoot, linkedAppId);
  let linkedWorkspaceCreated = false;
  try {
    await fs.symlink(otherProject, linkedAppPath, "junction");
    linkedWorkspaceCreated = true;
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
  }
  if (linkedWorkspaceCreated) {
    try {
      await assert.rejects(() => createDockerPreviewLauncher({
        workspaceRoot: runnerWorkspaceRoot,
        scratchRoot,
        appId: linkedAppId,
        spawnImpl: fakeDockerSpawn
      })({
        repoRoot: linkedAppPath,
        command: "node",
        args: ["server.js"],
        script: "dev",
        port: 4173
      }), error => ["SYMLINK_NOT_ALLOWED", "PREVIEW_WORKSPACE_UNSAFE"].includes(error.code));
      assert.equal(dockerCalls.length, callsBeforeInvalid, "linked workspaces fail before Docker starts");
    } finally {
      await fs.rm(linkedAppPath, { recursive: true, force: true });
    }
    console.log("PASS linked workspaces fail closed before Docker starts");
  } else {
    console.log("SKIP linked workspace test because Windows directory-link permission is unavailable");
  }
  console.log("PASS Docker preview runner snapshots one project, strips secrets, applies container limits, isolates its network, and fails closed for unsafe inputs");

  const startupFailure = createPreviewManager({
    repoRoot: project,
    launchIsolatedPreview: async options => ({ child: fakeSpawn(), port: options.port, isolated: true }),
    fetchImpl: async () => { throw new Error("not ready"); },
    allocate: async () => 4173,
    readyTimeoutMs: 5,
    idleTimeoutMs: 0
  });
  await assert.rejects(() => startupFailure.start(), error => error.code === "PREVIEW_START_TIMEOUT");
  assert.equal(startupFailure.status().status, "failed");
  console.log("PASS preview startup timeout marks the preview failed and terminates its runner");

  const runtimeFailureChildren = [];
  const runtimeFailurePreview = createPreviewManager({
    repoRoot: project,
    launchIsolatedPreview: async options => {
      const child = fakeSpawn();
      runtimeFailureChildren.push(child);
      return { child, port: options.port, isolated: true };
    },
    fetchImpl,
    allocate: async () => 4173,
    idleTimeoutMs: 0
  });
  assert.equal((await runtimeFailurePreview.start()).status, "running");
  runtimeFailureChildren[0].stderr.write("Error: password=runtime-secret\n");
  runtimeFailureChildren[0].emit("close", 1);
  assert.equal(runtimeFailurePreview.status().status, "failed");
  assert.equal(runtimeFailurePreview.status().exit_code, 1);
  assert.doesNotMatch(runtimeFailurePreview.status().stderr, /runtime-secret/);
  console.log("PASS runtime process failure is surfaced with a sanitized error and exit status");

  const expiringPreview = createPreviewManager({
    repoRoot: project,
    launchIsolatedPreview: async options => ({ child: fakeSpawn(), port: options.port, isolated: true }),
    fetchImpl,
    allocate: async () => 4173,
    idleTimeoutMs: 20
  });
  await expiringPreview.start();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(expiringPreview.status().status, "stopped", "an unresponsive/closed Studio session must expire its preview lease");
  console.log("PASS preview lease expires when Studio stops sending heartbeats");
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

for (const id of ["pane-chat", "pane-code", "pane-preview", "pane-design", "pane-data", "pane-launch", "pane-terminal", "pane-changes", "application-result-card", "chat-preview-card", "chat-preview-frame", "chat-start-preview", "request-app-change", "change-files", "checkpoint-list", "studio-activity", "prepare-version", "send-testing"]) {
  assert.match(webHtml, new RegExp(`id=["']${id}["']`));
}
for (const route of ["/api/code/ai/architect", "/api/code/ai/studio-agent", "/api/code/change-set/apply", "/api/code/change-set/reject", "/api/code/change-set/undo", "/api/code/preview/start", "/api/code/preview/reload", "/api/code/preview/heartbeat"]) {
  assert.ok(webSource.includes(route), `Studio browser wiring missing ${route}`);
  assert.ok(serverSource.includes(route), `Studio server wiring missing ${route}`);
}
assert.match(readFileSync(path.join(root, "src/feltus-code/server/preview-manager.mjs"), "utf8"), /preview\/errors\?app_id=/);
assert.match(readFileSync(path.join(root, "src/feltus-code/server/docker-preview-runner.mjs"), "utf8"), /--internal/);
assert.match(webSource, /window\.addEventListener\("pagehide"/);
assert.match(webSource, /fetch\(projectQuery\("\/api\/code\/preview\/stop"\)/, "leaving a project asks its preview to stop");
assert.match(serverSource, /const codePreviewManagers = new Map\(\)/);
assert.match(serverSource, /codePreviewManagers\.get\(appId\)/);
assert.match(serverSource, /codePreviewManagers\.set\(appId, manager\)/, "each app keeps its own preview manager");
assert.match(webSource, /runStudioAgent\(prompt\)/);
assert.match(serverSource, /manager\.dispose\(\)/);
assert.ok(serverSource.includes("/api/code/preview/errors"), "Studio server error-reporting route is missing");
assert.equal((webSource.match(/\/deployments["'`]/g) || []).length, 1, "Send to testing must have one deployment submission path");
assert.match(webSource, /deploymentBusy/);
assert.match(webSource, /idempotencyKey/);
assert.match(webSource, /renderStudioActivity/);
assert.match(webSource, /\/api\/code\/activity\?limit=12/);
assert.match(webSource, /function replaceInFile\(\)/);
const primaryNavigation = webHtml.match(/<nav id="primary-nav"[\s\S]*?<\/nav>/)?.[0] || "";
for (const destination of ["Home", "Create", "Preview", "Design", "Connections", "Launch", "My App"]) {
  assert.ok(primaryNavigation.includes(destination), `primary navigation must include ${destination}`);
}
assert.match(webHtml, /id="prompt"[\s\S]*id="send-ai"/, "the conversational composer stays available on the primary screen");
assert.match(webHtml, /class="active"[^>]*data-ai-mode="Build"/, "CODE starts in its agentic build mode");
assert.match(webSource, /aiMode: "Build"/, "new CODE conversations default to agentic build behavior");
assert.match(webSource, /async function handleAI\(\)[\s\S]*?if \(state\.aiMode === "Build"\) return runStudioAgent\(prompt\)/, "Build prompts run the validated agent workflow instead of stopping at an architecture plan");
assert.match(webHtml, /id="context-reference-picker"[\s\S]*id="context-reference-type"[\s\S]*id="context-reference-path"/, "the composer supports explicit file, folder, and codebase context references");
assert.match(webSource, /context_refs: state\.contextReferences/, "chat requests send selected context references to the authenticated CODE API");
assert.match(serverSource, /const contextReferences = body\.context_refs === undefined \? \[\] : body\.context_refs/);
assert.match(serverSource, /contextReferences: input\.context_refs/, "the project-scoped AI route forwards validated context references to the existing context builder");
assert.match(webHtml, /<details class="advanced-controls">[\s\S]*id="context-chips"/, "technical AI context is tucked under Advanced by default");
assert.doesNotMatch(webHtml.match(/<div class="chat-composer-footer">[\s\S]*?<\/div>/)?.[0] || "", /context-chips|Git state|Data model|Project map/, "the customer-facing composer does not surface developer context");
assert.match(webSource, /function appendMessage\(kind, label, content\)[\s\S]*?\$\("chat-welcome"\)\.hidden = true/, "message rendering hides the existing welcome node");
const staticHtmlIds = new Set([...webHtml.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
const staticIdLookups = new Set([...webSource.matchAll(/(?<!\$)\$\("([^"]+)"\)/g)].map(match => match[1]));
assert.deepEqual([...staticIdLookups].filter(id => id !== "chat-progress" && !staticHtmlIds.has(id)), [], "every static DOM lookup resolves; chat-progress is created before use");
assert.match(webHtml, /id="chat-welcome"/, "chat welcome has the ID required by appendMessage");
assert.match(webHtml, /<button[^>]*id="send-ai"[^>]*>Run agent/, "the default composer action invokes the CODE agent");
assert.doesNotMatch(webHtml, /Maya Beauty|Maya salon/i, "the chat UI does not hardcode a specific application");
assert.match(webSource, /state\.appName = appResult\.app\?\.app_name \|\| sessionResult\.session\?\.title/, "application identity comes from the selected application or conversation");
assert.match(webHtml, /id="advanced-tools" class="advanced-tools"/, "developer project tools are grouped under Advanced");
assert.match(webSource, /state\.applicationCreated = true[\s\S]*renderApplicationResult\(\)/, "the app result card appears only after approved changes are applied");
assert.match(webSource, /api\(`\/api\/apps\/\$\{encodeURIComponent\(projectId\)\}`\)/, "the app result uses the current application identity");
assert.match(webHtml, /id="assistant-error"[\s\S]*role="alert"/, "assistant failures have a dedicated accessible alert");
assert.match(webSource, /function renderFriendlyError\(node, error\)[\s\S]*Technical details[\s\S]*errorMessage\(error\)/, "friendly errors retain the technical detail for diagnostics");
assert.match(webSource, /async function applyChanges\(selectedOnly\)[\s\S]*?if \(!window\.confirm\(wording\)\) return;[\s\S]*?\/api\/code\/change-set\/apply/, "AI changes remain subject to explicit approval before application");
const runStudioAgentSource = webSource.match(/async function runStudioAgent\([\s\S]*?\n\}/)?.[0] || "";
assert.doesNotMatch(runStudioAgentSource, /window\.confirm/, "sending a Build request starts the agent without a redundant confirmation");
assert.match(runStudioAgentSource, /auto_apply: !approvedPlan/, "Build opts into automatic apply after validation, except for an approved plan, which stages its changes for review");
assert.match(runStudioAgentSource, /applied\.undo_token[\s\S]*renderChangeSet\(applied\.review, \{ readOnly: true \}\)/, "the validated diff and undo token are surfaced after automatic apply");
assert.match(webSource, /!state\.undo\.autoApplied && !window\.confirm/, "automatically applied changes have one-click Undo");
assert.match(serverSource, /body\.auto_apply !== false[\s\S]*canApplyAIChanges/, "automatic apply respects the explicit opt-out and existing apply capability");
assert.match(serverSource, /actionType: "ai\.change_set\.apply"[\s\S]*undo_token: appliedResult\.undo_token/, "automatic apply is recorded with its existing undo token");
assert.match(serverSource, /reviewChangeSet\(\{ changeSet \}\)[\s\S]*classifyChangeSetContracts\(\{ changeSet \}\)/, "automatic apply captures a review diff and checks protected contracts first");
assert.match(webCss, /\.embedded-studio \.primary-nav \{ display: none; \}/, "embedded mode hides duplicate inner navigation");
assert.match(webCss, /\.embedded-studio \.ai-panel \{[^}]*position: static;[^}]*visibility: visible;/, "embedded CODE keeps the agent composer available below the desktop breakpoint");
assert.match(webCss, /@media \(min-width: 761px\) \{\s*\.embedded-studio \.app-shell \{ grid-template-rows: minmax\(0, 1fr\); \}/, "embedded desktop layout allocates the viewport to the workspace rather than hidden chrome");
assert.match(webCss, /\.conversation \{[^}]*overflow: auto/, "conversation history remains independently scrollable");
assert.match(webCss, /\.ai-panel \{[^}]*flex: 0 0 auto/, "composer remains anchored below the scrollable conversation");
assert.match(webCss, /#prompt \{ flex: 1; width: auto; min-width: 0;/, "composer input receives remaining width instead of shrinking beside the send button");
assert.match(webCss, /\.send-button \{ width: auto; flex: 0 0 auto;/, "send action keeps its intrinsic width in the composer");
assert.match(webSource, /api\(projectQuery\("\/api\/code\/tasks"\)\)[\s\S]*renderTasks\(await taskCatalogPromise\)/, "applying generated source refreshes validation task discovery");
assert.match(webSource, /loadPreviewStatus\(\)/, "applying generated source refreshes Preview availability");
assert.doesNotMatch(webCss, /translateX\(calc\(100% - 8px\)\)/, "the assistant is not exposed through an invisible eight-pixel edge");
assert.match(serverSource, /current_actor:/);
assert.doesNotMatch(webSource, /coolify/i);
assert.match(infrastructureSource, /docker_registry_image_name/);
assert.doesNotMatch(serverSource.match(/function codePreviewManager[\s\S]*?async function ensureCodeSession/)?.[0] || "", /Coolify|registry_image|artifact_digest/);
console.log("PASS Studio route, workspace tabs, data/version/testing handoff, and one guarded deployment submission path");

// ---------------------------------------------------------------------------
// Codex-style iterative agent loop, approval modes, thread continuity, and SSE.
// ---------------------------------------------------------------------------
const agentTempRoot = await fs.mkdtemp(path.join(tempParent, tempRootPrefix));
try {
  const agentValidationRoot = path.join(agentTempRoot, "validation-workspaces");
  const nodeCheckTasks = { "node-check": { command: process.execPath, args: ["check.mjs"] } };

  async function agentWorkspace(name, { add = "a - b", extra = {} } = {}) {
    const workspace = path.join(agentTempRoot, name);
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify({ name, private: true, type: "module" }));
    await fs.writeFile(path.join(workspace, "app.js"), `export function add(a, b) {\n  return ${add};\n}\n`);
    await fs.writeFile(path.join(workspace, "check.mjs"), 'import { add } from "./app.js";\nconst actual = add(2, 3);\nif (actual !== 5) {\n  console.error(`add(2, 3) expected 5 but received ${actual}`);\n  process.exit(1);\n}\nconsole.log("add() check passed");\n');
    await fs.writeFile(path.join(workspace, ".env"), "SECRET_TOKEN=never-read-by-agent\n");
    for (const [file, content] of Object.entries(extra)) await fs.writeFile(path.join(workspace, file), content);
    return workspace;
  }

  function scriptedGateway(responses) {
    const seen = [];
    let index = 0;
    return {
      seen,
      async complete({ messages }) {
        seen.push(messages.map(message => ({ ...message })));
        const next = responses[Math.min(index, responses.length - 1)];
        index += 1;
        return { content: JSON.stringify(typeof next === "function" ? next(messages) : next), model: "fixture", usage: { input_tokens: 2, output_tokens: 1 } };
      }
    };
  }

  function agentHarness(workspace, { spy = { runs: 0 } } = {}) {
    const handlers = createFeltusCodeHandlers({ repoRoot: workspace, approvedTasks: nodeCheckTasks, validationTempRoot: agentValidationRoot });
    const tools = createWorkspaceTools({
      repoRoot: workspace,
      listTasks: async () => (await handlers.listTasks()),
      runCommand: async ({ task, changeSet, signal }) => {
        spy.runs += 1;
        return (await handlers.runAgentCommand({ task, changeSet }, { signal })).result;
      }
    });
    return {
      handlers,
      tools,
      spy,
      review: async ({ changeSet }) => reviewChangeSet({ repoRoot: workspace, changeSet }),
      apply: async ({ changeSet, selectedIds }) => applyChangeSet({ repoRoot: workspace, changeSet, selectedIds })
    };
  }

  // (a) read_file -> edit_file -> run_command failure -> self-repair -> run_command pass.
  const loopWorkspace = await agentWorkspace("agent-loop");
  const originalLoopApp = await fs.readFile(path.join(loopWorkspace, "app.js"), "utf8");
  const loopGateway = scriptedGateway([
    { thought: "Inspect the implementation first.", tool_calls: [{ id: "read", name: "read_file", arguments: { path: "app.js" } }] },
    { thought: "Change the operator.", tool_calls: [{ id: "edit-1", name: "edit_file", arguments: { path: "app.js", old_text: "return a - b;", new_text: "return a * b;" } }] },
    { thought: "Validate the change.", tool_calls: [{ id: "check-1", name: "run_command", arguments: { task_or_cmd: "node-check" } }] },
    messages => {
      assert.match(messages.at(-1).content, /expected 5 but received 6/, "the failing command output is fed back into the next agent turn");
      return { thought: "The check expects addition; repair it.", tool_calls: [{ id: "edit-2", name: "edit_file", arguments: { path: "app.js", old_text: "return a * b;", new_text: "return a + b;" } }] };
    },
    { thought: "Re-run validation.", tool_calls: [{ id: "check-2", name: "run_command", arguments: { task_or_cmd: "node-check" } }] },
    { thought: "Validation passes.", final: { title: "Fix add()", summary: "Fixed add() to return the sum and verified it with node-check." } }
  ]);
  const loopHarness = agentHarness(loopWorkspace);
  const loopEvents = [];
  let diskDuringFailure = null;
  const loopResult = await runCodexAgentLoop({
    prompt: "Fix the add function so the check passes",
    context: {},
    aiGateway: loopGateway,
    tools: loopHarness.tools,
    model: "fixture",
    approvalMode: "full_auto",
    canApply: true,
    canRunCommands: true,
    review: loopHarness.review,
    apply: loopHarness.apply,
    onEvent: async event => {
      loopEvents.push(event);
      if (event.type === "tool.result" && event.tool === "run_command" && event.code === 1) diskDuringFailure = await fs.readFile(path.join(loopWorkspace, "app.js"), "utf8");
    }
  });
  assert.equal(loopResult.turns, 6, "the loop iterates turn by turn until the model finishes");
  assert.ok(loopResult.turns <= loopResult.budget.max_turns && AGENT_TURN_LIMIT === 24 && loopResult.budget.max_turns === AGENT_TURN_LIMIT, "the loop runs within its configurable default turn budget");
  assert.equal(loopResult.status, "completed");
  assert.deepEqual(loopResult.attempts.map(attempt => attempt.code), [1, 0], "validation fails once, then passes after self-repair");
  assert.equal(diskDuringFailure, originalLoopApp, "staged edits run in the isolated workspace and do not touch disk before the turn completes");
  assert.deepEqual(
    loopEvents.filter(event => event.type === "tool.call").map(event => event.tool),
    ["read_file", "edit_file", "run_command", "edit_file", "run_command"]
  );
  assert.equal(loopEvents[0].type, "thread.started");
  assert.ok(loopEvents.some(event => event.type === "agent.thinking"));
  assert.ok(loopEvents.some(event => event.type === "file.diff" && /\+  return a \+ b;/.test(event.diff)), "file diffs stream as unified previews");
  assert.ok(loopResult.applied?.undo_token, "full_auto applies the verified turn and returns one undo token");
  assert.match(await fs.readFile(path.join(loopWorkspace, "app.js"), "utf8"), /return a \+ b;/);
  assert.equal(loopResult.validation.code, 0);
  assert.equal(loopResult.blocker, undefined);
  await undoChangeSet({ repoRoot: loopWorkspace, token: loopResult.applied.undo_token, confirm: true });
  assert.equal(await fs.readFile(path.join(loopWorkspace, "app.js"), "utf8"), originalLoopApp, "the turn's undo token restores the original file");
  console.log("PASS iterative agent loop reads, edits, fails validation, self-repairs, passes, and applies one undoable turn");

  // Workspace tools stay inside repoRoot and away from secrets.
  const guardTools = loopHarness.tools;
  await assert.rejects(() => guardTools.execute("read_file", { path: ".env" }), error => error.code === "SENSITIVE_FILE_BLOCKED");
  await assert.rejects(() => guardTools.execute("read_file", { path: "../agent-loop/app.js" }), error => error.code === "INVALID_REPO_PATH");
  await assert.rejects(() => guardTools.execute("write_file", { path: ".env.local", content: "X=1" }), error => error.code === "SENSITIVE_FILE_BLOCKED");
  await assert.rejects(() => guardTools.execute("write_file", { path: "stub.js", content: "export function later() {}\n" }), error => error.code === "AI_CHANGE_SET_PLACEHOLDER_RESPONSE");
  const listing = await guardTools.execute("list_files", { dir: ".", depth: 3 });
  assert.ok(listing.entries.some(entry => entry.path === "app.js"));
  assert.ok(!listing.entries.some(entry => /^\.env|^\.git|node_modules|\.feltus-code-backups/.test(entry.path)), "listings exclude secrets, Git, dependencies, and backups");
  const searched = await guardTools.execute("search_code", { query: "add\\(\\d", regex: true });
  assert.ok(searched.matches.some(match => match.path === "check.mjs" && match.line === 2 && /add\(2, 3\)/.test(match.snippet)));
  assert.ok(!searched.matches.some(match => match.path.startsWith(".env")));
  const ranged = await guardTools.execute("read_file", { path: "check.mjs", start_line: 2, end_line: 3 });
  assert.equal(ranged.content.split("\n").length, 2);
  const blockedCommand = await guardTools.execute("run_command", { task_or_cmd: "rm -rf /" });
  assert.equal(blockedCommand.error, "TASK_NOT_ALLOWED", "run_command accepts only allowlisted tasks");
  console.log("PASS agent workspace tools enforce path containment, secret exclusion, placeholder rejection, and the task allowlist");

  // (b) suggest vs auto_edit vs full_auto approval gates.
  const gateScript = () => [
    { thought: "Inspect.", tool_calls: [{ id: "read", name: "read_file", arguments: { path: "app.js" } }] },
    { thought: "Edit, add, and remove files.", tool_calls: [
      { id: "edit", name: "edit_file", arguments: { path: "app.js", old_text: "return a + b;", new_text: "return b + a;" } },
      { id: "create", name: "write_file", arguments: { path: "feature.js", content: "export const feature = () => \"enabled\";\n" } },
      { id: "remove", name: "delete_file", arguments: { path: "old.txt" } }
    ] },
    { thought: "Validate.", tool_calls: [{ id: "check", name: "run_command", arguments: { task_or_cmd: "node-check" } }] },
    { thought: "Done.", final: { summary: "Reordered add(), added feature.js, and proposed removing old.txt." } }
  ];
  async function runGate(mode, { canApply = true, classifyContracts, canRunCommands = true } = {}) {
    const workspace = await agentWorkspace(`gate-${mode}-${canApply ? "apply" : "readonly"}${classifyContracts ? "-contract" : ""}${canRunCommands ? "" : "-noterminal"}`, { add: "a + b", extra: { "old.txt": "legacy notes\n" } });
    const harness = agentHarness(workspace);
    const result = await runCodexAgentLoop({
      prompt: "Refactor add and add a feature",
      context: {},
      aiGateway: scriptedGateway(gateScript()),
      tools: harness.tools,
      approvalMode: mode,
      canApply,
      canRunCommands,
      review: harness.review,
      classifyContracts,
      apply: harness.apply
    });
    const read = file => fs.readFile(path.join(workspace, file), "utf8").catch(() => null);
    return { workspace, harness, result, read };
  }

  const suggest = await runGate("suggest");
  assert.equal(suggest.result.applied, null, "suggest never writes to disk");
  assert.equal(suggest.harness.spy.runs, 0, "suggest never runs commands");
  assert.match(await suggest.read("app.js"), /return a \+ b;/);
  assert.equal(await suggest.read("feature.js"), null);
  assert.equal(await suggest.read("old.txt"), "legacy notes\n");
  assert.equal(suggest.result.pending_approval.change_set.operations.length, 3, "suggest collects every edit into one reviewed change set");
  assert.deepEqual(suggest.result.pending_commands, ["node-check"]);

  const autoEdit = await runGate("auto_edit");
  assert.equal(autoEdit.harness.spy.runs, 1, "auto_edit runs authorized validation in the isolated copy (never the workspace)");
  assert.deepEqual(autoEdit.result.pending_commands, []);
  assert.equal(autoEdit.result.validation_status, "passed", "validation is bound to the exact staged revision");
  const autoEditNoTerminal = await runGate("auto_edit", { canRunCommands: false });
  assert.equal(autoEditNoTerminal.harness.spy.runs, 0, "auto_edit without terminal permission pauses commands");
  assert.deepEqual(autoEditNoTerminal.result.pending_commands, ["node-check"]);
  assert.match(await autoEdit.read("app.js"), /return b \+ a;/, "auto_edit applies non-destructive updates");
  assert.match(await autoEdit.read("feature.js"), /enabled/, "auto_edit applies creates");
  assert.equal(await autoEdit.read("old.txt"), "legacy notes\n", "auto_edit pauses deletions");
  assert.deepEqual(autoEdit.result.pending_approval.change_set.operations.map(operation => operation.type), ["delete"]);
  assert.ok(autoEdit.result.applied.undo_token);
  const autoEditBackup = JSON.parse(await fs.readFile(path.join(autoEdit.workspace, ".feltus-code-backups", `${autoEdit.result.applied.undo_token}.json`), "utf8"));
  assert.deepEqual(autoEditBackup.operations.map(operation => operation.path).sort(), ["app.js", "feature.js"], "the backup snapshot covers every applied file in the turn");
  await undoChangeSet({ repoRoot: autoEdit.workspace, token: autoEdit.result.applied.undo_token, confirm: true });
  assert.match(await autoEdit.read("app.js"), /return a \+ b;/);
  assert.equal(await autoEdit.read("feature.js"), null, "one undo token reverts every file from the turn");

  const readOnly = await runGate("auto_edit", { canApply: false });
  assert.equal(readOnly.result.applied, null, "auto_edit without canApplyAIChanges writes nothing");
  assert.match(await readOnly.read("app.js"), /return a \+ b;/);

  const contract = await runGate("auto_edit", {
    classifyContracts: async ({ changeSet }) => ({
      blocked_operations: changeSet.operations.filter(operation => operation.path === "app.js").map(operation => ({ operation_id: operation.id, path: operation.path })),
      review_required_operations: []
    })
  });
  assert.match(await contract.read("app.js"), /return a \+ b;/, "protected-contract edits pause for owner approval");
  assert.match(await contract.read("feature.js"), /enabled/);
  assert.deepEqual(contract.result.pending_approval.change_set.operations.map(operation => operation.path).sort(), ["app.js", "old.txt"]);

  const fullAuto = await runGate("full_auto");
  assert.equal(fullAuto.harness.spy.runs, 1, "full_auto executes the bounded validation command in isolation");
  assert.equal(fullAuto.result.validation.code, 0);
  assert.match(await fullAuto.read("app.js"), /return b \+ a;/);
  assert.match(await fullAuto.read("feature.js"), /enabled/);
  assert.equal(await fullAuto.read("old.txt"), "legacy notes\n", "full_auto still pauses deletions");
  await undoChangeSet({ repoRoot: fullAuto.workspace, token: fullAuto.result.applied.undo_token, confirm: true });
  assert.match(await fullAuto.read("app.js"), /return a \+ b;/);
  assert.equal(await fullAuto.read("feature.js"), null, "full_auto returns a single undo token for the entire turn");

  const failingWorkspace = await agentWorkspace("full-auto-failing");
  const failingHarness = agentHarness(failingWorkspace);
  const failing = await runCodexAgentLoop({
    prompt: "Touch the add function",
    context: {},
    aiGateway: scriptedGateway([
      { thought: "Edit.", tool_calls: [{ id: "edit", name: "edit_file", arguments: { path: "app.js", old_text: "return a - b;", new_text: "return a - b - 0;" } }] },
      { thought: "Done.", final: { summary: "Edited add()." } }
    ]),
    tools: failingHarness.tools,
    approvalMode: "full_auto",
    canApply: true,
    canRunCommands: true,
    review: failingHarness.review,
    apply: failingHarness.apply,
    maxTurns: 2
  });
  assert.equal(failing.applied, null, "full_auto does not apply a turn whose final validation fails");
  assert.match(failing.blocker, /Validation still fails/);
  assert.equal(failing.attempts.at(-1).automatic, true, "full_auto runs the default validation task before finishing");
  assert.match(await fs.readFile(path.join(failingWorkspace, "app.js"), "utf8"), /return a - b;/);
  console.log("PASS suggest, auto_edit, and full_auto approval gates with single-token turn rollback");

  // (c) multi-turn follow-up context continuity with redaction and bounds.
  const threadWorkspace = await agentWorkspace("thread-continuity", { add: "a + b", extra: { "styles.css": ".hero { display: flex; align-items: start; }\n" } });
  const threadHarness = agentHarness(threadWorkspace);
  const firstTurn = await runCodexAgentLoop({
    prompt: "fix that CSS alignment",
    context: {},
    aiGateway: scriptedGateway([
      { thought: "Center the hero.", tool_calls: [{ id: "css", name: "edit_file", arguments: { path: "styles.css", old_text: "align-items: start;", new_text: "align-items: center;" } }] },
      { thought: "Done.", final: { summary: "Centered the hero alignment in styles.css." } }
    ]),
    tools: threadHarness.tools,
    approvalMode: "auto_edit",
    canApply: true,
    review: threadHarness.review,
    apply: threadHarness.apply,
    threadId: "11111111-1111-4111-8111-111111111111"
  });
  const leakedSecret = "sk-live_abcdefghijklmnopqrstuvwxyz123456";
  const history = [
    { prompt: "fix that CSS alignment", summary: firstTurn.summary, result_status: "complete", details: { approval_mode: firstTurn.approval_mode, paths: firstTurn.applied.applied.map(operation => operation.path), tool_events: firstTurn.tool_events, undo_token: firstTurn.applied.undo_token } },
    { prompt: `why did the test fail? token=${leakedSecret}`, summary: `The node-check task failed with api_key: ${leakedSecret}`, details: { validation_code: 1, tool_events: [{ type: "tool.result", tool: "run_command", task: "node-check", code: 1, summary: `stderr ${leakedSecret}` }] } }
  ];
  const threadContext = await buildStudioContext({ repoRoot: threadWorkspace, prompt: "now wire it to the SDK", threadHistory: history });
  assert.equal(threadContext.conversation.length, 2);
  assert.doesNotMatch(JSON.stringify(threadContext.conversation), new RegExp(leakedSecret), "thread history is secret-redacted");
  const bounded = await buildStudioContext({ repoRoot: threadWorkspace, threadHistory: Array.from({ length: 40 }, (_, index) => ({ prompt: `prompt ${index} ${"y".repeat(1900)}`, summary: "s".repeat(1400), details: {} })) });
  assert.ok(bounded.conversation.length <= 12 && Buffer.byteLength(JSON.stringify(bounded.conversation)) <= 24000, "thread history stays within its turn and byte caps");
  assert.match(bounded.conversation.at(-1).prompt, /prompt 39/, "the most recent turns are kept when history is trimmed");
  const followUpGateway = scriptedGateway([
    messages => {
      const request = messages[1].content;
      assert.match(request, /fix that CSS alignment/, "the follow-up sees the earlier prompt");
      assert.match(request, /Centered the hero alignment/, "the follow-up sees the earlier summary");
      assert.match(request, /styles\.css/, "the follow-up sees earlier diffs and paths");
      assert.match(request, /why did the test fail/, "the follow-up sees earlier validation questions");
      assert.doesNotMatch(request, new RegExp(leakedSecret), "secrets never reach the model through thread history");
      assert.match(request, /User request:\nnow wire it to the SDK/);
      return { thought: "Continue from the prior turn.", final: { summary: "Reviewed the previous turn; no further changes required." } };
    }
  ]);
  const followUp = await runCodexAgentLoop({
    prompt: "now wire it to the SDK",
    context: threadContext,
    aiGateway: followUpGateway,
    tools: agentHarness(threadWorkspace).tools,
    approvalMode: "auto_edit",
    canApply: true,
    threadId: "11111111-1111-4111-8111-111111111111"
  });
  assert.equal(followUpGateway.seen.length, 3, "a change request that finishes without changes gets two corrective prompts");
  assert.equal(followUp.thread_id, "11111111-1111-4111-8111-111111111111");
  assert.equal(followUp.changeSet, null, "a follow-up that makes no edits produces no change set");
  assert.equal(followUp.status, "blocked", "a change request is never reported complete without implementation evidence");
  assert.equal(followUp.blocker_code, "NO_IMPLEMENTATION_EVIDENCE");
  assert.equal(followUp.resumable, true);
  console.log("PASS multi-turn follow-ups carry bounded, redacted thread history, tool calls, and diffs");

  // SSE streaming of live agent events.
  function fakeEventResponse() {
    return {
      chunks: [], status: null, headers: null, writableEnded: false, destroyed: false,
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      write(chunk) { this.chunks.push(String(chunk)); return true; },
      end() { this.writableEnded = true; }
    };
  }
  const sseWorkspace = await agentWorkspace("sse-stream");
  const sseHarness = agentHarness(sseWorkspace);
  const sseResponse = fakeEventResponse();
  const stream = createAgentEventStream(sseResponse, { heartbeatMs: 0 });
  const sseResult = await runCodexAgentLoop({
    prompt: "Fix add and verify",
    context: {},
    aiGateway: scriptedGateway([
      { thought: "Fix it.", tool_calls: [{ id: "edit", name: "edit_file", arguments: { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" } }, { id: "check", name: "run_command", arguments: { task_or_cmd: "node-check" } }] },
      { thought: `Done; never echo ${leakedSecret}.`, final: { summary: "Fixed add()." } }
    ]),
    tools: sseHarness.tools,
    approvalMode: "full_auto",
    canApply: true,
    canRunCommands: true,
    review: sseHarness.review,
    apply: sseHarness.apply,
    onEvent: event => stream.send(event),
    threadId: "22222222-2222-4222-8222-222222222222"
  });
  const { events: _sseEvents, ...sseCompleted } = sseResult;
  stream.completed({ ok: true, result: sseCompleted, thread_id: "22222222-2222-4222-8222-222222222222" });
  assert.equal(sseResponse.status, 200);
  assert.match(sseResponse.headers["Content-Type"], /^text\/event-stream/);
  assert.equal(sseResponse.writableEnded, true);
  const frames = sseResponse.chunks.join("").split("\n\n").filter(block => block.startsWith("event:")).map(block => ({
    event: /^event: (.+)$/m.exec(block)[1],
    data: JSON.parse(/^data: (.+)$/m.exec(block)[1])
  }));
  const frameTypes = frames.map(frame => frame.event);
  assert.equal(frameTypes[0], "thread.started");
  assert.equal(frameTypes.at(-1), "turn.completed");
  for (const type of ["agent.thinking", "tool.call", "tool.result", "file.diff"]) assert.ok(frameTypes.includes(type), `SSE streams ${type}`);
  assert.ok(frameTypes.indexOf("tool.call") < frameTypes.indexOf("tool.result"), "events stream in chronological order");
  assert.ok(frames.every(frame => frame.data.type === frame.event), "each SSE data payload is valid JSON naming its event");
  assert.equal(frames.at(-1).data.result.applied.undo_token, sseResult.applied.undo_token, "the completion frame carries the turn undo token intact");
  assert.doesNotMatch(sseResponse.chunks.join(""), new RegExp(leakedSecret), "streamed events are secret-redacted");
  const commandFrame = frames.find(frame => frame.event === "tool.result" && frame.data.tool === "run_command");
  assert.equal(commandFrame.data.code, 0);
  assert.match(commandFrame.data.stdout, /add\(\) check passed/);
  const errorResponse = fakeEventResponse();
  createAgentEventStream(errorResponse, { heartbeatMs: 0 }).error({ ok: false, code: "AI_AGENT_INVALID_RESPONSE", error: "protocol failure" });
  assert.match(errorResponse.chunks.join(""), /event: turn\.error\ndata: \{"ok":false,"code":"AI_AGENT_INVALID_RESPONSE"/);
  assert.equal(errorResponse.writableEnded, true);
  console.log("PASS SSE streams thread.started, thinking, tool calls/results, diffs, and completion with redaction");
} finally {
  await fs.rm(agentTempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

const studioAgentRouteSource = serverSource.match(/\["\/api\/code\/ai\/architect", "\/api\/code\/ai\/change-set", "\/api\/code\/ai\/studio-agent"[\s\S]*?\n    if \(route === "\/api\/code\/ai\/plan"/)?.[0] || "";
assert.match(studioAgentRouteSource, /text\/event-stream[\s\S]*createAgentEventStream\(res, \{ heartbeatMs: AGENT_STREAM_PING_MS \}\)/, "studio-agent upgrades to SSE when the client accepts text/event-stream");
assert.match(studioAgentRouteSource, /runCodexAgentLoop\(\{/, "studio-agent runs the iterative tool loop");
assert.match(studioAgentRouteSource, /normalizeApprovalMode\(resumeRecord \? resumeRecord\.approval_mode : body\.approval_mode\)/, "approval mode is normalized from the request, or from the saved execution on resume");
assert.match(studioAgentRouteSource, /canRunCommands: capabilities\.canUseTerminal === true/);
assert.match(studioAgentRouteSource, /send\(res, 200, \{ \.\.\.result/, "non-streaming callers still receive JSON");
assert.match(serverSource, /route === "\/api\/code\/threads" && method === "GET"/);
assert.match(serverSource, /route === "\/api\/code\/threads" && method === "POST"/);
assert.match(serverSource, /if \(route === "\/api\/code\/threads"\) return "canRunAgent"/, "creating threads requires agent permission");
assert.match(serverSource, /details->>thread_id=eq\./, "threads are scoped by thread id inside the existing session storage");
assert.match(webHtml, /id="approval-mode"[\s\S]*value="suggest"[\s\S]*value="auto_edit" selected[\s\S]*value="full_auto"/, "the composer offers Suggest, Auto Edit, and Full Auto");
assert.match(webHtml, /id="new-code-thread"/);
assert.match(webHtml, /id="code-thread-select"/);
assert.match(webHtml, /id="agent-execution-list"/);
assert.match(webSource, /approval_mode: state\.approvalMode/);
assert.match(webSource, /thread_id: state\.codeThreadId/);
assert.match(webSource, /Accept: "text\/event-stream, application\/json"/);
assert.match(webSource, /\$\("approval-mode"\)\.onchange/);
assert.match(webSource, /\$\("new-code-thread"\)\.onclick/);
assert.match(webSource, /requestStudioAgentResponse\(\{\s*\.\.\.requestBody\(prompt\)/, "Build prompts stream the agent loop");
assert.match(webCss, /\.agent-execution-step\.command \.agent-execution-output/, "Ran command steps render as dark console blocks");
console.log("PASS FELTUS CODE agent route, thread routes, approval selector, and live execution UI wiring");

// ---------------------------------------------------------------------------
// Light-surface contrast, composer containment, prompt handling, and SSE resilience.
// ---------------------------------------------------------------------------
{
  const lightTokensBlock = webCss.match(/Light-surface tokens[\s\S]*?:root \{([\s\S]*?)\}/)?.[1] || "";
  const token = name => lightTokensBlock.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, "i"))?.[1];
  const luminance = hex => {
    const [r, g, b] = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
      .map(channel => channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (foreground, background) => {
    const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  };
  for (const name of ["violet", "accent-contrast", "text", "muted", "surface", "surface-2", "danger"]) assert.ok(token(name), `light surface defines --${name}`);
  assert.ok(contrast(token("accent-contrast"), token("violet")) >= 4.5, "primary button text is readable on its accent background");
  assert.ok(contrast(token("violet"), token("surface")) >= 4.5, "accent labels (eyebrows, FELTUS) are readable on white panels");
  assert.ok(contrast(token("text"), token("surface")) >= 7, "body text is high contrast on panels");
  assert.ok(contrast(token("muted"), token("surface")) >= 4.5 && contrast(token("muted"), token("surface-2")) >= 4.5, "muted labels stay readable on light surfaces");
  assert.ok(contrast(token("danger"), "#fff7f8") >= 4.5, "error banners are readable");
  const lastIndex = pattern => [...webCss.matchAll(pattern)].at(-1)?.index ?? -1;
  assert.ok(lastIndex(/#send-ai,\s*#chat-start-preview \{[^}]*color: var\(--accent-contrast\);[^}]*background: var\(--violet\);/g) > lastIndex(/button\.primary[^{]*\{[^}]*color: #ffffff;\s*background: var\(--violet\)/g), "Run agent and Preview my app use the light accent pair last in the cascade");
  assert.ok(lastIndex(/\.brand-lockup strong \{ color: var\(--text\); \}/g) > lastIndex(/\.brand-lockup strong \{ color: #e6edf3; \}/g), "the FELTUS wordmark is not left near-white on the white header");
  assert.match(webCss, /\.eyebrow,[\s\S]*?\{ color: var\(--violet\); \}/, "eyebrow labels such as YOUR APPLICATION use the readable accent");
  const composerRule = [...webCss.matchAll(/\n\.chat-composer \{\r?\n([\s\S]*?)\}/g)].at(-1)?.[1] || "";
  for (const declaration of ["box-sizing: border-box", "flex-wrap: wrap", "max-width: 100%", "min-width: 0", "overflow: hidden"]) {
    assert.ok(composerRule.includes(declaration), `composer keeps controls inside the panel (${declaration})`);
  }
  assert.match(webCss, /\.chat-composer > \* \{ box-sizing: border-box; min-width: 0; \}/, "composer children can shrink instead of overflowing");
  assert.match(webCss, /\.chat-composer #prompt \{ flex: 1 1 220px; width: auto; min-width: 0; max-width: 100%; \}/);
  assert.match(webCss, /@media \(max-width: 520px\) \{[\s\S]*?\.chat-composer \.approval-mode-control \{ flex: 1 1 100%;/, "the approval selector wraps onto its own row on narrow panels");
  console.log("PASS light-surface tokens meet contrast for primary/secondary buttons and labels; composer stays inside the panel");

  const runSource = webSource.match(/async function runStudioAgent\([\s\S]*?\n\}/)?.[0] || "";
  assert.ok(runSource.indexOf('$("prompt").value = "";') > -1 && runSource.indexOf('$("prompt").value = "";') < runSource.indexOf('appendMessage("user"'), "the composer is cleared when the user bubble is appended");
  assert.doesNotMatch(runSource.replaceAll('$("prompt").value = "";', ""), /\$\("prompt"\)\.value\s*=/, "a failed stream never writes the sent prompt back into the composer");
  assert.doesNotMatch(webSource, /\$\("prompt"\)\.value = prompt;/, "no flow restores a submitted prompt into the composer");
  assert.match(runSource, /catch \(error\) \{\s*\$\("chat-progress"\)\?\.remove\(\);[\s\S]*renderAgentErrorBanner\(error, retryAction/, "errors stop the progress indicator and render an in-thread banner");
  const bannerSource = webSource.match(/function renderAgentErrorBanner\([\s\S]*?\n\}/)?.[0] || "";
  assert.match(bannerSource, /message\.textContent = errorMessage\(error\)/, "the banner shows the exact error message");
  assert.match(bannerSource, /retry\.textContent = "Retry"[\s\S]*retryAction\(\)/, "the banner's Retry button runs the retry action");
  assert.match(runSource, /const retryAction = prompt && !resumeExecutionId \? \(\) => runStudioAgent\(prompt, \{ retry: true, approvedPlan \}\)/, "Retry resends the same prompt (and approved plan) without duplicating the user bubble");
  assert.match(runSource, /if \(!retry && !resumeExecutionId && !approvedPlan\) appendMessage\("user", "You", prompt\)/, "Retry, Resume, and approved-plan runs never duplicate the user message");

  // Behavioral check of the browser stream reader with a stubbed fetch.
  const parseSource = webSource.match(/function parseSseBlock\([\s\S]*?\n\}/)?.[0];
  const readerSource = webSource.match(/async function requestStudioAgentResponse\([\s\S]*?\n\}/)?.[0];
  assert.ok(parseSource && readerSource);
  const encoder = new TextEncoder();
  function sseFrames(...frames) { return frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""); }
  function streamClient(makeResponse) {
    const seen = [];
    const cancelled = { value: false };
    const fetchStub = async () => {
      const response = makeResponse();
      const body = response.body;
      if (body) {
        const originalGetReader = body.getReader.bind(body);
        body.getReader = () => {
          const reader = originalGetReader();
          const cancel = reader.cancel.bind(reader);
          reader.cancel = reason => { cancelled.value = true; return cancel(reason); };
          return reader;
        };
      }
      return response;
    };
    const factory = new Function("fetch", "projectQuery", "handleStudioAgentEvent", "errorMessage", `${parseSource}\n${readerSource}\nreturn requestStudioAgentResponse;`);
    const request = factory(fetchStub, value => value, (event, data) => seen.push(event), error => `${error.code || "REQUEST_FAILED"}: ${error.message}`);
    return { request: () => request({}, new AbortController()), seen, cancelled };
  }
  const httpFailure = streamClient(() => new Response(JSON.stringify({ code: "AI_RATE_LIMITED", error: "Too many agent requests. Try again in 10 minutes." }), { status: 429, headers: { "content-type": "application/json" } }));
  await assert.rejects(httpFailure.request(), error => error.code === "AI_RATE_LIMITED" && error.message === "Too many agent requests. Try again in 10 minutes.", "non-200 JSON errors surface their exact message");
  const proxyFailure = streamClient(() => new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway", headers: { "content-type": "text/html" } }));
  await assert.rejects(proxyFailure.request(), error => error.code === "HTTP_502" && /HTTP 502 Bad Gateway/.test(error.message), "proxy errors without JSON still name the HTTP status");
  const turnError = streamClient(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseFrames(["thread.started", { type: "thread.started" }], ["turn.error", { type: "turn.error", code: "AI_AGENT_INVALID_RESPONSE", error: "FELTUS AI did not follow the agent tool protocol." }])));
      // Leave the stream open: the client must stop on turn.error without waiting for close.
    }
  }), { status: 200, headers: { "content-type": "text/event-stream" } }));
  await assert.rejects(turnError.request(), error => error.code === "AI_AGENT_INVALID_RESPONSE" && error.message === "FELTUS AI did not follow the agent tool protocol.");
  assert.deepEqual(turnError.seen, ["thread.started", "turn.error"]);
  assert.equal(turnError.cancelled.value, true, "turn.error cancels the open stream immediately");
  const dropped = streamClient(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseFrames(["thread.started", { type: "thread.started" }]) + ": ping\n\n"));
      controller.error(new TypeError("network error"));
    }
  }), { status: 200, headers: { "content-type": "text/event-stream" } }));
  await assert.rejects(dropped.request(), error => error.code === "STREAM_DISCONNECTED" && /connection to FELTUS CODE was lost/.test(error.message), "a network drop mid-stream surfaces a disconnect error");
  const closedEarly = streamClient(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseFrames(["thread.started", { type: "thread.started" }])));
      controller.close();
    }
  }), { status: 200, headers: { "content-type": "text/event-stream" } }));
  await assert.rejects(closedEarly.request(), error => error.code === "STREAM_DISCONNECTED", "a stream that closes without turn.completed is an error, not a silent stop");
  console.log("PASS sent prompts stay cleared; HTTP errors, drops, and turn.error stop progress and surface the exact message with Retry");

  assert.equal(AGENT_STREAM_PING_MS, 5000, "the agent stream pings every 5 seconds");
  const pingResponse = {
    chunks: [], headers: null, writableEnded: false, destroyed: false, flushed: false, noDelay: false,
    socket: { setNoDelay(value) { pingResponse.noDelay = value; } },
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    flushHeaders() { this.flushed = true; },
    write(chunk) { this.chunks.push(String(chunk)); return true; },
    end() { this.writableEnded = true; }
  };
  const pingStream = createAgentEventStream(pingResponse, { heartbeatMs: 15 });
  assert.equal(pingResponse.headers["Cache-Control"], "no-cache, no-transform");
  assert.equal(pingResponse.headers["X-Accel-Buffering"], "no");
  assert.equal(pingResponse.flushed, true, "SSE headers are flushed before the model responds");
  assert.equal(pingResponse.noDelay, true);
  await new Promise(resolve => setTimeout(resolve, 80));
  const pingsWhileWaiting = pingResponse.chunks.filter(chunk => chunk === ": ping\n\n").length;
  assert.ok(pingsWhileWaiting >= 2, "comment pings flow while waiting for the model");
  pingStream.completed({ ok: true, result: {} });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(pingResponse.chunks.filter(chunk => chunk === ": ping\n\n").length, pingsWhileWaiting, "pings stop once the turn completes");
  assert.match(serverSource, /createAgentEventStream\(res, \{ heartbeatMs: AGENT_STREAM_PING_MS \}\)/, "the studio-agent route uses the 5-second ping stream");
  console.log("PASS studio-agent SSE sends no-transform/no-buffering headers and 5-second comment pings until completion");
}
{
  const rerender = webSource.match(/function renderConversationFromActivity\(\) \{[\s\S]*?\n\}/)?.[0] || "";
  assert.match(rerender, /const executionPanel = \$\("agent-execution"\)[\s\S]*if \(child !== previewCard\) child\.remove\(\);[\s\S]*appendToConversation\(executionPanel\)/, "re-rendering the conversation keeps the live agent timeline");
  assert.doesNotMatch(rerender, /replaceChildren\(\)/, "re-rendering never detaches the chat preview card (that would reload its iframe)");
  assert.match(webSource, /function resetExecutionTimeline\(\) \{[\s\S]*?appendToConversation\(panel\)/, "each turn's timeline is placed under the newest prompt");
  assert.match(webCss, /\.mode-grid button\.active \{ border-color: var\(--violet\); color: var\(--accent-contrast\); background: var\(--violet\); \}/, "composer mode chips use the light accent pair");
  console.log("PASS live agent timeline survives conversation re-render and mode chips use light-surface tokens");
}

// ---------------------------------------------------------------------------
// Local-model (qwen2.5-coder 1.5b/7b style) tool-protocol tolerance.
// ---------------------------------------------------------------------------
{
  const { extractAgentDecision } = await import("../src/feltus-code/server/agent.mjs");
  const { agentProtocol, AGENT_OUTPUT_EXAMPLE } = await import("../src/feltus-code/server/studio-workflow.mjs");
  const { serializeAgentContext } = await import("../src/feltus-code/server/studio-context.mjs");
  const decide = content => extractAgentDecision({ content });
  const callOf = content => {
    const decision = decide(content);
    assert.ok(decision?.calls?.length, `expected a tool call from: ${String(content).slice(0, 80)}`);
    return decision.calls[0];
  };

  const fenced = decide('Sure! I will look at the file first.\n```json\n{"thought":"inspect","tool_calls":[{"name":"read_file","arguments":{"path":"index.html"}}]}\n```\nLet me know if you need anything else.');
  assert.equal(fenced.source, "fenced");
  assert.deepEqual(fenced.calls.map(call => [call.name, call.arguments.path]), [["read_file", "index.html"]]);
  assert.equal(fenced.thought, "inspect");
  assert.equal(callOf('```\n{"tool":"list_files","args":{"dir":"src"}}\n```').arguments.dir, "src", "unlabelled fences are accepted");
  assert.equal(callOf('```json\n{"name":"search_code","arguments":{"query":"hero"}}').arguments.query, "hero", "an unterminated fence is accepted");

  const prose = decide('I need to see the stylesheet. {"tool": "read_file", "args": {"file": "styles.css"}} Then I will fix the alignment.');
  assert.equal(prose.source, "embedded");
  assert.deepEqual([prose.calls[0].name, prose.calls[0].arguments.path], ["read_file", "styles.css"], "prose-wrapped JSON with aliased argument names is recovered");
  assert.equal(callOf('Next step: {"name":"edit_file","arguments":{"path":"a.css","old_string":".x { left: 0; }","new_string":".x { left: 1px; }"}} done').arguments.old_text, ".x { left: 0; }", "braces inside JSON strings do not end the embedded object early");
  assert.equal(callOf('{"name":"write_file","arguments":"{\\"path\\":\\"b.js\\",\\"contents\\":\\"export const b = 1;\\\\n\\"}"}').arguments.content, "export const b = 1;\n", "stringified arguments are parsed and aliased");
  assert.equal(callOf('{"function":{"name":"functions.read_file","arguments":"{\\"path\\":\\"x.js\\"}"}}').name, "read_file", "OpenAI-style function objects are normalized");
  assert.equal(callOf('{"action":"Read","action_input":{"path":"y.js"}}').name, "read_file", "LangChain action/action_input shapes are normalized");
  assert.equal(callOf('{"run_command":{"command":"npm-check"}}').arguments.task_or_cmd, "npm-check", "a single tool-name key is a call");
  assert.equal(callOf('{"tool":"ls"}').name, "list_files");
  assert.equal(callOf('{"tool":"cat","path":"z.md"}').arguments.path, "z.md", "flat tool/argument objects are accepted");
  assert.equal(callOf('[{"name":"read_file","arguments":{"path":"a"}},{"name":"read_file","arguments":{"path":"b"}},]').arguments.path, "a", "top-level arrays and trailing commas are tolerated");
  assert.equal(decide('{"tool_calls":[' + Array.from({ length: 9 }, (_, index) => `{"name":"read_file","arguments":{"path":"f${index}"}}`).join(",") + "]}").calls.length, 6, "tool calls per turn stay capped");

  assert.equal(decide('{"action":"final","summary":"Centered the hero."}').final.summary, "Centered the hero.");
  assert.equal(decide('All set! {"final": "Fixed the bug in app.js."}').final.summary, "Fixed the bug in app.js.");
  assert.equal(decide('{"done":true,"summary":"No changes needed."}').final.summary, "No changes needed.");
  assert.equal(decide('{"name":"finish","arguments":{"message":"Wrapped up."}}').final.summary, "Wrapped up.");
  assert.equal(decide('{"action":"Final Answer","action_input":"Updated the footer."}').final.summary, "Updated the footer.");

  const native = extractAgentDecision({ content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "main.py" } } }] });
  assert.equal(native.source, "native");
  assert.equal(native.calls[0].arguments.path, "main.py", "native gateway tool calls are preferred");
  const gatewayNative = await createFeltusCodeAIGateway({ model: "qwen2.5-coder:7b", generate: async () => ({ response: "", message: { tool_calls: [{ function: { name: "list_files", arguments: {} } }] } }) }).complete({ messages: [{ role: "user", content: "x" }] });
  assert.equal(extractAgentDecision(gatewayNative).calls[0].name, "list_files", "the AI gateway passes native tool calls through");

  for (const unusable of ["I will now read the file.", "", "{\"thought\":\"only thinking\"}", "```\nnot json\n```", "{broken"]) {
    assert.equal(decide(unusable), null, `${JSON.stringify(unusable)} is not treated as a decision`);
  }
  console.log("PASS local-model responses: fenced JSON, prose-wrapped JSON, tool dialects, aliases, and final shapes are normalized");

  const protocol = agentProtocol({ approvalMode: "auto_edit", tasks: ["npm-check"], canRunCommands: false });
  assert.ok(protocol.endsWith(AGENT_OUTPUT_EXAMPLE), "the JSON-only output example is the very end of the system prompt");
  assert.equal(AGENT_OUTPUT_EXAMPLE.split("\n").length, 3, "the output example is three lines");
  for (const line of AGENT_OUTPUT_EXAMPLE.split("\n").slice(1)) assert.ok(extractAgentDecision({ content: line }), "each example line is itself a valid decision");
  assert.ok(protocol.length < 2200, `the tool protocol stays compact for small context windows (${protocol.length} chars)`);
  const hugeContext = {
    app: { id: "app", name: "Big app" },
    repo: { summary: "src/file.js\n".repeat(20000), git_status: " M a\n".repeat(5000) },
    editor: { open_files: ["a.js"], selected_files: Array.from({ length: 12 }, (_, index) => ({ path: `f${index}.js`, content: "x".repeat(50000) })), related_files: [] },
    runtime: { preview: { errors: [] }, task: { task: "npm-check", code: 1, stdout: "y".repeat(90000), stderr: "" } }
  };
  const compactContext = serializeAgentContext(hugeContext);
  assert.ok(Buffer.byteLength(compactContext) <= 12000, "agent context is bounded for 4k–8k token models");
  assert.doesNotThrow(() => JSON.parse(compactContext), "bounded agent context is still valid JSON");

  // Full loop with a small-model style gateway: every reply is wrapped in prose or fences.
  const localWorkspace = await fs.mkdtemp(path.join(tempParent, tempRootPrefix));
  try {
    await fs.writeFile(path.join(localWorkspace, "styles.css"), ".hero {\n  display: flex;\n  align-items: start;\n}\n");
    const seen = [];
    const replies = [
      'Let me check the styles first.\n```json\n{"thought":"read css","tool_calls":[{"tool":"read","args":{"file":"styles.css"}}]}\n```',
      "Hmm, I think I should center it.",
      'I will center the hero now: {"name":"edit_file","arguments":{"path":"styles.css","old_str":"align-items: start;","new_str":"align-items: center;"}} That should work.',
      '```\n{"action":"final","summary":"Centered the hero alignment in styles.css."}\n```'
    ];
    const localGateway = {
      async complete({ messages }) {
        seen.push(messages.map(message => ({ ...message })));
        return { content: replies[Math.min(seen.length - 1, replies.length - 1)], model: "qwen2.5-coder:1.5b" };
      }
    };
    const localTools = createWorkspaceTools({ repoRoot: localWorkspace, listTasks: async () => ({ tasks: [], unavailable: [], default_task: null }) });
    const localResult = await runCodexAgentLoop({
      prompt: "fix that CSS alignment",
      context: hugeContext,
      aiGateway: localGateway,
      tools: localTools,
      approvalMode: "auto_edit",
      canApply: true,
      review: async ({ changeSet }) => reviewChangeSet({ repoRoot: localWorkspace, changeSet }),
      apply: async ({ changeSet, selectedIds }) => applyChangeSet({ repoRoot: localWorkspace, changeSet, selectedIds })
    });
    assert.equal(localResult.turns, 4, "one malformed reply costs a corrective turn instead of failing the request");
    assert.equal(localResult.summary, "Centered the hero alignment in styles.css.");
    assert.match(await fs.readFile(path.join(localWorkspace, "styles.css"), "utf8"), /align-items: center;/, "the prose-wrapped edit is applied");
    assert.ok(localResult.applied?.undo_token);
    assert.equal(seen[0][0].content.split("\n").slice(-3).join("\n"), AGENT_OUTPUT_EXAMPLE, "the model sees the output example at the end of the system prompt");
    assert.ok(seen[0][1].content.length < 20000, `the first request stays small despite a huge project (${seen[0][1].content.length} chars)`);
    assert.ok(seen[0][1].content.endsWith('{"thought":"…","final":{"summary":"…"}}'), "the request ends with the JSON-only reminder");
    assert.ok(seen[1].at(-1).content.endsWith('{"thought":"…","final":{"summary":"…"}}'), "tool results end with the JSON-only reminder");
    assert.match(seen[2].at(-1).content, /no usable tool call or final answer[\s\S]*Reply with ONLY one JSON object/, "a malformed reply gets the 3-line example as correction");
    const readCall = localResult.tool_events.find(event => event.type === "tool.call" && event.tool === "read_file");
    assert.ok(readCall, "aliased read tool ran as read_file");

    const neverJson = { complete: async () => ({ content: "Sure, I can help with that!" }) };
    const neverJsonResult = await runCodexAgentLoop({ prompt: "x", context: {}, aiGateway: neverJson, tools: localTools, approvalMode: "suggest" });
    assert.equal(neverJsonResult.status, "interrupted", "a model that never produces a decision stops clearly after bounded retries");
    assert.equal(neverJsonResult.blocker_code, "MODEL_PROTOCOL_ERROR");
    assert.match(neverJsonResult.blocker, /2 corrective retries/);
    assert.equal(neverJsonResult.resumable, true, "protocol failures are recoverable, not discarded");
  } finally {
    await fs.rm(localWorkspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
  console.log("PASS small local models complete the agent loop from fenced/prose replies with a compact, bounded prompt");
}
