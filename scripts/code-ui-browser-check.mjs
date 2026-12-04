#!/usr/bin/env node
// FELTUS CODE browser UI check.
//
// Opens the local FELTUS CODE workspace (/code) in headless Chromium at desktop and
// narrow viewports and checks the embedded /api/code/ui iframe for:
//   - working sidebar and panel controls, with the composer inside the viewport
//   - readable foreground/background contrast on "Run agent" and "Preview my app"
//   - a submitted prompt stays cleared when the agent stream fails, and the thread
//     shows the exact error with a Retry button (turn.error, HTTP error, network drop)
//   - workspace boot retries and cancellation of an agent execution after reconnect
//   - cancellation of Preview startup and dependency installation
//   - file conflict recovery, draft confirmations, and closing file tabs
//   - remaining-change review, exact checkpoint selection, and the Builds handoff
//   - search recovery, selection handoff, assistant retries, and keyboard workspace actions
//   - browser-folder read failures and retry before Build
//
// Agent requests are intercepted in the browser, so the check never calls the AI model
// and never changes workspace files. It only runs against a loopback host.
//
// Playwright is not a project dependency. The check uses an existing install, found in
// this order: the project's node_modules, PLAYWRIGHT_MODULE_PATH, the global npm root,
// then the local npx cache (newest version whose Chromium build is installed).
// In CI (CI or GITHUB_ACTIONS set), a missing Playwright/Chromium or server is a SKIP
// with exit 0. Locally, every precondition and assertion is enforced.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const BASE_URL = new URL(process.env.FELTUS_CODE_UI_URL || "http://127.0.0.1:8080");
const CODE_PATH = process.env.FELTUS_CODE_UI_PATH || "/code";
const IN_CI = ["1", "true"].includes(String(process.env.CI || "").toLowerCase()) || Boolean(process.env.GITHUB_ACTIONS);
const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "narrow", width: 960, height: 800 },
  { name: "mobile", width: 390, height: 844 }
];
const MIN_CONTRAST = 4.5;
const UI_EXECUTION_ID = "11111111-2222-4333-8444-555555555555";
const failures = [];

function skipOrFail(reason) {
  if (IN_CI) {
    console.log(`SKIP FELTUS CODE browser UI check: ${reason}`);
    process.exit(0);
  }
  console.error(`FAIL FELTUS CODE browser UI check: ${reason}`);
  process.exit(1);
}

function check(condition, message) {
  if (condition) console.log(`  ok   ${message}`);
  else {
    console.error(`  FAIL ${message}`);
    failures.push(message);
  }
}

if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(BASE_URL.hostname)) {
  console.error(`FAIL refusing to run against non-local host ${BASE_URL.host}; this check is local-only.`);
  process.exit(1);
}

function playwrightBrowsersRoot() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== "0") return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  return path.join(os.homedir(), ".cache", "ms-playwright");
}

function chromiumRevision(packageDir) {
  try {
    const browsers = JSON.parse(fs.readFileSync(path.join(packageDir, "browsers.json"), "utf8")).browsers || [];
    return browsers.find(browser => browser.name === "chromium-headless-shell")?.revision || browsers.find(browser => browser.name === "chromium")?.revision || null;
  } catch {
    return null;
  }
}

function chromiumInstalled(packageDir) {
  const revision = chromiumRevision(packageDir);
  if (!revision) return false;
  const root = playwrightBrowsersRoot();
  return ["chromium_headless_shell", "chromium"].some(prefix => fs.existsSync(path.join(root, `${prefix}-${revision}`)));
}

function versionKey(packageDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")).version.split(".").map(part => Number.parseInt(part, 10) || 0);
  } catch {
    return [0];
  }
}

function compareVersions(a, b) {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference) return difference;
  }
  return 0;
}

async function loadPlaywright() {
  for (const name of ["playwright", "playwright-core"]) {
    try {
      const module = await import(name);
      return { chromium: module.chromium || module.default?.chromium, source: name };
    } catch {}
  }
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE_PATH) candidates.push(process.env.PLAYWRIGHT_MODULE_PATH);
  const globalRoot = (process.platform === "win32"
    ? spawnSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"), ["/d", "/s", "/c", "npm root -g"], { encoding: "utf8", windowsHide: true })
    : spawnSync("npm", ["root", "-g"], { encoding: "utf8" })).stdout?.trim();
  if (globalRoot) candidates.push(path.join(globalRoot, "playwright-core"), path.join(globalRoot, "playwright"));
  const npxCache = process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA || "", "npm-cache", "_npx")
    : path.join(os.homedir(), ".npm", "_npx");
  try {
    for (const entry of fs.readdirSync(npxCache)) candidates.push(path.join(npxCache, entry, "node_modules", "playwright-core"));
  } catch {}
  const usable = candidates
    .filter(dir => fs.existsSync(path.join(dir, "package.json")))
    .map(dir => {
      const coreDir = path.basename(dir) === "playwright" ? path.join(dir, "node_modules", "playwright-core") : dir;
      return fs.existsSync(path.join(coreDir, "package.json")) ? coreDir : dir;
    })
    .filter(chromiumInstalled)
    .sort((a, b) => compareVersions(versionKey(b), versionKey(a)));
  for (const dir of usable) {
    try {
      const require = createRequire(pathToFileURL(path.join(dir, "package.json")));
      const module = require(dir);
      if (module?.chromium) return { chromium: module.chromium, source: `${dir} (v${versionKey(dir).join(".")})` };
    } catch {}
  }
  return null;
}

function parseColor(value) {
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)/i.exec(String(value || ""));
  if (!match) return null;
  const alphaText = match[4];
  const alpha = alphaText === undefined ? 1 : alphaText.endsWith("%") ? Number.parseFloat(alphaText) / 100 : Number.parseFloat(alphaText);
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: alpha };
}

