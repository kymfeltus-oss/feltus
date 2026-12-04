// FELTUS Chat Phase B UI tests.
//
// 1. Unit tests of the browser module's pure helpers (markdown rendering and its safety,
//    SSE parsing across chunk boundaries, thread grouping and search).
// 2. Wiring checks: /chat is served after the sign-in check and linked from the workspace bar.
// 3. A real headless Chromium session against the real /chat page and the real /api/chat
//    handler (in-memory owner-only storage, scripted streaming model) exercising every control:
//    streaming, markdown, code Copy, Stop, Regenerate, Edit & resend, the model selector,
//    custom instructions, New chat, search, rename, delete, the collapsible sidebar, and a
//    mobile layout. Nothing outside this process is contacted.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createFeltusChatHandler } from "../src/feltus-chat/server/routes.mjs";
import { createSseParser, escapeHtml, filterThreads, groupThreads, renderMarkdown } from "../src/feltus-chat/web/feltus-chat.js";
import { createChatStore, scriptedAI } from "./feltus-chat-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IN_CI = ["1", "true"].includes(String(process.env.CI || "").toLowerCase()) || Boolean(process.env.GITHUB_ACTIONS);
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

// ----- 1. Pure helpers -----------------------------------------------------------------------
await test("markdown: headings, emphasis, lists, quotes, tables, links, and inline code", () => {
  const html = renderMarkdown([
    "# Title", "Some **bold**, *italic*, ~~gone~~ and `a < b` text.", "", "- one", "- two", "", "3. three", "4. four", "",
    "> quoted", "", "| A | B |", "|---|---|", "| 1 | 2 |", "", "See [docs](https://example.com/docs) or https://example.org."
  ].join("\n"));
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>, <em>italic<\/em>, <del>gone<\/del> and <code>a &lt; b<\/code>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<ol start="3"><li>three<\/li><li>four<\/li><\/ol>/);
  assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
  assert.match(html, /<table><thead><tr><th>A<\/th><th>B<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody><\/table>/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer nofollow">docs<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.org"[^>]*>https:\/\/example\.org<\/a>\./, "bare URLs link without trailing punctuation");
});

await test("markdown: fenced code blocks get a language label and a Copy button, contents escaped", () => {
  const html = renderMarkdown("Before\n```js\nif (a < b && c) { return \"<b>\"; }\n```\nAfter");
  assert.match(html, /<div class="code-block"><div class="code-header"><span>js<\/span><button class="code-copy" type="button" data-copy-code aria-label="Copy code">/);
  assert.match(html, /<pre><code class="language-js">if \(a &lt; b &amp;&amp; c\) \{ return &quot;&lt;b&gt;&quot;; \}<\/code><\/pre>/);
  assert.match(html, /<p>Before<\/p>[\s\S]*<p>After<\/p>/);
  assert.match(renderMarkdown("```python\nprint(1)"), /<code class="language-python">print\(1\)<\/code>/, "an unclosed fence (still streaming) renders as code");
  assert.match(renderMarkdown("```\n**not bold**\n```"), /<code>\*\*not bold\*\*<\/code>/, "nothing inside code is formatted");
});

