#!/usr/bin/env node
// FELTUS CODE functional acceptance.
//
// Starts a real FELTUS server (scripts/dev.js) on a separate local port with a disposable
// code-workspace root, pointed at a deterministic Ollama-compatible provider fixture, and
// drives complete flows through the public HTTP/SSE API plus a real headless browser for the
// preview. Nothing here touches Production or shared Staging; the AI provider is a local
// fixture (no paid calls). Requires local Supabase and Docker (for isolated preview). In CI
// (CI/GITHUB_ACTIONS) missing prerequisites SKIP with exit 0; locally they FAIL.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IN_CI = ["1", "true"].includes(String(process.env.CI || "").toLowerCase()) || Boolean(process.env.GITHUB_ACTIONS);
const PORT = Number(process.env.FELTUS_ACCEPTANCE_PORT || 8095);
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
const evidence = {};

function skipOrFail(reason) {
  console.log(`${IN_CI ? "SKIP" : "FAIL"} FELTUS CODE acceptance: ${reason}`);
  process.exit(IN_CI ? 0 : 1);
}
function check(condition, message) {
  results.push({ ok: Boolean(condition), message });
  console.log(`  ${condition ? "ok  " : "FAIL"} ${message}`);
  return Boolean(condition);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Deterministic Ollama-compatible provider fixture.
// ---------------------------------------------------------------------------------------------
const flags = { hang: new Set(), garbage: new Set() };
const html = title => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <nav class="site-nav"><a href="index.html" id="home-link">Home</a></nav>
  <main>
    <h1 id="title">Fresh Bakery</h1>
    <p class="lead">Bread baked every morning.</p>
    <button id="order" type="button">Order now</button>
    <p id="status" role="status"></p>
  </main>
  <script src="app.js" defer></script>
</body>
</html>
`;
const css = `body { font-family: system-ui, sans-serif; margin: 0; color: #1c2032; }
.site-nav { display: flex; gap: 16px; padding: 12px 24px; background: #f3f4f8; }
main { padding: 32px 24px; }
#order { padding: 10px 18px; border: 0; border-radius: 8px; color: #fff; background: #5233d1; }
`;
const js = `const button = document.getElementById("order");
const status = document.getElementById("status");
button.addEventListener("click", () => {
  status.textContent = "Thanks! Your order is in.";
  button.disabled = true;
});
`;
const js2 = js.replace("Thanks! Your order is in.", "Thanks! Your order is confirmed.");
const call = (name, args) => ({ thought: name, tool_calls: [{ id: `${name}-1`, name, arguments: args }] });
const calls = (...items) => ({ thought: "batch", tool_calls: items.map(([name, args], index) => ({ id: `${name}-${index + 1}`, name, arguments: args })) });
const finish = (summary, extra = {}) => ({ thought: "done", final: { summary, ...extra } });

const scenarios = {
  S1: turn => [
    call("list_files", { dir: ".", depth: 2 }),
    call("write_file", { path: "index.html", content: html("Fresh Bakery") }),
    calls(["write_file", { path: "styles.css", content: css }], ["write_file", { path: "app.js", content: js }]),
    finish("Created a static bakery site with an interactive order button.")
  ][turn - 1] || finish("Done."),
  S3: turn => [
    call("read_file", { path: "index.html" }),
    call("edit_file", { path: "index.html", old_text: '<h1 id="title">Fresh Bakery</h1>', new_text: '<h1 id="title">Fresh Bakery &amp; Cafe</h1>' }),
    finish("Renamed the heading to Fresh Bakery & Cafe.")
  ][turn - 1] || finish("Done."),
  S2: turn => [
    call("write_file", { path: "about.html", content: html("About us").replace('<h1 id="title">Fresh Bakery</h1>', '<h1 id="about-title">About our bakery</h1>').replace('<button id="order" type="button">Order now</button>\n    <p id="status" role="status"></p>\n', "").replace('  <script src="app.js" defer></script>\n', "") }),
    call("edit_file", { path: "index.html", old_text: '<nav class="site-nav"><a href="index.html" id="home-link">Home</a></nav>', new_text: '<nav class="site-nav"><a href="index.html" id="home-link">Home</a><a href="about.html" id="about-link">About</a></nav>' }),
    finish("Added an About page and navigation.")
  ][turn - 1] || finish("Done."),
  S4A: turn => [
    call("write_file", { path: "package.json", content: `${JSON.stringify({ name: "bakery", private: true, scripts: { check: "node --check app.js" } }, null, 2)}\n` }),
    finish("Added a syntax check script.")
  ][turn - 1] || finish("Done."),
  S4: turn => [
    call("write_file", { path: "app.js", content: js2.replace("button.disabled = true;\n});", "button.disabled = true;\n") }),
    call("run_command", { task_or_cmd: "npm-check" }),
    call("write_file", { path: "app.js", content: js2 }),
    call("run_command", { task_or_cmd: "npm-check" }),
    finish("Fixed the syntax error in app.js.")
  ][turn - 1] || finish("Done."),
  S5: turn => turn === 1 ? call("write_file", { path: "hours.txt", content: "Opening hours: 7am-3pm\n" }) : flags.hang.has("S5") ? "HANG" : finish("Added opening hours."),
  S6: turn => turn === 1 ? call("write_file", { path: "menu.txt", content: "Sourdough\nBaguette\nCroissant\n" }) : turn <= 9 ? call("read_file", { path: "menu.txt", start_line: turn, end_line: turn + 1 }) : finish("Added the menu."),
  S7: turn => turn === 1 ? call("write_file", { path: "specials.txt", content: "Monday: rye\n" }) : flags.garbage.has("S7") ? "GARBAGE" : finish("Added specials."),
  S8: turn => turn === 1 ? call("write_file", { path: "restart.txt", content: "Survives a server restart.\n" }) : flags.hang.has("S8") ? "HANG" : finish("Added restart note."),
  S9: turn => [
    call("read_file", { path: "hours.txt" }),
    call("edit_file", { path: "hours.txt", old_text: "7am", new_text: "8am" })
  ][turn - 1] || (flags.hang.has("S9") ? "HANG" : finish("Updated hours.")),
  S10: turn => turn === 1 ? calls(["write_file", { path: "a.txt", content: "File A\n" }], ["write_file", { path: "b.txt", content: "File B\n" }]) : finish("Added two notes."),
  L1: turn => [
    call("read_file", { path: "index.html" }),
    call("edit_file", { path: "index.html", old_text: "<h1>My local site</h1>", new_text: "<h1>My local site, edited by FELTUS</h1>" }),
    finish("Updated the heading in the local folder.")
  ][turn - 1] || finish("Done."),
  B1: turn => [
    call("read_file", { path: "index.html" }),
    call("edit_file", { path: "index.html", old_text: "<h1>Bridge site</h1>", new_text: "<h1>Bridge site updated</h1>" }),
    finish("Updated the heading.")
  ][turn - 1] || finish("Done.")
};

const providerRequests = [];
const provider = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const send = value => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/api/tags") return send({ models: [{ name: "feltus-fixture:latest", model: "feltus-fixture:latest" }] });
    if (req.url === "/api/show") return send({ model_info: { "fixture.context_length": 8192 } });
    if (req.url !== "/api/generate") { res.writeHead(404); return res.end(); }
    const payload = JSON.parse(body || "{}");
    const prompt = String(payload.prompt || "");
    const scenario = /User request:\n\[([A-Z]\d+A?)\]/.exec(prompt)?.[1];
    const turn = (prompt.match(/(?:^|\n\n)ASSISTANT:\n/g) || []).length + 1;
    providerRequests.push({ scenario, turn, num_predict: payload.options?.num_predict, num_ctx: payload.options?.num_ctx, format: payload.format, system_tail: String(payload.system || "").slice(-120) });
    const reply = scenarios[scenario]?.(turn);
    if (reply === "HANG") { req.on("close", () => res.destroy()); return; }
    const response = reply === "GARBAGE" ? "Sure! Let me think about that." : JSON.stringify(reply || finish("No scenario."));
    send({ model: "feltus-fixture:latest", response, done: true, done_reason: "stop", prompt_eval_count: Math.ceil(prompt.length / 4), eval_count: Math.ceil(response.length / 4) });
  });
});

// ---------------------------------------------------------------------------------------------
// Real FELTUS server lifecycle.
// ---------------------------------------------------------------------------------------------
let serverProcess = null;
let serverLog = "";
let providerPort = 0;
let workspaceRoot = "";
let localApprovedRoot = "";
async function startServer() {
  serverLog = "";
  serverProcess = spawn(process.execPath, ["scripts/dev.js"], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      FELTUS_PORT: String(PORT),
      FELTUS_AI_ENDPOINT: `http://127.0.0.1:${providerPort}`,
      FELTUS_AI_PROVIDER: "ollama",
      FELTUS_AI_MODEL: "feltus-fixture:latest",
      FELTUS_AI_RATE_LIMIT_MAX: "0",
      FELTUS_CODE_WORKSPACE_ROOT: workspaceRoot,
      FELTUS_CODE_AGENT_MAX_TURNS: "6",
      FELTUS_CODE_EXECUTION_LEASE_SECONDS: "10",
      FELTUS_CODE_LOCAL_ROOTS: localApprovedRoot
    }
  });
  serverProcess.stdout.on("data", chunk => { serverLog += chunk; });
  serverProcess.stderr.on("data", chunk => { serverLog += chunk; });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (serverLog.includes(`Listening on 127.0.0.1:${PORT}`) && serverLog.includes("local development identity initialized")) return;
    if (serverProcess.exitCode !== null) throw new Error(`server exited: ${serverLog.slice(-800)}`);
    await sleep(200);
  }
  throw new Error(`server did not start: ${serverLog.slice(-800)}`);
}
async function stopServer({ hard = false } = {}) {
  if (!serverProcess || serverProcess.exitCode !== null) return;
  const exited = new Promise(resolve => serverProcess.once("exit", resolve));
  serverProcess.kill(hard ? "SIGKILL" : "SIGTERM");
  await Promise.race([exited, sleep(10000)]);
}