function luminance({ r, g, b }) {
  const [red, green, blue] = [r, g, b].map(channel => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground, background) {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

// Computed colours for an element: its text colour and the first opaque background found
// on the element or its ancestors (alpha-blended over white when partially transparent).
async function elementColors(frame, selector) {
  return frame.evaluate(target => {
    const element = document.querySelector(target);
    if (!element) return null;
    const style = getComputedStyle(element);
    const backgrounds = [];
    for (let node = element; node; node = node.parentElement) {
      const nodeStyle = getComputedStyle(node);
      backgrounds.push({ color: nodeStyle.backgroundColor, image: nodeStyle.backgroundImage });
    }
    backgrounds.push({ color: getComputedStyle(document.documentElement).backgroundColor, image: "none" });
    return { color: style.color, ownBackground: style.backgroundColor, ownImage: style.backgroundImage, backgrounds, text: element.textContent.trim(), visible: element.getClientRects().length > 0 };
  }, selector);
}

function effectiveBackground(backgrounds) {
  let base = { r: 255, g: 255, b: 255, a: 1 };
  const layers = [];
  for (const layer of backgrounds) {
    const color = parseColor(layer.color);
    if (color && color.a > 0) {
      layers.push(color);
      if (color.a >= 1) break;
    }
  }
  for (const layer of layers.reverse()) {
    base = {
      r: layer.r * layer.a + base.r * (1 - layer.a),
      g: layer.g * layer.a + base.g * (1 - layer.a),
      b: layer.b * layer.a + base.b * (1 - layer.a),
      a: 1
    };
  }
  return base;
}

async function checkContrast(frame, selector, label) {
  const colors = await elementColors(frame, selector);
  check(Boolean(colors), `${label} (${selector}) exists`);
  if (!colors) return;
  const foreground = parseColor(colors.color);
  const ownBackground = parseColor(colors.ownBackground);
  const background = effectiveBackground(colors.backgrounds);
  const ratio = foreground ? contrastRatio(foreground, background) : 0;
  check(Boolean(foreground) && foreground.a > 0, `${label} text colour is opaque (${colors.color})`);
  check(Boolean(ownBackground) && ownBackground.a > 0, `${label} has its own non-transparent background (${colors.ownBackground})`);
  check(colors.color !== colors.ownBackground, `${label} foreground and background differ`);
  check(ratio >= MIN_CONTRAST, `${label} contrast ${ratio.toFixed(2)}:1 >= ${MIN_CONTRAST}:1 (${colors.color} on ${colors.ownBackground})`);
}

async function checkNoOverflow(frame, label) {
  const metrics = await frame.evaluate(() => {
    const root = document.documentElement;
    const composer = document.querySelector(".chat-composer");
    const rect = composer?.getBoundingClientRect();
    const children = composer ? [...composer.children].map(child => ({ id: child.id || child.className, right: child.getBoundingClientRect().right })) : [];
    return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, innerWidth: window.innerWidth, composerRight: rect?.right ?? null, composerWidth: rect?.width ?? null, children };
  });
  check(metrics.scrollWidth <= metrics.clientWidth, `${label}: no horizontal overflow (scrollWidth ${metrics.scrollWidth} <= clientWidth ${metrics.clientWidth})`);
  check(metrics.composerRight !== null && metrics.composerRight <= metrics.innerWidth, `${label}: .chat-composer right edge ${metrics.composerRight?.toFixed(1)} <= innerWidth ${metrics.innerWidth}`);
  for (const child of metrics.children) {
    check(child.right <= (metrics.composerRight ?? 0) + 0.5, `${label}: composer control ${child.id} stays inside the composer (right ${child.right.toFixed(1)})`);
  }
}

async function checkWorkspaceNavigation(page, frame, viewport) {
  const sidebar = frame.locator("#code-sidebar");
  const sidebarToggle = frame.locator("#toggle-sidebar");
  const panelToggle = frame.locator("#toggle-panel");
  const panelTabs = frame.locator("#panel-tabs");
  check(await sidebar.isVisible() === (viewport.width > 760), "sidebar starts open on wide screens and closes on mobile");
  if (!(await sidebar.isVisible())) await sidebarToggle.click();
  check(await frame.locator('#code-project-list [aria-current="page"]').count() === 1, "sidebar shows the active coding project");
  await frame.locator("#new-code-workspace").click();
  const createDialog = page.getByRole("dialog", { name: "New Coding Workspace" });
  await createDialog.getByRole("button", { name: "Close", exact: true }).click();
  await sidebarToggle.click();
  check(!(await sidebar.isVisible()) && await sidebarToggle.getAttribute("aria-expanded") === "false", "sidebar toggle hides the sidebar and updates its accessible state");

  if (!(await panelTabs.isVisible())) await panelToggle.click();
  await panelTabs.locator('[data-workspace-tab="changes"]').click();
  check(await frame.locator("#pane-changes").isVisible() && await frame.locator("#pane-chat").isVisible(), "Review displays changes alongside the conversation");
  await frame.locator("#close-panel").click();
  check(!(await frame.locator("#pane-changes").isVisible()) && await panelToggle.getAttribute("aria-expanded") === "false", "close panel returns the workspace to chat");
  await panelToggle.click();
  await panelTabs.getByRole("button", { name: "Files" }).click();
  check(await frame.locator("#tree").isVisible(), "Files opens the existing file tree");
  check(await frame.locator("#code").isVisible(), "Files opens the existing editor");
  await frame.locator("#close-panel").click();
  if (viewport.width > 760) await sidebarToggle.click();
  if (viewport.width > 850) await panelToggle.click();
}

async function respondToConfirmation(page, button, accept) {
  const pending = page.waitForEvent("dialog");
  const click = button.click();
  const dialog = await pending;
  const message = dialog.message();
  if (accept) await dialog.accept();
  else await dialog.dismiss();
  await click;
  return message;
}

async function checkEditorDraftSafety(page, frame) {
  const context = page.context();
  const sourcePath = "index.html";
  const notesPath = "notes.txt";
  const checkpoint = "c".repeat(40);
  const latestHash = "c".repeat(64);
  const latestContent = "<h1>Latest saved version</h1>\n";
  const files = new Map([
    [sourcePath, { content: "<h1>Original</h1>\n", sha256: "a".repeat(64) }],
    [notesPath, { content: "Saved notes\n", sha256: "f".repeat(64) }]
  ]);
  const writes = [];
  const reads = [];
  const applies = [];
  const undos = [];
  const restores = [];
  const routes = {
    "**/api/code/tree?**": route => route.fulfill({ json: { ok: true, items: [...files.keys()].map(path => ({ name: path, path, type: "file" })) } }),
    "**/api/code/file?**": route => {
      const request = route.request();
      if (request.method() === "GET") {
        const path = new URL(request.url()).searchParams.get("path");
        reads.push(path);
        return route.fulfill({ json: { ok: true, ...files.get(path) } });
      }
      const body = request.postDataJSON();
      writes.push(body);
      if (writes.length === 1) {
        files.set(sourcePath, { content: "<h1>Saved outside the editor</h1>\n", sha256: "b".repeat(64) });
        return route.fulfill({ status: 409, json: { ok: false, code: "FILE_WRITE_CONFLICT", error: "File changed since it was opened." } });
      }
      const sha256 = "d".repeat(64);
      files.set(body.path, { content: body.content, sha256 });
      return route.fulfill({ json: { ok: true, sha256 } });
    },
    "**/api/code/change-set/apply?**": route => {
      applies.push(route.request().postDataJSON());
      files.set(sourcePath, { content: "<h1>Applied change</h1>\n", sha256: "e".repeat(64) });
      return route.fulfill({ json: { ok: true, result: { summary: "Applied the fixture change", undo_token: "fixture-undo", applied: [{ type: "update", path: sourcePath }] } } });
    },
    "**/api/code/change-set/undo?**": route => {
      undos.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, result: { summary: "the fixture change" } } });
    },
    "**/api/code/git/log?**": route => route.fulfill({ json: { ok: true, stdout: `${checkpoint}\t2026-01-01\tFixture checkpoint` } }),
    "**/api/code/checkpoints?**": route => route.fulfill({ json: { ok: true, checkpoints: [] } }),
    "**/api/code/checkpoint/restore?**": route => {
      restores.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, paths: [sourcePath] } });
    },
    "**/api/code/preview/status?**": route => route.fulfill({ json: { ok: true, preview: { status: "stopped", available: true, errors: [] } } })
  };
  for (const [pattern, handler] of Object.entries(routes)) await context.route(pattern, handler);
  try {
    const filesPane = frame.locator('#panel-tabs [data-workspace-tab="code"]');
    const reviewPane = frame.locator('#panel-tabs [data-workspace-tab="changes"]');
    const editor = frame.locator("#code");
    const activeFile = frame.locator("#active-file");
    const tabs = frame.locator("#file-tabs");
    const tab = path => tabs.locator(".file-tab", { hasText: path });
    const closeTab = path => tabs.getByRole("button", { name: `Close ${path}`, exact: true });
    const openFile = async path => {
      await frame.locator("#tree .tree-item", { hasText: path }).click();
      await frame.locator("#active-file", { hasText: path }).waitFor({ state: "visible" });
    };
    const conflictDraft = "<h1>Unsaved draft</h1>\n";
    const compare = frame.getByRole("button", { name: "Compare with saved file" });
    const reload = frame.getByRole("button", { name: "Reload saved file" });
    const save = frame.locator("#save");
    await filesPane.click();
    await frame.locator("#refresh-tree").click();
    await openFile(sourcePath);
    await editor.fill(conflictDraft);
    await save.click();
    await compare.waitFor({ state: "visible" });
    check(await reload.isVisible() && await editor.inputValue() === conflictDraft, "File write conflict preserves the draft and offers Compare and Reload");
    await compare.click();
    await frame.locator("#pane-terminal").waitFor({ state: "visible" });
    const output = await frame.locator("#output").innerText();
    check(output.includes("-<h1>Saved outside the editor</h1>") && output.includes("+<h1>Unsaved draft</h1>"), "Compare shows the saved-to-draft diff");
    await filesPane.click();
    const readsBeforeDismissal = reads.length;
    const reloadMessage = await respondToConfirmation(page, reload, false);
    check(reloadMessage.includes(sourcePath) && await editor.inputValue() === conflictDraft && reads.length === readsBeforeDismissal, "Declining reload keeps the draft without reloading");
    files.set(sourcePath, { content: latestContent, sha256: latestHash });
    await respondToConfirmation(page, reload, true);
    await reload.waitFor({ state: "hidden" });
    check(await editor.inputValue() === latestContent && !(await compare.isVisible()) && await save.isDisabled(), "Confirmed reload reads the latest content and clears the draft and conflict");
    await editor.fill("<h1>Saved after reloading</h1>\n");
    await save.click();
    await frame.locator("#status", { hasText: `Saved ${sourcePath}` }).waitFor({ state: "visible" });
    check(writes.at(-1)?.expected_sha256 === latestHash, "The next save uses the reloaded source hash");

    await openFile(notesPath);
    await closeTab(notesPath).click();
    check(await closeTab(notesPath).count() === 0 && (await activeFile.innerText()).startsWith(sourcePath), "Closing a clean active tab activates its neighbor");
    await openFile(notesPath);
    await editor.fill("Notes draft\n");
    const closeMessage = await respondToConfirmation(page, closeTab(notesPath), false);
    check(closeMessage.includes(notesPath) && await editor.inputValue() === "Notes draft\n", "Declining to close a dirty tab keeps its draft");
    await respondToConfirmation(page, closeTab(notesPath), true);
    check(await closeTab(notesPath).count() === 0 && (await activeFile.innerText()).startsWith(sourcePath), "Confirming dirty tab close discards the draft and activates the adjacent tab");

    await editor.fill("Draft on the changed file\n");
    await openFile(notesPath);
    const notesDraft = "Unrelated notes draft\n";
    await editor.fill(notesDraft);
    await reviewPane.click();
    const apply = frame.locator("#apply-all");
    const applyMessage = await respondToConfirmation(page, apply, false);
    check(applyMessage.includes(sourcePath) && !applyMessage.includes(notesPath) && applies.length === 0, "Apply asks to discard only drafts on selected paths and cancellation sends no mutation");
    await filesPane.click();
    await tab(sourcePath).click();
    check(await editor.inputValue() === "Draft on the changed file\n", "Declining Apply keeps the affected draft");
    await reviewPane.click();
    await respondToConfirmation(page, apply, true);
    await frame.locator("#status", { hasText: "1 reviewed change(s) applied" }).waitFor({ state: "visible" });
    await filesPane.click();
    await tab(sourcePath).click();
    check(applies.length === 1 && await editor.inputValue() === "<h1>Applied change</h1>\n", "Confirmed Apply replaces the affected draft with the applied file");
    await editor.fill("Draft before undo\n");
    await tab(notesPath).click();
    check(await editor.inputValue() === notesDraft, "Apply retains unrelated open drafts");

    await reviewPane.click();
    const undo = frame.locator("#undo-changes");
    const undoMessage = await respondToConfirmation(page, undo, false);
    check(undoMessage.includes(sourcePath) && undoMessage.includes(notesPath) && undos.length === 0, "Undo lists every dirty open file and cancellation sends no mutation");
    await filesPane.click();
    await tab(notesPath).click();
    const keptNotes = await editor.inputValue() === notesDraft;
    await tab(sourcePath).click();
    check(keptNotes && await editor.inputValue() === "Draft before undo\n", "Declining Undo keeps the open drafts");
    await reviewPane.click();
    await respondToConfirmation(page, undo, true);
    await frame.locator("#status", { hasText: "Undid the fixture change" }).waitFor({ state: "visible" });
    check(undos.length === 1 && undos[0].confirm === true && await tabs.locator(".file-tab").count() === 0, "Confirmed Undo sends the mutation and clears the approved drafts");

    await filesPane.click();
    await openFile(notesPath);
    await editor.fill("Draft before restore\n");
    await reviewPane.click();
    const restore = frame.locator("#checkpoint-list").getByRole("button", { name: "Restore", exact: true });
    const restoreMessage = await respondToConfirmation(page, restore, false);
    check(restoreMessage.includes(notesPath) && restores.length === 0, "Checkpoint restore lists unsaved drafts and cancellation sends no mutation");
    await filesPane.click();
    check(await editor.inputValue() === "Draft before restore\n", "Declining checkpoint restore keeps the draft");
    await reviewPane.click();
    await respondToConfirmation(page, restore, true);
    await frame.locator("#status", { hasText: "Restored 1 file(s) from checkpoint" }).waitFor({ state: "visible" });
    await filesPane.click();
    check(restores.length === 1 && restores[0].commit === checkpoint && restores[0].confirm === true && await editor.isDisabled(), "Confirmed checkpoint restore sends the mutation and clears the editor");
    await openFile(sourcePath);
    await closeTab(sourcePath).click();
    check(await tabs.locator(".file-tab").count() === 0 && await editor.isDisabled() && await editor.inputValue() === "", "Closing the last tab clears and disables the editor");
  } finally {
    for (const [pattern, handler] of Object.entries(routes)) await context.unroute(pattern, handler);
  }
}

