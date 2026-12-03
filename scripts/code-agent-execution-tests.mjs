// FELTUS CODE execution controller, workspace integrity, durable checkpoint, resume,
// validation, and isolation regression tests. Deterministic: the AI provider is scripted;
// every other component is the real production module operating on disposable workspaces.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createWorkspaceTools } from "../src/feltus-code/server/agent.mjs";
import { createFeltusCodeAIGateway } from "../src/feltus-code/server/ai-gateway.mjs";
import { applyChangeSet, findAppliedChangeSet, reviewChangeSet, undoChangeSet } from "../src/feltus-code/server/change-set.mjs";
import { createExecutionStore, withProjectMutationLock } from "../src/feltus-code/server/execution-store.mjs";
import { createFeltusCodeHandlers } from "../src/feltus-code/server/routes.mjs";
import { compactJson, noChangeTargetCandidates, normalizeApprovedStudioPlan, resolveAgentBudget, runCodexAgentLoop } from "../src/feltus-code/server/studio-workflow.mjs";
import { createDockerValidationSandbox, createTaskRunner } from "../src/feltus-code/server/task-runner.mjs";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.error(`FAIL ${name}\n  ${error?.stack || error}`);
  }
}

const tempParent = await fs.realpath(process.env.FELTUS_TEST_TMPDIR || os.tmpdir());
const tempRoot = await fs.mkdtemp(path.join(tempParent, ".feltus-code-execution-tests-"));
const validationTempRoot = path.join(tempRoot, "validation");
const nodeCheck = { "node-check": { command: process.execPath, args: ["check.mjs"] }, "node-lint": { command: process.execPath, args: ["lint.mjs"] } };
let workspaceCounter = 0;

async function workspace({ add = "a - b", files = {} } = {}) {
  workspaceCounter += 1;
  const root = path.join(tempRoot, `ws-${workspaceCounter}`);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: `ws-${workspaceCounter}`, private: true, type: "module" }));
  await fs.writeFile(path.join(root, "app.js"), `export function add(a, b) {\n  return ${add};\n}\n`);
  await fs.writeFile(path.join(root, "check.mjs"), 'import { add } from "./app.js";\nif (add(2, 3) !== 5) { console.error(`add(2, 3) expected 5 but received ${add(2, 3)}`); process.exit(1); }\nconsole.log("check passed");\n');
  await fs.writeFile(path.join(root, "lint.mjs"), 'console.log("lint passed");\n');
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content);
  }
  return root;
}
const read = (root, name) => fs.readFile(path.join(root, name), "utf8").catch(() => null);

function harness(root, { tasks = nodeCheck, defaultTask = "node-check", runOverride = null, changeSetId = null } = {}) {
  const handlers = createFeltusCodeHandlers({ repoRoot: root, approvedTasks: tasks, validationTempRoot });
  const spy = { runs: [], applies: 0 };
  const tools = createWorkspaceTools({
    repoRoot: root,
    changeSetId,
    listTasks: async () => {
      const catalog = await handlers.listTasks();
      return { ...catalog, default_task: catalog.tasks.includes(defaultTask) ? defaultTask : catalog.default_task };
    },
    runCommand: async ({ task, changeSet, signal }) => {
      spy.runs.push(task);
      if (runOverride) return runOverride({ task, changeSet });
      return (await handlers.runAgentCommand({ task, changeSet }, { signal })).result;
    }
  });
  return {
    handlers,
    tools,
    spy,
    review: async ({ changeSet }) => reviewChangeSet({ repoRoot: root, changeSet }),
    apply: async ({ changeSet, selectedIds }) => { spy.applies += 1; return applyChangeSet({ repoRoot: root, changeSet, selectedIds }); }
  };
}

function scripted(replies) {
  const seen = [];
  let index = 0;
  return {
    seen,
    async complete({ messages }) {
      seen.push(messages.map(message => ({ ...message })));
      const next = replies[Math.min(index, replies.length - 1)];
      index += 1;
      const value = typeof next === "function" ? next(messages) : next;
      if (value && typeof value === "object" && value.__completion) return value.__completion;
      return { content: typeof value === "string" ? value : JSON.stringify(value), model: "fixture", usage: { input_tokens: 1, output_tokens: 1 } };
    }
  };
}
const call = (name, args, id = name) => ({ thought: name, tool_calls: [{ id, name, arguments: args }] });
const finish = (summary, extra = {}) => ({ thought: "done", final: { summary, ...extra } });

async function run(root, replies, options = {}) {
  const h = options.harness || harness(root, options.harnessOptions);
  const checkpoints = [];
  const result = await runCodexAgentLoop({
    prompt: options.prompt || "Fix the add function so the check passes",
    approvedPlan: options.approvedPlan,
    context: {},
    aiGateway: options.gateway || scripted(replies),
    tools: h.tools,
    model: "fixture",
    approvalMode: options.mode || "full_auto",
    canApply: options.canApply ?? true,
    canRunCommands: options.canRunCommands ?? true,
    review: h.review,
    apply: h.apply,
    executionId: options.executionId || null,
    resumeState: options.resumeState || null,
    signal: options.signal,
    budget: options.budget || {},
    env: {},
    onCheckpoint: async value => { checkpoints.push(JSON.parse(JSON.stringify(value))); await options.onCheckpoint?.(value); },
    onEvent: options.onEvent
  });
  return { result, checkpoints, h };
}