async function api(pathname, { method = "GET", body, appId } = {}) {
  const url = new URL(pathname, BASE);
  if (appId) url.searchParams.set("app_id", appId);
  const response = await fetch(url, {
    method,
    headers: { Accept: "application/json", Origin: BASE, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify({ ...(appId ? { app_id: appId } : {}), ...body }) : undefined
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: response.status, data };
}

// Streams an agent request; resolves with the events and final frame, or aborts after a
// matching event to simulate a browser disconnect.
async function streamAgent(pathname, body, { appId, abortWhen } = {}) {
  const controller = new AbortController();
  const url = new URL(pathname, BASE);
  url.searchParams.set("app_id", appId);
  const response = await fetch(url, {
    method: "POST",
    signal: controller.signal,
    headers: { Accept: "text/event-stream", "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ app_id: appId, ...body })
  });
  const events = [];
  if (!String(response.headers.get("content-type")).includes("text/event-stream")) {
    return { events, final: null, status: response.status, body: await response.json().catch(() => null) };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let final = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const event = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (!event || !data) continue;
        const parsed = JSON.parse(data);
        events.push({ event, data: parsed });
        if (event === "turn.completed" || event === "turn.error") final = { event, data: parsed };
        if (abortWhen?.(event, parsed)) { controller.abort(); return { events, final: null, aborted: true }; }
      }
      if (done) break;
    }
  } catch (error) {
    if (error?.name !== "AbortError") throw error;
  }
  return { events, final, status: response.status };
}

async function waitForExecution(appId, executionId, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = (await api(`/api/code/ai/execution?execution_id=${executionId}`, { appId })).data?.execution;
    if (last && predicate(last)) return last;
    await sleep(500);
  }
  return last;
}