async function checkWorkflowCompletion(page, frame) {
  const context = page.context();
  const proposal = { id: UI_EXECUTION_ID, summary: "Update two files", operations: [
    { id: "heading", type: "update", path: "index.html", content: "<h1>Welcome</h1>" },
    { id: "notes", type: "update", path: "notes.txt", content: "Updated notes\n" }
  ] };
  const executionRequests = [];
  const reviewed = [];
  const applied = [];
  const appliedRequests = [];
  const staged = [];
  const checkpoints = [];
  const gitEvents = [];
  const chosenPath = "src/new.js";
  const unrelatedPath = "docs/notes -> old.md";
  const blueprint = { id: "fixture-blueprint", version: 3, state_hash: "fixture-state" };
  const commit = "e".repeat(40);
  let gitIndex = [];
  let stageMode = "different-paths";
  let artifact = null;
  const routes = {
    "**/api/code/ai/studio-agent?**": route => route.fulfill({
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      body: sseBody([
        ["thread.started", { execution_id: UI_EXECUTION_ID }],
        ["turn.completed", { execution_id: UI_EXECUTION_ID, status: "awaiting_approval", result: {
          execution_id: UI_EXECUTION_ID, status: "awaiting_approval", pending_approval: { change_set: proposal }
        } }]
      ])
    }),
    "**/api/code/change-set/review?**": route => {
      const { change_set: changeSet } = route.request().postDataJSON();
      reviewed.push(changeSet);
      return route.fulfill({ json: { ok: true, result: {
        ...changeSet,
        operations: changeSet.operations.map(operation => ({ ...operation, before_content: `Source at review ${reviewed.length}` }))
      } } });
    },
    "**/api/code/change-set/apply?**": route => {
      const request = route.request().postDataJSON();
      const { selected_ids: ids } = request;
      appliedRequests.push(request);
      applied.push(...ids);
      return route.fulfill({ json: { ok: true, result: {
        summary: "Applied the selection", undo_token: "fixture-partial-undo", applied: proposal.operations.filter(operation => ids.includes(operation.id))
      } } });
    },
    "**/api/code/ai/execution?**": route => {
      executionRequests.push(new URL(route.request().url()).searchParams.get("execution_id"));
      return route.fulfill({ json: { ok: true, execution: {
        execution_id: UI_EXECUTION_ID, status: "awaiting_approval",
        applied: { ids: applied }, result: { pending_approval: { change_set: proposal } }
      } } });
    },
    "**/api/code/git/status?**": route => {
      gitEvents.push("status");
      const rows = ["## main", ` M "${unrelatedPath}"`];
      if (!gitIndex.includes(chosenPath) && !checkpoints.length) rows.push("?? src/");
      for (const path of gitIndex) rows.push(`A  ${path}`);
      return route.fulfill({ json: { ok: true, stdout: `${rows.join("\n")}\n` } });
    },
    "**/api/code/tree?**": route => {
      if (new URL(route.request().url()).searchParams.get("path") !== "src") return route.continue();
      return route.fulfill({ json: { ok: true, items: [{ name: "new.js", path: chosenPath, type: "file" }] } });
    },
    "**/api/code/file?**": route => route.fulfill({ json: { ok: true, content: "Updated notes\n" } }),
    "**/api/code/checkpoints?**": route => route.fulfill({ json: { ok: true, checkpoints: [] } }),
    "**/api/code/git/stage?**": route => {
      gitEvents.push("stage");
      const { paths } = route.request().postDataJSON();
      staged.push(paths);
      if (stageMode === "extra-in-index") gitIndex = [...paths, "unexpected.js"];
      else if (stageMode === "matches") gitIndex = paths;
      return route.fulfill({ json: { ok: true, paths: stageMode === "different-paths" ? ["unexpected.js"] : paths } });
    },
    "**/api/code/git/checkpoint?**": route => {
      gitEvents.push("checkpoint");
      checkpoints.push(route.request().postDataJSON());
      gitIndex = [];
      return route.fulfill({ json: { ok: true, commit } });
    },
    "**/api/code/preview/status?**": route => route.fulfill({ json: { ok: true, preview: { status: "stopped", available: true, errors: [] } } }),
    "**/api/apps/*/state": route => route.fulfill({ json: { ok: true, latest_blueprint: blueprint } }),
    "**/api/apps/*/environments": route => route.fulfill({ json: { ok: true, environments: [{ kind: "staging", available_artifact: artifact }] } }),
    "**/api/code/release-readiness?**": route => route.fulfill({ json: { ok: true, readiness: { state: "READY", build_eligibility: { eligible: true } } } })
  };
  for (const [pattern, handler] of Object.entries(routes)) await context.route(pattern, handler);
  try {
    await frame.locator("#close-panel").click();
    await frame.locator('.composer-modes button[data-ai-mode="Build"]').click();
    await frame.locator("#prompt").fill("Update two files and review them separately.");
    await frame.locator("#send-ai").click();
    await frame.getByRole("checkbox", { name: "Select notes.txt" }).uncheck();
    await respondToConfirmation(page, frame.locator("#apply-selected"), true);
    await frame.locator("#status", { hasText: "1 reviewed change(s) applied" }).waitFor({ state: "visible" });
    const reviewRemaining = frame.getByRole("button", { name: "Review remaining changes" });
    check(await reviewRemaining.isVisible() && applied.join() === "heading", "Partial apply keeps a Review remaining changes action in Review");
    await reviewRemaining.click();
    await frame.locator("#change-files", { hasText: "notes.txt" }).waitFor({ state: "visible" });
    check(executionRequests.join() === UI_EXECUTION_ID && reviewed.length === 2 && reviewed.at(-1).execution_id === UI_EXECUTION_ID && reviewed.at(-1).operations.map(operation => operation.id).join() === "notes", "Review remaining changes reads the execution and re-reviews only unapplied operations");
    check(await frame.locator("#change-files .change-card").count() === 1 && await frame.getByRole("checkbox", { name: "Select notes.txt" }).isChecked(), "Refreshed review displays only the remaining file");
    await respondToConfirmation(page, frame.locator("#apply-all"), true);
    await frame.locator("#status", { hasText: "1 reviewed change(s) applied" }).waitFor({ state: "visible" });
    const lastApply = appliedRequests.at(-1);
    check(appliedRequests.length === 2 && lastApply.selected_ids.join() === "notes" && lastApply.change_set.operations.length === 2 && !(await reviewRemaining.isVisible()), "Applying the remainder sends only its ID and retains the original scope for subset validation");
    await frame.locator('#panel-tabs [data-workspace-tab="changes"]').click();

    await frame.locator("#create-checkpoint").click();
    const review = frame.locator("#checkpoint-review");
    const included = review.getByRole("checkbox", { name: chosenPath, exact: true });
    const excluded = review.getByRole("checkbox", { name: unrelatedPath, exact: true });
    const create = review.getByRole("button", { name: "Stage and create checkpoint" });
    await review.waitFor({ state: "visible" });
    check(await included.isChecked() && await excluded.isChecked(), "Manual checkpoint lists exact file paths checked by default, including files under a new directory");
    await included.uncheck();
    await excluded.uncheck();
    check(await create.isDisabled() && await review.getByText("Select at least one file.", { exact: true }).isVisible(), "Checkpoint confirmation is disabled with zero selected paths");
    await included.check();

    const confirmations = [];
    const answerCheckpoint = async dialog => {
      if (dialog.type() === "prompt") await dialog.accept("UI fixture checkpoint");
      else { confirmations.push(dialog.message()); await dialog.accept(); }
    };
    page.on("dialog", answerCheckpoint);
    try {
      await create.click();
      await review.getByText(/Git staged different paths/).waitFor({ state: "visible" });
      check(staged.length === 1 && checkpoints.length === 0, "A stage response that differs from the selection blocks checkpoint creation");
      stageMode = "extra-in-index";
      await create.click();
      await review.getByText(/The Git staged files do not match your selection/).waitFor({ state: "visible" });
      check(staged.length === 2 && checkpoints.length === 0, "An unexpected file in the full staged index blocks checkpoint creation");
      gitIndex = [];
      stageMode = "matches";
      await create.click();
      await frame.locator("#status", { hasText: `Checkpoint ${commit} created.` }).waitFor({ state: "visible" });
    } finally {
      page.off("dialog", answerCheckpoint);
    }
    check(staged.length === 3 && staged.every(paths => paths.join() === chosenPath) && confirmations.every(message => message.includes(chosenPath) && !message.includes(unrelatedPath)), "Manual checkpoint confirms and stages only the selected file");
    check(checkpoints.length === 1 && checkpoints[0].confirm === true && gitEvents.slice(gitEvents.lastIndexOf("stage") + 1, gitEvents.indexOf("checkpoint")).includes("status"), "Checkpoint creation follows stage and full-index verification");

    await frame.locator('#panel-tabs [data-workspace-tab="launch"]').click();
    const builds = frame.getByRole("link", { name: "Open Builds" });
    const appId = new URL(frame.url()).searchParams.get("app_id");
    check(await builds.isVisible() && await builds.getAttribute("href") === `/apps/${encodeURIComponent(appId)}/builds` && await frame.locator("#send-testing").isDisabled(), "Launch offers the app-scoped Builds link while a verified artifact is missing");
    artifact = { id: "fixture-artifact", blueprint_id: blueprint.id };
    await frame.locator("#refresh-version").click();
    await builds.waitFor({ state: "hidden" });
    check(!(await builds.isVisible()), "Launch hides Open Builds once a matching verified artifact is available");
  } finally {
    for (const [pattern, handler] of Object.entries(routes)) await context.unroute(pattern, handler);
  }
}