await test("markdown: hostile input never produces executable markup", () => {
  const attacks = [
    "<img src=x onerror=alert(1)>",
    "<script>alert(1)</script>",
    "[x](javascript:alert(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](https://ok.example\" onmouseover=\"alert(1))",
    "**<svg onload=alert(1)>**",
    "`</code><script>alert(1)</script>`",
    "| <b onclick=x> | b |\n|---|---|\n| <i> | j |"
  ];
  for (const attack of attacks) {
    const html = renderMarkdown(attack);
    assert.doesNotMatch(html, /<(?:img|script|svg|iframe|b|i)[\s>]/i, `no raw tags from: ${attack}`);
    assert.doesNotMatch(html, /href="(?:javascript|data):/i, `no unsafe link from: ${attack}`);
    assert.doesNotMatch(html, /\son\w+="/i, `no event handler attribute from: ${attack}`);
  }
  assert.equal(escapeHtml(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
});

await test("SSE parser: events split across arbitrary chunk boundaries arrive whole and in order", () => {
  const stream = 'event: message.created\ndata: {"message":{"id":"m1"}}\n\n: ping\n\nevent: token\ndata: {"text":"Hel"}\n\nevent: token\ndata: {"text":"lo"}\n\r\nevent: done\ndata: {"message":{"id":"m2"}}\n\n';
  for (const size of [1, 2, 5, 17, stream.length]) {
    const events = [];
    const push = createSseParser(event => events.push(event));
    for (let index = 0; index < stream.length; index += size) push(stream.slice(index, index + size));
    assert.deepEqual(events.map(event => event.event), ["message.created", "token", "token", "done"], `chunk size ${size}`);
    assert.equal(events.filter(event => event.event === "token").map(event => event.data.text).join(""), "Hello");
  }
});

await test("thread list: grouped by recency, newest first, and searchable by title", () => {
  const now = new Date("2026-12-03T15:00:00");
  const threads = [
    { id: "a", title: "Old plan", updated_at: "2026-09-01T10:00:00" },
    { id: "b", title: "Today chat", updated_at: "2026-12-03T09:00:00" },
    { id: "c", title: "Yesterday chat", updated_at: "2026-12-02T09:00:00" },
    { id: "d", title: "This week", updated_at: "2026-11-29T09:00:00" },
    { id: "e", title: "Newest today", updated_at: "2026-12-03T14:00:00" }
  ];
  assert.deepEqual(groupThreads(threads, now).map(group => [group.label, group.threads.map(thread => thread.id)]),
    [["Today", ["e", "b"]], ["Yesterday", ["c"]], ["Previous 7 days", ["d"]], ["Older", ["a"]]]);
  assert.deepEqual(filterThreads(threads, "  CHAT ").map(thread => thread.id), ["b", "c"]);
  assert.equal(filterThreads(threads, "").length, 5);
});

// ----- 2. Wiring -------------------------------------------------------------------------------
await test("wiring: /chat is served only after the sign-in check, and the workspace bar links to it", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const gate = server.indexOf("if (IS_PRODUCTION && !session) {");
  const served = server.indexOf("if (await serveFeltusChatPage(req, res, url)) {");
  assert.ok(gate > -1 && served > gate, "the chat page is served after the authentication gate");
  assert.match(server.slice(gate, served), /isFeltusChatPageRequest\(req, url\)[\s\S]*?Location: "\/"/, "signed-out visitors are sent to sign in");
  assert.match(server, /const FELTUS_CHAT_ASSETS = Object\.freeze\(\{\s*"feltus-chat\.css": "text\/css; charset=utf-8",\s*"feltus-chat\.js": "text\/javascript; charset=utf-8"\s*\}\);/, "only the two chat assets are served");
  const shell = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(shell, /<a href="\/chat" data-nav-section="chat"><span aria-hidden="true">✦<\/span>FELTUS Chat<\/a>/, "sidebar link (full page load, not the SPA router)");
  assert.match(shell, /<a href="\/chat" data-nav-section="chat"><span aria-hidden="true">✦<\/span>Chat<\/a>/, "mobile link");
  const page = fs.readFileSync(path.join(root, "src", "feltus-chat", "web", "index.html"), "utf8");
  assert.match(page, /<link rel="stylesheet" href="\/chat-assets\/feltus-chat\.css">/);
  assert.match(page, /<script type="module" src="\/chat-assets\/feltus-chat\.js"><\/script>/);
  assert.doesNotMatch(page, /<script>(?!\s*<\/script>)/, "no inline scripts");
});

// ----- 3. Browser ----------------------------------------------------------------------------
function playwrightBrowsersRoot() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0") return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  return path.join(os.homedir(), ".cache", "ms-playwright");
}
function chromiumInstalled(packageDir) {
  try {
    const browsers = JSON.parse(fs.readFileSync(path.join(packageDir, "browsers.json"), "utf8")).browsers || [];
    const revision = browsers.find(browser => browser.name === "chromium-headless-shell")?.revision || browsers.find(browser => browser.name === "chromium")?.revision;
    return Boolean(revision) && ["chromium_headless_shell", "chromium"].some(prefix => fs.existsSync(path.join(playwrightBrowsersRoot(), `${prefix}-${revision}`)));
  } catch {
    return false;
  }
}
async function loadPlaywright() {
  for (const name of ["playwright", "playwright-core"]) {
    try { const module = await import(name); return module.chromium || module.default?.chromium; } catch {}
  }
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE_PATH) candidates.push(process.env.PLAYWRIGHT_MODULE_PATH);
  const globalRoot = (process.platform === "win32"
    ? spawnSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), ["/d", "/s", "/c", "npm root -g"], { encoding: "utf8", windowsHide: true })
    : spawnSync("npm", ["root", "-g"], { encoding: "utf8" })).stdout?.trim();
  if (globalRoot) candidates.push(path.join(globalRoot, "playwright-core"), path.join(globalRoot, "playwright"));
  const npxCache = process.platform === "win32" ? path.join(process.env.LOCALAPPDATA || "", "npm-cache", "_npx") : path.join(os.homedir(), ".npm", "_npx");
  try { for (const entry of fs.readdirSync(npxCache)) candidates.push(path.join(npxCache, entry, "node_modules", "playwright-core")); } catch {}
  for (const dir of candidates.filter(dir => fs.existsSync(path.join(dir, "package.json")))) {
    const coreDir = path.basename(dir) === "playwright" && fs.existsSync(path.join(dir, "node_modules", "playwright-core")) ? path.join(dir, "node_modules", "playwright-core") : dir;
    if (!chromiumInstalled(coreDir)) continue;
    try {
      const module = createRequire(pathToFileURL(path.join(coreDir, "package.json")))(coreDir);
      if (module?.chromium) return module.chromium;
    } catch {}
  }
  return null;
}