async function loadPlaywright() {
  for (const name of ["playwright", "playwright-core"]) {
    try { const module = await import(name); return module.chromium || module.default?.chromium; } catch {}
  }
  const cache = process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || "", "npm-cache", "_npx") : path.join(os.homedir(), ".npm", "_npx");
  const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || "", "ms-playwright") : path.join(os.homedir(), ".cache", "ms-playwright"));
  const candidates = [];
  try {
    for (const entry of fs.readdirSync(cache)) {
      const dir = path.join(cache, entry, "node_modules", "playwright-core");
      if (!fs.existsSync(path.join(dir, "package.json"))) continue;
      const revision = JSON.parse(fs.readFileSync(path.join(dir, "browsers.json"), "utf8")).browsers.find(item => item.name === "chromium-headless-shell" || item.name === "chromium")?.revision;
      if (["chromium_headless_shell", "chromium"].some(prefix => fs.existsSync(path.join(browsersRoot, `${prefix}-${revision}`)))) {
        candidates.push({ dir, version: JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version });
      }
    }
  } catch {}
  candidates.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  for (const candidate of candidates) {
    try { return createRequire(pathToFileURL(path.join(candidate.dir, "package.json")))(candidate.dir).chromium; } catch {}
  }
  return null;
}

async function createApp(name) {
  const created = await api("/api/apps", { method: "POST", body: { app_name: name, description: "Disposable FELTUS CODE acceptance workspace", app_type: "web_application", app_icon: "⌘", accent_color: "#62D6C9", creation_path: "build_with_feltus", standalone_product: "code", continue_setup: false } });
  if (created.status >= 300 || !created.data?.app?.id) throw new Error(`app creation failed (${created.status}): ${JSON.stringify(created.data).slice(0, 300)}`);
  const app = created.data.app;
  const init = await api("/api/code/workspace", { method: "POST", appId: app.id, body: { action: "initialize", title: name } });
  if (init.status >= 300) throw new Error(`workspace initialization failed (${init.status}): ${JSON.stringify(init.data).slice(0, 300)}`);
  return app;
}

const repoFile = (appId, file) => fs.readFileSync(path.join(workspaceRoot, appId, file), "utf8");
const repoExists = (appId, file) => fs.existsSync(path.join(workspaceRoot, appId, file));
const agentBody = (scenario, prompt, mode, extra = {}) => ({ prompt: `[${scenario}] ${prompt}`, approval_mode: mode, model: "feltus-fixture:latest", ...extra });