async function checkWorkspaceActions(page, frame) {
  const context = page.context();
  const filePath = "index.html";
  const source = "<h1>Hello</h1>\n";
  const slowSearch = Promise.withResolvers();
  const clearedSearch = Promise.withResolvers();
  const requests = new Map();
  const preview = { status: "running", available: true, script: "dev", errors: [] };
  const stopped = { ...preview, status: "stopped" };
  const component = (id, name) => ({ id, name, page_id: "home", type: "section", ownership_state: "FELTUS_MANAGED", reconciliation_state: "synchronized", sync_state: "synchronized", content: null });
  const bodyFor = (route, mode) => {
    const bodies = requests.get(mode) || [];
    bodies.push(route.request().postDataJSON());
    requests.set(mode, bodies);
    return bodies.length;
  };
  const fail = route => route.fulfill({ status: 503, json: { ok: false, code: "UI_ASSISTANT_FAILURE", error: "UI check: simulated assistant failure." } });
  const routes = {
    "**/api/code/search?**": async route => {
      const query = new URL(route.request().url()).searchParams.get("q");
      if (query === "slow") await slowSearch.promise;
      if (query === "cleared") await clearedSearch.promise;
      return route.fulfill({ json: { ok: true, results: [{ path: filePath, line: 1, preview: `${query} match` }] } });
    },
    "**/api/code/file?**": route => route.fulfill({ json: { ok: true, content: source, sha256: "a".repeat(64) } }),
    "**/api/code/ai/architect?**": route => bodyFor(route, "plan") === 1 ? fail(route) : route.fulfill({ json: {
      ok: true, result: { title: "Data plan", summary: "Add customer data", steps: [{ title: "Design customer data" }], data_models: [{ name: "customers" }] }
    } }),
    "**/api/code/ai/plan/stream?**": route => {
      const { mode } = route.request().postDataJSON();
      const first = bodyFor(route, mode) === 1;
      const event = first ? { error: { code: "UI_ASSISTANT_FAILURE", message: "UI check: simulated assistant failure." } } : { delta: `${mode} retry succeeded.` };
      return route.fulfill({ contentType: "application/x-ndjson", body: `${JSON.stringify(event)}\n` });
    },
    "**/api/code/ai/change-set?**": route => {
      const { mode } = route.request().postDataJSON();
      return bodyFor(route, mode) === 1 ? fail(route) : route.fulfill({ json: {
        ok: true, result: { id: UI_EXECUTION_ID, summary: `${mode} retry succeeded.`, operations: [{ id: "heading", type: "update", path: filePath, content: source }] }
      } });
    },
    "**/api/code/repo-map?**": route => route.fulfill({ json: { ok: true, map: "index.html\nsrc/main.js symbols: init" } }),
    "**/api/code/design?**": route => route.fulfill({ json: {
      initialized: true, design_state: { pages: [{ id: "home", title: "Home" }], components: [component("hero", "Hero"), component("footer", "Footer")] }
    } }),
    "**/api/code/preview/start?**": route => route.fulfill({ json: { ok: true, preview } }),
    "**/api/code/preview/heartbeat?**": route => route.fulfill({ json: { ok: true, preview } }),
    "**/api/code/preview/stop?**": route => route.fulfill({ json: { ok: true, preview: stopped } }),
    "**/api/code/preview/frame?**": route => route.fulfill({ contentType: "text/html", body: '<!doctype html><a data-feltus-id="hero" href="#destination">Follow preview link</a><section id="destination" data-feltus-id="footer">Footer</section>' })
  };
  for (const [pattern, handler] of Object.entries(routes)) await context.route(pattern, handler);
  try {
    const tabs = frame.locator("#panel-tabs");
    const files = tabs.locator('[data-workspace-tab="code"]');
    const prompt = frame.locator("#prompt");
    await prompt.fill("");
    await files.click();
    const search = frame.getByRole("searchbox", { name: "Search project" });
    const searchButton = frame.getByRole("button", { name: "Search", exact: true });
    const clear = frame.getByRole("button", { name: "Clear search", exact: true });
    const results = frame.locator("#search-results");
    const isSearch = (request, query) => {
      const url = new URL(request.url());
      return url.pathname === "/api/code/search" && url.searchParams.get("q") === query;
    };
    const releaseSearch = async (query, pending) => {
      const response = page.waitForResponse(value => isSearch(value.request(), query));
      pending.resolve();
      await (await response).finished();
      await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await search.fill("slow");
    const slow = page.waitForRequest(request => isSearch(request, "slow"));
    await searchButton.click();
    await slow;
    await search.fill("latest");
    await search.press("Enter");
    await results.getByRole("button", { name: /latest match/ }).waitFor();
    await releaseSearch("slow", slowSearch);
    check(await results.getByRole("button", { name: /latest match/ }).count() === 1 && !((await results.innerText()).includes("slow match")), "Search and Enter work, and an older response cannot replace the latest results");
    await search.fill("cleared");
    const clearing = page.waitForRequest(request => isSearch(request, "cleared"));
    await searchButton.click();
    await clearing;
    await clear.click();
    await releaseSearch("cleared", clearedSearch);
    check(await search.inputValue() === "" && await results.innerText() === "", "Clear search empties the field and rejects an in-flight response");
    await search.fill("native clear");
    await searchButton.click();
    await results.getByRole("button", { name: /native clear match/ }).waitFor();
    await search.evaluate(input => { input.value = ""; input.dispatchEvent(new Event("search", { bubbles: true })); });
    check(await results.innerText() === "", "The native search clear event removes previous results");
    await search.fill("Hello");
    await searchButton.click();
    await results.getByRole("button", { name: /Hello match/ }).click();
    await frame.locator("#active-file", { hasText: filePath }).waitFor({ state: "visible" });

    for (const mode of ["Explain", "Review", "Edit", "Fix", "Plan"]) {
      const key = mode.toLowerCase();
      if (mode !== "Plan") {
        await files.click();
        const editor = frame.locator("#code");
        await editor.evaluate(textarea => textarea.setSelectionRange(4, 9));
        await frame.locator(`[data-selection-action="${mode}"]`).click();
        check(await prompt.evaluate(element => element === document.activeElement) && (await prompt.inputValue()).includes(filePath) && (await frame.locator("#send-ai").innerText()).includes(`Send ${key}`), `${mode} hands the file selection to the focused Create composer`);
      } else {
        await frame.locator('[data-ai-mode="Plan"]').click();
      }
      const original = `Retry ${mode} with the original request.`;
      await submitAndExpectBanner(frame, { prompt: original, expectedMessage: "UI check: simulated assistant failure.", label: mode });
      await frame.locator('[data-ai-mode="Build"]').click();
      await prompt.fill("An unsent draft");
      const matching = page.waitForResponse(response => response.request().method() === "POST" && /\/api\/code\/ai\/(architect|plan\/stream|change-set)$/.test(new URL(response.url()).pathname));
      await frame.locator(".agent-error-banner").getByRole("button", { name: "Retry", exact: true }).click();
      await (await matching).finished();
      await frame.locator("#send-ai:enabled").waitFor();
      const [first, retry] = requests.get(key);
      check(JSON.stringify(first) === JSON.stringify(retry) && (mode === "Plan" || first.selected_text === "Hello" && first.paths[0] === filePath), `${mode} Retry resends the original mode, prompt, and source context`);
      check(await prompt.inputValue() === "An unsent draft" && await frame.locator(`.composer-modes [data-ai-mode="${mode}"].active`).count() === 1 && await frame.locator(".chat-message.user", { hasText: original }).count() === 1, `${mode} Retry restores the mode and preserves the unsent draft without duplicating the message`);
      await prompt.fill("");
    }

    await tabs.locator('[data-workspace-tab="data"]').click();
    await frame.locator("#schema-proposal").getByRole("button", { name: "Review plan" }).click();
    check(await frame.locator("#plan-card").isVisible() && await frame.locator("#plan-card").evaluate(element => element === document.activeElement), "Review plan returns to Create and focuses the plan");

    await frame.locator(".advanced-controls > summary").click();
    await frame.getByRole("button", { name: "View project map" }).click();
    const output = frame.locator("#output");
    await frame.locator("#output-title", { hasText: "Project map" }).waitFor({ state: "visible" });
    check((await output.innerText()).includes("src/main.js symbols: init"), "View project map displays authenticated repository output in Terminal");
    await frame.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(text) {
        if (document.body.dataset.rejectClipboard) throw new Error("Clipboard unavailable");
        document.body.dataset.copiedOutput = text;
      }
    } }));
    const copy = frame.getByRole("button", { name: "Copy output" });
    await copy.click();
    await frame.locator("#status", { hasText: "Output copied to clipboard." }).waitFor();
    check(await frame.locator("body").getAttribute("data-copied-output") === await output.textContent(), "Copy output writes the exact rendered Terminal content");
    await frame.evaluate(() => { document.body.dataset.rejectClipboard = "true"; });
    await copy.click();
    const clipboardError = frame.locator("#status[data-error=true]", { hasText: /couldn’t copy/ });
    await clipboardError.waitFor();
    check(await clipboardError.isVisible(), "Copy output announces clipboard failures");

    await tabs.locator('[data-workspace-tab="design"]').click();
    const footer = frame.getByRole("button", { name: "Select Footer" });
    await footer.focus();
    await footer.press("Enter");
    check(await footer.getAttribute("aria-pressed") === "true" && await frame.locator("#design-component").inputValue() === "footer", "A keyboard-operated native Design target updates the component selector");
    await frame.locator("#design-component").selectOption("hero");
    check(await frame.getByRole("button", { name: "Select Hero" }).getAttribute("aria-pressed") === "true", "The Design component selector updates the native target selection");
    await footer.press("Space");
    await frame.locator("#design-start-preview").click();
    const canvas = frame.frameLocator("#design-preview-frame");
    await canvas.getByRole("link", { name: "Follow preview link" }).click();
    check(await canvas.locator("section#destination").evaluate(element => location.hash === "#destination" && getComputedStyle(element).outlineStyle === "dashed") && await frame.locator("#design-component").inputValue() === "footer", "The Design target highlights its component while preview links keep their own interaction");
    await tabs.locator('[data-workspace-tab="preview"]').click();
    await frame.locator("#stop-preview").click();
    await frame.locator("#preview-status", { hasText: "Not running" }).waitFor();
  } finally {
    slowSearch.resolve();
    clearedSearch.resolve();
    await frame.evaluate(() => { delete navigator.clipboard; }).catch(() => {});
    for (const [pattern, handler] of Object.entries(routes)) await context.unroute(pattern, handler);
  }
}

