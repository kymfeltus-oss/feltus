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
import { ATTACHMENT_EXTENSIONS, ATTACHMENT_LIMITS, attachmentProblem, createSseParser, escapeHtml, fileExtension, filterThreads, formatBytes, groupThreads, renderMarkdown, speakableText } from "../src/feltus-chat/web/feltus-chat.js";
import { CHAT_ATTACHMENT_LIMITS, CHAT_ATTACHMENT_TYPES } from "../src/feltus-chat/server/attachments.mjs";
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

await test("attachments: the browser checks match the server's types and limits", () => {
  assert.deepEqual([...ATTACHMENT_EXTENSIONS].sort(), Object.keys(CHAT_ATTACHMENT_TYPES).sort(), "the composer accepts exactly the server's types");
  assert.equal(ATTACHMENT_LIMITS.maxBytes, CHAT_ATTACHMENT_LIMITS.maxBytes);
  assert.equal(ATTACHMENT_LIMITS.maxPerMessage, CHAT_ATTACHMENT_LIMITS.maxPerMessage);
  assert.equal(attachmentProblem({ name: "notes.md", size: 10 }), null);
  assert.equal(attachmentProblem({ name: "C:\\fakepath\\data.JSON", size: 10 }), null, "extensions are case-insensitive");
  assert.match(attachmentProblem({ name: "photo.png", size: 10, type: "image/png" }), /^Images can't be read/);
  assert.match(attachmentProblem({ name: "clipboard", size: 10, type: "image/png" }), /^Images can't be read/, "pasted screenshots are reported as images");
  assert.match(attachmentProblem({ name: "report.pdf", size: 10 }), /^PDF files aren't supported/);
  assert.match(attachmentProblem({ name: "Makefile", size: 10 }), /^This file type isn't supported/);
  assert.equal(attachmentProblem({ name: "empty.txt", size: 0 }), "This file is empty.");
  assert.equal(attachmentProblem({ name: "big.txt", size: 2 * 1024 * 1024 }), "Too large (2 MB). The limit is 1 MB.");
  assert.equal(fileExtension("archive.tar.gz"), ".gz");
  assert.equal(fileExtension(".env"), "", "a dotfile has no extension");
  assert.deepEqual([formatBytes(12), formatBytes(1536), formatBytes(1024 * 1024)], ["12 B", "1.5 KB", "1 MB"]);
});

await test("voice: replies are reduced to readable prose before they are spoken", () => {
  assert.equal(speakableText([
    "## Plan", "", "Here is **bold**, __strong__, *italic*, _soft_ and ~~old~~ text with `npm test`.",
    "See [the docs](https://example.com/docs) or https://example.org/x.", "", "```js", "const secret = 42;", "```", "",
    "- item one", "2. item two", "", "| A | B |", "|---|---|", "| 1 | 2 |", "", "> quoted", "---", "![chart](https://x.test/c.png)"
  ].join("\n")), "Plan. Here is bold, strong, italic, soft and old text with npm test. See the docs or link. Code block omitted. item one. item two. A, B. 1, 2. quoted. chart.");
  assert.equal(speakableText("~~~\nunclosed code"), "Code block omitted.", "code is never read out, even mid-stream");
  assert.equal(speakableText("snake_case_name stays intact"), "snake_case_name stays intact.");
  assert.equal(speakableText(""), "");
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
  assert.match(page, /<button id="attach" class="attach-button" type="button" aria-label="Attach files"/, "the composer has an attach button");
  assert.match(page, /<input id="file-input" class="visually-hidden" type="file" multiple/);
  assert.match(page, /<ul id="attachment-tray" class="attachment-tray" aria-label="Files to send" hidden><\/ul>/);
  assert.match(page, /Attach up to 5 text, code, Markdown, CSV, or JSON files \(1 MB each\)/, "the limits are stated in the composer");
  assert.match(page, /<button id="mic" class="mic-button" type="button" aria-label="Start voice input" aria-pressed="false"/, "the composer has a microphone button");
  assert.match(page, /<button id="voice-mode" class="header-button voice-mode" type="button" aria-pressed="false"/, "the header has a Voice mode toggle");
  assert.match(page, /<span id="voice-status" class="voice-status" role="status" aria-live="polite"><\/span>/, "voice status is announced, not alerted");
  assert.match(page, /<button id="stop-speaking" class="continue-button" type="button" hidden>/);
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
const ATTACHMENT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "feltus-chat-ui-attachments-"));
const chatHandler = createFeltusChatHandler({
  tableRequest: (...args) => store.tableRequest(...args),
  getUser: () => ({ id: USER_ID }),
  readBody: async req => { let text = ""; for await (const chunk of req) text += chunk; return JSON.parse(text || "{}"); },
  send: (res, status, data) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(data)); },
  createAI: async () => ai,
  attachmentRoot: ATTACHMENT_ROOT,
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

    // Expected HTTP refusals in the attachment tests show up as console resource errors.
    const dropExpectedResourceErrors = statuses => {
      for (let index = pageErrors.length - 1; index >= 0; index -= 1) {
        if (statuses.some(status => pageErrors[index].includes(`status of ${status}`))) pageErrors.splice(index, 1);
      }
    };
    const attachedPrompt = () => ai.prompts.at(-1).prompt;

    await test("browser: the attach button uploads files with progress, refuses unsupported ones, and sends them with the message", async () => {
      await page.locator("#new-chat").click();
      await page.locator("#empty-state").waitFor();
      const threadsBefore = storedThreads().length;
      await page.locator("#file-input").setInputFiles([
        { name: "plan notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Launch\nShip the beta on Friday.\n") },
        { name: "spec.txt", mimeType: "text/plain", buffer: Buffer.from("Scope: chat uploads.") },
        { name: "photo.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
        { name: "huge.log", mimeType: "text/plain", buffer: Buffer.alloc(ATTACHMENT_LIMITS.maxBytes + 10, 97) }
      ]);
      const tray = page.locator("#attachment-tray");
      await tray.locator(".attachment-chip.ready", { hasText: "plan notes.md" }).waitFor();
      await tray.locator(".attachment-chip.ready", { hasText: "spec.txt" }).waitFor();
      assert.equal(storedThreads().length, threadsBefore + 1, "files attached together share one new chat");
      const image = tray.locator(".attachment-chip.error", { hasText: "photo.png" });
      assert.match(await image.locator(".attachment-detail").textContent(), /^Images can't be read by the FELTUS AI model yet\./);
      assert.equal(await image.getByRole("button", { name: /^Retry/ }).count(), 0, "an unsupported file is not retryable");
      assert.match(await tray.locator(".attachment-chip.error", { hasText: "huge.log" }).textContent(), /Too large \(1 MB\)\. The limit is 1 MB\./);
      await page.locator("#prompt").fill("Summarize the attached plan");
      assert.equal(await page.locator("#send").isDisabled(), true, "failed files hold the message back");
      await image.getByRole("button", { name: "Remove photo.png" }).click();
      await tray.getByRole("button", { name: "Remove huge.log" }).click();
      assert.equal(await page.locator("#send").isDisabled(), false);
      await page.locator("#send").click();
      const user = page.locator(".message.user").last();
      await user.locator(".message-attachments .attachment-chip", { hasText: "plan notes.md" }).waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      assert.equal(await tray.isHidden(), true, "the composer tray is cleared after sending");
      assert.deepEqual(await user.locator(".attachment-name").allTextContents(), ["plan notes.md", "spec.txt"]);
      assert.equal(await user.locator(".bubble").textContent(), "Summarize the attached plan");
      assert.match(attachedPrompt(), /CURRENT USER PROMPT\nSummarize the attached plan\n\nATTACHED FILES[\s\S]*--- FILE: plan notes\.md \(text\/markdown[\s\S]*Ship the beta on Friday\.[\s\S]*--- FILE: spec\.txt/, "the model received the file text");
      const threadId = new URL(page.url()).searchParams.get("thread");
      assert.deepEqual(storedMessages(threadId)[0].usage.attachments.map(file => file.name), ["plan notes.md", "spec.txt"]);
      await page.reload();
      await page.locator(".message.user .attachment-chip").first().waitFor();
      assert.deepEqual(await page.locator(".message.user .attachment-name").allTextContents(), ["plan notes.md", "spec.txt"], "attachments reload from storage");
    });

    await test("browser: a failed upload shows its error and Retry uploads it again", async () => {
      let failures = 1;
      await page.route("**/attachments?name=*", route => {
        if (failures-- > 0) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "CHAT_STORAGE", error: "Storage is busy. Try again." }) });
        return route.continue();
      });
      await page.locator("#file-input").setInputFiles([{ name: "retry.csv", mimeType: "text/csv", buffer: Buffer.from("a,b\n1,2\n") }]);
      const chip = page.locator("#attachment-tray .attachment-chip", { hasText: "retry.csv" });
      await chip.locator(".attachment-detail", { hasText: "Storage is busy. Try again." }).waitFor();
      assert.equal(await page.locator("#send").isDisabled(), true);
      await chip.getByRole("button", { name: "Retry retry.csv" }).click();
      await page.locator("#attachment-tray .attachment-chip.ready", { hasText: "retry.csv" }).waitFor();
      await page.unroute("**/attachments?name=*");
      // A file the server refuses (not UTF-8 text) is reported and is not retryable.
      await page.locator("#file-input").setInputFiles([{ name: "latin1.txt", mimeType: "text/plain", buffer: Buffer.from([0x63, 0x61, 0x66, 0xe9]) }]);
      const refused = page.locator("#attachment-tray .attachment-chip.error", { hasText: "latin1.txt" });
      await refused.locator(".attachment-detail", { hasText: "That file isn't UTF-8 text." }).waitFor();
      assert.equal(await refused.getByRole("button", { name: /^Retry/ }).count(), 0);
      await refused.getByRole("button", { name: "Remove latin1.txt" }).click();
      // Removing an uploaded, unsent file deletes it on the server.
      const threadId = new URL(page.url()).searchParams.get("thread");
      const recordsFor = () => fs.readdirSync(path.join(ATTACHMENT_ROOT, USER_ID, threadId)).length;
      const before = recordsFor();
      await page.locator("#attachment-tray").getByRole("button", { name: "Remove retry.csv" }).click();
      const deadline = Date.now() + 3000;
      while (recordsFor() === before && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(recordsFor(), before - 1, "the unsent upload was removed from storage");
      assert.equal(await page.locator("#attachment-tray").isHidden(), true);
      dropExpectedResourceErrors([503, 415]);
    });

    await test("browser: files can be dropped onto the page or pasted, and sent without text", async () => {
      await page.locator("#new-chat").click();
      await page.locator("#empty-state").waitFor();
      await page.evaluate(() => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(["region,total\nwest,10\n"], "q3 sales.csv", { type: "text/csv" }));
        document.dispatchEvent(new DragEvent("dragenter", { dataTransfer: transfer, bubbles: true, cancelable: true }));
        window.__overlayShown = !document.getElementById("drop-overlay").hidden;
        document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      });
      assert.equal(await page.evaluate(() => window.__overlayShown), true, "dragging files over the page shows the drop target");
      assert.equal(await page.locator("#drop-overlay").isHidden(), true, "the drop target hides after the drop");
      await page.locator("#attachment-tray .attachment-chip.ready", { hasText: "q3 sales.csv" }).waitFor();
      await page.evaluate(() => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(["const ready = true;\n"], "snippet.js", { type: "text/javascript" }));
        document.getElementById("prompt").dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      });
      await page.locator("#attachment-tray .attachment-chip.ready", { hasText: "snippet.js" }).waitFor();
      assert.equal(await page.locator("#prompt").inputValue(), "", "pasting files does not paste text");
      assert.equal(await page.locator("#send").isDisabled(), false, "files alone can be sent");
      await page.locator("#send").click();
      const user = page.locator(".message.user").last();
      await user.locator(".attachment-chip", { hasText: "snippet.js" }).waitFor();
      await page.locator("#send").waitFor({ state: "visible" });
      assert.equal(await user.locator(".bubble").isHidden(), true, "a files-only message shows just its files");
      await page.waitForFunction(() => document.querySelector("#chat-title").textContent === "q3 sales.csv");
      assert.match(attachedPrompt(), /CURRENT USER PROMPT\n\(The user attached files without a message\. Review them and respond helpfully\.\)\n\nATTACHED FILES[\s\S]*region,total\nwest,10[\s\S]*const ready = true;/);
    });

    // ----- Voice: SpeechRecognition and speechSynthesis are replaced with scripted mocks. -----
    const speechMocks = () => {
      window.__voiceLog = [];
      window.__recognitions = [];
      class MockRecognition {
        constructor() { this.continuous = true; this.interimResults = false; window.__recognitions.push(this); }
        start() { this.running = true; window.__voiceLog.push("start"); }
        stop() { window.__voiceLog.push("stop"); this.running = false; setTimeout(() => this.onend?.(), 0); }
        abort() { window.__voiceLog.push("abort"); this.running = false; setTimeout(() => { this.onerror?.({ error: "aborted" }); this.onend?.(); }, 0); }
      }
      window.SpeechRecognition = MockRecognition;
      window.webkitSpeechRecognition = MockRecognition;
      const result = (text, isFinal) => Object.assign([{ transcript: text, confidence: 0.9 }], { isFinal });
      window.__say = (text, { final = true } = {}) => {
        const recognition = window.__recognitions.at(-1);
        recognition.onresult({ resultIndex: 0, results: [result(text, final)] });
        if (final) { recognition.running = false; recognition.onend(); }
      };
      window.__recognitionError = error => {
        const recognition = window.__recognitions.at(-1);
        recognition.running = false;
        recognition.onerror({ error });
        recognition.onend();
      };
      window.__spoken = [];
      window.__cancelled = 0;
      // Like real browsers, cancel() ends the current utterance with an "interrupted" error and onend.
      const synth = {
        current: null,
        speak(utterance) { this.current = utterance; window.__spoken.push(utterance.text); },
        cancel() { window.__cancelled += 1; const utterance = this.current; this.current = null; utterance?.onerror?.({ error: "interrupted" }); utterance?.onend?.(); },
        finish() { const utterance = this.current; this.current = null; utterance?.onend?.(); }
      };
      Object.defineProperty(window, "speechSynthesis", { configurable: true, get: () => synth });
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
    };
    const voiceContext = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    await voiceContext.addInitScript(speechMocks);
    const voicePage = await voiceContext.newPage();
    voicePage.on("pageerror", error => pageErrors.push(error.message));
    voicePage.on("console", message => { if (message.type() === "error") pageErrors.push(message.text()); });
    await voicePage.goto(`${base}/chat`);
    await voicePage.locator("#empty-state").waitFor();
    const mic = voicePage.locator("#mic");
    const listeningNow = async () => (await mic.getAttribute("aria-pressed")) === "true";
    const spoken = () => voicePage.evaluate(() => window.__spoken);
    const cancelled = () => voicePage.evaluate(() => window.__cancelled);

    await test("browser voice: dictation streams speech into the composer and toggles the listening state", async () => {
      await voicePage.locator("#prompt").fill("Please");
      await mic.click();
      assert.equal(await listeningNow(), true);
      assert.equal(await mic.getAttribute("aria-label"), "Stop voice input");
      assert.match(await mic.getAttribute("class"), /\blistening\b/);
      assert.equal(await voicePage.locator("#voice-status").textContent(), "Listening…");
      assert.deepEqual(await voicePage.evaluate(() => { const r = window.__recognitions.at(-1); return [r.continuous, r.interimResults]; }), [false, true]);
      await voicePage.evaluate(() => window.__say("summarize the", { final: false }));
      assert.equal(await voicePage.locator("#prompt").inputValue(), "Please summarize the", "interim speech appears as it is heard");
      await voicePage.evaluate(() => window.__say("summarize the release plan"));
      assert.equal(await voicePage.locator("#prompt").inputValue(), "Please summarize the release plan");
      assert.equal(await listeningNow(), false, "listening ends with the utterance");
      assert.equal(await mic.getAttribute("aria-label"), "Start voice input");
      assert.equal(await voicePage.locator("#voice-bar").isHidden(), true);
      assert.equal(await voicePage.locator(".message").count(), 0, "outside voice mode dictation is never sent automatically");
      assert.equal(await voicePage.locator("#send").isDisabled(), false);
      await mic.click();
      assert.equal(await listeningNow(), true);
      await mic.click();
      await voicePage.waitForFunction(() => document.getElementById("mic").getAttribute("aria-pressed") === "false");
      assert.equal((await voicePage.evaluate(() => window.__voiceLog)).at(-1), "stop", "clicking again stops listening");
      assert.equal(await voicePage.locator("#prompt").inputValue(), "Please summarize the release plan", "stopping keeps what was said");
      assert.equal(await voicePage.locator(".message").count(), 0);
      await voicePage.locator("#prompt").fill("");
    });

    await test("browser voice: Voice mode sends a spoken message and reads the completed reply aloud", async () => {
      await voicePage.locator("#voice-mode").click();
      assert.equal(await voicePage.locator("#voice-mode").getAttribute("aria-pressed"), "true");
      assert.equal(await listeningNow(), true, "voice mode starts listening");
      await voicePage.evaluate(() => window.__say("Explain the voice plan"));
      await voicePage.locator(".message.assistant .code-block").waitFor();
      await voicePage.waitForFunction(() => window.__spoken.length === 1);
      assert.equal(await voicePage.locator(".message.user .bubble").textContent(), "Explain the voice plan", "the utterance was sent through the normal send path");
      assert.equal(storedMessages(new URL(voicePage.url()).searchParams.get("thread")).length, 2);
      assert.deepEqual(await spoken(), ["Here is bold text about Explain the voice plan. Code block omitted. item one. item two."], "the full reply is spoken as plain prose, after streaming completes");
      assert.equal(await voicePage.locator("#stop-speaking").isVisible(), true, "Stop speaking is shown while audio plays");
      assert.equal(await voicePage.locator("#voice-status").textContent(), "Speaking…");
      assert.equal(await listeningNow(), false, "the microphone is off while FELTUS speaks");
      await voicePage.evaluate(() => window.speechSynthesis.finish());
      assert.equal(await voicePage.locator("#stop-speaking").isHidden(), true);
      assert.equal(await listeningNow(), true, "hands-free: listening resumes after the reply is read");
    });

    await test("browser voice: Stop speaking, recording again, and switching chats cancel speech", async () => {
      await voicePage.evaluate(() => window.__say("Second question"));
      await voicePage.waitForFunction(() => window.__spoken.length === 2);
      let before = await cancelled();
      await voicePage.locator("#stop-speaking").click();
      assert.ok(await cancelled() > before, "Stop speaking cancels speech synthesis");
      assert.equal(await voicePage.locator("#stop-speaking").isHidden(), true);
      assert.equal(await listeningNow(), false, "a cancelled reply does not reopen the microphone");
      assert.equal(await voicePage.locator("#voice-mode").getAttribute("aria-pressed"), "true", "voice mode stays on");

      const assistant = voicePage.locator(".message.assistant").first();
      await assistant.hover();
      await assistant.getByRole("button", { name: "Read aloud" }).click();
      assert.equal((await spoken()).at(-1), "Here is bold text about Explain the voice plan. Code block omitted. item one. item two.", "Listen reads a completed reply");
      assert.equal(await voicePage.locator("#stop-speaking").isVisible(), true);
      before = await cancelled();
      await mic.click();
      assert.ok(await cancelled() > before, "starting to record cancels speech");
      assert.equal(await voicePage.locator("#stop-speaking").isHidden(), true);
      assert.equal(await listeningNow(), true);
      await mic.click();
      await voicePage.waitForFunction(() => document.getElementById("mic").getAttribute("aria-pressed") === "false");

      await assistant.hover();
      await assistant.getByRole("button", { name: "Read aloud" }).click();
      assert.equal(await voicePage.locator("#stop-speaking").isVisible(), true);
      before = await cancelled();
      const currentThread = new URL(voicePage.url()).searchParams.get("thread");
      await voicePage.locator(".thread-item:not([aria-current='page']) .thread-link").first().click();
      await voicePage.waitForFunction(id => new URLSearchParams(location.search).get("thread") !== id, currentThread);
      assert.ok(await cancelled() > before, "switching chats cancels speech");
      assert.equal(await voicePage.locator("#stop-speaking").isHidden(), true);
      assert.equal(await listeningNow(), false, "switching chats stops listening");
      await voicePage.locator("#voice-mode").click();
      assert.equal(await voicePage.locator("#voice-mode").getAttribute("aria-pressed"), "false");
      assert.equal(await voicePage.locator(".message.assistant").first().getByRole("button", { name: "Read aloud" }).count(), 1, "completed replies offer Listen");
    });

    await test("browser voice: unsupported speech recognition and a blocked microphone degrade gracefully", async () => {
      await mic.click();
      await voicePage.evaluate(() => window.__recognitionError("not-allowed"));
      assert.equal(await voicePage.locator("#voice-status").textContent(), "Microphone access is blocked. Allow the microphone for this site to talk to FELTUS.");
      assert.match(await voicePage.locator("#voice-status").getAttribute("class"), /\berror\b/);
      assert.equal(await listeningNow(), false);

      const plainContext = await browser.newContext({ viewport: { width: 1280, height: 820 } });
      await plainContext.addInitScript(() => {
        for (const name of ["SpeechRecognition", "webkitSpeechRecognition"]) {
          try { delete window[name]; } catch {}
          if (window[name]) Object.defineProperty(window, name, { configurable: true, value: undefined });
        }
      });
      const plain = await plainContext.newPage();
      plain.on("pageerror", error => pageErrors.push(error.message));
      plain.on("console", message => { if (message.type() === "error") pageErrors.push(message.text()); });
      await plain.goto(`${base}/chat`);
      await plain.locator("#empty-state").waitFor();
      assert.equal(await plain.evaluate(() => Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)), false);
      await plain.locator("#mic").click();
      assert.equal(await plain.locator("#voice-status").textContent(), "Voice input isn't supported in this browser. Try Chrome or Edge, or type your message.");
      assert.equal(await plain.locator("#voice-bar").isVisible(), true);
      assert.equal(await plain.locator("#mic").getAttribute("aria-pressed"), "false");
      await plain.locator("#voice-mode").click();
      assert.match(await plain.locator("#voice-status").textContent(), /^Voice input isn't supported in this browser, so type your messages\./);
      await plain.locator("#prompt").fill("Typing still works");
      assert.equal(await plain.locator("#send").isDisabled(), false, "the status never blocks typing or sending");
      await plainContext.close();
      await voiceContext.close();
    });

    await test("browser: no page errors were raised", async () => {
      assert.deepEqual(pageErrors, []);
    });
  }
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(ATTACHMENT_ROOT, { recursive: true, force: true });
}

const failed = results.filter(result => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