const USER_ID = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const regenerations = new Map();
const reply = (prompt, options) => {
  const current = /CURRENT USER PROMPT\n([\s\S]*)$/.exec(prompt)?.[1] || "";
  // A long answer stops at the token budget twice before finishing.
  if (current.includes("LONG")) return { tokens: ["## Long answer\n\n", "The first part runs until the budget, which"], done_reason: "length" };
  if (current.startsWith("Continue your previous reply")) {
    return /continues further/.test(prompt)
      ? { tokens: [" and finishes here."], done_reason: "stop" }
      : { tokens: [" continues further"], finish_reason: "length" };
  }
  if (current.includes("SLOW")) return Array.from({ length: 400 }, (_, index) => `word${index} `);
  if (current.includes("XSS")) return ['<img src=x onerror="window.__xss=1"> and ', "[click](javascript:window.__xss=2) ", "<script>window.__xss=3</script>"];
  const count = (regenerations.get(current) || 0) + 1;
  regenerations.set(current, count);
  if (count > 1) return [`Regenerated answer ${count} `, `for: ${current}`];
  return [`Here is **bold** text about ${current}.\n\n`, "```js\n", "const answer = 42;\n", "```\n\n", "- item one\n", "- item two"];
};
const store = createChatStore();
store.as(USER_ID);
const ai = scriptedAI([reply], { models: ["llama3:8b", "qwen2.5-coder:7b"], delayMs: 12 });
const chatHandler = createFeltusChatHandler({
  tableRequest: (...args) => store.tableRequest(...args),
  getUser: () => ({ id: USER_ID }),
  readBody: async req => { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text || "{}"); },
  send: (res, status, data) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(data)); },
  createAI: async () => ai,
  env: { FELTUS_AI_MODEL: "llama3:8b", FELTUS_AI_RATE_LIMIT_MAX: "unlimited" }
});
const STATIC = {
  "/chat": ["src/feltus-chat/web/index.html", "text/html; charset=utf-8"],
  "/chat-assets/feltus-chat.css": ["src/feltus-chat/web/feltus-chat.css", "text/css; charset=utf-8"],
  "/chat-assets/feltus-chat.js": ["src/feltus-chat/web/feltus-chat.js", "text/javascript; charset=utf-8"],
  "/brand/feltus-logo-horizontal.png": ["src/assets/brand/logo/feltus-logo-horizontal.png", "image/png"],
  "/brand/feltus-logo-stacked.png": ["src/assets/brand/logo/feltus-logo-stacked.png", "image/png"]
};
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(fs.readFileSync(path.join(root, file)));
    return;
  }
  if (await chatHandler(req, res, url)) return;
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end('{"error":"Route not found."}');
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const chromium = await loadPlaywright();
let browser = null;
const storedThreads = () => store.tables.feltus_chat_threads;
const storedMessages = threadId => store.tables.feltus_chat_messages.filter(message => message.thread_id === threadId).sort((a, b) => a.created_at.localeCompare(b.created_at));
try {
  if (!chromium) {
    const reason = "Playwright Chromium is not installed (npx playwright install chromium).";
    if (IN_CI) console.log(`SKIP browser checks: ${reason}`);
    else results.push({ name: `browser checks (${reason})`, ok: false }), console.error(`FAIL browser checks: ${reason}`);
  } else {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("console", message => { if (message.type() === "error") pageErrors.push(message.text()); });
    await page.goto(`${base}/chat`);
    let firstThreadId;

    await test("browser: the page loads an empty chat with the model selector filled", async () => {
      await page.locator("#empty-state").waitFor();
      assert.equal(await page.locator("#chat-title").textContent(), "New chat");
      assert.equal((await page.locator("#thread-list").textContent()).trim(), "Your chats will appear here.");
      await page.waitForFunction(() => document.querySelectorAll("#model-select option").length === 3);
      assert.deepEqual(await page.locator("#model-select option").allTextContents(), ["Auto (llama3:8b)", "llama3:8b", "qwen2.5-coder:7b"]);
      assert.equal(await page.locator("#send").isDisabled(), true, "Send is disabled with an empty prompt");
    });

    await test("browser: a message streams in with formatted markdown and a code block", async () => {
      await page.locator("#prompt").fill("Explain the plan");
      await page.locator("#prompt").press("Enter");
      const assistant = page.locator(".message.assistant").last();
      await assistant.locator(".code-block").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      assert.equal(await page.locator(".message.user .bubble").textContent(), "Explain the plan");
      assert.equal(await assistant.locator("strong").textContent(), "bold");
      assert.equal(await assistant.locator(".code-header span").first().textContent(), "js");
      assert.equal(await assistant.locator("pre code").textContent(), "const answer = 42;");
      assert.equal(await assistant.locator("li").count(), 2);
      assert.equal(await page.locator(".cursor").count(), 0, "the streaming cursor is gone once done");
      await page.waitForFunction(() => document.querySelector("#chat-title").textContent === "Explain the plan");
      assert.match(page.url(), /\/chat\?thread=[0-9a-f-]{36}$/, "the URL points at the new chat");
      firstThreadId = new URL(page.url()).searchParams.get("thread");
      assert.equal(await page.locator(".thread-item[aria-current='page'] .thread-link").textContent(), "Explain the plan");
      assert.equal(storedMessages(firstThreadId).length, 2);
    });

    await test("browser: the code block Copy button copies exactly the code", async () => {
      const button = page.locator(".message.assistant .code-copy").last();
      await button.click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "const answer = 42;");
      assert.equal(await button.locator("span").textContent(), "Copied");
    });

    await test("browser: Regenerate replaces the last reply without duplicating the question", async () => {
      const assistant = page.locator(".message.assistant").last();
      await assistant.hover();
      await assistant.getByRole("button", { name: "Regenerate response" }).click();
      await page.locator(".message.assistant").last().getByText("Regenerated answer 2").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      assert.equal(await page.locator(".message").count(), 2);
      assert.deepEqual(storedMessages(firstThreadId).map(message => message.role), ["user", "assistant"]);
      assert.match(storedMessages(firstThreadId)[1].content, /^Regenerated answer 2/);
    });

    await test("browser: Edit & resend rewrites the question and its answer", async () => {
      const user = page.locator(".message.user").first();
      await user.hover();
      await user.getByRole("button", { name: "Edit message" }).click();
      const box = page.locator(".edit-box textarea");
      await box.fill("Explain the revised plan");
      await page.locator(".edit-box").getByRole("button", { name: "Send" }).click();
      await page.locator(".message.assistant").last().getByText("about Explain the revised plan").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      assert.equal(await page.locator(".message").count(), 2);
      assert.equal(await page.locator(".message.user .bubble").textContent(), "Explain the revised plan");
      assert.deepEqual(storedMessages(firstThreadId).map(message => message.content.slice(0, 24)), ["Explain the revised plan", "Here is **bold** text ab"]);
    });

    await test("browser: the per-chat model and custom instructions are sent and remembered", async () => {
      await page.locator("#model-select").selectOption("qwen2.5-coder:7b");
      await page.locator("#open-instructions").click();
      await page.locator("#instructions-input").fill("Use bullet points.");
      assert.equal(await page.locator("#instructions-count").textContent(), "18 / 4000");
      await page.locator("#instructions-save").click();
      assert.equal(await page.locator("#instructions-dot").isVisible(), true, "a dot marks a chat with instructions");
      await page.locator("#prompt").fill("Second turn");
      await page.locator("#send").click();
      await page.locator(".message.assistant").nth(1).getByText("about Second turn").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      const call = ai.prompts.at(-1);
      assert.equal(call.options.model, "qwen2.5-coder:7b");
      assert.match(call.options.systemPrompt, /Use bullet points\.$/);
      await page.reload();
      await page.locator(".message.assistant").nth(1).waitFor();
      assert.equal(await page.locator("#model-select").inputValue(), "qwen2.5-coder:7b", "the model choice survives a reload");
      assert.equal(await page.locator("#instructions-dot").isVisible(), true);
      assert.equal(await page.locator(".message").count(), 4, "the conversation reloads from storage");
    });

    await test("browser: Stop generating ends the stream and keeps the partial reply marked Stopped", async () => {
      await page.locator("#prompt").fill("SLOW please");
      await page.locator("#prompt").press("Enter");
      await page.locator("#stop").waitFor({ state: "visible" });
      assert.equal(await page.locator("#send").isVisible(), false, "Send is replaced by Stop while streaming");
      await page.locator(".message.assistant").last().getByText("word3").waitFor();
      await page.locator("#stop").click();
      await page.locator(".message.assistant").last().getByText("Stopped").waitFor();
      assert.equal(await page.locator("#send").isVisible(), true);
      const partial = await page.locator(".message.assistant").last().locator(".bubble").textContent();
      assert.ok(!partial.includes("word399"), "the reply really stopped early");
      const deadline = Date.now() + 5000;
      while (storedMessages(firstThreadId).at(-1)?.status !== "interrupted" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(storedMessages(firstThreadId).at(-1).status, "interrupted", "the server stored the partial reply as interrupted");
      assert.equal(await page.locator(".message.user").last().getByRole("button", { name: "Edit message" }).count(), 1, "controls return after stopping");
    });

    await test("browser: model output cannot inject markup or scripts", async () => {
      await page.locator("#prompt").fill("XSS test");
      await page.locator("#prompt").press("Enter");
      await page.locator(".message.assistant").last().getByText("and [click]").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      const bubble = page.locator(".message.assistant").last().locator(".bubble");
      assert.equal(await bubble.locator("img, script, a").count(), 0);
      assert.equal(await page.evaluate(() => window.__xss), undefined);
      assert.match(await bubble.textContent(), /<img src=x onerror=/, "the attempt is shown as text");
    });

    await test("browser: New chat, search, rename, and delete in the sidebar", async () => {
      await page.locator("#new-chat").click();
      await page.locator("#empty-state").waitFor();
      assert.equal(new URL(page.url()).search, "");
      assert.equal(await page.locator("#model-select").inputValue(), "", "a new chat starts on Auto");
      assert.equal(await page.locator("#instructions-dot").isVisible(), false, "a new chat has no instructions");
      await page.locator(".suggestion").first().click();
      await page.locator(".message.assistant .code-block").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      await page.waitForFunction(() => document.querySelectorAll(".thread-item").length === 2);
      // Edit & resend does not retitle a chat, so the first chat keeps its first-message title.
      await page.locator("#thread-search").fill("PLAN");
      assert.deepEqual(await page.locator(".thread-link").allTextContents(), ["Explain the plan"], "search is case-insensitive and filters by title");
      await page.locator("#thread-search").fill("zzz-no-match");
      assert.equal((await page.locator("#thread-list").textContent()).trim(), "No chats match your search.");
      await page.locator("#thread-search").fill("");
      const active = page.locator(".thread-item[aria-current='page']");
      await active.hover();
      await active.getByRole("button", { name: /^Rename / }).click();
      await page.locator(".thread-rename").fill("Renamed topic");
      await page.locator(".thread-rename").press("Enter");
      await page.locator(".thread-link", { hasText: "Renamed topic" }).waitFor();
      assert.equal(await page.locator("#chat-title").textContent(), "Renamed topic");
      const renamedId = new URL(page.url()).searchParams.get("thread");
      assert.equal(storedThreads().find(thread => thread.id === renamedId).title, "Renamed topic");
      page.once("dialog", dialog => dialog.accept());
      const renamed = page.locator(".thread-item", { hasText: "Renamed topic" });
      await renamed.hover();
      await renamed.getByRole("button", { name: "Delete Renamed topic" }).click();
      await page.locator(".thread-link", { hasText: "Renamed topic" }).waitFor({ state: "detached" });
      assert.equal(storedThreads().some(thread => thread.id === renamedId), false);
      assert.equal(store.tables.feltus_chat_messages.some(message => message.thread_id === renamedId), false);
      assert.equal(await page.locator("#chat-title").textContent(), "New chat", "deleting the open chat returns to a new chat");
      await page.locator(".thread-link", { hasText: "Explain the plan" }).click();
      await page.locator(".message").first().waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), firstThreadId, "opening a chat from the sidebar loads it");
    });

    await test("browser: the sidebar collapses and reopens", async () => {
      await page.locator("#collapse-sidebar").click();
      assert.equal(await page.locator("#chat-app").getAttribute("data-sidebar"), "closed");
      assert.equal(await page.locator("#sidebar").isVisible(), false);
      await page.locator("#open-sidebar").click();
      assert.equal(await page.locator("#chat-app").getAttribute("data-sidebar"), "open");
      assert.equal(await page.locator("#sidebar").isVisible(), true);
    });

    await test("browser: the mobile layout overlays the sidebar and never scrolls sideways", async () => {
      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
      mobile.on("pageerror", error => pageErrors.push(error.message));
      await mobile.goto(`${base}/chat?thread=${firstThreadId}`);
      await mobile.locator(".message").first().waitFor();
      assert.equal(await mobile.locator("#chat-app").getAttribute("data-sidebar"), "closed", "the sidebar starts closed on a phone");
      assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no horizontal scrolling");
      await mobile.locator("#open-sidebar").click();
      assert.equal(await mobile.locator("#sidebar-scrim").isVisible(), true);
      await mobile.locator("#sidebar-scrim").click({ position: { x: 370, y: 400 } });
      assert.equal(await mobile.locator("#chat-app").getAttribute("data-sidebar"), "closed");
      const composer = await mobile.locator("#composer").boundingBox();
      assert.ok(composer && composer.x >= 0 && composer.x + composer.width <= 391, "the composer fits the screen");
      await mobile.close();
    });

    await test("browser: a reply cut off at the token budget offers Continue generating and joins seamlessly", async () => {
      await page.locator("#new-chat").click();
      await page.locator("#prompt").fill("LONG answer please");
      await page.locator("#prompt").press("Enter");
      await page.locator("#continue-bar").waitFor({ state: "visible" });
      assert.equal(await page.locator("#continue-generating").textContent().then(text => text.trim()), "Continue generating");
      const assistant = page.locator(".message.assistant");
      assert.equal(await assistant.count(), 1);
      assert.equal(await assistant.locator("h2").textContent(), "Long answer");
      const threadId = new URL(page.url()).searchParams.get("thread");
      assert.equal(ai.prompts.at(-1).options.numPredict, 2048, "the UI's request uses the 2048-token budget");

      await page.locator("#continue-generating").click();
      await page.locator("#stop").waitFor({ state: "visible" }).catch(() => {});
      await assistant.last().getByText("continues further").waitFor();
      await page.locator("#continue-bar").waitFor({ state: "visible" });
      assert.equal(await assistant.count(), 1, "the continuation streams into the same bubble");
      assert.match(await assistant.locator(".bubble p").textContent(), /^The first part runs until the budget, which continues further$/, "no gap, no repeated text");

      await page.locator("#continue-generating").click();
      await assistant.last().getByText("finishes here.").waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      assert.equal(await page.locator("#continue-bar").isVisible(), false, "the button disappears once the reply is complete");
      assert.equal(await assistant.count(), 1);
      assert.equal(await assistant.locator(".bubble p").textContent(), "The first part runs until the budget, which continues further and finishes here.");
      const stored = storedMessages(threadId);
      assert.deepEqual(stored.map(message => [message.role, message.usage?.truncated === true, Boolean(message.usage?.continuation_of)]), [
        ["user", false, false], ["assistant", true, false], ["assistant", true, true], ["assistant", false, true]
      ]);

      await assistant.hover();
      await assistant.getByRole("button", { name: "Copy message" }).click();
      // The Windows clipboard reports line breaks as CRLF.
      assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"), "## Long answer\n\nThe first part runs until the budget, which continues further and finishes here.", "Copy copies the whole joined reply");

      await page.reload();
      await page.locator(".message.assistant").first().waitFor();
      assert.equal(await page.locator(".message.assistant").count(), 1, "after a reload the pieces still show as one reply");
      assert.equal(await page.locator("#continue-bar").isVisible(), false);
    });

    await test("browser: no page errors were raised", async () => {
      assert.deepEqual(pageErrors, []);
    });
  }
} finally {
  await browser?.close();
  server.close();
}

const failed = results.filter(result => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