// Regression: a running Preview iframe must not reload on status refreshes or re-renders, and the
// app must be served at clean root-relative paths on its own origin (no proxy prefix). Preview
// endpoints and the preview origin are fulfilled in the browser; no container is started.
const PREVIEW_CHECK_APP_ID = "11111111-2222-4333-8444-555555555555";

async function checkPreviewCancellation(page, frame) {
  const context = page.context();
  const stopped = { status: "stopped", available: true, errors: [] };
  const running = { ...stopped, status: "running", script: "dev" };
  const dependencies = { ...stopped, status: "dependencies_not_installed", dependencies: { declared: 2 } };
  const lateStart = Promise.withResolvers();
  const pendingStop = Promise.withResolvers();
  const pendingInstall = Promise.withResolvers();
  let preview = stopped;
  let starts = 0;
  let stops = 0;
  let statusReads = 0;
  const routes = {
    "**/api/code/preview/status?**": route => {
      statusReads += 1;
      return route.fulfill({ json: { ok: true, preview } });
    },
    "**/api/code/preview/heartbeat?**": route => route.fulfill({ json: { ok: true, preview } }),
    "**/api/code/preview/start?**": async route => {
      if (++starts === 1) {
        preview = { ...stopped, status: "starting" };
        await lateStart.promise;
        return route.fulfill({ json: { ok: true, preview: running } });
      }
      preview = dependencies;
      return route.fulfill({ json: { ok: true, preview } });
    },
    "**/api/code/preview/stop?**": async route => {
      if (route.request().method() === "POST") stops += 1;
      await pendingStop.promise;
      preview = stopped;
      return route.fulfill({ json: { ok: true, preview } });
    },
    "**/api/code/dependencies/install?**": async route => {
      await pendingInstall.promise;
      await route.fulfill({ json: { ok: true, result: { code: 0 } } }).catch(() => {});
    }
  };
  for (const [pattern, handler] of Object.entries(routes)) await context.route(pattern, handler);
  try {
    const panelTabs = frame.locator("#panel-tabs");
    if (!(await panelTabs.isVisible())) await frame.locator("#toggle-panel").click();
    await panelTabs.locator('[data-workspace-tab="preview"]').click();
    await frame.locator("#refresh-studio").click();
    const start = frame.locator("#start-preview");
    const stop = frame.locator("#stop-preview");
    const startingStatus = frame.locator("#preview-status", { hasText: "Starting the project…" });
    await start.click();
    await startingStatus.waitFor({ state: "visible" });
    check(await start.isDisabled() && await stop.isEnabled(), "Preview startup disables Start and enables Stop before Start responds");
    await stop.click();
    await frame.locator("#preview-status", { hasText: "Stopping project preview…" }).waitFor({ state: "visible" });
    pendingStop.resolve();
    await frame.locator("#preview-status", { hasText: "Not running" }).waitFor({ state: "visible" });
    const statusReadsBeforeLateStart = statusReads;
    const reconciled = page.waitForResponse(response => new URL(response.url()).pathname === "/api/code/preview/status");
    lateStart.resolve();
    await reconciled;
    check(stops === 1 && statusReads > statusReadsBeforeLateStart, "Stop posts once and the late Start response triggers status reconciliation");
    check(await stop.isDisabled() && await start.isEnabled() && !(await frame.locator("#preview-frame").isVisible()), "A late Running response leaves Preview stopped");

    await start.click();
    const install = frame.locator("#install-dependencies");
    const cancel = frame.getByRole("button", { name: "Cancel dependency installation" });
    const installation = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === "/api/code/dependencies/install");
    page.once("dialog", dialog => dialog.accept());
    await install.click();
    await installation;
    await cancel.waitFor({ state: "visible" });
    check(await install.isDisabled() && await cancel.isEnabled(), "Dependency installation disables Install and exposes Cancel");
    const aborted = page.waitForEvent("requestfailed", request => new URL(request.url()).pathname === "/api/code/dependencies/install");
    await cancel.click();
    check((await aborted).failure()?.errorText === "net::ERR_ABORTED", "Cancel aborts the in-flight dependency install request");
    await cancel.waitFor({ state: "hidden" });
    const status = frame.locator("#status", { hasText: /^Dependency installation cancelled\.$/ });
    check(await status.getAttribute("data-error") === "false" && await install.isEnabled(), "Cancellation shows a notice and restores Install for retry");
    check(starts === 2, "Cancelling an install does not start Preview");
    preview = stopped;
    await frame.locator("#refresh-studio").click();
    await start.waitFor({ state: "visible" });
    await frame.locator("#close-panel").click();
  } finally {
    lateStart.resolve();
    pendingStop.resolve();
    pendingInstall.resolve();
    for (const [pattern, handler] of Object.entries(routes)) await context.unroute(pattern, handler);
  }
}