async function main() {
  const supabase = await fetch("http://127.0.0.1:54321/rest/v1/", { signal: AbortSignal.timeout(4000) }).then(() => true).catch(() => false);
  if (!supabase) skipOrFail("local Supabase is not running (supabase start).");
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  providerPort = provider.address().port;
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "feltus-code-acceptance-")));
  localApprovedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "feltus-local-approved-")));
  fs.mkdirSync(path.join(localApprovedRoot, "my-site"), { recursive: true });
  fs.writeFileSync(path.join(localApprovedRoot, "my-site", "index.html"), "<!doctype html>\n<html><body><main>\n<h1>My local site</h1>\n<p>Kept by FELTUS.</p>\n</main></body></html>\n");
  fs.writeFileSync(path.join(localApprovedRoot, "my-site", "notes.md"), "# Personal notes\n");
  // A Git repository on this computer, imported as a copy by the Add a project flow.
  const gitSite = path.join(localApprovedRoot, "git-site");
  fs.mkdirSync(path.join(gitSite, "src"), { recursive: true });
  fs.writeFileSync(path.join(gitSite, "index.html"), "<!doctype html>\n<html><body><h1>Imported from Git</h1></body></html>\n");
  fs.writeFileSync(path.join(gitSite, "src", "app.js"), "export const imported = true;\n");
  for (const args of [["init", "--initial-branch=main"], ["add", "."], ["-c", "user.name=FELTUS test", "-c", "user.email=test@example.test", "commit", "-m", "initial"]]) {
    const result = spawnSync("git", args, { cwd: gitSite, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  }
  await startServer();
  const stamp = new Date().toISOString().replace(/[:.TZ]/g, "-");
  const appA = await createApp(`CODE acceptance A ${stamp}`);
  const appB = await createApp(`CODE acceptance B ${stamp}`);
  evidence.apps = [appA.id, appB.id];
  console.log(`Server ${BASE}, provider fixture :${providerPort}, workspaces ${workspaceRoot}`);

  console.log("\n1. New static website (Full Auto, HTML/CSS/JS)");
  const s1 = await streamAgent("/api/code/ai/studio-agent", agentBody("S1", "Create a bakery website with an order button", "full_auto"), { appId: appA.id });
  const s1r = s1.final?.data?.result;
  check(s1.final?.event === "turn.completed" && s1r?.status === "completed", `S1 status completed (got ${s1r?.status} ${s1r?.blocker_code || ""})`);
  check(["index.html", "styles.css", "app.js"].every(file => repoExists(appA.id, file)), "S1 files exist on disk");
  check(Boolean(s1r?.applied?.undo_token), "S1 returned an undo token");
  const eventTypes = new Set(s1.events.map(item => item.event));
  check(["thread.started", "tool.call", "tool.result", "file.diff", "execution.checkpoint", "turn.completed"].every(type => eventTypes.has(type)), "S1 streamed live events incl. diffs and checkpoints");
  check(s1.events.every(item => !item.data.execution_id || item.data.execution_id === s1r.execution_id), "S1 every event carries the same execution id");
  const gen = providerRequests.find(item => item.scenario === "S1");
  check(gen?.num_ctx === 8192 && gen?.num_predict <= 2867 && gen?.format === "json", `S1 provider received bounded budgets (num_ctx ${gen?.num_ctx}, num_predict ${gen?.num_predict}, format ${gen?.format})`);
  check(/"final":\{"summary":"what changed and why"\}\}$/.test(gen?.system_tail || ""), "S1 system prompt ends with the JSON-only example");

  console.log("\n3. Modify existing application without damaging unrelated files");
  const before = { css: repoFile(appA.id, "styles.css"), js: repoFile(appA.id, "app.js") };
  const s3 = await streamAgent("/api/code/ai/studio-agent", agentBody("S3", "Rename the heading", "auto_edit"), { appId: appA.id });
  check(s3.final?.data?.result?.status === "completed", `S3 status completed (got ${s3.final?.data?.result?.status})`);
  check(repoFile(appA.id, "index.html").includes("Fresh Bakery &amp; Cafe"), "S3 heading updated");
  check(repoFile(appA.id, "styles.css") === before.css && repoFile(appA.id, "app.js") === before.js, "S3 unrelated files unchanged");

  console.log("\n2. Multi-page application with navigation");
  const s2 = await streamAgent("/api/code/ai/studio-agent", agentBody("S2", "Add an About page with navigation", "full_auto"), { appId: appA.id });
  check(s2.final?.data?.result?.status === "completed", `S2 status completed (got ${s2.final?.data?.result?.status})`);
  check(repoExists(appA.id, "about.html") && repoFile(appA.id, "index.html").includes('id="about-link"'), "S2 about page and nav link exist");

  console.log("\n4. Syntax error detected and repaired within bounded attempts");
  const s4a = await streamAgent("/api/code/ai/studio-agent", agentBody("S4A", "Add a syntax check script", "auto_edit"), { appId: appA.id });
  const s4aResult = s4a.final?.data?.result;
  check(s4aResult?.status === "awaiting_approval" && s4aResult?.pending_approval?.change_set?.operations?.some(item => item.path === "package.json"), `S4 package.json (protected contract) pauses for owner approval in Auto Edit (got ${s4aResult?.status})`);
  const s4Pending = s4aResult?.pending_approval?.change_set;
  check(!repoExists(appA.id, "package.json"), "S4 held change was not written before approval");
  // The user's explicit Apply is the approval. Blocked protected contracts additionally require
  // owner confirmation of each path; medium-risk (review-required) changes do not.
  let s4Apply = await api("/api/code/change-set/apply", { method: "POST", appId: appA.id, body: { change_set: s4Pending, selected_ids: s4Pending.operations.map(item => item.id) } });
  if (s4Apply.status === 409 && s4Apply.data?.code === "CONTRACT_OWNER_APPROVAL_REQUIRED") {
    const contractPaths = [...new Set((s4Apply.data?.contract_review?.blocked_operations || []).map(item => item.path))];
    s4Apply = await api("/api/code/change-set/apply", { method: "POST", appId: appA.id, body: { change_set: s4Pending, selected_ids: s4Pending.operations.map(item => item.id), approve_contract_changes: true, contract_approval_paths: contractPaths } });
  }
  check(s4Apply.status === 200 && repoExists(appA.id, "package.json"), `S4 explicitly approved apply wrote package.json (${s4Apply.status} ${s4Apply.data?.code || ""})`);
  const s4 = await streamAgent("/api/code/ai/studio-agent", agentBody("S4", "Update app.js", "full_auto"), { appId: appA.id });
  const s4r = s4.final?.data?.result;
  check(s4r?.status === "completed", `S4 status completed after repair (got ${s4r?.status} ${s4r?.blocker_code || ""})`);
  check(s4r?.validations?.filter(item => item.task === "npm-check").map(item => item.status).join(",") === "failed,passed", `S4 validation failed then passed (${s4r?.validations?.map(item => `${item.task}:${item.status}`).join(",")})`);
  check(repoFile(appA.id, "app.js") === js2, "S4 applied the repaired file");

  console.log("\n5. Recover staged work after an interrupted execution (browser disconnect)");
  flags.hang.add("S5");
  const s5 = await streamAgent("/api/code/ai/studio-agent", agentBody("S5", "Add opening hours", "auto_edit"), { appId: appA.id, abortWhen: event => event === "execution.checkpoint" });
  const s5Id = s5.events.find(item => item.event === "thread.started")?.data.execution_id;
  const s5Exec = await waitForExecution(appA.id, s5Id, record => record.status === "interrupted");
  check(s5Exec?.status === "interrupted" && s5Exec?.resumable, `S5 interrupted and resumable (got ${s5Exec?.status})`);
  check(s5Exec?.staged_paths?.includes("hours.txt") && !repoExists(appA.id, "hours.txt"), "S5 staged work preserved, not applied");
  flags.hang.delete("S5");
  const s5r = await streamAgent("/api/code/ai/resume", { execution_id: s5Id }, { appId: appA.id });
  check(s5r.final?.data?.result?.status === "completed" && repoExists(appA.id, "hours.txt"), `S5 resume completed and applied staged work (got ${s5r.final?.data?.result?.status})`);
  check(s5r.events.find(item => item.event === "thread.started")?.data.resumed === true, "S5 resumed from checkpoint (not resubmitted)");
  const s5again = await api("/api/code/ai/resume", { method: "POST", appId: appA.id, body: { execution_id: s5Id } });
  check(s5again.data?.code === "EXECUTION_ALREADY_FINISHED", `S5 duplicate resume is idempotent (${s5again.data?.code})`);

  console.log("\n6. Resume after execution-budget exhaustion");
  const s6 = await streamAgent("/api/code/ai/studio-agent", agentBody("S6", "Add the menu", "auto_edit"), { appId: appA.id });
  const s6r = s6.final?.data?.result;
  check(s6r?.status === "blocked" && s6r?.blocker_code === "BUDGET_TURNS_EXHAUSTED" && s6r?.resumable, `S6 budget exhausted and resumable (got ${s6r?.status} ${s6r?.blocker_code})`);
  check(!repoExists(appA.id, "menu.txt"), "S6 unfinished work not applied");
  const s6res = await streamAgent("/api/code/ai/resume", { execution_id: s6r.execution_id }, { appId: appA.id });
  check(s6res.final?.data?.result?.status === "completed" && repoExists(appA.id, "menu.txt"), `S6 resume completed (got ${s6res.final?.data?.result?.status} ${s6res.final?.data?.result?.blocker_code || ""})`);

  console.log("\n7. Recover after malformed provider responses");
  flags.garbage.add("S7");
  const s7 = await streamAgent("/api/code/ai/studio-agent", agentBody("S7", "Add specials", "auto_edit"), { appId: appA.id });
  const s7r = s7.final?.data?.result;
  check(s7r?.status === "interrupted" && s7r?.blocker_code === "MODEL_PROTOCOL_ERROR", `S7 protocol error is recoverable (got ${s7r?.status} ${s7r?.blocker_code})`);
  flags.garbage.delete("S7");
  const s7res = await streamAgent("/api/code/ai/resume", { execution_id: s7r.execution_id }, { appId: appA.id });
  check(s7res.final?.data?.result?.status === "completed" && repoExists(appA.id, "specials.txt"), `S7 resume completed (got ${s7res.final?.data?.result?.status})`);

  console.log("\n8. Restore checkpoint state following server restart");
  flags.hang.add("S8");
  let s8Id = null;
  const s8Promise = streamAgent("/api/code/ai/studio-agent", agentBody("S8", "Add a restart note", "auto_edit"), { appId: appA.id, abortWhen: (event, data) => { if (event === "thread.started") s8Id = data.execution_id; return false; } }).catch(() => null);
  const s8Deadline = Date.now() + 20000;
  while (Date.now() < s8Deadline && !providerRequests.some(item => item.scenario === "S8" && item.turn === 2)) await sleep(200);
  await stopServer({ hard: true });
  await s8Promise;
  await startServer();
  const s8Exec = await waitForExecution(appA.id, s8Id, record => record.status === "interrupted", 30000);
  check(s8Exec?.status === "interrupted" && s8Exec?.staged_paths?.includes("restart.txt"), `S8 after restart the execution is interrupted with staged work (got ${s8Exec?.status})`);
  flags.hang.delete("S8");
  const s8res = await streamAgent("/api/code/ai/resume", { execution_id: s8Id }, { appId: appA.id });
  check(s8res.final?.data?.result?.status === "completed" && repoExists(appA.id, "restart.txt"), `S8 resume after restart completed (got ${s8res.final?.data?.result?.status})`);

  console.log("\n9. External file changes are detected; no silent overwrite");
  flags.hang.add("S9");
  const s9 = await streamAgent("/api/code/ai/studio-agent", agentBody("S9", "Change hours to 8am", "auto_edit"), { appId: appA.id, abortWhen: (event, data) => event === "file.diff" && data.path === "hours.txt" });
  const s9Id = s9.events.find(item => item.event === "thread.started")?.data.execution_id;
  await waitForExecution(appA.id, s9Id, record => record.status === "interrupted");
  fs.writeFileSync(path.join(workspaceRoot, appA.id, "hours.txt"), "Opening hours: 7am-3pm (edited externally)\n");
  flags.hang.delete("S9");
  const s9res = await streamAgent("/api/code/ai/resume", { execution_id: s9Id }, { appId: appA.id });
  check(s9res.final?.data?.result?.blocker_code === "WORKSPACE_CONFLICT", `S9 resume reports WORKSPACE_CONFLICT (got ${s9res.final?.data?.result?.status} ${s9res.final?.data?.result?.blocker_code})`);
  check(repoFile(appA.id, "hours.txt").includes("edited externally"), "S9 external edit preserved");

  console.log("\n10. Partial approval, idempotent apply, and Undo");
  const s10 = await streamAgent("/api/code/ai/studio-agent", agentBody("S10", "Add two notes", "suggest"), { appId: appA.id });
  const s10r = s10.final?.data?.result;
  const pending = s10r?.pending_approval?.change_set;
  check(s10r?.status === "awaiting_approval" && pending?.operations?.length === 2, `S10 suggest mode awaits approval of 2 files (got ${s10r?.status})`);
  const opA = pending.operations.find(item => item.path === "a.txt").id;
  const applyBody = { change_set: pending, selected_ids: [opA] };
  const applied = await api("/api/code/change-set/apply", { method: "POST", appId: appA.id, body: applyBody });
  check(applied.status === 200 && repoExists(appA.id, "a.txt") && !repoExists(appA.id, "b.txt"), `S10 partial apply wrote only the approved file (${applied.status} ${applied.data?.code || ""})`);
  const replay = await api("/api/code/change-set/apply", { method: "POST", appId: appA.id, body: applyBody });
  check(replay.data?.result?.undo_token === applied.data?.result?.undo_token && replay.data?.result?.idempotent_replay === true, "S10 duplicate apply is idempotent");
  const s10Exec = (await api(`/api/code/ai/execution?execution_id=${s10r.execution_id}`, { appId: appA.id })).data.execution;
  check(s10Exec.status === "awaiting_approval" && s10Exec.applied?.ids?.includes(opA), `S10 execution records the partial approval (${s10Exec.status})`);
  const undoAvailable = await api(`/api/code/change-set/undo?undo_token=${applied.data.result.undo_token}`, { appId: appA.id });
  check(undoAvailable.data?.available === true, "S10 undo availability is reported read-only (restores Undo after reload)");
  const undo = await api("/api/code/change-set/undo", { method: "POST", appId: appA.id, body: { undo_token: applied.data.result.undo_token, confirm: true } });
  check(undo.status === 200 && !repoExists(appA.id, "a.txt"), "S10 undo restored the workspace");
  const undoGone = await api(`/api/code/change-set/undo?undo_token=${applied.data.result.undo_token}`, { appId: appA.id });
  check(undoGone.data?.available === false, `S10 a used undo token reports unavailable (${undoGone.data?.code})`);
  const reject = await api("/api/code/change-set/reject", { method: "POST", appId: appA.id, body: { change_set_id: pending.id, execution_id: s10r.execution_id, operation_ids: pending.operations.map(item => item.id) } });
  const s10Final = (await api(`/api/code/ai/execution?execution_id=${s10r.execution_id}`, { appId: appA.id })).data.execution;
  check(reject.status === 200 && s10Final.status === "completed", `S10 rejecting the rest closes the execution (${s10Final.status})`);

  console.log("\n11. Cross-project access is rejected");
  const cross = await api(`/api/code/ai/execution?execution_id=${s10r.execution_id}`, { appId: appB.id });
  check(cross.status === 404, `S11 reading another project's execution is 404 (${cross.status})`);
  const crossResume = await api("/api/code/ai/resume", { method: "POST", appId: appB.id, body: { execution_id: s7r.execution_id } });
  check(crossResume.status === 404, `S11 resuming another project's execution is 404 (${crossResume.status})`);
  const crossCancel = await api("/api/code/ai/cancel", { method: "POST", appId: appB.id, body: { execution_id: s7r.execution_id } });
  check(crossCancel.status === 404, `S11 cancelling another project's execution is 404 (${crossCancel.status})`);
  const badId = await api("/api/code/ai/execution?execution_id=../../secrets", { appId: appA.id });
  check(badId.status === 400, `S11 malformed execution ids are rejected (${badId.status})`);

  console.log("\n13. Local folder on this computer is edited in place (local development)");
  const appC = await createApp(`CODE acceptance local ${new Date().toISOString().slice(0, 16)}`);
  evidence.apps.push(appC.id);
  const folderStatus = await api("/api/code/local-folder", { appId: appC.id });
  check(folderStatus.data?.enabled === true && folderStatus.data?.roots?.includes(localApprovedRoot), "L1 local folders are enabled for the approved root");
  const rootBrowse = await api(`/api/code/local-folder/browse?path=${encodeURIComponent(localApprovedRoot)}`, { appId: appC.id });
  check(rootBrowse.data?.entries?.some(entry => entry.name === "my-site"), "L1 the approved root can be browsed");
  const outsideLink = await api("/api/code/local-folder", { method: "POST", appId: appC.id, body: { action: "link", path: os.tmpdir() } });
  check(outsideLink.status === 403, `L1 a folder outside the approved roots is refused (${outsideLink.status} ${outsideLink.data?.code || ""})`);
  const protectedLink = await api("/api/code/local-folder", { method: "POST", appId: appC.id, body: { action: "link", path: workspaceRoot } });
  check(protectedLink.status === 403, `L1 FELTUS's own workspace folder is refused (${protectedLink.status} ${protectedLink.data?.code || ""})`);
  const sitePath = path.join(localApprovedRoot, "my-site");
  const linkResult = await api("/api/code/local-folder", { method: "POST", appId: appC.id, body: { action: "link", path: sitePath } });
  check(linkResult.status === 200 && linkResult.data?.local_folder?.path === sitePath, `L1 the folder is linked (${linkResult.status} ${linkResult.data?.code || ""})`);
  const linkedWorkspace = await api("/api/code/workspace", { appId: appC.id });
  check(linkedWorkspace.data?.initialized === true && linkedWorkspace.data?.local_folder?.path === sitePath, "L1 the project now reports the linked folder as its workspace");
  const tree = await api("/api/code/tree?path=.", { appId: appC.id });
  check(tree.data?.items?.some(item => item.path === "notes.md"), "L1 the file tree shows the folder's own files");
  const l1 = await streamAgent("/api/code/ai/studio-agent", agentBody("L1", "Update the heading", "auto_edit"), { appId: appC.id });
  const l1r = l1.final?.data?.result;
  check(l1r?.status === "completed", `L1 agent run completed (${l1r?.status} ${l1r?.blocker_code || ""})`);
  check(fs.readFileSync(path.join(sitePath, "index.html"), "utf8").includes("edited by FELTUS"), "L1 the change is written directly to the folder on disk");
  check(fs.readFileSync(path.join(sitePath, "notes.md"), "utf8") === "# Personal notes\n", "L1 unrelated files are untouched");
  const l1Undo = await api("/api/code/change-set/undo", { method: "POST", appId: appC.id, body: { undo_token: l1r?.applied?.undo_token, confirm: true } });
  check(l1Undo.status === 200 && fs.readFileSync(path.join(sitePath, "index.html"), "utf8").includes("<h1>My local site</h1>"), "L1 Undo restores the file on disk");
  const syncRefused = await api("/api/code/local-sync/import", { method: "POST", appId: appC.id, body: { files: [{ path: "x.txt", content: "x" }] } });
  check(syncRefused.status === 409 && syncRefused.data?.code === "LOCAL_FOLDER_LINKED", "L1 browser sync is not used for an in-place linked folder");
  const unlinkResult = await api("/api/code/local-folder", { method: "POST", appId: appC.id, body: { action: "unlink" } });
  const afterUnlink = await api("/api/code/workspace", { appId: appC.id });
  check(unlinkResult.status === 200 && !afterUnlink.data?.local_folder && fs.existsSync(path.join(sitePath, "index.html")), "L1 unlinking returns to the private workspace and leaves the folder on disk");

  console.log("\n14. Browser folder bridge in a real browser: connect, upload, agent edit, write back");
  const appD = await createApp(`CODE acceptance bridge ${new Date().toISOString().slice(0, 16)}`);
  evidence.apps.push(appD.id);
  const bridgeChromium = await loadPlaywright();
  if (check(Boolean(bridgeChromium), "B1 Playwright Chromium available")) {
    const browser = await bridgeChromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      // The OS folder picker cannot be automated; return a real File System Access directory
      // handle from the origin-private file system instead.
      await context.addInitScript(() => {
        window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("feltus-bridge", { create: true });
      });
      const page = await context.newPage();
      page.on("dialog", dialog => dialog.accept());
      const pageErrors = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await page.goto(`${BASE}/api/code/ui?app_id=${appD.id}`, { waitUntil: "domcontentloaded" });
      await page.evaluate(async () => {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("feltus-bridge", { create: true });
        for (const [name, content] of [["index.html", "<!doctype html>\n<html><body>\n<h1>Bridge site</h1>\n</body></html>\n"], ["styles.css", "h1 { color: #5233d1; }\n"]]) {
          const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
          await writable.write(content);
          await writable.close();
        }
        const modules = await folder.getDirectoryHandle("node_modules", { create: true });
        const writable = await (await modules.getFileHandle("ignored.js", { create: true })).createWritable();
        await writable.write("module.exports = 1;\n");
        await writable.close();
      });
      await page.waitForFunction(() => !/checking access/i.test(document.getElementById("role-badge")?.textContent || "") && document.getElementById("send-ai")?.disabled === false, null, { timeout: 30000 });
      await page.waitForFunction(() => !document.getElementById("local-folder-control")?.hidden, null, { timeout: 15000 });
      await page.click("#local-folder-summary");
      await page.click("#local-bridge-connect");
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !(repoExists(appD.id, "index.html") && repoExists(appD.id, "styles.css"))) await sleep(250);
      check(repoFile(appD.id, "index.html").includes("<h1>Bridge site</h1>") && repoExists(appD.id, "styles.css"), "B1 connecting uploads the folder into the project");
      check(!repoExists(appD.id, "node_modules/ignored.js"), "B1 dependency folders are not uploaded");
      await page.click("#local-folder-summary").catch(() => {});
      await page.fill("#prompt", "[B1] Rename the heading");
      await page.click("#send-ai");
      const readBridge = name => page.evaluate(async fileName => {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("feltus-bridge");
        return (await (await folder.getFileHandle(fileName)).getFile()).text();
      }, name);
      let written = "";
      const writeDeadline = Date.now() + 60000;
      while (Date.now() < writeDeadline) {
        written = await readBridge("index.html").catch(() => "");
        if (written.includes("Bridge site updated")) break;
        await sleep(500);
      }
      check(written.includes("Bridge site updated"), "B1 the agent's applied change is written back to the folder on this computer");
      await page.evaluate(async () => {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("feltus-bridge");
        const writable = await (await folder.getFileHandle("styles.css")).createWritable();
        await writable.write("h1 { color: #17723f; }\n");
        await writable.close();
      });
      await page.click("#local-folder-summary").catch(() => {});
      await page.click("#local-bridge-upload");
      const uploadDeadline = Date.now() + 15000;
      while (Date.now() < uploadDeadline && !repoFile(appD.id, "styles.css").includes("#17723f")) await sleep(250);
      check(repoFile(appD.id, "styles.css").includes("#17723f"), "B1 local edits are uploaded on request");
      check(pageErrors.length === 0, `B1 no page errors${pageErrors.length ? `: ${pageErrors.join(" | ")}` : ""}`);
    } finally {
      await browser.close();
    }
  }

  console.log("\n15. Add a project: import a repository or start from a folder on this computer");
  const importApp = await api("/api/apps", { method: "POST", body: { app_name: `CODE acceptance import ${new Date().toISOString().slice(0, 16)}`, app_type: "other", creation_path: "existing_application", import_source: "repository_url", service_ids: [], continue_setup: false } });
  check(importApp.status === 201 && importApp.data?.app?.setup_data?.import_source === "repository_url", `I1 a project can be added for a repository without the GitHub sign-in app (${importApp.status} ${importApp.data?.error_code || ""})`);
  const importAppId = importApp.data?.app?.id;
  if (importAppId) {
    evidence.apps.push(importAppId);
    const withToken = await api("/api/code/workspace", { method: "POST", appId: importAppId, body: { action: "import_git", repository_url: "https://user:secret-token@github.com/o/r" } });
    check(withToken.status === 400 && withToken.data?.code === "GIT_IMPORT_CREDENTIALS_IN_URL" && !JSON.stringify(withToken.data).includes("secret-token"), `I1 credentials in a repository address are refused and not echoed (${withToken.status} ${withToken.data?.code || ""})`);
    const otherHost = await api("/api/code/workspace", { method: "POST", appId: importAppId, body: { action: "import_git", repository_url: "https://evil.example/o/r" } });
    check(otherHost.status === 400 && otherHost.data?.code === "GIT_IMPORT_HOST_UNSUPPORTED", `I1 other hosts are refused (${otherHost.status} ${otherHost.data?.code || ""})`);
    const outside = await api("/api/code/workspace", { method: "POST", appId: importAppId, body: { action: "import_git", local_path: os.tmpdir() } });
    check(outside.status === 403, `I1 a repository outside the approved folders is refused (${outside.status} ${outside.data?.code || ""})`);
    const notGit = await api("/api/code/workspace", { method: "POST", appId: importAppId, body: { action: "import_git", local_path: path.join(localApprovedRoot, "my-site") } });
    check(notGit.status === 409 && notGit.data?.code === "GIT_IMPORT_NOT_REPOSITORY", `I1 a folder that is not a Git repository is refused (${notGit.status} ${notGit.data?.code || ""})`);
    const imported = await api("/api/code/workspace", { method: "POST", appId: importAppId, body: { action: "import_git", local_path: path.join(localApprovedRoot, "git-site") } });
    check(imported.status === 200 && imported.data?.imported_file_count === 2, `I1 the repository is imported (${imported.status} ${imported.data?.code || ""} ${imported.data?.imported_file_count ?? ""})`);
    check(repoFile(importAppId, "index.html").includes("Imported from Git") && repoExists(importAppId, "src/app.js"), "I1 the repository's files are in the project's private workspace");
    const importedStatus = await api("/api/code/workspace", { appId: importAppId });
    check(importedStatus.data?.initialized === true && importedStatus.data?.git_available === true, "I1 the imported workspace is ready for FELTUS CODE");
    const importedTree = await api("/api/code/tree?path=.", { appId: importAppId });
    check(importedTree.data?.items?.some(item => item.path === "index.html"), "I1 the file tree shows the imported files");
    const again = await api("/api/code/workspace", { method: "POST", appId: importAppId, body: { action: "import_git", local_path: path.join(localApprovedRoot, "git-site") } });
    check(again.status === 409 && again.data?.code === "WORKSPACE_NOT_EMPTY", `I1 importing into a project that has files is refused (${again.status} ${again.data?.code || ""})`);
    check(fs.readFileSync(path.join(localApprovedRoot, "git-site", "index.html"), "utf8").includes("Imported from Git") && (!fs.existsSync(path.join(workspaceRoot, ".imports")) || fs.readdirSync(path.join(workspaceRoot, ".imports")).length === 0), "I1 the source repository is untouched and no temporary clone is left behind");
  }

  const homeChromium = await loadPlaywright();
  if (check(Boolean(homeChromium), "H1 Playwright Chromium available")) {
    const browser = await homeChromium.launch({ headless: true });
    try {
      const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
      const pageErrors = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector(".home-primary-actions [data-add-project]", { timeout: 30000 });
      await page.click(".home-primary-actions [data-add-project]");
      await page.waitForSelector("[data-import-source]", { timeout: 15000 });
      check(new URL(page.url()).pathname === "/apps/import", "H1 Add a project on the home screen opens the add-project page");
      const sources = await page.$$eval("[data-import-source]", nodes => nodes.map(node => node.dataset.importSource));
      check(["repository", "folder", "account"].every(id => sources.includes(id)), `H1 GitHub repository, local folder, and GitHub account are offered (${sources.join(", ")})`);
      check(await page.locator("#import-repository-url").isVisible(), "H1 the repository address field is shown by default");
      await page.fill("#import-repository-url", "https://github.com/acme/storefront");
      check(await page.inputValue("#existing-app-name") === "storefront", "H1 the project name is suggested from the repository");
      await page.fill("#import-repository-url", "https://evil.example/acme/storefront");
      const storefrontName = `CODE acceptance storefront ${stamp}`;
      await page.fill("#existing-app-name", storefrontName);
      await page.click("#existing-app-form [type=submit]");
      await page.waitForFunction(() => (document.getElementById("existing-app-error")?.textContent || "").length > 0, null, { timeout: 30000 });
      const repoError = await page.textContent("#existing-app-error");
      check(/github\.com/.test(repoError) && /was created/.test(repoError), `H1 an unsupported address explains what is accepted and keeps the created project (${repoError.slice(0, 120)})`);
      const createdForRetry = await api("/api/apps");
      const storefront = (Array.isArray(createdForRetry.data) ? createdForRetry.data : []).filter(item => item.app_name === storefrontName);
      storefront.forEach(item => evidence.apps.push(item.id));
      await page.evaluate(() => { document.getElementById("existing-app-error").textContent = ""; });
      await page.click("#existing-app-form [type=submit]");
      await page.waitForFunction(() => (document.getElementById("existing-app-error")?.textContent || "").length > 0, null, { timeout: 30000 });
      const afterRetry = [].concat((await api("/api/apps")).data || []).filter(item => item.app_name === storefrontName);
      check(storefront.length === 1 && afterRetry.length === 1, `H1 retrying reuses the project instead of creating another (${storefront.length} → ${afterRetry.length})`);
      await page.click('[data-import-source="folder"]');
      await page.fill("#existing-app-name", `CODE acceptance folder ${stamp}`);
      await page.click("#existing-app-form [type=submit]");
      await page.waitForURL(/\/code\/[0-9a-f-]{36}\?connect=folder$/, { timeout: 30000 });
      const folderAppId = page.url().match(/\/code\/([0-9a-f-]{36})/)?.[1];
      if (folderAppId) evidence.apps.push(folderAppId);
      check(Boolean(folderAppId), "H1 choosing a folder creates the project and opens FELTUS CODE");
      const frameHandle = await page.waitForSelector(".standalone-code-content iframe", { timeout: 30000 });
      check((await frameHandle.getAttribute("src")).includes("connect=folder"), "H1 FELTUS CODE is asked to open the folder panel");
      const frame = await frameHandle.contentFrame();
      await frame.waitForFunction(() => document.getElementById("local-folder-control")?.open === true, null, { timeout: 30000 });
      check(await frame.evaluate(() => document.getElementById("local-folder-control").open && !document.getElementById("local-folder-control").hidden), "H1 the folder panel is open and ready to choose a folder");
      check(await frame.evaluate(() => !document.getElementById("local-folder-native").hidden && !document.getElementById("local-bridge-connect").closest("[hidden]")), "H1 both the in-place folder list and the browser folder picker are offered");
      const appsAfter = await api("/api/apps");
      const folderApp = (Array.isArray(appsAfter.data) ? appsAfter.data : []).find(item => item.id === folderAppId);
      check(folderApp?.setup_data?.import_source === "local_folder", "H1 the project records that its files come from a local folder");
      check(pageErrors.length === 0, `H1 no page errors${pageErrors.length ? `: ${pageErrors.join(" | ")}` : ""}`);
    } finally {
      await browser.close();
    }
  }

  console.log("\n12. Live preview renders and the app is interactive in a real browser");
  const started = await api("/api/code/preview/start", { method: "POST", appId: appA.id, body: {} });
  const previewOk = check(started.status === 200 && started.data?.preview?.status === "running", `S12 preview reports running only after a health check (${started.status} ${started.data?.preview?.status || started.data?.code || ""})`);
  if (previewOk) {
    const chromium = await loadPlaywright();
    if (!check(Boolean(chromium), "S12 Playwright Chromium available")) return;
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(new URL(started.data.frame_url, BASE).href, { waitUntil: "load" });
      const frame = page.frames().find(item => item !== page.mainFrame() && item.url().includes("/api/code/preview/proxy")) || page.mainFrame();
      await frame.waitForSelector("#order", { timeout: 15000 });
      check((await frame.textContent("#title"))?.includes("Fresh Bakery & Cafe"), "S12 preview shows the applied heading");
      await frame.click("#order");
      await frame.waitForFunction(() => document.getElementById("status")?.textContent.includes("Thanks"), null, { timeout: 5000 });
      check(true, "S12 clicking Order now runs the generated JavaScript");
      await Promise.all([frame.waitForNavigation({ timeout: 10000 }).catch(() => null), frame.click("#about-link")]);
      const aboutFrame = page.frames().find(item => item.url().includes("about.html")) || frame;
      check((await aboutFrame.textContent("#about-title").catch(() => ""))?.includes("About our bakery"), "S12 multi-page navigation reaches about.html");
      check(errors.length === 0, `S12 no runtime errors in the preview${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    } finally {
      await browser.close();
      await api("/api/code/preview/stop", { method: "POST", appId: appA.id, body: {} });
    }
  }
}

try {
  await main();
} catch (error) {
  check(false, `acceptance run aborted: ${error?.stack || error}`);
} finally {
  await stopServer();
  provider.closeAllConnections?.();
  await new Promise(resolve => provider.close(() => resolve()));
}
const failed = results.filter(item => !item.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed${evidence.apps ? ` (disposable apps: ${evidence.apps.join(", ")}; workspaces: ${workspaceRoot})` : ""}`);
process.exitCode = failed.length ? 1 : 0;