try {
  await test("a reviewed plan stays bound to the original request on resume and stages edits for review", async () => {
    const root = await workspace();
    const executionStore = createExecutionStore({ repoRoot: root });
    const prompt = "Fix the add function and leave the check script alone.";
    const approvedPlan = normalizeApprovedStudioPlan({
      title: "Repair arithmetic",
      steps: [{ title: "Inspect the add function", details: "Keep the validation script unchanged." }],
      files: [{ path: "app.js", operation: "update" }]
    });
    const actorId = crypto.randomUUID();
    const appId = crypto.randomUUID();
    const created = await executionStore.create({ appId, actorId, ownerId: actorId, prompt, approvalMode: "suggest", approvedPlan });
    await executionStore.checkpoint(created.execution_id, { status: "interrupted" }, { lease: false });
    const resumed = await executionStore.acquire(created.execution_id, { actorId, appId });
    const gateway = scripted([
      call("read_file", { path: "app.js" }),
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      finish("Proposed the arithmetic fix.")
    ]);
    const { result, h } = await run(root, [], {
      gateway,
      prompt: resumed.prompt,
      approvedPlan: resumed.approved_plan,
      mode: resumed.approval_mode,
      resumeState: { state: null, snapshot: { staged: [] } }
    });
    const request = gateway.seen[0][1].content;
    assert.ok(request.includes(prompt));
    assert.ok(request.includes("Keep the validation script unchanged."));
    assert.equal(result.status, "awaiting_approval");
    assert.equal(result.pending_approval.change_set.operations[0].path, "app.js");
    assert.equal(h.spy.applies, 0);
    assert.match(await read(root, "app.js"), /return a - b;/);
  });

  await test("configurable execution limits are bounded and enforced with resumable, preserved staged work", async () => {
    const defaults = resolveAgentBudget({ env: {} });
    assert.equal(defaults.maxTurns, 24);
    assert.equal(resolveAgentBudget({ env: { FELTUS_CODE_AGENT_MAX_TURNS: "40" } }).maxTurns, 40);
    assert.equal(resolveAgentBudget({ env: { FELTUS_CODE_AGENT_MAX_TURNS: "100000" } }).maxTurns, 80, "turn budget is clamped");
    assert.equal(resolveAgentBudget({ env: { FELTUS_CODE_AGENT_MAX_TURNS: "nope" } }).maxTurns, 24);
    const small = resolveAgentBudget({ env: {}, contextTokens: 4096 });
    assert.ok(small.outputTokens <= Math.floor(4096 * 0.35), "output tokens are reserved within the model context");
    assert.ok(small.historyChars < defaults.historyChars, "smaller context models get a smaller input budget");
    const root = await workspace();
    const { result, checkpoints } = await run(root, [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      call("read_file", { path: "check.mjs" }),
      call("read_file", { path: "lint.mjs" }),
      call("list_files", { dir: "." })
    ], { budget: { maxTurns: 3 } });
    assert.equal(result.status, "blocked");
    assert.equal(result.blocker_code, "BUDGET_TURNS_EXHAUSTED");
    assert.equal(result.resumable, true);
    assert.equal(result.applied, null, "an unfinished execution is never auto-applied");
    assert.match(await read(root, "app.js"), /a - b/);
    assert.deepEqual(checkpoints.at(-1).snapshot.staged.map(item => item.path), ["app.js"], "staged work is checkpointed");
    assert.equal(checkpoints.at(-1).status, "blocked");
    const toolLimited = await run(await workspace(), [call("list_files", { dir: "." }, "a"), call("read_file", { path: "app.js" }, "b"), call("read_file", { path: "check.mjs" }, "c")], { budget: { maxToolCalls: 2 } });
    assert.equal(toolLimited.result.blocker_code, "BUDGET_TOOL_CALLS_EXHAUSTED");
  });

  await test("duplicate tool calls are not re-executed and lack of progress stops the execution", async () => {
    const root = await workspace();
    const { result } = await run(root, [call("read_file", { path: "app.js" }), call("read_file", { path: "app.js" }), call("read_file", { path: "app.js" }), call("read_file", { path: "app.js" }), call("read_file", { path: "app.js" })]);
    assert.equal(result.status, "blocked");
    assert.equal(result.blocker_code, "NO_PROGRESS");
    assert.ok(result.turns <= 5);
    const duplicates = result.tool_events.filter(event => event.type === "tool.result" && /already made this exact call/.test(event.summary));
    assert.ok(duplicates.length >= 3, "identical calls at the same revision return DUPLICATE_CALL instead of re-running");
  });

  await test("rereads after a modification are legitimate progress", async () => {
    const root = await workspace();
    const { result } = await run(root, [
      call("read_file", { path: "app.js" }),
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      call("read_file", { path: "app.js" }),
      call("run_command", { task_or_cmd: "node-check" }),
      finish("Fixed add().")
    ]);
    assert.equal(result.status, "completed");
    assert.ok(!result.tool_events.some(event => /already made this exact call/.test(event.summary)), "a reread after an edit is not a duplicate");
    assert.match(await read(root, "app.js"), /a \+ b/);
  });

  await test("CRLF multi-line edits apply and preserve line endings, BOM, and indentation", async () => {
    const root = await workspace({ files: { "win.css": "﻿.hero {\r\n    display: flex;\r\n    align-items: start;\r\n}\r\n" } });
    const h = harness(root);
    const edit = await h.tools.execute("edit_file", { path: "win.css", old_text: "    display: flex;\n    align-items: start;", new_text: "    display: flex;\n    align-items: center;" });
    assert.equal(edit.type, "update");
    const staged = h.tools.changeSet("css").operations[0].content;
    assert.equal(staged, "﻿.hero {\r\n    display: flex;\r\n    align-items: center;\r\n}\r\n", "CRLF, BOM, and indentation are preserved");
    const rewritten = await h.tools.execute("write_file", { path: "win.css", content: ".hero {\n    display: grid;\n}\n" });
    assert.equal(rewritten.type, "update");
    assert.equal(h.tools.changeSet("css").operations[0].content, "﻿.hero {\r\n    display: grid;\r\n}\r\n", "whole-file rewrites keep the file's encoding conventions");
    await assert.rejects(() => h.tools.execute("edit_file", { path: "win.css", old_text: "display:grid", new_text: "x" }), error => error.code === "EDIT_TEXT_NOT_FOUND", "no whitespace-insensitive matching");
  });

  await test("no-op writes and edits are detected and never staged", async () => {
    const root = await workspace();
    const h = harness(root);
    const original = await read(root, "app.js");
    assert.equal((await h.tools.execute("write_file", { path: "app.js", content: original })).no_op, true);
    assert.equal((await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a - b;" })).no_op, true);
    assert.equal(h.tools.changeSet("x"), null, "nothing staged for no-op writes");
    await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" });
    const reverted = await h.tools.execute("edit_file", { path: "app.js", old_text: "return a + b;", new_text: "return a - b;" });
    assert.equal(reverted.no_op, true);
    assert.equal(h.tools.changeSet("x"), null, "reverting to the original unstages the file");
  });

  await test("staged-file limits cover creates, edits, deletes, and aggregate size; change-set ids are stable", async () => {
    const root = await workspace({ files: Object.fromEntries(Array.from({ length: 3 }, (_, index) => [`old-${index}.txt`, `old ${index}\n`])) });
    const h = harness(root, { changeSetId: "11111111-2222-4333-8444-555555555555" });
    for (let index = 0; index < 22; index += 1) await h.tools.execute("write_file", { path: `new-${index}.js`, content: `export const value${index} = ${index};\n` });
    await h.tools.execute("delete_file", { path: "old-0.txt" });
    await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" });
    await assert.rejects(() => h.tools.execute("delete_file", { path: "old-1.txt" }), error => error.code === "AGENT_CHANGE_LIMIT", "deletes count toward the staged-file limit");
    await assert.rejects(() => h.tools.execute("write_file", { path: "one-more.js", content: "export const x = 1;\n" }), error => error.code === "AGENT_CHANGE_LIMIT");
    const first = h.tools.changeSet("s");
    const second = h.tools.changeSet("s");
    assert.equal(first.id, "11111111-2222-4333-8444-555555555555");
    assert.deepEqual(first.operations.map(operation => operation.id), second.operations.map(operation => operation.id), "operation ids are stable across calls");
    assert.equal(first.revision, second.revision);
    const big = harness(await workspace());
    const chunk = `export const data = "${"x".repeat(450 * 1024)}";\n`;
    for (let index = 0; index < 4; index += 1) await big.tools.execute("write_file", { path: `big-${index}.js`, content: chunk });
    await assert.rejects(() => big.tools.execute("write_file", { path: "big-5.js", content: chunk }), error => error.code === "AGENT_CHANGE_LIMIT" && /byte limit/.test(error.message), "aggregate staged bytes are bounded");
  });

  await test("bare allowlisted task names resolve; arbitrary commands and unsafe regexes are refused", async () => {
    const root = await workspace();
    const h = harness(root, { tasks: { ...nodeCheck, "npm-check": { command: "npm", args: ["run", "check"], available: false, reason: "x" } } });
    assert.equal((await h.tools.resolveTask("node-check")).task, "node-check");
    assert.equal((await h.tools.execute("run_command", { task_or_cmd: "rm -rf /" })).error, "TASK_NOT_ALLOWED");
    await assert.rejects(() => h.tools.execute("search_code", { query: "(a+)+$", regex: true }), error => error.code === "UNSAFE_SEARCH_REGEX");
    await assert.rejects(() => h.tools.execute("search_code", { query: "(x)\\1", regex: true }), error => error.code === "UNSAFE_SEARCH_REGEX");
    assert.ok((await h.tools.execute("search_code", { query: "add\\(\\d", regex: true })).matches.length >= 1);
  });

  await test("compactJson always returns valid JSON within budget and keeps structure", async () => {
    const value = { results: Array.from({ length: 40 }, (_, index) => ({ id: index, name: "read_file", result: { content: "line\n".repeat(4000), path: `f${index}.js` } })), note: "keep" };
    for (const limit of [500, 2000, 8000]) {
      const text = compactJson(value, limit);
      assert.ok(text.length <= limit, `fits ${limit}`);
      const parsed = JSON.parse(text);
      assert.ok(parsed && typeof parsed === "object");
    }
    assert.equal(JSON.parse(compactJson({ a: 1 }, 100)).a, 1, "small values are unchanged");
  });

  await test("truncated model output is never executed and is reported after bounded retries", async () => {
    const root = await workspace();
    const truncated = { __completion: { content: '{"thought":"x","tool_calls":[{"name":"write_file","arguments":{"path":"big.js","content":"export const a = 1;"}}]}', finish_reason: "length", truncated: true, model: "fixture" } };
    const { result } = await run(root, [truncated, truncated, truncated]);
    assert.equal(result.status, "interrupted");
    assert.equal(result.blocker_code, "MODEL_OUTPUT_TRUNCATED");
    assert.equal(await read(root, "big.js"), null);
    assert.equal(result.counts.staged, 0, "a write from a cut-off reply is not staged");
    const gateway = createFeltusCodeAIGateway({ model: "m", generate: async () => ({ done: true, done_reason: "length", response: "{\"a\":", eval_count: 9, prompt_eval_count: 3 }) });
    const completion = await gateway.complete({ messages: [{ role: "user", content: "x" }] });
    assert.equal(completion.truncated, true);
    assert.equal(completion.finish_reason, "length");
    assert.deepEqual(completion.usage, { input_tokens: 3, output_tokens: 9 });
    const openai = createFeltusCodeAIGateway({ model: "m", generate: async () => ({ done: true, response: "x", raw: { choices: [{ finish_reason: "length" }] } }) });
    assert.equal((await openai.complete({ messages: [{ role: "user", content: "x" }] })).truncated, true, "OpenAI-compatible finish_reason is honoured");
  });

  await test("interrupted provider streams are surfaced, not reported as empty completions", async () => {
    const gateway = createFeltusCodeAIGateway({ model: "m", generate: async () => ({}), async *generateStream() { yield { response: "partial" }; } });
    const deltas = [];
    await assert.rejects(async () => { for await (const event of gateway.completeStream({ messages: [{ role: "user", content: "x" }] })) deltas.push(event.delta); }, error => error.code === "PROVIDER_STREAM_INTERRUPTED");
    assert.deepEqual(deltas, ["partial"]);
    const timeoutGateway = { complete: async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); } };
    const { result, checkpoints } = await run(await workspace(), [], { gateway: timeoutGateway });
    assert.equal(result.status, "interrupted");
    assert.equal(result.blocker_code, "PROVIDER_TIMEOUT");
    assert.equal(result.resumable, true);
    assert.equal(checkpoints.at(-1).status, "interrupted");
    const capabilities = await createFeltusCodeAIGateway({ model: "m", provider: "ollama", generate: async () => ({}), request: async () => ({ model_info: { "qwen2.context_length": 4096 } }) }, { env: { FELTUS_AI_CONTEXT_TOKENS: "8192" } }).capabilities({ model: "m" });
    assert.equal(capabilities.contextTokens, 4096, "model context length caps the configured num_ctx");
  });

  await test("final-turn structural verification blocks auto-apply of invalid changes", async () => {
    const root = await workspace({ files: { "index.html": "<!doctype html><html><body><main><h1>Home</h1></main></body></html>\n" } });
    const { result, h } = await run(root, [
      call("write_file", { path: "index.html", content: '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main><h1>Home</h1><p>Welcome.</p></main></body></html>\n' }),
      finish("Linked the stylesheet.")
    ], { mode: "auto_edit", canRunCommands: false, budget: { maxTurns: 2 } });
    assert.equal(result.status, "blocked");
    assert.equal(result.blocker_code, "STRUCTURAL_VALIDATION_FAILED");
    assert.match(result.blocker, /missing local asset: styles\.css/);
    assert.equal(h.spy.applies, 0);
    assert.doesNotMatch(await read(root, "index.html"), /styles\.css/);
    assert.equal(result.pending_approval.structurally_valid, false, "staged work is kept for review but flagged invalid");
  });

  await test("validation is task-scoped and revision-bound; unrelated passes do not satisfy required validation", async () => {
    const root = await workspace();
    const { result, h } = await run(root, [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a * b;" }),
      call("run_command", { task_or_cmd: "node-lint" }),
      finish("Changed add().")
    ], { budget: { maxTurns: 3 } });
    assert.deepEqual(h.spy.runs, ["node-lint", "node-check"], "the required task runs even though another task passed");
    assert.equal(result.status, "blocked");
    assert.equal(result.blocker_code, "VALIDATION_FAILED");
    assert.equal(result.applied, null);
    const lint = result.validations.find(entry => entry.task === "node-lint");
    const check = result.validations.find(entry => entry.task === "node-check");
    assert.equal(lint.status, "passed");
    assert.equal(check.status, "failed");
    assert.equal(lint.revision, check.revision, "validation records carry the exact staged revision");
    const second = await run(await workspace(), [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      call("run_command", { task_or_cmd: "node-check" }),
      call("write_file", { path: "extra.js", content: "export const extra = true;\n" }),
      finish("Fixed add and added extra.")
    ]);
    assert.equal(second.h.spy.runs.length, 2, "an edit after a pass requires validation of the new revision");
    assert.equal(second.result.status, "completed");
    assert.notEqual(second.result.validations[0].revision, second.result.validations[1].revision);
  });

  await test("skipped, unavailable, or interrupted validation is never treated as passed", async () => {
    for (const [status, code] of [["unavailable", "VALIDATION_UNAVAILABLE"], ["interrupted", "VALIDATION_UNAVAILABLE"]]) {
      const root = await workspace();
      const { result, h } = await run(root, [
        call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
        finish("Fixed add().")
      ], { harnessOptions: { runOverride: ({ task }) => (status === "unavailable" ? Promise.reject(Object.assign(new Error("Sandbox unavailable"), { code: "TASK_SANDBOX_UNAVAILABLE" })) : Promise.reject(Object.assign(new Error("stopped"), { code: "REQUEST_CANCELLED" }))) } });
      assert.equal(result.status, "blocked", status);
      assert.equal(result.blocker_code, code, status);
      assert.equal(result.validation_status, status);
      assert.equal(h.spy.applies, 0);
      assert.match(await read(root, "app.js"), /a - b/);
    }
  });

  await test("environment failures are distinguished from implementation defects and not 'repaired'", async () => {
    const root = await workspace({ files: { "check.mjs": 'import x from "left-pad";\nconsole.log(x);\n' } });
    const { result } = await run(root, [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      finish("Fixed add().")
    ]);
    assert.equal(result.blocker_code, "ENVIRONMENT_BLOCKER");
    assert.equal(result.validations.at(-1).failure_kind, "environment");
    assert.equal(result.turns, 2, "no repair turns are spent on a missing dependency");
  });

  await test("automatic repair is capped at two attempts per validation cycle", async () => {
    const root = await workspace();
    const { result, h } = await run(root, [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a * b;" }),
      call("run_command", { task_or_cmd: "node-check" }),
      call("edit_file", { path: "app.js", old_text: "return a * b;", new_text: "return a / b;" }),
      call("run_command", { task_or_cmd: "node-check" }),
      call("edit_file", { path: "app.js", old_text: "return a / b;", new_text: "return a % b;" }),
      call("run_command", { task_or_cmd: "node-check" }),
      call("read_file", { path: "app.js" })
    ]);
    assert.equal(result.status, "blocked");
    assert.equal(result.blocker_code, "VALIDATION_FAILED");
    assert.equal(h.spy.runs.length, 3, "initial attempt plus two repairs");
  });

  await test("verified no-op and analysis requests complete; false zero-change completion is blocked", async () => {
    const root = await workspace({ add: "a + b" });
    const verified = await run(root, [call("read_file", { path: "app.js" }), finish("add() already returns the sum.", { no_changes_needed: true })], { prompt: "Fix the add function" });
    assert.equal(verified.result.status, "completed");
    assert.equal(verified.result.no_changes, true);
    const analysis = await run(root, [finish("It adds two numbers.")], { prompt: "What does app.js do?" });
    assert.equal(analysis.result.status, "completed");
    const unjustified = await run(root, [finish("Done!", { no_changes_needed: true })], { prompt: "Add a subtract function" });
    assert.equal(unjustified.result.blocker_code, "NO_IMPLEMENTATION_EVIDENCE", "no_changes_needed without investigation is rejected");
  });

  await test("no_changes_needed requires reading the files the request names", async () => {
    const root = await workspace({ add: "a + b", files: { "lib/util.js": "export const x = 1;\n" } });
    const gateway = scripted([
      call("search_code", { query: "add" }),
      finish("add() already returns the sum.", { no_changes_needed: true }),
      call("read_file", { path: "app.js" }),
      finish("add() already returns the sum.", { no_changes_needed: true })
    ]);
    const corrected = await run(root, [], { prompt: "Fix the add function in app.js.", gateway });
    assert.equal(corrected.result.status, "completed", "reading the named file lets the no-change conclusion stand");
    assert.equal(corrected.result.no_changes, true);
    const correction = gateway.seen[2].at(-1).content;
    assert.match(correction, /without reading the files this request names\. Read app\.js with read_file/, "the corrective prompt names the unread file");

    const neverRead = await run(root, [
      call("search_code", { query: "add" }),
      finish("Nothing to change.", { no_changes_needed: true })
    ], { prompt: "Update `lib/util.js` and app.js" });
    assert.equal(neverRead.result.status, "blocked");
    assert.equal(neverRead.result.blocker_code, "NO_IMPLEMENTATION_EVIDENCE", "a no-change claim that never reads the named files is blocked");

    const missingTarget = await run(root, [
      call("read_file", { path: "app.js" }),
      finish("add() already returns the sum.", { no_changes_needed: true })
    ], { prompt: "Fix the add function; see notes.md and v1.2" });
    assert.equal(missingTarget.result.status, "completed", "named paths that do not exist are not required reads");

    const planned = await run(root, [
      call("read_file", { path: "app.js" }),
      finish("Nothing to change.", { no_changes_needed: true })
    ], {
      prompt: "Fix the add function",
      approvedPlan: normalizeApprovedStudioPlan({ title: "Fix", steps: [{ title: "Edit util" }], files: [{ path: "lib/util.js", operation: "update" }, { path: "lib/new.js", operation: "create" }] })
    });
    assert.equal(planned.result.blocker_code, "NO_IMPLEMENTATION_EVIDENCE", "files an approved plan updates must be read before a no-change conclusion");
  });

  await test("general no-change claims need a successful read or a search that found something", async () => {
    const root = await workspace({ add: "a + b" });
    const prompt = "Fix the add function";
    const emptySearch = await run(root, [call("search_code", { query: "zz_no_such_symbol_zz" }), finish("Nothing to change.", { no_changes_needed: true })], { prompt });
    assert.equal(emptySearch.result.blocker_code, "NO_IMPLEMENTATION_EVIDENCE", "a search with no matches is not evidence");
    const listingOnly = await run(root, [call("list_files", { dir: "." }), finish("Nothing to change.", { no_changes_needed: true })], { prompt });
    assert.equal(listingOnly.result.blocker_code, "NO_IMPLEMENTATION_EVIDENCE", "a directory listing is not evidence");
    const failedRead = await run(root, [call("read_file", { path: "missing.js" }), finish("Nothing to change.", { no_changes_needed: true })], { prompt });
    assert.equal(failedRead.result.blocker_code, "NO_IMPLEMENTATION_EVIDENCE", "a failed read is not evidence");
    const foundSearch = await run(root, [call("search_code", { query: "a + b" }), finish("add() already returns the sum.", { no_changes_needed: true })], { prompt });
    assert.equal(foundSearch.result.status, "completed", "a search that found the code is evidence");
    assert.equal(foundSearch.result.no_changes, true);
  });

  await test("an edit_file mismatch returns the file's numbered lines and the retry succeeds", async () => {
    const root = await workspace();
    let recovery = null;
    const gateway = scripted([
      call("edit_file", { path: "app.js", old_text: "return a-b;", new_text: "return a + b;" }),
      messages => {
        const toolResults = JSON.parse(messages.at(-1).content.split("\n")[1]);
        recovery = toolResults[0].result.recovery;
        const line = recovery.content.split("\n").find(entry => entry.includes("return"));
        // Copy the line the way a small model does: with its "N| " prefix.
        return call("edit_file", { path: "app.js", old_text: line, new_text: "  return a + b;" }, "retry");
      },
      finish("Fixed add().")
    ]);
    const { result } = await run(root, [], { gateway });
    assert.equal(recovery.path, "app.js");
    assert.equal(recovery.start_line, 1);
    assert.equal(recovery.total_lines, 4);
    assert.match(recovery.content, /^1\| export function add\(a, b\) \{\n2\|   return a - b;\n/, "recovery shows the current file with line numbers");
    assert.match(recovery.instruction, /retry edit_file/);
    assert.equal(result.status, "completed");
    assert.match(await fs.readFile(path.join(root, "app.js"), "utf8"), /return a \+ b;/, "the retried edit was applied");
  });

  await test("edit recovery on a large file shows a window around the intended lines", async () => {
    const { editRecoveryView } = await import("../src/feltus-code/server/agent.mjs");
    const content = Array.from({ length: 1000 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n");
    const view = editRecoveryView(content, "const line700 = 7000;\nconst line701 = 701;");
    assert.equal(view.total_lines, 1000);
    assert.ok(view.start_line <= 701 && view.end_line >= 701 && view.end_line - view.start_line <= 120, `window ${view.start_line}-${view.end_line}`);
    assert.match(view.content, /^701\| const line701 = 701;$/m);
  });

  await test("write_file replaces only small files and never silently drops existing code", async () => {
    const lines = Array.from({ length: 300 }, (_, index) => `export const v${index} = ${index};`).join("\n");
    const root = await workspace({ files: { "big.js": `${lines}\n`, "math.js": "export function add(a, b) {\n  return a + b;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n" } });
    const { tools } = harness(root);
    await assert.rejects(tools.execute("write_file", { path: "big.js", content: "export const v0 = 1;\n" }), { code: "WRITE_FILE_TOO_LARGE" });
    await assert.rejects(
      tools.execute("write_file", { path: "math.js", content: "export function add(a, b) {\n  return a + b + 0;\n}\n" }),
      error => error.code === "WRITE_FILE_DROPS_CODE" && /\bsub\b/.test(error.message),
      "dropping an existing function is refused"
    );
    await assert.rejects(
      tools.execute("write_file", { path: "math.js", content: "export function add(a, b) {\n  return a + b + 0;\n}\n\nexport function sub(a, b) {\n  return a - b;\n}\n// ... rest of the file unchanged\n" }),
      { code: "WRITE_FILE_DROPS_CODE" },
      "a placeholder comment standing in for code is refused"
    );
    const acknowledged = await tools.execute("write_file", { path: "math.js", content: "export function add(a, b) {\n  return a + b;\n}\n", removed_symbols: ["sub"] });
    assert.equal(acknowledged.type, "update", "an acknowledged removal is staged");
    const rewritten = await tools.execute("write_file", { path: "app.js", content: "export function add(a, b) {\n  return a + b;\n}\n" });
    assert.equal(rewritten.type, "update", "a small complete rewrite is staged");
    const created = await tools.execute("write_file", { path: "lib/new.js", content: "export const created = true;\n" });
    assert.equal(created.type, "create", "new files are unaffected");
  });

  const dependencyManifest = (scripts = { check: "node check.mjs" }) =>
    JSON.stringify({ name: "needs-deps", private: true, type: "module", scripts, dependencies: { react: "^18.3.1" }, devDependencies: { vite: "^5.4.0" } });
  const npmCheck = { "npm-check": { command: "npm", args: ["run", "check"] } };

  await test("missing dependencies are detected deterministically and block npm validation cleanly", async () => {
    const { inspectDependencies } = await import("../src/feltus-code/server/task-runner.mjs");
    const root = await workspace({ files: { "package.json": dependencyManifest() } });
    const missing = inspectDependencies(root);
    assert.deepEqual({ declared: missing.declared, required: missing.required, installed: missing.installed, missing: missing.missing, manager: missing.manager, lockfile: missing.lockfile },
      { declared: 2, required: true, installed: false, missing: true, manager: "npm", lockfile: null });
    assert.equal(inspectDependencies(await workspace()).required, false, "a package.json without dependencies needs no install");

    const runner = createTaskRunner({ repoRoot: root, tasks: npmCheck, validationTempRoot });
    assert.deepEqual(runner.list(), ["npm-check"], "the task stays listed; it is the environment that is not ready");
    for (const attempt of [() => runner.runIsolated("npm-check"), () => runner.run("npm-check")]) {
      await assert.rejects(attempt(), error => error.code === "DEPENDENCIES_NOT_INSTALLED" && error.dependencies?.declared === 2 && /node_modules is missing/.test(error.message));
    }

    const h = harness(root, { tasks: npmCheck, defaultTask: "npm-check" });
    const agentResult = await h.tools.execute("run_command", { task_or_cmd: "npm-check" });
    assert.equal(agentResult.status, "dependencies_not_installed");
    assert.equal(agentResult.error_code, "DEPENDENCIES_NOT_INSTALLED");
    assert.equal(agentResult.skipped, true);
    assert.equal(h.spy.runs.length, 1, "the check runs before any snapshot or process is started");

    await fs.mkdir(path.join(root, "node_modules"));
    assert.equal(inspectDependencies(root).missing, false, "an installed node_modules clears the state");
  });

  await test("full-auto with missing dependencies waits for review instead of failing or applying unvalidated", async () => {
    const root = await workspace({ files: { "package.json": dependencyManifest() } });
    const { result, h } = await run(root, [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      finish("Fixed add().")
    ], { harnessOptions: { tasks: npmCheck, defaultTask: "npm-check" } });
    assert.equal(result.status, "awaiting_approval");
    assert.equal(result.blocker_code, "DEPENDENCIES_NOT_INSTALLED");
    assert.equal(result.validation_status, "dependencies_not_installed");
    assert.equal(h.spy.applies, 0, "nothing is applied without validation");
    assert.match(await read(root, "app.js"), /return a - b;/, "the workspace is unchanged");
    assert.ok(result.pending_approval?.change_set?.operations?.length, "the staged change is kept for review");

    const handlers = createFeltusCodeHandlers({ repoRoot: root, approvedTasks: npmCheck, validationTempRoot });
    const validation = await handlers.validateChangeSet({ task: "npm-check", changeSet: result.pending_approval.change_set });
    assert.equal(validation.result.status, "dependencies_not_installed", "manual validation reports the same clean status");
    assert.equal(validation.result.code, null, "it is never reported as a pass");
  });

  await test("Preview reports dependencies_not_installed without launching, then starts once installed", async () => {
    const { createPreviewManager } = await import("../src/feltus-code/server/preview-manager.mjs");
    const root = await workspace({ files: { "package.json": dependencyManifest({ dev: "vite" }) } });
    const launches = [];
    const manager = createPreviewManager({
      repoRoot: root,
      allocate: async () => 4175,
      fetchImpl: async () => ({ status: 200 }),
      launchIsolatedPreview: async options => {
        launches.push(options);
        const child = new EventEmitter();
        child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
        return { child, port: options.port, isolated: true };
      }
    });
    const blocked = await manager.start();
    assert.equal(blocked.status, "dependencies_not_installed");
    assert.equal(blocked.code, "DEPENDENCIES_NOT_INSTALLED");
    assert.equal(blocked.dependencies.declared, 2);
    assert.match(blocked.reason, /Install this project's dependencies/);
    assert.equal(launches.length, 0, "no container is launched");
    assert.equal(manager.status().status, "dependencies_not_installed", "the status endpoint reports the same state");

    await fs.mkdir(path.join(root, "node_modules"));
    const running = await manager.start();
    assert.equal(running.status, "running");
    assert.equal(launches.length, 1);
    await manager.stop();
  });

  await test("the Docker preview runner refuses a dependency-less runtime before creating any Docker resource", async () => {
    const { createDockerPreviewLauncher } = await import("../src/feltus-code/server/docker-preview-runner.mjs");
    const workspaceRootDir = path.join(tempRoot, "dependency-preview-workspaces");
    const appId = "11111111-2222-4333-8444-999999999999";
    const repoRoot = path.join(workspaceRootDir, appId);
    await fs.mkdir(repoRoot, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "package.json"), dependencyManifest({ dev: "vite" }));
    const dockerCalls = [];
    const fakeDocker = (command, args) => {
      dockerCalls.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    const launcher = createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, appId, spawnImpl: fakeDocker });
    await assert.rejects(
      launcher({ repoRoot, command: "npm", args: ["run", "dev", "--ignore-scripts", "--", "--host", "0.0.0.0", "--port", "4176", "--strictPort"], script: "dev", port: 4176 }),
      error => error.code === "DEPENDENCIES_NOT_INSTALLED" && error.status === 409
    );
    assert.equal(dockerCalls.length, 0, "no image, network, or container is touched");
  });

  await test("Preview mounts a large node_modules read-only instead of copying it past the snapshot limit", async () => {
    const { createDockerPreviewLauncher } = await import("../src/feltus-code/server/docker-preview-runner.mjs");
    const workspaceRootDir = path.join(tempRoot, "mounted-modules-workspaces");
    const scratch = path.join(workspaceRootDir, ".preview-sandboxes");
    const appId = "11111111-2222-4333-8444-aaaaaaaaaaaa";
    const repoRoot = path.join(workspaceRootDir, appId);
    const packageDir = path.join(repoRoot, "node_modules", "big-package");
    await fs.mkdir(packageDir, { recursive: true });
    await fs.writeFile(path.join(repoRoot, "package.json"), dependencyManifest({ dev: "vite" }));
    await fs.writeFile(path.join(repoRoot, "index.html"), "<h1>Mounted modules</h1>\n");
    // More files than the 15,000-file snapshot limit, all inside node_modules.
    for (let start = 0; start < 15100; start += 500) {
      await Promise.all(Array.from({ length: 500 }, (_, offset) => fs.writeFile(path.join(packageDir, `f${start + offset}.js`), "")));
    }
    const runs = [];
    let waitMonitor = null;
    const fakeDocker = (command, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
      if (args[0] === "run") { runs.push([...args]); queueMicrotask(() => child.emit("close", 0)); }
      else if (args[0] === "logs") {}
      else if (args[0] === "wait") waitMonitor = child;
      else if (args[0] === "stop") queueMicrotask(() => { child.emit("close", 0); waitMonitor?.stdout.write("0\n"); waitMonitor?.emit("close", 0); });
      else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    const launcher = createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, scratchRoot: scratch, appId, spawnImpl: fakeDocker });
    const launch = await launcher({ repoRoot, command: "npm", args: ["run", "dev", "--ignore-scripts", "--", "--host", "0.0.0.0", "--port", "4177", "--strictPort"], script: "dev", port: 4177 });
    assert.equal(launch.isolated, true, "a project whose node_modules exceeds the copy limit still launches (no PREVIEW_WORKSPACE_TOO_LARGE)");
    const appRun = runs.find(args => args.includes("com.feltus.preview.role=app"));
    const mounts = appRun.flatMap((arg, index) => appRun[index - 1] === "--mount" ? [arg] : []);
    assert.match(mounts[0], /source=.*preview-[a-f0-9]+,target=\/workspace$/, "the scratch snapshot is still the workspace mount");
    const realModules = await fs.realpath(path.join(repoRoot, "node_modules"));
    assert.ok(mounts.includes(`type=bind,source=${realModules},target=/workspace/node_modules,readonly`), "node_modules is bind-mounted read-only");
    assert.ok(mounts.includes("type=tmpfs,destination=/workspace/node_modules/.vite,tmpfs-size=268435456"), "Vite's cache gets a private tmpfs");
    assert.equal(mounts.length, 3, "nothing else from the project is mounted");
    const snapshot = mounts[0].match(/source=(.*),target=\/workspace$/)[1];
    assert.deepEqual(await fs.readdir(path.join(snapshot, "node_modules")), [], "packages are not copied into the snapshot");
    assert.equal(await fs.readFile(path.join(snapshot, "index.html"), "utf8"), "<h1>Mounted modules</h1>\n");
    launch.child.kill("SIGTERM");

    const staticRoot = path.join(workspaceRootDir, "11111111-2222-4333-8444-bbbbbbbbbbbb");
    await fs.mkdir(path.join(staticRoot, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(staticRoot, "index.html"), "<h1>Static</h1>\n");
    runs.length = 0;
    const staticLaunch = await createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, scratchRoot: scratch, appId: "11111111-2222-4333-8444-bbbbbbbbbbbb", spawnImpl: fakeDocker })({ repoRoot: staticRoot, command: "feltus-static", args: [], script: "static", staticRoot: ".", port: 4178 });
    const staticRun = runs.find(args => args.includes("com.feltus.preview.role=app"));
    assert.ok(!staticRun.some(arg => String(arg).includes("/workspace/node_modules")), "static previews mount no packages");
    staticLaunch.child.kill("SIGTERM");
  });

  await test("Vite and Next.js preview scripts may carry safe CLI flags but never shell syntax", async () => {
    const { matchFrameworkPreviewScript } = await import("../src/feltus-code/server/preview-scripts.mjs");
    const accepted = [
      ["dev", "next dev --turbopack", "next dev"],
      ["dev", "next dev --turbopack -p 3001", "next dev"],
      ["dev", "next dev --port=3001 --hostname localhost", "next dev"],
      ["start", "next start -p 8080", "next start"],
      ["dev", "vite --port 3000 --open", "vite"],
      ["dev", "vite   --mode   staging", "vite"],
      ["dev", "vite --config vite.config.ts --strictPort", "vite"],
      ["preview", "vite preview --port 4173 --host", "vite preview"]
    ];
    for (const [script, value, base] of accepted) {
      assert.equal(matchFrameworkPreviewScript(script, value)?.base, base, `${script}: ${value} is accepted`);
    }
    const rejected = [
      ["dev", "next dev && curl evil.example"],
      ["dev", "next dev --turbopack; rm -rf ."],
      ["dev", "next dev | tee log"],
      ["dev", "vite --port $PORT"],
      ["dev", "vite --port `id`"],
      ["dev", "vite --port $(id)"],
      ["dev", "vite > out.txt"],
      ["dev", "vite --config ../outside.config.ts"],
      ["dev", "vite --config /etc/passwd"],
      ["dev", "vite --mode \"prod\""],
      ["dev", "vite build"],
      ["dev", "vite ../other-root"],
      ["dev", "vite -- --port 1"],
      ["dev", "next build"],
      ["start", "next dev --turbopack"],
      ["preview", "vite --port 3000"],
      ["dev", "vite --port 3000 --port 3001 --a --b --c --d --e --f --g --h --i --j --k --l --m --n"],
      ["dev", "vitest --watch"],
      ["dev", "nextdev"]
    ];
    for (const [script, value] of rejected) {
      assert.equal(matchFrameworkPreviewScript(script, value), null, `${script}: ${value} is rejected`);
    }
  });

  await test("Preview launches Next.js and Vite scripts with safe flags and keeps FELTUS's host/port last", async () => {
    const { createPreviewManager } = await import("../src/feltus-code/server/preview-manager.mjs");
    const startWith = async (scripts, extraFiles = {}) => {
      const root = await workspace({ files: { "package.json": dependencyManifest(scripts), ...extraFiles } });
      await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
      const launches = [];
      const manager = createPreviewManager({
        repoRoot: root,
        allocate: async () => 4180,
        fetchImpl: async () => ({ status: 200 }),
        launchIsolatedPreview: async options => {
          launches.push(options);
          const child = new EventEmitter();
          child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
          return { child, port: options.port, isolated: true };
        }
      });
      const result = await manager.start().catch(error => error);
      if (launches.length) await manager.stop();
      return { result, launches, root };
    };

    const next = await startWith({ dev: "next dev --turbopack -p 3001" });
    assert.equal(next.result.status, "running");
    assert.deepEqual(next.launches[0].args, ["run", "dev", "--ignore-scripts", "--", "--hostname", "0.0.0.0", "--port", "4180"]);

    const nextStart = await startWith({ start: "next start --port=8080" });
    assert.deepEqual(nextStart.launches[0].args, ["run", "start", "--ignore-scripts", "--", "--hostname", "0.0.0.0", "--port", "4180"]);

    const vite = await startWith({ dev: "vite --port 3000 --mode staging" });
    assert.deepEqual(vite.launches[0].args, ["run", "dev", "--ignore-scripts", "--", "--host", "0.0.0.0", "--port", "4180", "--strictPort"]);

    const unsafe = await startWith({ dev: "next dev --turbopack && curl evil.example" });
    assert.equal(unsafe.launches.length, 0, "a script with shell operators is never launched");
    assert.equal(unsafe.result.code, "PREVIEW_COMMAND_UNSUPPORTED");

    const publicStatic = await startWith({ dev: "vite build && serve" }, { "public/index.html": "<h1>Public</h1>\n" });
    assert.equal(publicStatic.launches.length, 1, "an unsupported script falls back to public/index.html");
    assert.equal(publicStatic.launches[0].command, "feltus-static");
    assert.equal(publicStatic.launches[0].staticRoot, "public");
  });

  await test("the Docker preview runner accepts safe-flag framework scripts, public/ static roots, and rechecks the snapshot", async () => {
    const { createDockerPreviewLauncher } = await import("../src/feltus-code/server/docker-preview-runner.mjs");
    const workspaceRootDir = path.join(tempRoot, "safe-flag-preview-workspaces");
    const scratch = path.join(workspaceRootDir, ".preview-sandboxes");
    const runs = [];
    let waitMonitor = null;
    const fakeDocker = (command, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
      if (args[0] === "run") { runs.push([...args]); queueMicrotask(() => child.emit("close", 0)); }
      else if (args[0] === "logs") {}
      else if (args[0] === "wait") waitMonitor = child;
      else if (args[0] === "stop") queueMicrotask(() => { child.emit("close", 0); waitMonitor?.stdout.write("0\n"); waitMonitor?.emit("close", 0); });
      else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    const project = async (appId, files) => {
      const repoRoot = path.join(workspaceRootDir, appId);
      await fs.mkdir(path.join(repoRoot, "node_modules"), { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(repoRoot, name)), { recursive: true });
        await fs.writeFile(path.join(repoRoot, name), content);
      }
      return { repoRoot, launcher: createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, scratchRoot: scratch, appId, spawnImpl: fakeDocker }) };
    };
    const nextArgs = ["run", "dev", "--ignore-scripts", "--", "--hostname", "0.0.0.0", "--port", "4181"];

    const next = await project("11111111-2222-4333-8444-cccccccccccc", { "package.json": dependencyManifest({ dev: "next dev --turbopack -p 3001" }) });
    const nextLaunch = await next.launcher({ repoRoot: next.repoRoot, command: "npm", args: nextArgs, script: "dev", port: 4181 });
    assert.equal(nextLaunch.isolated, true, "next dev with safe flags launches in the sandbox");
    const appRun = runs.find(args => args.includes("com.feltus.preview.role=app"));
    assert.deepEqual(appRun.slice(-nextArgs.length), nextArgs, "the container runs exactly the approved npm arguments");
    assert.ok(appRun.includes("NPM_CONFIG_USERCONFIG=/tmp/.feltus-user-npmrc"), "the preview container uses a private user npmrc");
    assert.ok(appRun.includes("NPM_CONFIG_GLOBALCONFIG=/tmp/.feltus-global-npmrc"), "the preview container uses a distinct global npmrc");
    nextLaunch.child.kill("SIGTERM");

    const tampered = await project("11111111-2222-4333-8444-dddddddddddd", { "package.json": dependencyManifest({ dev: "next dev --turbopack; curl evil.example" }) });
    await assert.rejects(
      tampered.launcher({ repoRoot: tampered.repoRoot, command: "npm", args: nextArgs, script: "dev", port: 4181 }),
      error => error.code === "PREVIEW_COMMAND_UNSUPPORTED",
      "a snapshot script with shell syntax is refused even when the launcher arguments look valid"
    );
    const mismatched = await project("11111111-2222-4333-8444-eeeeeeeeeeee", { "package.json": dependencyManifest({ dev: "vite --port 3000" }) });
    await assert.rejects(
      mismatched.launcher({ repoRoot: mismatched.repoRoot, command: "npm", args: nextArgs, script: "dev", port: 4181 }),
      error => error.code === "PREVIEW_COMMAND_UNSUPPORTED",
      "Next.js arguments cannot launch a Vite script"
    );
    await assert.rejects(
      next.launcher({ repoRoot: next.repoRoot, command: "npm", args: [...nextArgs, "--turbopack"], script: "dev", port: 4181 }),
      error => error.code === "PREVIEW_COMMAND_UNSUPPORTED",
      "the launcher never accepts extra arguments beyond what FELTUS appends"
    );

    runs.length = 0;
    const publicSite = await project("11111111-2222-4333-8444-ffffffffffff", { "public/index.html": "<h1>Public</h1>\n" });
    const staticLaunch = await publicSite.launcher({ repoRoot: publicSite.repoRoot, command: "feltus-static", args: [], script: "static", staticRoot: "public", port: 4182 });
    assert.equal(staticLaunch.isolated, true, "a public/index.html site launches as a static preview");
    const staticRun = runs.find(args => args.includes("com.feltus.preview.role=app"));
    assert.ok(staticRun.includes("FELTUS_STATIC_ROOT=public"), "the static server is rooted at public/");
    staticLaunch.child.kill("SIGTERM");
    await assert.rejects(
      publicSite.launcher({ repoRoot: publicSite.repoRoot, command: "feltus-static", args: [], script: "static", staticRoot: "../public", port: 4182 }),
      error => error.code === "PREVIEW_COMMAND_UNSAFE"
    );
  });

  await test("dependency installation needs explicit approval and always runs npm with --ignore-scripts in the sandbox", async () => {
    const root = await workspace({ files: { "package.json": dependencyManifest() } });
    const installs = [];
    const fakeSandbox = {
      async install({ cwd, args }) {
        installs.push({ cwd, args });
        await fs.mkdir(path.join(cwd, "node_modules"), { recursive: true });
        return { code: 0, stdout: "added 2 packages", stderr: "", sandbox: "fake-docker" };
      }
    };
    const handlers = createFeltusCodeHandlers({ repoRoot: root, validationTempRoot, dependencySandbox: fakeSandbox });
    await assert.rejects(handlers.installDependencies({}), { code: "DEPENDENCY_INSTALL_CONFIRMATION_REQUIRED" });
    await assert.rejects(handlers.installDependencies({ confirm: "yes" }), { code: "DEPENDENCY_INSTALL_CONFIRMATION_REQUIRED" }, "only a literal true confirms");
    assert.equal(installs.length, 0, "nothing runs without approval");

    const installed = await handlers.installDependencies({ confirm: true });
    assert.equal(installed.result.status, "installed");
    assert.equal(installed.result.dependencies.installed, true);
    assert.equal(installs[0].cwd, root);
    assert.deepEqual(installs[0].args, ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--registry=https://registry.npmjs.org/"]);
    assert.equal(await read(root, "package-lock.json"), null, "no lockfile is added to the project");

    await fs.rm(path.join(root, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(root, "package-lock.json"), "{}\n");
    await handlers.installDependencies({ confirm: true });
    assert.equal(installs[1].args[0], "ci", "an npm lockfile installs exactly with npm ci");
    assert.ok(installs[1].args.includes("--ignore-scripts"));

    const yarnRoot = await workspace({ files: { "package.json": dependencyManifest(), "yarn.lock": "# yarn\n" } });
    await assert.rejects(createFeltusCodeHandlers({ repoRoot: yarnRoot, validationTempRoot, dependencySandbox: fakeSandbox }).installDependencies({ confirm: true }), { code: "DEPENDENCY_MANAGER_UNSUPPORTED" });
    await assert.rejects(createFeltusCodeHandlers({ repoRoot: root, validationTempRoot }).installDependencies({ confirm: true }), { code: "TASK_SANDBOX_UNAVAILABLE" }, "there is no unsandboxed fallback");
  });

  await test("the Docker install container is hardened and refuses to run package scripts", async () => {
    const calls = [];
    const fakeSpawn = (command, args) => {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => { child.stdout.end("added 2 packages\n"); child.emit("close", 0); });
      return child;
    };
    const sandbox = createDockerValidationSandbox({ spawnImpl: fakeSpawn });
    await assert.rejects(sandbox.install({ cwd: "/project", args: ["install"] }), TypeError, "an install without --ignore-scripts is refused");
    const output = await sandbox.install({ cwd: "/project", args: ["ci", "--ignore-scripts"] });
    assert.equal(output.code, 0);
    const runArgs = calls.find(args => args[0] === "run");
    const joined = runArgs.join(" ");
    for (const flag of ["--cap-drop ALL", "--user 1000:1000", "--security-opt no-new-privileges:true", "--network bridge", "type=bind,source=/project,target=/workspace"]) {
      assert.ok(joined.includes(flag), `install container uses ${flag}`);
    }
    // npm aborts with "double-loading config" when the user and global config are the same file,
    // so each must be its own empty path on the container's private /tmp.
    const npmConfigEnv = (args, key) => {
      const values = args.flatMap((arg, index) => args[index - 1] === "--env" && arg.startsWith(`${key}=`) ? [arg.slice(key.length + 1)] : []);
      assert.equal(values.length, 1, `${key} is set exactly once`);
      return values[0];
    };
    const checkNpmConfig = (args, label) => {
      const userConfig = npmConfigEnv(args, "NPM_CONFIG_USERCONFIG");
      const globalConfig = npmConfigEnv(args, "NPM_CONFIG_GLOBALCONFIG");
      assert.equal(userConfig, "/tmp/.feltus-user-npmrc", `${label} uses a private user npmrc`);
      assert.equal(globalConfig, "/tmp/.feltus-global-npmrc", `${label} uses a private global npmrc`);
      assert.notEqual(userConfig, globalConfig, `${label} never loads one file as both user and global config`);
      assert.ok(!args.some(arg => /NPM_CONFIG_(?:USER|GLOBAL)CONFIG=\/dev\/null/.test(arg)), `${label} no longer points npm config at /dev/null`);
    };
    checkNpmConfig(runArgs, "the install container");
    await sandbox.run({ cwd: "/project", command: "npm", args: ["test"] });
    checkNpmConfig(calls.filter(args => args[0] === "run").at(-1), "the validation container");
    assert.ok(runArgs.includes("--read-only") && runArgs.includes("--rm"));
    assert.deepEqual(runArgs.slice(-3), ["npm", "ci", "--ignore-scripts"], "npm runs with the approved arguments only");
    assert.ok(!runArgs.some(arg => /SERVICE_ROLE|SECRET|TOKEN=/.test(arg)), "no server credentials are forwarded");
  });

  await test("workspace bootstrap aggregates sections, isolates failures, and limits setup to what applies", async () => {
    const { aggregateCodeBootstrap, CODE_BOOTSTRAP_SECTIONS } = await import("../src/feltus-code/server/routes.mjs");
    const order = [];
    const ready = await aggregateCodeBootstrap(async (route, name) => {
      order.push(name);
      if (name === "workspace") return { status: 200, body: { ok: true, initialized: true } };
      if (name === "productionization") return { status: 409, body: { code: "SOURCE_UNAVAILABLE", error: "Source is unavailable." } };
      if (name === "release_readiness") throw Object.assign(new Error("internal detail /srv/secret"), { code: "BOOM" });
      return { status: 200, body: { ok: true, route } };
    });
    assert.equal(order[0], "workspace", "the workspace section decides what else runs");
    assert.deepEqual(Object.keys(ready.sections).sort(), Object.keys(CODE_BOOTSTRAP_SECTIONS).sort());
    assert.equal(ready.initialized, true);
    assert.deepEqual(ready.sections.tree, { ok: true, status: 200, data: { ok: true, route: "/api/code/tree" } });
    assert.deepEqual(ready.sections.productionization, { ok: false, status: 409, error: { code: "SOURCE_UNAVAILABLE", message: "Source is unavailable." } });
    assert.equal(ready.sections.release_readiness.ok, false);
    assert.equal(ready.sections.release_readiness.error.code, "BOOM");
    assert.doesNotMatch(JSON.stringify(ready.sections.release_readiness), /secret/, "internal error text is not exposed");

    const setup = await aggregateCodeBootstrap(async (route, name) => ({ status: 200, body: name === "workspace" ? { ok: true, initialized: false } : { ok: true } }));
    assert.equal(setup.initialized, false);
    assert.deepEqual(Object.keys(setup.sections).sort(), ["capabilities", "workspace"], "an uninitialized workspace loads only the setup sections");
  });

  await test("workspace bootstrap returns the same data as the individual routes (integration with real handlers)", async () => {
    const { aggregateCodeBootstrap } = await import("../src/feltus-code/server/routes.mjs");
    const root = await workspace({ files: { "src/main.js": "export const main = 1;\n" } });
    const handlers = createFeltusCodeHandlers({ repoRoot: root, approvedTasks: nodeCheck, validationTempRoot });
    await handlers.gitInitialize();
    // The same handler calls the server's /api/code/{tree,git/status,tasks} routes make.
    const routes = {
      "/api/code/workspace": async () => ({ ok: true, initialized: true }),
      "/api/code/tree": () => handlers.listTree({ path: "." }),
      "/api/code/git/status": () => handlers.gitStatus(),
      "/api/code/tasks": () => handlers.listTasks()
    };
    let calls = 0;
    const bootstrap = await aggregateCodeBootstrap(async route => {
      calls += 1;
      return routes[route] ? { status: 200, body: await routes[route]() } : { status: 404, body: { code: "ROUTE_NOT_IN_FIXTURE", error: "Not part of this fixture." } };
    });
    assert.equal(calls, 10, "one bootstrap covers all ten startup sections");
    assert.deepEqual(bootstrap.sections.tree.data, await handlers.listTree({ path: "." }));
    assert.deepEqual(bootstrap.sections.git_status.data, await handlers.gitStatus());
    assert.deepEqual(bootstrap.sections.tasks.data, await handlers.listTasks());
    assert.ok(bootstrap.sections.tree.data.items.some(item => item.path === "src"), "the tree section carries real project entries");
    assert.equal(bootstrap.sections.session.ok, false, "sections outside the fixture fail on their own without failing the bootstrap");
  });

  await test("server bootstrap wiring: captured internal dispatch, one rate-limit charge, routes kept, UI falls back", async () => {
    const serverSource = await fs.readFile(path.join(process.cwd(), "src", "server.js"), "utf8");
    const captureSource = serverSource.match(/function createCapturedCodeResponse\(\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(captureSource, "the server defines a captured response for bootstrap sections");
    const createCapturedCodeResponse = new Function(`${captureSource}; return createCapturedCodeResponse;`)();
    const captured = createCapturedCodeResponse();
    captured.writeHead(409, { "Content-Type": "application/json; charset=utf-8" });
    captured.end(JSON.stringify({ code: "X", error: "y" }));
    assert.deepEqual(captured.result(), { status: 409, body: { code: "X", error: "y" } });
    assert.equal(captured.headersSent, true);

    assert.match(serverSource, /async function handleFeltusCodeRequest\(req, res, url, \{ internal = false \} = \{\}\)/);
    assert.match(serverSource, /const limit = internal\s*\? \{ allowed: true \}/, "only internal section dispatches skip the per-request charge");
    assert.match(serverSource, /route === "\/api\/code\/bootstrap" && method === "GET" && !internal[\s\S]*?aggregateCodeBootstrap\([\s\S]*?handleFeltusCodeRequest\(req, captured, sectionUrl, \{ internal: true \}\)/, "sections run through the real route handler, never recursively");
    const bootstrapIndex = serverSource.indexOf('route === "/api/code/bootstrap"');
    assert.ok(serverSource.lastIndexOf("const app = await authorizedCodeProject(appId, permission);", bootstrapIndex) > -1, "the bootstrap itself is authorized before it dispatches");
    for (const route of ["/api/code/workspace", "/api/code/capabilities", "/api/code/tasks", "/api/code/context", "/api/code/tree", "/api/code/git/status", "/api/code/preview/status", "/api/code/productionization", "/api/code/release-readiness"]) {
      assert.ok(serverSource.includes(`"${route}"`), `${route} stays available for manual refreshes`);
    }

    const webSource = await fs.readFile(path.join(process.cwd(), "src", "feltus-code", "web", "feltus-code.js"), "utf8");
    const loaderSource = webSource.match(/async function loadCodeBootstrap\(\) \{[\s\S]*?\n\}/)?.[0];
    const loadCodeBootstrap = api => new Function("api", "projectQuery", `${loaderSource}; return loadCodeBootstrap;`)(api, value => value)();
    assert.deepEqual(await loadCodeBootstrap(async () => ({ ok: true, sections: { tree: { ok: true, data: { items: [] } } } })), { tree: { ok: true, data: { items: [] } } });
    assert.deepEqual(await loadCodeBootstrap(async () => { throw Object.assign(new Error("Route not found."), { status: 404 }); }), {}, "an older server without the route falls back to individual routes");
    const workspaceSource = webSource.match(/async function loadWorkspace\(\) \{[\s\S]*?\n\}/)?.[0] || "";
    assert.match(workspaceSource, /const section = \(name, route\) => prefetched\(name\) \|\| api\(projectQuery\(route\)\)/, "a missing or failed section uses its own route");
    assert.doesNotMatch(workspaceSource, /api\(projectQuery\("\/api\/code\/(?:session|capabilities|tasks|context|tree|git\/status)"\)\)/, "startup no longer fires the individual /api/code calls directly");
  });

  await test("no-change targets come only from explicit, safe, repository-relative paths", async () => {
    const targets = noChangeTargetCandidates({
      prompt: "Fix app/stream/page.tsx. Also check ./src/a.ts, .env, https://example.com/x.js and ../outside.js",
      context: { editor: { context_references: [{ type: "file", path: "lib/ref.js" }, { type: "codebase" }] } },
      approvedPlan: { files: [{ path: "lib/plan.js", operation: "update" }, { path: "lib/created.js", operation: "create" }] }
    });
    assert.deepEqual(targets, ["app/stream/page.tsx", "src/a.ts", "lib/ref.js", "lib/plan.js"]);
  });

  const store = (root, options) => createExecutionStore({ repoRoot: root, ...options });

  await test("recovery after invalid model responses resumes from the checkpoint with staged work intact", async () => {
    const root = await workspace();
    const executionId = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001";
    const executions = store(root);
    await executions.create({ executionId, appId: "app-1", ownerId: "owner", actorId: "user-1", prompt: "Fix the add function", approvalMode: "full_auto" });
    const persist = value => executions.checkpoint(executionId, { status: value.status, stage: value.stage, checkpoint: { state: value.state, snapshot: value.snapshot, revision: value.revision } });
    const first = await run(root, [call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }), "garbage", "more garbage", "still garbage"], { executionId, onCheckpoint: persist });
    assert.equal(first.result.status, "interrupted");
    assert.equal(first.result.blocker_code, "MODEL_PROTOCOL_ERROR");
    const saved = await executions.read(executionId);
    assert.deepEqual(saved.checkpoint.snapshot.staged.map(item => item.path), ["app.js"]);
    const resumedRecord = await executions.acquire(executionId, { actorId: "user-1", appId: "app-1" });
    const resumeGateway = scripted([
      messages => { assert.match(messages.at(-1).content, /Resuming this execution from its checkpoint[\s\S]*app\.js/); return call("run_command", { task_or_cmd: "node-check" }); },
      finish("Fixed add().")
    ]);
    const resumed = await run(root, [], { gateway: resumeGateway, executionId, resumeState: resumedRecord.checkpoint, onCheckpoint: persist });
    assert.equal(resumed.result.status, "completed");
    assert.ok(resumed.result.applied?.undo_token);
    assert.match(await read(root, "app.js"), /a \+ b/, "the edit staged before the failure was applied without being redone");
    assert.equal(resumeGateway.seen[0][1].content.includes("User request:\nFix the add function"), true, "the original request is preserved, not resubmitted as a new prompt");
  });

  await test("cancellation and disconnection checkpoint distinct statuses; restart recovery via expired leases", async () => {
    const root = await workspace();
    const cancelController = new AbortController();
    const cancelled = await run(root, [messages => { cancelController.abort("cancelled"); return call("read_file", { path: "app.js" }); }], { signal: cancelController.signal });
    assert.equal(cancelled.result.status, "cancelled");
    const disconnect = new AbortController();
    const interrupted = await run(root, [messages => { disconnect.abort(); return call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }); }], { signal: disconnect.signal });
    assert.equal(interrupted.result.status, "interrupted");
    assert.equal(interrupted.result.resumable, true);
    let now = Date.parse("2026-01-01T00:00:00Z");
    const executionId = "aaaaaaaa-bbbb-4ccc-8ddd-000000000002";
    const before = createExecutionStore({ repoRoot: root, now: () => now, leaseMs: 60000, instanceId: "process-a" });
    await before.create({ executionId, appId: "app", ownerId: "o", actorId: "u", prompt: "p", approvalMode: "auto_edit" });
    await before.checkpoint(executionId, { status: "running", checkpoint: { state: { turns_total: 2 }, snapshot: { staged: [] }, revision: "empty" } });
    const after = createExecutionStore({ repoRoot: root, now: () => now, leaseMs: 60000, instanceId: "process-b" });
    await assert.rejects(() => after.acquire(executionId, { actorId: "u", appId: "app" }), error => error.code === "EXECUTION_IN_PROGRESS", "a live lease blocks a duplicate resume");
    now += 61000;
    assert.equal(after.effectiveStatus(await after.read(executionId)), "interrupted", "after a restart the lapsed lease reads as interrupted");
    const acquired = await after.acquire(executionId, { actorId: "u", appId: "app" });
    assert.equal(acquired.lease.holder, "process-b");
    assert.equal(acquired.checkpoint.state.turns_total, 2, "checkpoint state survives the restart");
  });

  await test("concurrent external edits are detected before resume and before apply", async () => {
    const root = await workspace();
    const h = harness(root);
    await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" });
    const snapshot = h.tools.snapshot();
    await fs.writeFile(path.join(root, "app.js"), "export function add(a, b) {\n  return b - a; // edited elsewhere\n}\n");
    const resumed = await run(root, [finish("x")], { resumeState: { state: null, snapshot } });
    assert.equal(resumed.result.status, "blocked");
    assert.equal(resumed.result.blocker_code, "WORKSPACE_CONFLICT");
    assert.equal(resumed.result.resumable, false);
    assert.match(await read(root, "app.js"), /edited elsewhere/, "the external change is not overwritten");
    await assert.rejects(() => applyChangeSet({ repoRoot: root, changeSet: h.tools.changeSet("x") }), error => error.code === "EDIT_CONFLICT");
  });

  await test("duplicate Apply is idempotent and duplicate Resume is refused while running", async () => {
    const root = await workspace();
    const h = harness(root, { changeSetId: "aaaaaaaa-bbbb-4ccc-8ddd-000000000003" });
    await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" });
    const changeSet = h.tools.changeSet("Fix add");
    const ids = changeSet.operations.map(operation => operation.id);
    assert.equal(await findAppliedChangeSet({ repoRoot: root, changeSetId: changeSet.id, selectedIds: ids }), null);
    const applied = await applyChangeSet({ repoRoot: root, changeSet, selectedIds: ids });
    const replay = await findAppliedChangeSet({ repoRoot: root, changeSetId: changeSet.id, selectedIds: ids });
    assert.equal(replay.undo_token, applied.undo_token, "a repeated Apply returns the original result");
    assert.equal(replay.idempotent_replay, true);
    await undoChangeSet({ repoRoot: root, token: applied.undo_token, confirm: true });
    assert.equal(await findAppliedChangeSet({ repoRoot: root, changeSetId: changeSet.id, selectedIds: ids }), null, "an undone apply is not replayed");
  });

  await test("interruption during application rolls back and leaves files unchanged", async () => {
    const root = await workspace({ files: { "b.js": "export const b = 1;\n" } });
    const h = harness(root);
    await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" });
    await h.tools.execute("edit_file", { path: "b.js", old_text: "b = 1", new_text: "b = 2" });
    const changeSet = h.tools.changeSet("two files");
    let count = 0;
    await assert.rejects(() => applyChangeSet({ repoRoot: root, changeSet, beforeApplyOperation: () => { count += 1; if (count === 2) throw Object.assign(new Error("interrupted"), { code: "SYNTHETIC_INTERRUPTION" }); } }), error => error.code === "SYNTHETIC_INTERRUPTION" && error.recovery?.status === "rollback_complete");
    assert.match(await read(root, "app.js"), /a - b/);
    assert.match(await read(root, "b.js"), /b = 1/);
  });

  await test("partial approval is validated as the exact approved subset", async () => {
    const root = await workspace({ files: { "index.html": "<!doctype html><html><body><main><h1>Home</h1></main></body></html>\n" } });
    const h = harness(root);
    await h.tools.execute("write_file", { path: "index.html", content: '<!doctype html><html><head><link rel="stylesheet" href="site.css"></head><body><main><h1>Home</h1><p>Hi.</p></main></body></html>\n' });
    await h.tools.execute("write_file", { path: "site.css", content: "main { display: block; }\n" });
    const changeSet = h.tools.changeSet("page and css");
    const htmlOnly = changeSet.operations.filter(operation => operation.path === "index.html").map(operation => operation.id);
    const subset = { ...changeSet, operations: changeSet.operations.filter(operation => htmlOnly.includes(operation.id)) };
    await assert.rejects(() => h.handlers.validateChangeSet({ task: "node-check", changeSet: subset }), error => error.code === "MISSING_LOCAL_ASSET", "approving the page without its stylesheet fails validation");
    const full = (await h.handlers.validateChangeSet({ task: "node-check", changeSet })).result;
    assert.equal(full.code, 1, "the full set is validated with its real task (add() still broken here)");
  });

  await test("executions are isolated by project, actor, and id format", async () => {
    const projectA = await workspace();
    const projectB = await workspace();
    const executionId = "aaaaaaaa-bbbb-4ccc-8ddd-000000000004";
    await store(projectA).create({ executionId, appId: "app-a", ownerId: "tenant-a", actorId: "user-a", prompt: "p", approvalMode: "suggest" });
    assert.ok(await store(projectA).read(executionId));
    assert.equal(await store(projectB).read(executionId), null, "another project's workspace cannot see the execution");
    assert.throws(() => store(projectA).authorize(null, { actorId: "user-a" }), error => error.code === "EXECUTION_NOT_FOUND");
    const record = await store(projectA).read(executionId);
    assert.throws(() => store(projectA).authorize(record, { actorId: "user-b", appId: "app-a" }), error => error.code === "EXECUTION_NOT_FOUND" && error.status === 404, "another user cannot resume it");
    assert.throws(() => store(projectA).authorize(record, { actorId: "user-a", appId: "app-b" }), error => error.code === "EXECUTION_NOT_FOUND", "another app id cannot resume it");
    await assert.rejects(() => store(projectA).read("../../etc/passwd"), error => error.code === "INVALID_EXECUTION_ID");
    const stat = await fs.stat(path.join(projectA, ".feltus-code-backups", "executions", `${executionId}.json`));
    assert.ok(stat.isFile());
    const listing = await createWorkspaceTools({ repoRoot: projectA }).execute("list_files", { dir: ".", depth: 4 });
    assert.ok(!listing.entries.some(entry => entry.path.includes(".feltus-code-backups")), "checkpoints are invisible to agent tools");
    await assert.rejects(() => createWorkspaceTools({ repoRoot: projectA }).execute("read_file", { path: `.feltus-code-backups/executions/${executionId}.json` }), error => error.code === "SENSITIVE_FILE_BLOCKED");
  });

  await test("undo integrity and the project mutation lock serialise Apply and Undo", async () => {
    const root = await workspace();
    const h = harness(root);
    await h.tools.execute("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" });
    const applied = await applyChangeSet({ repoRoot: root, changeSet: h.tools.changeSet("fix") });
    await fs.writeFile(path.join(root, "app.js"), "export function add(a, b) {\n  return a + b + 0;\n}\n");
    await assert.rejects(() => undoChangeSet({ repoRoot: root, token: applied.undo_token, confirm: true }), error => error.code === "UNDO_CONFLICT", "undo never overwrites later edits");
    let release;
    const holding = withProjectMutationLock(root, () => new Promise(resolve => { release = resolve; }), { owner: "apply" });
    await new Promise(resolve => setTimeout(resolve, 30));
    await assert.rejects(() => withProjectMutationLock(root, async () => "undo", { timeoutMs: 150, owner: "undo" }), error => error.code === "PROJECT_MUTATION_LOCKED");
    release();
    await holding;
    assert.equal(await withProjectMutationLock(root, async () => "undo", { timeoutMs: 500 }), "undo");
    await fs.writeFile(path.join(root, ".feltus-code-backups", ".mutation.lock"), JSON.stringify({ token: "stale", expires_at: "2000-01-01T00:00:00Z" }));
    assert.equal(await withProjectMutationLock(root, async () => "recovered", { timeoutMs: 500 }), "recovered", "a stale lock from a crashed process is recovered");
  });

  await test("bounded checkpoint retention keeps resumable work and prunes old terminal executions", async () => {
    const root = await workspace();
    let now = Date.parse("2026-01-01T00:00:00Z");
    const executions = createExecutionStore({ repoRoot: root, now: () => now });
    const ids = Array.from({ length: 6 }, (_, index) => `aaaaaaaa-bbbb-4ccc-8ddd-0000000001${String(index).padStart(2, "0")}`);
    for (const [index, id] of ids.entries()) {
      await executions.create({ executionId: id, appId: "a", ownerId: "o", actorId: "u", prompt: "p", approvalMode: "suggest" });
      await executions.checkpoint(id, { status: index < 4 ? "completed" : "interrupted" }, { lease: false });
      now += 1000;
    }
    now += 30 * 24 * 60 * 60 * 1000;
    const removed = await executions.prune({ maxRecords: 3 });
    assert.equal(removed, 6, "everything past the age limit is pruned");
    const fresh = createExecutionStore({ repoRoot: root });
    for (const id of ids) await fresh.create({ executionId: id, appId: "a", ownerId: "o", actorId: "u", prompt: "p", approvalMode: "suggest" });
    for (const id of ids.slice(0, 4)) await fresh.checkpoint(id, { status: "completed" }, { lease: false });
    await fresh.prune({ maxRecords: 3 });
    const remaining = await fresh.list({ actorId: "u" });
    assert.ok(remaining.length <= 6 && remaining.filter(item => item.status === "completed").length <= 3, "count retention trims terminal records");
    assert.ok(remaining.some(item => item.execution_id === ids[5]), "in-progress executions are kept");
  });

  await test("validation sandbox: Docker isolation flags, and fail-closed when a sandbox is required", async () => {
    const calls = [];
    const fakeSpawn = (command, args) => {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => { child.stdout.end("ok\n"); child.emit("close", 0); });
      return child;
    };
    const sandbox = createDockerValidationSandbox({ spawnImpl: fakeSpawn });
    const output = await sandbox.run({ cwd: "/tmp/snapshot", command: "npm", args: ["run", "check"], timeoutMs: 5000 });
    assert.equal(output.code, 0);
    const runArgs = calls.find(args => args[0] === "run");
    for (const flag of [["--network", "none"], ["--cap-drop", "ALL"], ["--user", "1000:1000"], ["--security-opt", "no-new-privileges:true"], ["--pids-limit", "256"]]) {
      assert.ok(runArgs.join(" ").includes(flag.join(" ")), `docker run uses ${flag.join(" ")}`);
    }
    assert.ok(runArgs.includes("--read-only") && runArgs.includes("--rm"));
    assert.ok(runArgs.includes("type=bind,source=/tmp/snapshot,target=/workspace"), "only the disposable snapshot is mounted");
    assert.ok(!runArgs.some(arg => /SERVICE_ROLE|SECRET|TOKEN=/.test(arg)), "no server credentials are forwarded");
    const root = await workspace({ files: { "package.json": JSON.stringify({ name: "sandboxed", private: true, scripts: { check: "node check.mjs" } }) } });
    const required = createTaskRunner({ repoRoot: root, tasks: { "npm-check": { command: "npm", args: ["run", "check"] } }, validationTempRoot, sandboxRequired: true, isolatedValidationWorkspace: true });
    await assert.rejects(() => required.run("npm-check"), error => error.code === "TASK_SANDBOX_UNAVAILABLE", "required sandbox never falls back to an unsandboxed process");
  });
  await test("lease heartbeats never overwrite a newer checkpoint (serialized writes)", async () => {
    const root = await workspace();
    const executions = createExecutionStore({ repoRoot: root, leaseMs: 60000 });
    const executionId = "aaaaaaaa-bbbb-4ccc-8ddd-000000000099";
    await executions.create({ executionId, appId: "a", ownerId: "o", actorId: "u", prompt: "p", approvalMode: "auto_edit" });
    const writes = [];
    for (let turn = 1; turn <= 20; turn += 1) {
      writes.push(executions.checkpoint(executionId, { status: "running", checkpoint: { state: { turns_total: turn }, snapshot: { staged: [] }, revision: `r${turn}` } }));
      writes.push(executions.renewLease(executionId));
    }
    await Promise.all(writes);
    const record = await executions.read(executionId);
    assert.equal(record.checkpoint.state.turns_total, 20, "the latest checkpoint survives interleaved heartbeats");
    assert.ok(executions.leaseActive(record));
  });

  await test("frontend and server consume the execution contracts honestly", async () => {
    const web = await fs.readFile(new URL("../src/feltus-code/web/feltus-code.js", import.meta.url), "utf8");
    const server = await fs.readFile(new URL("../src/server.js", import.meta.url), "utf8");
    assert.match(web, /executionId && state\.activeExecutionId && executionId !== state\.activeExecutionId\) \{\s*\/\/ Stale event/, "stale events from previous executions are ignored");
    assert.match(web, /completed: "Complete",\s*awaiting_approval: "Awaiting approval",\s*blocked: "Blocked",\s*interrupted: "Interrupted",\s*cancelled: "Cancelled",\s*failed: "Failed"/);
    assert.doesNotMatch(web.match(/if \(type === "turn\.completed"\) \{[\s\S]*?\n {2}\}/)?.[0] || "", /textContent = "Complete"/, "turn.completed never hardcodes Complete");
    assert.match(web, /"\/api\/code\/ai\/resume"/);
    assert.match(web, /\/api\/code\/ai\/cancel/);
    assert.match(web, /\/api\/code\/ai\/executions/);
    const runSource = web.match(/async function runStudioAgent\([\s\S]*?\n\}/)?.[0] || "";
    assert.doesNotMatch(runSource, /state\.files\.clear\(\)/, "editor tabs and the active file are preserved after apply");
    assert.match(web, /async function reloadOpenFiles\(paths\)[\s\S]*file\.dirty[\s\S]*your edits were kept/, "modified files reload in place without discarding unsaved edits");
    assert.match(web, /Changes were applied, but part of the workspace view could not refresh/, "refresh failures are reported separately from build results");
    assert.match(web, /Preview could not start: \$\{errorMessage\(error\)\}\. Your files were applied and kept\./);
    for (const route of ["/api/code/ai/resume", "/api/code/ai/cancel", "/api/code/ai/execution", "/api/code/ai/executions"]) assert.ok(server.includes(route), route);
    assert.match(server, /withProjectMutationLock\(repoRoot, \(\) => code\.applyChangeSet/, "manual apply is mutation-locked");
    assert.match(server, /withProjectMutationLock\(repoRoot, \(\) => code\.undoChangeSet/, "undo is mutation-locked");
    assert.match(server, /findAppliedChangeSet\(\{ changeSetId: selectedSet\.id, selectedIds \}\)/, "manual apply is idempotent");
    assert.match(server, /PARTIAL_APPROVAL_VALIDATION_FAILED/);
    assert.match(server, /if \(IS_PRODUCTION && CODE_VALIDATION_SANDBOX_POLICY === "process"\)/, "production refuses unsandboxed agent validation");
    assert.match(server, /executionStore\.renewLease\(executionId\)/, "running executions renew their lease");
  });

  await test("production config defers project context to the AI trust policy and forwards CODE settings", async () => {
    const compose = await fs.readFile(new URL("../compose.production.yaml", import.meta.url), "utf8");
    assert.match(compose, /FELTUS_AI_SEND_PROJECT_CONTEXT: \$\{FELTUS_AI_SEND_PROJECT_CONTEXT:-\}/, "compose no longer forces project context off");
    for (const name of ["FELTUS_AI_CONTEXT_TOKENS", "FELTUS_CODE_AGENT_MAX_TURNS", "FELTUS_CODE_AGENT_VALIDATION_SANDBOX", "FELTUS_CODE_EXECUTION_LEASE_SECONDS", "FELTUS_PREVIEW_DOCKER_ENABLED"]) {
      assert.match(compose, new RegExp(`^      ${name}: \\$\\{${name}:-`, "m"), `${name} is forwarded to the app container`);
    }
    const { resolveAIEndpointPolicy } = await import("../src/lib/feltus-ai-policy.js");
    const lookup = async () => [{ address: "10.0.0.5", family: 4 }];
    const managed = await resolveAIEndpointPolicy({ FELTUS_ENV: "production", FELTUS_AI_ENDPOINT: "http://ollama:11434", FELTUS_AI_ENDPOINT_TRUST: "private_managed", FELTUS_AI_ALLOWED_PRIVATE_HOSTS: "ollama", FELTUS_AI_SEND_PROJECT_CONTEXT: "" }, { lookup });
    assert.equal(managed.sendProjectContext, true, "a private managed endpoint receives project context by default");
    const external = await resolveAIEndpointPolicy({ FELTUS_ENV: "production", FELTUS_AI_ENDPOINT: "https://ai.example.com", FELTUS_AI_ENDPOINT_TRUST: "external_unverified", FELTUS_AI_SEND_PROJECT_CONTEXT: "" }, { lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
    assert.equal(external.sendProjectContext, false, "an external endpoint never receives project code by default");
  });

  await test("validation snapshots use the configured temp root (workspace volume), not os.tmpdir", async () => {
    const root = await workspace();
    const snapshots = path.join(tempRoot, "workspace-volume", ".validation-workspaces");
    const handlers = createFeltusCodeHandlers({ repoRoot: root, approvedTasks: nodeCheck, validationTempRoot: snapshots });
    let seen = null;
    const watcher = setInterval(async () => { try { const entries = await fs.readdir(snapshots); if (entries.length) seen = entries[0]; } catch {} }, 5);
    const result = (await handlers.runAgentCommand({ task: "node-lint", changeSet: null })).result;
    clearInterval(watcher);
    assert.equal(result.code, 0);
    assert.match(String(seen), /^feltus-code-validation-/, "the snapshot was created under the configured root");
    assert.deepEqual(await fs.readdir(snapshots), [], "the snapshot is removed afterwards");
  });

  await test("git status/diff are never reported as validation; npm test/build are allowlisted", async () => {
    const root = await workspace();
    const { result, h } = await run(root, [call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }), finish("Fixed add().")], {
      harnessOptions: { tasks: { "git-status": { command: "git", args: ["status", "--short"] }, "git-diff": { command: "git", args: ["diff"] } }, defaultTask: "git-diff" }
    });
    assert.deepEqual(h.spy.runs, [], "no git task is run as final validation");
    assert.equal(result.validation_status, "no_task_available");
    assert.equal(result.status, "completed", "structural-only completion is reported as such, not as validated");
    assert.equal(result.counts.validated, 0);
    const npmProject = await workspace({ files: { "package.json": JSON.stringify({ name: "x", private: true, scripts: { test: "node check.mjs", build: "node lint.mjs" } }) } });
    const runner = createTaskRunner({ repoRoot: npmProject, validationTempRoot });
    assert.ok(runner.list().includes("npm-test") && runner.list().includes("npm-build"));
    assert.equal(runner.defaultTask(), "npm-test", "npm test is preferred over git tasks as the default");
  });

  await test("installed dependencies are available to isolated validation without exposing them to writes", async () => {
    const root = await workspace({ files: {
      "node_modules/feltus-fixture-dep/package.json": JSON.stringify({ name: "feltus-fixture-dep", type: "module", main: "index.js" }),
      "node_modules/feltus-fixture-dep/index.js": "export const answer = 42;\n",
      "deps-check.mjs": 'import { answer } from "feltus-fixture-dep";\nif (answer !== 42) process.exit(1);\nconsole.log("dependency resolved");\n'
    } });
    const runner = createTaskRunner({ repoRoot: root, tasks: { "deps-check": { command: process.execPath, args: ["deps-check.mjs"] } }, validationTempRoot });
    const isolated = await runner.runIsolated("deps-check");
    assert.equal(isolated.code, 0, `dependency resolved in the isolated snapshot (${isolated.stderr})`);
    assert.equal(await read(root, "node_modules/feltus-fixture-dep/index.js"), "export const answer = 42;\n", "removing the snapshot leaves the project's dependencies intact");
    const calls = [];
    const fakeSpawn = (command, args) => { calls.push(args); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true; queueMicrotask(() => { child.stdout.end(""); child.emit("close", 0); }); return child; };
    await createDockerValidationSandbox({ spawnImpl: fakeSpawn }).run({ cwd: "/snap", command: "npm", args: ["test"], dependencyRoot: "/repo/node_modules" });
    assert.ok(calls.find(args => args[0] === "run").join(" ").includes("type=bind,source=/repo/node_modules,target=/workspace/node_modules,readonly"), "the sandbox mounts dependencies read-only");
  });

  await test("legacy accepted-edit writes now produce a backup and a working undo token", async () => {
    const root = await workspace();
    const handlers = createFeltusCodeHandlers({ repoRoot: root, validationTempRoot });
    const before = await createWorkspaceTools({ repoRoot: root }).execute("read_file", { path: "app.js" });
    const inspected = await createFeltusCodeHandlers({ repoRoot: root }).readFile({ path: "app.js" });
    const applied = await handlers.applyEdit({ files: [{ path: "app.js", content: "export function add(a, b) {\n  return a + b;\n}\n", before_sha256: inspected.sha256 }], allowedPaths: ["app.js"] });
    assert.ok(applied.undo_token, "applyEdit returns an undo token");
    assert.equal(applied.files[0].path, "app.js");
    assert.match(await read(root, "app.js"), /a \+ b/);
    await undoChangeSet({ repoRoot: root, token: applied.undo_token, confirm: true });
    assert.equal((await read(root, "app.js")).trimEnd(), before.content.trimEnd(), "undo restores the original file");
    const unchanged = await handlers.applyEdit({ files: [{ path: "app.js", content: await read(root, "app.js"), before_sha256: (await createFeltusCodeHandlers({ repoRoot: root }).readFile({ path: "app.js" })).sha256 }], allowedPaths: ["app.js"] });
    assert.deepEqual(unchanged, { ok: true, files: [], undo_token: null }, "no-op accepted edits write nothing");
  });

  await test("cross-instance cancel is durable and picked up by the lease holder", async () => {
    const root = await workspace();
    const holder = createExecutionStore({ repoRoot: root, instanceId: "instance-a" });
    const other = createExecutionStore({ repoRoot: root, instanceId: "instance-b" });
    const executionId = "aaaaaaaa-bbbb-4ccc-8ddd-000000000777";
    await holder.create({ executionId, appId: "a", ownerId: "o", actorId: "u", prompt: "p", approvalMode: "auto_edit" });
    await other.requestCancel(executionId);
    const renewed = await holder.renewLease(executionId);
    assert.equal(renewed.cancel_requested, true, "the running instance sees the cancel request on its heartbeat");
    assert.equal(renewed.lease.holder, "instance-a", "requesting cancel does not steal the lease");
    await holder.checkpoint(executionId, { status: "interrupted" }, { lease: false });
    const resumed = await holder.acquire(executionId, { actorId: "u", appId: "a" });
    assert.equal(resumed.cancel_requested, false, "a resumed run starts without a stale cancel request");
  });

  await test("secret redaction stays linear on large single-line files (no catastrophic backtracking)", async () => {
    const { redactSecrets } = await import("../src/feltus-code/server/security.mjs");
    const started = Date.now();
    redactSecrets(`export const data = "${"x".repeat(500 * 1024)}";`);
    assert.ok(Date.now() - started < 3000, `500 KB line redacted in ${Date.now() - started} ms`);
    assert.equal(redactSecrets("my.service.api_key: \"s3cr3t\""), "my.service.api_key: [REDACTED]", "multi-segment key names are still redacted");
    assert.equal(redactSecrets("STRIPE_SECRET_KEY=sk_value"), "STRIPE_SECRET_KEY=[REDACTED]");
  });

  await test("secret redaction ignores source-code references but still redacts literal secrets", async () => {
    const { redactSecrets } = await import("../src/feltus-code/server/security.mjs");
    const unchanged = [
      "<Player auth={session} token={tok} key={id} />",
      "const client = createClient({ auth: useAuth(), token: session.access_token, secret: process.env.API_SECRET });",
      "interface Credentials { email: string; password: string; token: string | null }",
      "const [form, setForm] = useState({ email: \"\", password: '' });",
      "if (token === expected) return auth?.user;",
      "const schema = z.object({ password: z.string().min(8) });",
      "const key = import.meta.env.VITE_API_KEY;"
    ];
    for (const source of unchanged) {
      assert.equal(redactSecrets(source), source, `code reference must not be redacted: ${source}`);
    }
    assert.equal(redactSecrets("const password = \"hunter2\";"), "const password = [REDACTED];");
    assert.equal(redactSecrets("{ apiKey: 'abc123', auth: `Bearer xyz` }"), "{ apiKey: [REDACTED], auth: [REDACTED] }");
    assert.equal(redactSecrets("DB_PASSWORD=plain-value"), "DB_PASSWORD=[REDACTED]");
    assert.equal(redactSecrets("token: accessTokenValue123"), "token: [REDACTED]", "bare values without code structure stay redacted");
    assert.equal(redactSecrets("auth={\"sk-live_abcdefghijklmnopqrstuvwx\"}"), "auth={\"[REDACTED TOKEN]\"}", "known key prefixes are redacted inside JSX");
  });

  await test("safeProjectEnvironment really creates the empty npm config files", async () => {
    const { safeProjectEnvironment } = await import("../src/feltus-code/server/security.mjs");
    const env = safeProjectEnvironment();
    assert.equal(await fs.readFile(env.NPM_CONFIG_USERCONFIG, "utf8"), "");
    assert.equal(await fs.readFile(env.NPM_CONFIG_GLOBALCONFIG, "utf8"), "");
  });

  await test("audit fixes are wired: best-effort activity, model routing, undo restore, resume queue, no scaffold mocks", async () => {
    const server = await fs.readFile(new URL("../src/server.js", import.meta.url), "utf8");
    const web = await fs.readFile(new URL("../src/feltus-code/web/feltus-code.js", import.meta.url), "utf8");
    const scaffold = await fs.readFile(new URL("../src/feltus-code/dev-server.mjs", import.meta.url), "utf8");
    assert.match(server, /const agentApplyWarning = await recordCodeActionAfterMutation\(app, session, \{\s*actionType: "ai\.change_set\.apply"/, "agent auto-apply activity logging is best-effort");
    assert.match(server, /const applyActivityWarning = await recordCodeActionAfterMutation/, "manual apply activity logging is best-effort");
    assert.match(server, /const undoActivityWarning = await recordCodeActionAfterMutation/, "undo activity logging is best-effort");
    assert.match(server, /\(studioAgentRoute \? recordCodeActionAfterMutation : recordCodeAction\)/, "the post-turn record cannot turn an applied turn into an error");
    assert.equal((server.match(/routeModel\(\{ installedModels: installed, defaultModel: ai\.model, capability: "coding"/g) || []).length, 2, "both CODE AI route groups use the coding router");
    assert.match(server, /route === "\/api\/code\/change-set\/undo" && method === "GET"/, "undo availability can be checked read-only");
    assert.match(web, /pendingResumeExecutionId[\s\S]*function finishAI\(controller\) \{[\s\S]*?state\.pendingResumeExecutionId/, "a Resume click during cleanup is queued, not dropped");
    assert.match(web, /\/api\/code\/change-set\/undo\?undo_token=/, "Undo is restored after a reload when still available");
    assert.match(web, /\(model\.capabilities \|\| \[\]\)\.includes\("CODE"\)/, "the CODE UI preselects a coding model");
    assert.doesNotMatch(scaffold, /mock/i, "the scaffold returns no fabricated AI responses");
    assert.match(scaffold, /AI_UNAVAILABLE_IN_SCAFFOLD/);
  });

  await test("local folders: only approved, canonical, non-protected folders can be linked; links persist and are re-validated", async () => {
    const { createLocalFolderRegistry, isLocalFolderAccessEnabled, parseLocalRoots } = await import("../src/feltus-code/server/local-folders.mjs");
    const approved = path.join(tempRoot, "approved-projects");
    const outside = path.join(tempRoot, "outside-projects");
    const protectedRoot = path.join(approved, "feltus-workspaces");
    for (const folder of [path.join(approved, "shop"), path.join(approved, "blog"), path.join(approved, "shop", "node_modules", "pkg"), outside, protectedRoot]) await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(approved, "shop", "package.json"), "{}");
    assert.deepEqual(parseLocalRoots(`${approved};relative/path;${approved}`), [path.resolve(approved)], "relative and duplicate roots are dropped");
    assert.equal(isLocalFolderAccessEnabled({ environment: "production", localDevMode: false, roots: [approved] }), false, "never enabled in production");
    assert.equal(isLocalFolderAccessEnabled({ environment: "development", localDevMode: true, roots: [approved] }), true);
    const storagePath = path.join(tempRoot, "links-store", ".local-links.json");
    const disabled = createLocalFolderRegistry({ roots: [approved], storagePath, enabled: false });
    await assert.rejects(() => disabled.link("11111111-2222-4333-8444-555555555555", path.join(approved, "shop")), error => error.code === "LOCAL_FOLDERS_DISABLED");
    assert.equal(await disabled.linkedFolder("11111111-2222-4333-8444-555555555555"), null);
    const registry = createLocalFolderRegistry({ roots: [approved], protectedRoots: [protectedRoot], storagePath, enabled: true });
    await registry.load();
    const rootListing = await registry.browse(null);
    assert.deepEqual(rootListing.entries.map(entry => entry.path), [await fs.realpath(approved)]);
    const listing = await registry.browse(approved);
    assert.ok(listing.entries.some(entry => entry.name === "shop" && entry.package_json), "child folders are listed with project hints");
    assert.ok(!listing.entries.some(entry => entry.name === "feltus-workspaces"), "protected FELTUS folders are hidden while browsing");
    await assert.rejects(() => registry.link("11111111-2222-4333-8444-888888888888", approved), error => error.code === "LOCAL_FOLDER_PROTECTED", "a folder containing FELTUS storage cannot be linked");
    const appA = "11111111-2222-4333-8444-555555555555";
    const appB = "11111111-2222-4333-8444-666666666666";
    const linked = await registry.link(appA, path.join(approved, "shop"), { actorId: "user" });
    assert.equal(linked.path, await fs.realpath(path.join(approved, "shop")));
    assert.equal(registry.cachedPath(appA), linked.path);
    await assert.rejects(() => registry.link(appB, path.join(approved, "shop")), error => error.code === "LOCAL_FOLDER_IN_USE", "one project per folder");
    await assert.rejects(() => registry.link(appB, outside), error => error.code === "LOCAL_FOLDER_NOT_ALLOWED" && error.status === 403, "folders outside approved roots are refused");
    await assert.rejects(() => registry.link(appB, protectedRoot), error => ["LOCAL_FOLDER_PROTECTED", "LOCAL_FOLDER_NOT_ALLOWED"].includes(error.code), "FELTUS storage folders are refused");
    await assert.rejects(() => registry.link(appB, path.join(approved, "shop", "node_modules", "pkg")), error => error.code === "LOCAL_FOLDER_NOT_ALLOWED", "dependency folders are refused");
    await assert.rejects(() => registry.link(appB, "relative/folder"), error => error.code === "LOCAL_FOLDER_INVALID");
    await assert.rejects(() => registry.link("not-an-app", path.join(approved, "blog")), error => error.code === "INVALID_PROJECT_ID");
    const junction = path.join(approved, "linked-alias");
    try {
      await fs.symlink(path.join(approved, "blog"), junction, process.platform === "win32" ? "junction" : "dir");
      await assert.rejects(() => registry.link(appB, junction), error => error.code === "LOCAL_FOLDER_UNAVAILABLE", "folders reached through a link are refused");
    } catch (error) {
      if (error?.code !== "EPERM") throw error;
    }
    const reloaded = createLocalFolderRegistry({ roots: [approved], storagePath, enabled: true });
    await reloaded.load();
    assert.equal(reloaded.cachedPath(appA), linked.path, "links survive a server restart");
    await fs.rename(path.join(approved, "shop"), path.join(approved, "shop-moved"));
    const missing = await reloaded.linkedFolder(appA);
    assert.equal(missing.available, false, "a moved folder is reported unavailable, not silently replaced");
    const narrowed = createLocalFolderRegistry({ roots: [outside], storagePath, enabled: true });
    await narrowed.load();
    assert.equal((await narrowed.linkedFolder(appA)).available, false, "a folder outside the current approved roots is no longer usable");
    await fs.rename(path.join(approved, "shop-moved"), path.join(approved, "shop"));
    assert.deepEqual(await reloaded.unlink(appA), { app_id: appA, unlinked: true });
    assert.equal(reloaded.cachedPath(appA), null);
  });

  await test("a linked folder is edited in place with backups, undo, and checkpoints inside that folder", async () => {
    const folder = await workspace({ files: { "README.md": "# Shop\n" } });
    const { result } = await run(folder, [
      call("edit_file", { path: "app.js", old_text: "return a - b;", new_text: "return a + b;" }),
      call("run_command", { task_or_cmd: "node-check" }),
      finish("Fixed add() in the local folder.")
    ]);
    assert.equal(result.status, "completed");
    assert.match(await read(folder, "app.js"), /a \+ b/, "the change is written to the folder itself");
    const backups = await fs.readdir(path.join(folder, ".feltus-code-backups"));
    assert.ok(backups.some(name => name.endsWith(".json")), "the undo backup lives with the folder");
    await undoChangeSet({ repoRoot: folder, token: result.applied.undo_token, confirm: true });
    assert.match(await read(folder, "app.js"), /a - b/, "Undo restores the file on disk");
    assert.equal(await read(folder, "README.md"), "# Shop\n", "unrelated files are untouched");
  });

  await test("Preview of a linked folder copies it into the scratch area and never mounts the folder itself", async () => {
    const { createDockerPreviewLauncher } = await import("../src/feltus-code/server/docker-preview-runner.mjs");
    const workspaceRootDir = path.join(tempRoot, "preview-workspaces");
    const scratch = path.join(workspaceRootDir, ".preview-sandboxes");
    await fs.mkdir(workspaceRootDir, { recursive: true });
    const folder = await workspace({ files: { "index.html": "<h1>Local folder preview</h1>\n", ".env": "SECRET=local-only\n" } });
    const appId = "11111111-2222-4333-8444-777777777777";
    const runs = [];
    let waitMonitor = null;
    const fakeDocker = (command, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
      if (args[0] === "run") { runs.push([...args]); queueMicrotask(() => child.emit("close", 0)); }
      else if (args[0] === "logs") {}
      else if (args[0] === "wait") waitMonitor = child;
      else if (args[0] === "stop") queueMicrotask(() => { child.emit("close", 0); waitMonitor?.stdout.write("0\n"); waitMonitor?.emit("close", 0); });
      else queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    const mismatched = createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, scratchRoot: scratch, appId, linkedRoot: folder, spawnImpl: fakeDocker });
    await assert.rejects(() => mismatched({ repoRoot: path.join(tempRoot, "elsewhere"), command: "feltus-static", args: [], script: "static", staticRoot: ".", port: 4173 }), error => error.code === "PREVIEW_WORKSPACE_UNSAFE");
    const unlinked = createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, scratchRoot: scratch, appId, spawnImpl: fakeDocker });
    await assert.rejects(() => unlinked({ repoRoot: folder, command: "feltus-static", args: [], script: "static", staticRoot: ".", port: 4173 }), error => error.code === "PREVIEW_WORKSPACE_UNSAFE", "without an approved link the folder is refused");
    const launcher = createDockerPreviewLauncher({ workspaceRoot: workspaceRootDir, scratchRoot: scratch, appId, linkedRoot: folder, spawnImpl: fakeDocker });
    const launch = await launcher({ repoRoot: folder, command: "feltus-static", args: [], script: "static", staticRoot: ".", port: 4173 });
    assert.equal(launch.isolated, true);
    const appRun = runs.find(args => args.includes("com.feltus.preview.role=app"));
    const mount = appRun[appRun.indexOf("--mount") + 1];
    const snapshot = mount.match(/source=(.*),target=\/workspace/)[1];
    assert.equal(path.dirname(snapshot), await fs.realpath(scratch), "Docker mounts a scratch snapshot");
    assert.ok(!mount.includes(folder), "the linked folder itself is never mounted");
    assert.equal(await fs.readFile(path.join(snapshot, "index.html"), "utf8"), "<h1>Local folder preview</h1>\n");
    assert.equal(await fs.stat(path.join(snapshot, ".env")).then(() => true, () => false), false, "local secrets are not copied into Preview");
    launch.child.kill("SIGTERM");
  });

  await test("browser folder bridge: import and write-back keep both sides intact and never move secrets", async () => {
    const { createLocalSync, syncablePath, LOCAL_SYNC_LIMITS } = await import("../src/feltus-code/server/local-sync.mjs");
    const root = await workspace();
    const sync = createLocalSync({ repoRoot: root });
    for (const [input, expected] of [["src/app.js", "src/app.js"], [".env.local", null], ["node_modules/x/index.js", null], ["../escape.js", null], [".feltus-code-backups/x.json", null], ["keys/server.pem", null]]) {
      assert.equal(syncablePath(input), expected, input);
    }
    const sha = text => crypto.createHash("sha256").update(text).digest("hex");
    const firstImport = await sync.importFiles({ files: [
      { path: "index.html", content: "<h1>From my computer</h1>\n", base_sha256: null },
      { path: "app.js", content: "export function add(a, b) {\n  return a + b; // local fix\n}\n", base_sha256: null },
      { path: "config.js", content: "export const apiKey = \"sk-live_abcdefghijklmnopqrstuvwxyz123456\";\n", base_sha256: null },
      { path: ".env", content: "TOKEN=x\n" }
    ], replace: true });
    assert.deepEqual(firstImport.written.map(item => item.path).sort(), ["app.js", "index.html"]);
    assert.ok(firstImport.skipped.some(item => item.path === "config.js" && /secret/i.test(item.reason)), "secret-bearing files stay on the user's computer");
    assert.ok(firstImport.skipped.some(item => item.path === ".env"));
    assert.equal(await read(root, "config.js"), null);
    const manifest = Object.fromEntries((await sync.workspaceFiles()).files.map(file => [file, null]));
    for (const file of Object.keys(manifest)) manifest[file] = sha(await read(root, file));
    assert.deepEqual((await sync.diff({ manifest })).changed, [], "nothing to write back right after a sync");
    await fs.writeFile(path.join(root, "app.js"), "export function add(a, b) {\n  return b + a; // agent change\n}\n");
    await fs.writeFile(path.join(root, "styles.css"), "h1 { color: #5233d1; }\n");
    await fs.rm(path.join(root, "lint.mjs"));
    const back = await sync.diff({ manifest });
    assert.deepEqual(back.changed.map(item => item.path).sort(), ["app.js", "styles.css"]);
    assert.equal(back.changed.find(item => item.path === "app.js").base_sha256, manifest["app.js"], "write-back carries the last-synced hash for conflict checks");
    assert.deepEqual(back.deleted.map(item => item.path), ["lint.mjs"]);
    const conflict = await sync.importFiles({ files: [{ path: "app.js", content: "export const local = true;\n", base_sha256: manifest["app.js"] }] });
    assert.deepEqual(conflict.written, []);
    assert.equal(conflict.conflicts[0].path, "app.js", "an upload never overwrites agent changes not yet written back");
    assert.match(await read(root, "app.js"), /agent change/);
    const deletedConflict = await sync.importFiles({ files: [{ path: "lint.mjs", content: "console.log(1);\n", base_sha256: manifest["lint.mjs"] }] });
    assert.equal(deletedConflict.conflicts[0].path, "lint.mjs");
    const updated = await sync.importFiles({ files: [{ path: "index.html", content: "<h1>Edited locally</h1>\n", base_sha256: manifest["index.html"] }] });
    assert.deepEqual(updated.written.map(item => item.path), ["index.html"], "a local edit with a matching base is uploaded");
    await fs.writeFile(path.join(root, "settings.js"), "export const password = \"hunter2hunter2\";\n");
    const withSecret = await sync.diff({ manifest: {} });
    assert.ok(withSecret.skipped.some(item => item.path === "settings.js"), "redacted content is never written back over a local file");
    assert.ok(!withSecret.changed.some(item => item.path === "settings.js"));
    const big = "x".repeat(400 * 1024);
    for (let index = 0; index < 6; index += 1) await fs.writeFile(path.join(root, `big-${index}.txt`), big);
    const page = await sync.diff({ manifest: {} });
    assert.ok(page.next_offset !== null && Buffer.byteLength(JSON.stringify(page.changed)) <= LOCAL_SYNC_LIMITS.responseBytes + 100000, "large write-backs are paginated");
    await assert.rejects(() => sync.importFiles({ files: [] }), error => error.code === "LOCAL_SYNC_INVALID");
  });

  await test("local drive access is wired end to end and refused in production", async () => {
    const server = await fs.readFile(new URL("../src/server.js", import.meta.url), "utf8");
    const web = await fs.readFile(new URL("../src/feltus-code/web/feltus-code.js", import.meta.url), "utf8");
    const html = await fs.readFile(new URL("../src/feltus-code/web/index.html", import.meta.url), "utf8");
    assert.match(server, /if \(IS_PRODUCTION && CODE_LOCAL_ROOTS\.length\) \{\s*throw new Error\("FELTUS_CODE_LOCAL_ROOTS is a local-development feature/);
    assert.match(server, /protectedRoots: \[CODE_WORKSPACE_ROOT, STORAGE_ROOT, projectRoot\]/, "FELTUS's own storage and source cannot be linked");
    assert.match(server, /return codeLocalFolders\.cachedPath\(appId\) \|\| path\.join\(CODE_WORKSPACE_ROOT, appId\);/);
    assert.match(server, /Only the project owner can link or unlink a local folder\./);
    assert.match(server, /withProjectMutationLock\(repoRoot, \(\) => sync\.importFiles/, "browser uploads are mutation-locked");
    assert.match(server, /linkedRoot: codeLocalFolders\.cachedPath\(appId\)/);
    for (const id of ["local-folder-control", "local-folder-list", "local-folder-link", "local-bridge-connect", "local-bridge-write", "setup-local-folder"]) assert.match(html, new RegExp(`id="${id}"`));
    assert.match(web, /window\.showDirectoryPicker\(\{ id: `feltus-\$\{String\(projectId\)\.slice\(0, 8\)\}`, mode: "readwrite" \}\)/);
    assert.match(web, /if \(local !== expected && local !== change\.sha256\) \{ summary\.conflicts\.push/, "write-back never overwrites local edits");
    assert.match(web, /if \(localBridge\.handle && localBridge\.permission === "granted"\) await withBridgeBusy\(\(\) => uploadLocalChanges\(\{ quiet: true \}\)\);/, "agent runs see the current local files");
    assert.match(web, /issues\.push\(\.\.\.await syncLocalFolderAfterChange\(\)\);/, "applied changes are written back to the folder");
  });

  await test("repository import accepts GitHub addresses and refuses unsafe ones", async () => {
    const { parseRepositoryReference, normalizeGitBranch, parseGitImportHosts } = await import("../src/feltus-code/server/git-import.mjs");
    for (const input of ["owner/repo", "github.com/owner/repo", "https://github.com/owner/repo", "https://github.com/owner/repo.git", "https://www.github.com/owner/repo/"]) {
      const ref = parseRepositoryReference(input);
      assert.equal(ref.url, "https://github.com/owner/repo.git", input);
      assert.equal(ref.suggested_name, "repo");
    }
    assert.equal(parseRepositoryReference("https://github.com/o/r/tree/feature/login").branch, "feature/login");
    assert.equal(parseRepositoryReference("o/r", { branch: "dev" }).branch, "dev");
    const refused = {
      "": "GIT_IMPORT_URL_REQUIRED",
      "https://user:token@github.com/o/r": "GIT_IMPORT_CREDENTIALS_IN_URL",
      "https://ghp_abc@github.com/o/r": "GIT_IMPORT_CREDENTIALS_IN_URL",
      "git@github.com:o/r.git": "GIT_IMPORT_URL_UNSUPPORTED",
      "http://github.com/o/r": "GIT_IMPORT_URL_UNSUPPORTED",
      "file:///etc/passwd": "GIT_IMPORT_URL_UNSUPPORTED",
      "https://evil.example/o/r": "GIT_IMPORT_HOST_UNSUPPORTED",
      "https://github.com.evil.example/o/r": "GIT_IMPORT_HOST_UNSUPPORTED",
      "https://github.com/o/r?x=1": "GIT_IMPORT_URL_INVALID",
      "https://github.com/o": "GIT_IMPORT_URL_INVALID",
      "https://github.com/o/r/blob/main/x": "GIT_IMPORT_URL_INVALID",
      "https://github.com/../r": "GIT_IMPORT_URL_INVALID"
    };
    for (const [input, code] of Object.entries(refused)) assert.throws(() => parseRepositoryReference(input), error => error.code === code, input || "(empty)");
    for (const bad of ["-x", "a..b", "a b", "x.lock", "a//b", "refs@{1}"]) assert.throws(() => normalizeGitBranch(bad), error => error.code === "GIT_IMPORT_BRANCH_INVALID", bad);
    assert.deepEqual(parseGitImportHosts(""), ["github.com"]);
    assert.deepEqual(parseGitImportHosts("github.com, gitlab.com"), ["github.com", "gitlab.com"]);
    assert.deepEqual(parseGitImportHosts("not a host"), ["github.com"]);
  });

  await test("repository clone is shallow, hook-free, https-only, and keeps server credentials out", async () => {
    const { gitCloneArguments, gitImportEnvironment, parseRepositoryReference, classifyCloneFailure } = await import("../src/feltus-code/server/git-import.mjs");
    const ref = parseRepositoryReference("o/r", { branch: "main" });
    const hosted = gitCloneArguments(ref, "/dest");
    for (const expected of ["core.symlinks=false", "protocol.allow=never", "protocol.https.allow=always", "credential.helper=", "--depth", "--no-recurse-submodules", "--single-branch"]) assert.ok(hosted.includes(expected), expected);
    assert.ok(hosted.some(item => item.startsWith("core.hooksPath=")), "repository hooks never run");
    assert.ok(!hosted.includes("protocol.file.allow=always"), "file transport stays off for remote imports");
    assert.deepEqual(hosted.slice(-3), ["--", "https://github.com/o/r.git", "/dest"], "the URL can never be read as an option");
    assert.ok(!gitCloneArguments(ref, "/dest", { useMachineCredentials: true }).includes("credential.helper="), "local development may use the saved Git sign-in");
    const base = { PATH: "/bin", SUPABASE_SERVICE_ROLE_KEY: "secret", FELTUS_GITHUB_CLIENT_SECRET: "secret", GIT_DIR: "/elsewhere", USERPROFILE: "C:/Users/me", HTTPS_PROXY: "http://proxy" };
    const hostedEnv = gitImportEnvironment({ base });
    assert.equal(hostedEnv.SUPABASE_SERVICE_ROLE_KEY, undefined);
    assert.equal(hostedEnv.FELTUS_GITHUB_CLIENT_SECRET, undefined);
    assert.equal(hostedEnv.GIT_DIR, undefined);
    assert.equal(hostedEnv.USERPROFILE, undefined, "hosted imports never see the server user's profile");
    assert.equal(hostedEnv.HTTPS_PROXY, "http://proxy");
    assert.equal(hostedEnv.GIT_TERMINAL_PROMPT, "0");
    assert.equal(hostedEnv.GIT_CONFIG_NOSYSTEM, "1");
    const localEnv = gitImportEnvironment({ base, useMachineCredentials: true });
    assert.equal(localEnv.USERPROFILE, "C:/Users/me");
    assert.equal(localEnv.GIT_CONFIG_NOSYSTEM, undefined);
    assert.equal(localEnv.SUPABASE_SERVICE_ROLE_KEY, undefined);
    assert.equal(classifyCloneFailure("remote: Repository not found.", { reference: ref }).code, "GIT_IMPORT_NOT_FOUND_OR_PRIVATE");
    assert.equal(classifyCloneFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled", { reference: ref }).code, "GIT_IMPORT_NOT_FOUND_OR_PRIVATE");
    assert.equal(classifyCloneFailure("warning: Could not find remote branch x to clone.\nfatal: Remote branch x not found in upstream origin", { reference: ref }).code, "GIT_IMPORT_BRANCH_NOT_FOUND");
    const network = classifyCloneFailure("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com", { reference: ref });
    assert.equal(network.code, "GIT_IMPORT_NETWORK");
    assert.equal(network.recovery, network.message, "server-side failures still carry user-facing guidance");
  });

  await test("a cloned repository becomes the project's private workspace without overwriting anything", async () => {
    const { cloneRepository, localRepositoryReference } = await import("../src/feltus-code/server/git-import.mjs");
    const { populateWorkspaceFromDirectory } = await import("../src/feltus-code/server/local-source-seeder.mjs");
    const { execFileSync } = await import("node:child_process");
    const origin = path.join(tempRoot, "import-origin");
    await fs.mkdir(path.join(origin, "src"), { recursive: true });
    await fs.mkdir(path.join(origin, "node_modules", "dep"), { recursive: true });
    await fs.writeFile(path.join(origin, "index.html"), "<h1>Imported</h1>\n");
    await fs.writeFile(path.join(origin, "src", "app.js"), "export const ok = true;\n");
    await fs.writeFile(path.join(origin, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    const git = args => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: origin, stdio: "pipe" });
    git(["init", "--initial-branch=main"]);
    git(["add", "index.html", "src/app.js", "node_modules/dep/index.js"]);
    git(["commit", "-m", "init"]);
    git(["checkout", "-b", "feature"]);
    await fs.writeFile(path.join(origin, "index.html"), "<h1>Feature branch</h1>\n");
    git(["commit", "-am", "feature"]);
    git(["checkout", "main"]);

    const workspaces = path.join(tempRoot, "import-workspaces");
    await fs.mkdir(workspaces, { recursive: true });
    const appId = crypto.randomUUID();
    const clone = path.join(workspaces, ".imports", "one");
    await cloneRepository({ reference: localRepositoryReference(origin, { branch: "feature" }), destination: clone });
    // An empty initialized workspace (what the CODE UI creates on first open) is replaced.
    await fs.mkdir(path.join(workspaces, appId), { recursive: true });
    execFileSync("git", ["init"], { cwd: path.join(workspaces, appId), stdio: "pipe" });
    const result = await populateWorkspaceFromDirectory({ appId, sourceDirectory: clone, workspaceRoot: workspaces, source: { kind: "local" } });
    assert.equal(result.imported_file_count, 2, "dependency folders and Git metadata are not imported");
    assert.match(result.baseline_commit, /^[0-9a-f]{40}$/);
    assert.equal(await fs.readFile(path.join(workspaces, appId, "index.html"), "utf8"), "<h1>Feature branch</h1>\n", "the requested branch is imported");
    await assert.rejects(fs.stat(path.join(workspaces, appId, "node_modules")));
    const head = execFileSync("git", ["log", "--format=%s"], { cwd: path.join(workspaces, appId), encoding: "utf8" }).trim();
    assert.equal(head, "Initialize FELTUS CODE workspace", "the workspace starts from a single baseline commit");
    await assert.rejects(
      populateWorkspaceFromDirectory({ appId, sourceDirectory: clone, workspaceRoot: workspaces }),
      error => error.code === "WORKSPACE_NOT_EMPTY",
      "a workspace with files is never overwritten"
    );
    await assert.rejects(
      cloneRepository({ reference: localRepositoryReference(origin, { branch: "missing" }), destination: path.join(workspaces, ".imports", "two") }),
      error => error.code === "GIT_IMPORT_BRANCH_NOT_FOUND"
    );
  });

  await test("Add a project offers GitHub, a local folder, and the account connection from the home screen", async () => {
    const app = await fs.readFile(new URL("../src/app-wizard/app.js", import.meta.url), "utf8");
    const server = await fs.readFile(new URL("../src/server.js", import.meta.url), "utf8");
    const web = await fs.readFile(new URL("../src/feltus-code/web/feltus-code.js", import.meta.url), "utf8");
    assert.match(app, /href="\/apps\/import" data-nav data-add-project>Add a project<\/a>/, "home and Projects link to Add a project");
    assert.match(app, /\{ id: "repository", icon: "⑂", title: "GitHub repository"/);
    assert.match(app, /\{ id: "folder", icon: "▣", title: "Folder on this computer"/);
    assert.match(app, /action: "import_git", repository_url: repositoryUrl/);
    assert.match(app, /navigate\(`\/code\/\$\{encodeURIComponent\(app\.id\)\}\?connect=folder`\)/);
    assert.match(app, /embedded=1\$\{new URLSearchParams\(location\.search\)\.get\("connect"\) === "folder" \? "&amp;connect=folder" : ""\}/);
    assert.match(web, /new URLSearchParams\(location\.search\)\.get\("connect"\) === "folder"/);
    assert.match(server, /Only the project owner can import a repository\./);
    assert.match(server, /useMachineCredentials: CODE_GIT_IMPORT_MACHINE_CREDENTIALS && reference\.kind === "remote"/);
    assert.match(server, /const CODE_GIT_IMPORT_MACHINE_CREDENTIALS = FELTUS_ENV === "development" && LOCAL_DEV_MODE === true;/, "hosted FELTUS never uses ambient Git credentials");
  });

} finally {
  await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
}

const failed = results.filter(item => !item.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