async function checkPreviewFramesStayLoaded(page, frame) {
  const context = page.context();
  const origin = `http://${PREVIEW_CHECK_APP_ID}.preview.localhost:${BASE_URL.port || 80}`;
  const frameUrl = `${origin}/`;
  const running = { status: "running", available: true, script: "dev", port: 4321, url: "http://127.0.0.1:4321", stdout: "", stderr: "", errors: [], frame_url: frameUrl };
  const originRequests = [];
  const designRequests = [];
  await context.route("**/api/code/preview/start**", route => route.fulfill({ json: { ok: true, preview: running, frame_url: frameUrl } }));
  await context.route("**/api/code/preview/reload**", route => route.fulfill({ json: { ok: true, preview: running, frame_url: frameUrl } }));
  await context.route("**/api/code/preview/stop**", route => route.fulfill({ json: { ok: true, preview: { status: "stopped", available: true, errors: [] } } }));
  await context.route("**/api/code/preview/heartbeat**", route => route.fulfill({ json: { ok: true, preview: running } }));
  await context.route("**/api/code/preview/status**", route => route.fulfill({ json: { ok: true, preview: running } }));
  await context.route("**/api/code/preview/frame**", route => {
    designRequests.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>design canvas</title><p>canvas</p>" });
  });
  await context.route(`${origin}/**`, route => {
    originRequests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>preview app</title><a href=\"/feed\">Feed</a>" });
  });

  const panelTabs = frame.locator("#panel-tabs");
  if (!(await panelTabs.isVisible())) await frame.locator("#toggle-panel").click();
  await panelTabs.locator('[data-workspace-tab="preview"]').click();
  // Start (or, if a real preview for this project is already running, Restart): both are mocked.
  const startButton = frame.locator("#start-preview");
  await (await startButton.isVisible() ? startButton : frame.locator("#reload-preview")).click();
  await frame.waitForFunction(url => document.getElementById("preview-frame")?.getAttribute("src") === url, frameUrl, { timeout: 15000 });
  await page.waitForTimeout(1500);
  const mainSrc = await frame.locator("#preview-frame").getAttribute("src");
  check(mainSrc === frameUrl, `Preview loads the app on its own origin at "/" (src ${mainSrc})`);
  check(originRequests.length >= 1 && originRequests.every(pathname => pathname === "/"), `the app receives clean root-relative paths (${originRequests.join(", ")})`);
  check(!originRequests.some(pathname => pathname.includes("/api/code/preview/proxy")), "the proxy prefix never reaches the app");
  const baselineOrigin = originRequests.length;
  const baselineDesign = designRequests.length;
  check(baselineDesign === 0 && !(await frame.locator("#design-preview-frame").getAttribute("src")), `the Design canvas does not load the app while Design is closed (${baselineDesign} load(s))`);

  // Two heartbeat cycles (every 5s) plus re-renders from switching panels.
  await panelTabs.locator('[data-workspace-tab="code"]').click();
  await panelTabs.locator('[data-workspace-tab="preview"]').click();
  await page.waitForTimeout(11000);
  await panelTabs.locator('[data-workspace-tab="changes"]').click();
  await panelTabs.locator('[data-workspace-tab="preview"]').click();
  await page.waitForTimeout(1000);
  check(originRequests.length === baselineOrigin, `status refreshes and re-renders never reload the preview (${originRequests.length - baselineOrigin} extra load(s))`);
  check(designRequests.length === baselineDesign, `the closed Design canvas stays unloaded through refreshes (${designRequests.length - baselineDesign} load(s))`);
  check(await frame.locator("#preview-frame").getAttribute("src") === frameUrl, "the preview iframe src is unchanged");

  await frame.locator("#refresh-preview").click();
  await page.waitForTimeout(1500);
  check(originRequests.length === baselineOrigin + 1, `Refresh reloads the preview exactly once (${originRequests.length - baselineOrigin})`);
  check(await frame.locator("#preview-frame").getAttribute("src") === frameUrl, "Refresh keeps the same clean URL (no cache-busting query)");

  // Lazy Design canvas: loads once when the Design tab opens, unloads when it closes.
  await panelTabs.locator('[data-workspace-tab="design"]').click();
  await frame.waitForFunction(() => document.getElementById("design-preview-frame")?.hasAttribute("src"), null, { timeout: 15000 });
  await page.waitForTimeout(1500);
  check(designRequests.length === baselineDesign + 1, `opening Design loads the canvas exactly once (${designRequests.length - baselineDesign})`);
  await panelTabs.locator('[data-workspace-tab="preview"]').click();
  await page.waitForTimeout(500);
  check(!(await frame.locator("#design-preview-frame").getAttribute("src")), "closing Design unloads the canvas");
  check(originRequests.length === baselineOrigin + 1, `switching to and from Design does not reload the Preview (${originRequests.length - baselineOrigin - 1} extra)`);
  await page.waitForTimeout(6000);
  check(designRequests.length === baselineDesign + 1, "a closed Design canvas is not reloaded by status refreshes");
  await frame.locator("#close-panel").click();
}

function sseBody(frames) {
  return frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`).join("");
}

async function submitAndExpectBanner(frame, { prompt, expectedMessage, label, retry = false }) {
  if (retry) {
    await frame.locator(".agent-error-banner .agent-error-retry").click();
  } else {
    await frame.locator("#prompt").fill(prompt);
    await frame.locator("#send-ai").click();
  }
  const banner = frame.locator(".agent-error-banner");
  await banner.waitFor({ state: "visible", timeout: 15000 });
  const bannerText = await banner.innerText();
  check(bannerText.includes(expectedMessage), `${label}: thread banner shows the exact error ("${expectedMessage}")`);
  check(await banner.locator("button.agent-error-retry", { hasText: "Retry" }).count() === 1, `${label}: banner offers a Retry button`);
  check(await frame.locator("#prompt").inputValue() === "", `${label}: #prompt stays empty after the failure`);
  check(await frame.locator("#chat-progress").count() === 0, `${label}: the progress indicator is gone`);
  check(await frame.locator("#send-ai").isEnabled(), `${label}: the composer is usable again`);
}

async function checkBrowserFolderRecovery(page, frame) {
  const filePath = "styles/offline.css";
  const prompt = "Inspect the recovered browser folder.";
  const requests = [];
  await page.route("**/api/code/local-sync/status?**", route => route.fulfill({ json: { ok: true, workspace_empty: true } }));
  await page.route("**/api/code/local-sync/import?**", route => {
    const files = route.request().postDataJSON().files;
    requests.push({ type: "import", paths: files.map(file => file.path) });
    return route.fulfill({ json: { ok: true, written: files.map(file => ({ path: file.path, sha256: "fixture-hash" })) } });
  });
  await page.route("**/api/code/ai/studio-agent**", route => {
    requests.push({ type: "agent", prompt: route.request().postDataJSON().prompt });
    return route.fulfill({ json: { ok: true, result: { status: "completed", summary: "UI check: browser folder recovered.", no_changes: true } } });
  });
  await frame.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle("sync-recovery", { create: true });
    const styles = await folder.getDirectoryHandle("styles", { create: true });
    const handle = await styles.getFileHandle("offline.css", { create: true });
    const writable = await handle.createWritable();
    await writable.write("body { margin: 0; }");
    await writable.close();
    const fixture = { failures: 4, reads: 0, permission: "granted" };
    window.browserFolderFixture = fixture;
    window.showDirectoryPicker = async () => folder;
    Object.defineProperty(folder, "queryPermission", { value: async () => fixture.permission });
    const getFile = FileSystemFileHandle.prototype.getFile;
    FileSystemFileHandle.prototype.getFile = async function () {
      const file = await getFile.call(this);
      if (this.name === "offline.css") {
        fixture.reads += 1;
        if (fixture.failures > 0) {
          fixture.failures -= 1;
          file.arrayBuffer = async () => { throw new DOMException("File snapshot could not be read.", "NotReadableError"); };
        }
      }
      return file;
    };
  });

  const folderSummary = frame.locator("#local-folder-summary");
  if (!(await folderSummary.isVisible())) await frame.locator("#toggle-sidebar").click();
  await frame.locator("#local-folder-control").evaluate(node => { node.open = true; });
  await frame.locator("#local-bridge-connect").click();
  const folderError = frame.locator("#local-folder-error", { hasText: filePath });
  await folderError.waitFor({ state: "visible" });
  check((await folderSummary.innerText()).includes("sync needed"), "An unreadable folder is marked sync needed after choosing it");
  check(await frame.evaluate(() => window.browserFolderFixture.reads) === 2 && requests.length === 0, "An unreadable snapshot is acquired twice without uploading incomplete source");

  await frame.locator('.composer-modes button[data-ai-mode="Build"]').click();
  await submitAndExpectBanner(frame, { prompt, expectedMessage: "LOCAL_SYNC_READ_FAILED", label: "Browser sync failure before Build" });
  check((await frame.locator(".agent-error-banner").innerText()).includes(filePath) && requests.length === 0, "Build names the unreadable path and sends no agent request");

  await frame.evaluate(() => { window.browserFolderFixture.failures = 1; });
  await frame.locator(".agent-error-banner .agent-error-retry").click();
  await frame.locator(".chat-message", { hasText: "UI check: browser folder recovered." }).waitFor({ state: "visible" });
  check(await frame.evaluate(() => window.browserFolderFixture.reads) === 6, "Retry reacquires a transiently unreadable file and succeeds");
  check(JSON.stringify(requests) === JSON.stringify([{ type: "import", paths: [filePath] }, { type: "agent", prompt }]), "Retry uploads the recovered file before submitting the original request");
  check((await folderSummary.innerText()).includes("· synced") && !(await folderError.isVisible()), "Successful sync clears the folder error and marks the folder synced");
  check(await frame.locator(".chat-message.user", { hasText: prompt }).count() === 1, "Retry preserves a single copy of the Build prompt");

  await frame.evaluate(() => { window.browserFolderFixture.permission = "prompt"; });
  await submitAndExpectBanner(frame, { prompt: "Check revoked folder permission.", expectedMessage: "LOCAL_SYNC_PERMISSION_REQUIRED", label: "Revoked browser folder permission" });
  check(requests.length === 2 && (await folderSummary.innerText()).includes("· reconnect"), "Build waits for folder permission instead of using stale source");
}

async function setupWorkspaceRecoveryCheck(context) {
  let workspaceFailures = 0;
  await context.route("**/api/code/bootstrap?**", route => workspaceFailures < 2
    ? route.fulfill({ status: 503, json: { ok: false, error: "UI check: simulated bootstrap failure." } })
    : route.continue());
  await context.route("**/api/code/workspace?**", route => {
    // The outer Code page checks workspace metadata before opening the iframe.
    if (workspaceFailures >= 2 || new URL(route.request().frame().url()).pathname !== "/api/code/ui") return route.continue();
    workspaceFailures += 1;
    return route.fulfill({ status: 503, json: { ok: false, error: `UI check: workspace load failed (${workspaceFailures}).` } });
  });

  const cancelRequests = [];
  let releaseFailedCancel;
  const pendingCancel = new Promise(resolve => { releaseFailedCancel = resolve; });
  let cancelAccepted = false;
  let pollsAfterCancel = 0;
  await context.route("**/api/code/ai/executions?**", route => route.fulfill({ json: {
    ok: true,
    executions: [{ execution_id: UI_EXECUTION_ID, status: cancelAccepted && ++pollsAfterCancel > 1 ? "cancelled" : "running" }]
  } }));
  await context.route("**/api/code/ai/cancel?**", async route => {
    const request = route.request();
    cancelRequests.push({ method: request.method(), executionId: request.postDataJSON()?.execution_id });
    if (cancelRequests.length === 1) {
      await pendingCancel;
      return route.fulfill({ status: 503, json: { ok: false, code: "UI_CANCEL_FAILED", error: "UI check: simulated stop failure." } });
    }
    cancelAccepted = true;
    return route.fulfill({ status: 202, json: { ok: true, execution_id: UI_EXECUTION_ID, status: "cancelling" } });
  });

  return async frame => {
    const bootError = frame.locator("#workspace-boot-error");
    const retry = bootError.getByRole("button", { name: "Retry loading workspace" });
    const workspace = frame.locator("#workspace-app");
    await bootError.waitFor({ state: "visible" });
    check(await retry.isVisible(), "Workspace boot failure offers Retry loading workspace");
    check(!(await workspace.isVisible()) && !(await frame.locator("#workspace-setup").isVisible()), "Workspace and setup stay hidden on boot failure");
    await retry.click();
    await bootError.locator("pre", { hasText: "workspace load failed (2)" }).waitFor({ state: "attached" });
    check(await retry.isEnabled(), "A failed workspace retry displays the new error and re-enables Retry");
    await retry.click();
    await workspace.waitFor({ state: "visible" });
    check(!(await bootError.isVisible()), "Workspace retry restores the workspace and hides the boot error");

    const stop = frame.locator("#cancel-ai");
    await stop.waitFor({ state: "visible" });
    check(await stop.isEnabled() && await frame.locator("#agent-execution-state").innerText() === "Running", "Reconnecting to a running execution shows Running and enables Stop");
    await stop.click();
    try {
      check(await stop.isDisabled(), "Stop is disabled while the cancellation request is in flight");
    } finally {
      releaseFailedCancel();
    }
    const banner = frame.locator(".agent-execution-banner", { hasText: "UI check: simulated stop failure." });
    await banner.waitFor({ state: "visible" });
    check(await stop.isEnabled() && await frame.locator("#status").getAttribute("data-error") === "true", "A rejected Stop shows the cancellation error and enables another attempt");
    await stop.click();
    await stop.waitFor({ state: "hidden", timeout: 15000 });
    check(cancelRequests.length === 2 && cancelRequests.every(request => request.method === "POST" && request.executionId === UI_EXECUTION_ID), "Stop posts the reconciled execution ID on both attempts");
    check(pollsAfterCancel >= 2 && await stop.isEnabled() && await frame.locator("#agent-execution-state").innerText() === "Cancelled", "Polling continues through Running, then hides and resets Stop after cancellation");
  };
}

async function run() {
  try {
    const response = await fetch(new URL(CODE_PATH, BASE_URL), { signal: AbortSignal.timeout(5000) });
    if (!response.ok) skipOrFail(`${new URL(CODE_PATH, BASE_URL)} returned HTTP ${response.status}. Start the local server with npm run dev.`);
  } catch {
    skipOrFail(`local FELTUS server is not reachable at ${BASE_URL.origin}. Start it with npm run dev.`);
  }

  const playwright = await loadPlaywright();
  if (!playwright?.chromium) skipOrFail("Playwright with an installed Chromium build was not found (npm i -D playwright && npx playwright install chromium, or set PLAYWRIGHT_MODULE_PATH).");
  console.log(`Using Playwright from ${playwright.source}`);

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    skipOrFail(`Chromium could not be launched: ${error.message.split("\n")[0]}`);
  }

  const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "feltus-code-ui-check-"));
  try {
    for (const viewport of VIEWPORTS) {
      console.log(`\n${viewport.name} ${viewport.width}x${viewport.height}`);
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
      const page = await context.newPage();
      const pageErrors = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      if (viewport.name === VIEWPORTS[0].name) {
        await context.route("**/api/code/local-folder?**", route => route.fulfill({ json: { ok: true, enabled: false, linked: null } }));
      }
      const checkWorkspaceRecovery = viewport.name === VIEWPORTS[0].name ? await setupWorkspaceRecoveryCheck(context) : null;
      let agentMode = "turn-error";
      let agentRequests = 0;
      const plan = {
        title: "Update the welcome heading",
        summary: "Revise the heading on the home page.",
        steps: [{ title: "Find the heading", details: "Leave the navigation unchanged." }]
      };
      const proposedChange = {
        id: UI_EXECUTION_ID,
        summary: "Updated the welcome heading.",
        operations: [{ id: "heading", type: "update", path: "index.html", content: "<h1>Welcome</h1>" }]
      };
      let continuedRequest = null;
      let legacyChangeSetRequests = 0;
      await context.route("**/api/code/ai/architect**", route => route.fulfill({ json: { ok: true, result: plan } }));
      await context.route("**/api/code/ai/change-set**", route => {
        legacyChangeSetRequests += 1;
        return route.abort("failed");
      });
      await context.route("**/api/code/change-set/review**", route => route.fulfill({ json: { ok: true, result: proposedChange } }));
      await context.route("**/api/code/ai/studio-agent**", async route => {
        agentRequests += 1;
        if (agentMode === "turn-error") {
          await route.fulfill({
            status: 200,
            headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
            body: ": ping\n\n" + sseBody([
              ["thread.started", { approval_mode: "auto_edit" }],
              ["agent.thinking", { call_id: "thinking-1", message: "Checking the project." }],
              ["turn.error", { ok: false, code: "AI_AGENT_INVALID_RESPONSE", error: "UI check: simulated agent protocol failure." }]
            ])
          });
        } else if (agentMode === "interrupted") {
          await route.fulfill({
            status: 200,
            headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
            body: sseBody([
              ["thread.started", { execution_id: UI_EXECUTION_ID, approval_mode: "auto_edit" }],
              ["tool.call", { execution_id: UI_EXECUTION_ID, call_id: "1-w", tool: "write_file", path: "hours.txt" }],
              ["file.diff", { execution_id: UI_EXECUTION_ID, call_id: "1-w-diff", tool: "write_file", path: "hours.txt", operation: "create", added: 1, removed: 0, diff: "+++ b/hours.txt\n+Open 7am" }],
              ["turn.completed", { execution_id: UI_EXECUTION_ID, status: "interrupted", result: { execution_id: UI_EXECUTION_ID, status: "interrupted", resumable: true, blocker_code: "PROVIDER_TIMEOUT", blocker: "UI check: the AI provider did not respond within the turn time budget.", summary: "UI check: interrupted.", counts: { proposed: 1, staged: 1, validated: 0, applied: 0, pending_approval: 1 } } }]
            ])
          });
        } else if (agentMode === "continue-plan") {
          continuedRequest = route.request().postDataJSON();
          await route.fulfill({
            headers: { "Content-Type": "text/event-stream; charset=utf-8" },
            body: sseBody([
              ["thread.started", { execution_id: UI_EXECUTION_ID, approval_mode: "suggest" }],
              ["turn.completed", { execution_id: UI_EXECUTION_ID, status: "awaiting_approval", result: {
                execution_id: UI_EXECUTION_ID, status: "awaiting_approval", summary: proposedChange.summary,
                pending_approval: { change_set: proposedChange }, counts: { pending_approval: 1 }
              } }]
            ])
          });
        } else if (agentMode === "http-error") {
          await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, code: "FELTUS_AI_UNAVAILABLE", error: "UI check: simulated AI runtime outage." }) });
        } else {
          await route.abort("failed");
        }
      });

      let resumeRequests = 0;
      await context.route("**/api/code/ai/resume**", async route => {
        resumeRequests += 1;
        const resumeBody = JSON.parse(route.request().postData() || "{}");
        await route.fulfill({
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
          body: sseBody([
            ["thread.started", { execution_id: resumeBody.execution_id, resumed: true }],
            ["file.diff", { execution_id: "99999999-9999-4999-8999-999999999999", call_id: "stale-diff", tool: "write_file", path: "stale-from-old-execution.js", operation: "create", diff: "+stale" }],
            ["turn.completed", { execution_id: resumeBody.execution_id, status: "completed", result: { execution_id: resumeBody.execution_id, status: "completed", summary: "UI check: resumed and finished.", no_changes: true, counts: { proposed: 0, staged: 0, validated: 0, applied: 0, pending_approval: 0 } } }]
          ])
        });
      });

      try {
        await page.goto(new URL(CODE_PATH, BASE_URL).href, { waitUntil: "domcontentloaded" });
        const iframeHandle = await page.waitForSelector('iframe[src*="/api/code/ui"]', { timeout: 30000 }).catch(() => null);
        if (!iframeHandle) {
          const emptyState = await page.locator("text=No active project yet").count();
          throw new Error(emptyState
            ? "No local coding workspace exists yet. Create one at /code (+ New Coding Workspace) and rerun."
            : "The /code page did not render the /api/code/ui workspace iframe.");
        }
        await page.waitForFunction(() => document.documentElement.scrollWidth > 0);
        const frame = await iframeHandle.contentFrame();
        if (checkWorkspaceRecovery) await checkWorkspaceRecovery(frame);
        await frame.waitForSelector("#send-ai", { state: "visible", timeout: 30000 });
        await frame.waitForFunction(() => !document.body.classList.contains("workspace-not-initialized") && document.getElementById("workspace-app")?.hidden === false, null, { timeout: 30000 });
        // Wait until capabilities have loaded; before that, permissions are still the empty defaults.
        await frame.waitForFunction(() => {
          const role = document.getElementById("role-badge")?.textContent || "";
          return role && !/checking access/i.test(role) && document.getElementById("send-ai")?.disabled === false;
        }, null, { timeout: 30000 });

        const outer = await page.evaluate(() => {
          const iframe = document.querySelector('iframe[src*="/api/code/ui"]').getBoundingClientRect();
          return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, innerWidth: window.innerWidth, left: iframe.left, top: iframe.top, right: iframe.right, bottom: iframe.bottom, innerHeight: window.innerHeight };
        });
        check(outer.scrollWidth <= outer.clientWidth, `/code page: no horizontal overflow (scrollWidth ${outer.scrollWidth} <= clientWidth ${outer.clientWidth})`);
        check(outer.left === 0 && outer.top === 0 && outer.right === outer.innerWidth && outer.bottom === outer.innerHeight, "/code page: workspace fills the viewport");
        await checkWorkspaceNavigation(page, frame, viewport);
        await checkNoOverflow(frame, "workspace iframe");

        await checkContrast(frame, "#send-ai", "Primary button \"Run agent\"");
        await checkContrast(frame, "#chat-start-preview", "Secondary button \"Preview my app\"");
        await checkContrast(frame, '.composer-modes button[data-ai-mode="Build"]', "Active mode chip \"Build\"");
        await checkContrast(frame, '.composer-modes button[data-ai-mode="Plan"]', "Inactive mode chip \"Plan\"");
        await checkContrast(frame, "#approval-mode", "Approval mode selector");

        const prompt = `UI check ${viewport.name}: verify the composer stays cleared`;
        agentMode = "turn-error";
        await submitAndExpectBanner(frame, { prompt, expectedMessage: "UI check: simulated agent protocol failure.", label: "SSE turn.error" });
        check(await frame.locator(".chat-message.user", { hasText: prompt }).count() === 1, "SSE turn.error: the submitted prompt appears once as a user message");
        check(await frame.locator("#agent-execution-state").innerText() === "Needs attention", "SSE turn.error: the live execution status shows the failure");

        agentMode = "http-error";
        await submitAndExpectBanner(frame, { expectedMessage: "UI check: simulated AI runtime outage.", label: "Retry after HTTP 503", retry: true });
        check(await frame.locator(".chat-message.user", { hasText: prompt }).count() === 1, "Retry after HTTP 503: retry does not duplicate the user message");

        agentMode = "network-abort";
        await submitAndExpectBanner(frame, { prompt: `${prompt} (network)`, expectedMessage: "REQUEST_FAILED", label: "Network abort" });
        check(agentRequests === 3, `every agent request was intercepted in the browser (${agentRequests} of 3)`);

        // Interrupted execution: honest status, saved-work notice, and a working Resume.
        agentMode = "interrupted";
        await frame.locator("#prompt").fill(`${prompt} (interrupted)`);
        await frame.locator("#send-ai").click();
        const executionBanner = frame.locator(".agent-execution-banner");
        await executionBanner.waitFor({ state: "visible", timeout: 15000 });
        const stateLabel = await frame.locator("#agent-execution-state").innerText();
        check(/^Interrupted/.test(stateLabel) && !/Complete/.test(stateLabel), `Interrupted execution is never labelled Complete ("${stateLabel}")`);
        const bannerText = await executionBanner.innerText();
        check(/PROVIDER_TIMEOUT/.test(bannerText) && /staged file change\(s\) were saved/.test(bannerText), "Interrupted banner names the blocker and the saved staged work");
        check(await executionBanner.locator("button.agent-execution-resume", { hasText: "Resume" }).count() === 1, "Interrupted banner offers Resume");
        check(await frame.locator("#prompt").inputValue() === "", "Interrupted: #prompt stays empty");
        await executionBanner.locator("button.agent-execution-resume").click();
        await frame.waitForFunction(() => /^Complete/.test(document.getElementById("agent-execution-state")?.textContent || ""), null, { timeout: 15000 });
        check(resumeRequests === 1, `Resume calls the resume endpoint for the saved execution (${resumeRequests})`);
        check(await frame.locator(".chat-message.user", { hasText: "(interrupted)" }).count() === 1, "Resume does not duplicate the user message");
        check(await frame.locator("#agent-execution-list", { hasText: "stale-from-old-execution.js" }).count() === 0, "events from a different execution are ignored");

        const planPrompt = "Update the welcome heading and keep every navigation link.";
        const draft = "Unsent follow-up";
        agentMode = "continue-plan";
        await frame.locator('.composer-modes button[data-ai-mode="Plan"]').click();
        await frame.locator("#prompt").fill(planPrompt);
        await frame.locator("#send-ai").click();
        await frame.locator("#start-build").waitFor({ state: "visible" });
        await frame.locator("#prompt").fill(draft);
        await frame.locator("#start-build").click();
        await frame.locator("#changes-review").waitFor({ state: "visible", timeout: 15000 });
        check(continuedRequest?.prompt === planPrompt && continuedRequest?.approved_plan?.steps?.[0]?.title === plan.steps[0].title, "Continue sends the original request and reviewed plan to the streaming agent");
        check(legacyChangeSetRequests === 0, "Continue never invokes the legacy proposal endpoint");
        check(continuedRequest?.approval_mode === "suggest" && continuedRequest?.auto_apply === false, "Continue stages changes for explicit approval");
        check(await frame.locator("#prompt").inputValue() === draft, "Continue preserves an unsent composer draft");
        check(await frame.locator(".chat-message.user", { hasText: planPrompt }).count() === 1, "Continue does not duplicate the original message");
        check(!(await frame.locator("#start-build").isVisible()), "Continue clears the consumed plan after the agent returns changes");

        const previewVisible = await frame.locator("#chat-start-preview").isVisible();
        if (previewVisible) await checkContrast(frame, "#chat-start-preview", "Visible \"Preview my app\" after messages");
        await checkNoOverflow(frame, "workspace iframe after messages");
        if (viewport.name === VIEWPORTS[0].name) {
          await checkEditorDraftSafety(page, frame);
          await checkWorkflowCompletion(page, frame);
          await checkWorkspaceActions(page, frame);
          await checkPreviewCancellation(page, frame);
          await checkPreviewFramesStayLoaded(page, frame);
          await checkBrowserFolderRecovery(page, frame);
        }
        check(pageErrors.length === 0, `no uncaught page errors${pageErrors.length ? `: ${pageErrors.join(" | ")}` : ""}`);
      } catch (error) {
        failures.push(`${viewport.name}: ${error.message}`);
        console.error(`  FAIL ${viewport.name}: ${error.message}`);
      } finally {
        const shot = path.join(artifactsDir, `${viewport.name}.png`);
        await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
        console.log(`  screenshot ${shot}`);
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  if (failures.length) {
    console.error(`\nFAIL FELTUS CODE browser UI check: ${failures.length} assertion(s) failed.`);
    process.exit(1);
  }
  console.log("\nPASS FELTUS CODE browser UI check: navigation, layout, contrast, stream-failure handling, recovery, and workspace workflows and controls");
}

await run();
