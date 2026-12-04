// FELTUS Chat web UI (/chat). Talks only to /api/chat/*; replies stream over SSE.
// Pure helpers are exported for tests; the UI boots only when a document exists.

const MAX_MESSAGE = 8000;
const MAX_INSTRUCTIONS = 4000;
const STORAGE_PREFIX = "feltus-chat:";
const DRAFT_KEY = "draft";

// ---------------------------------------------------------------------------------------
// Attachments. These mirror the server's limits (src/feltus-chat/server/attachments.mjs) so
// most problems are reported before upload; the server validates everything again.
// ---------------------------------------------------------------------------------------
export const ATTACHMENT_LIMITS = Object.freeze({ maxBytes: 1024 * 1024, maxPerMessage: 5 });
export const ATTACHMENT_EXTENSIONS = Object.freeze([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".log", ".xml", ".yaml", ".yml", ".toml", ".ini",
  ".html", ".css", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".py", ".sql", ".sh", ".java", ".go",
  ".rb", ".rs", ".c", ".h", ".cpp", ".cs", ".php", ".swift", ".kt"
]);
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".heic", ".avif"];

export function fileExtension(name) {
  const base = String(name || "").split(/[\\/]/).pop();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 102.4) / 10} KB`;
  return `${Math.round(value / 1024 / 102.4) / 10} MB`;
}

// The reason a file cannot be attached, or null when it may be uploaded.
export function attachmentProblem(file) {
  const extension = fileExtension(file?.name);
  if (IMAGE_EXTENSIONS.includes(extension) || String(file?.type || "").startsWith("image/")) {
    return "Images can't be read by the FELTUS AI model yet.";
  }
  if (!ATTACHMENT_EXTENSIONS.includes(extension)) return `${extension ? `${extension.slice(1).toUpperCase()} files aren't` : "This file type isn't"} supported. Use text, code, Markdown, CSV, or JSON.`;
  if (!Number(file?.size)) return "This file is empty.";
  if (Number(file.size) > ATTACHMENT_LIMITS.maxBytes) return `Too large (${formatBytes(file.size)}). The limit is ${formatBytes(ATTACHMENT_LIMITS.maxBytes)}.`;
  return null;
}

// ---------------------------------------------------------------------------------------
// Markdown (safe subset). Everything is HTML-escaped first; only the constructs below
// produce markup. Links are limited to http(s) and mailto.
// ---------------------------------------------------------------------------------------
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function safeHref(url) {
  const value = String(url || "").trim();
  return /^(https?:\/\/|mailto:)/i.test(value) ? value : null;
}

export function renderInline(text) {
  const slots = [];
  const hold = html => `\u0000${slots.push(html) - 1}\u0000`;
  let value = String(text ?? "");
  // Code spans are taken out first so nothing inside them is formatted.
  value = value.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_match, _ticks, code) => hold(`<code>${escapeHtml(code.trim() ? code.replace(/^ (.*) $/, "$1") : code)}</code>`));
  value = value.replace(/\[([^\]\n]{1,500})\]\(([^)\s]{1,2000})\)/g, (match, label, url) => {
    const href = safeHref(url);
    return href ? hold(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer nofollow">${renderInline(label)}</a>`) : match;
  });
  value = value.replace(/\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g, url => hold(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(url)}</a>`));
  value = escapeHtml(value);
  value = value
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, "$1<strong>$2</strong>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, "$1<em>$2</em>");
  return value.replace(/\u0000(\d+)\u0000/g, (_match, index) => slots[Number(index)]);
}

function codeBlockHtml(language, code) {
  const label = language ? escapeHtml(language) : "code";
  const languageClass = language ? ` class="language-${escapeHtml(language.replace(/[^\w+#.-]/g, ""))}"` : "";
  return `<div class="code-block"><div class="code-header"><span>${label}</span>` +
    `<button class="code-copy" type="button" data-copy-code aria-label="Copy code">` +
    `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/></svg><span>Copy</span></button></div>` +
    `<pre><code${languageClass}>${escapeHtml(code)}</code></pre></div>`;
}

const TABLE_DIVIDER = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const splitRow = line => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());

export function renderMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  const flushParagraph = () => {
    if (paragraph.length) html.push(`<p>${paragraph.map(renderInline).join("<br>")}</p>`);
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^\n]*$/.exec(line);
    if (fence) {
      flushParagraph();
      const marker = fence[1];
      const body = [];
      index += 1;
      // An unclosed fence (still streaming) runs to the end of the text.
      while (index < lines.length && !new RegExp(`^\\s{0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`).test(lines[index])) {
        body.push(lines[index]);
        index += 1;
      }
      html.push(codeBlockHtml(fence[2], body.join("\n")));
      continue;
    }
    if (!line.trim()) { flushParagraph(); continue; }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flushParagraph();
      const level = Math.min(heading[1].length, 4);
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flushParagraph(); html.push("<hr>"); continue; }
    if (/^\s{0,3}>/.test(line)) {
      flushParagraph();
      const quoted = [];
      while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s{0,3}>\s?/, ""));
        index += 1;
      }
      index -= 1;
      html.push(`<blockquote>${renderMarkdown(quoted.join("\n"))}</blockquote>`);
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && TABLE_DIVIDER.test(lines[index + 1])) {
      flushParagraph();
      const header = splitRow(line);
      const rows = [];
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      index -= 1;
      html.push(`<table><thead><tr>${header.map(cell => `<th>${renderInline(cell)}</th>`).join("")}</tr></thead>` +
        `<tbody>${rows.map(row => `<tr>${header.map((_cell, column) => `<td>${renderInline(row[column] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    const listItem = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
    if (listItem) {
      flushParagraph();
      const ordered = /\d/.test(listItem[2]);
      const start = ordered ? Number.parseInt(listItem[2], 10) : 1;
      const items = [];
      while (index < lines.length) {
        const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[index]);
        if (item && /\d/.test(item[2]) === ordered) { items.push(item[3]); index += 1; continue; }
        // Indented continuation lines belong to the previous item.
        if (items.length && /^\s{2,}\S/.test(lines[index]) && !item) { items[items.length - 1] += `\n${lines[index].trim()}`; index += 1; continue; }
        break;
      }
      index -= 1;
      const tag = ordered ? "ol" : "ul";
      html.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${items.map(item => `<li>${item.split("\n").map(renderInline).join("<br>")}</li>`).join("")}</${tag}>`);
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  return html.join("");
}

// ---------------------------------------------------------------------------------------
// Spoken replies: Markdown reduced to plain prose for speech synthesis. Code blocks are not
// read out, link targets and formatting marks are dropped, and each line ends as a sentence.
// ---------------------------------------------------------------------------------------
export function speakableText(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const spoken = [];
  for (let index = 0; index < lines.length; index += 1) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[index]);
    if (fence) {
      const closing = new RegExp(`^\\s{0,3}${fence[1][0] === "`" ? "`" : "~"}{${fence[1].length},}\\s*$`);
      index += 1;
      while (index < lines.length && !closing.test(lines[index])) index += 1;
      spoken.push("Code block omitted.");
      continue;
    }
    let line = lines[index];
    if (TABLE_DIVIDER.test(line) || /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) continue;
    line = line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s{0,3}(>\s?)+/, "")
      .replace(/^\s*([-*+]|\d{1,9}[.)])\s+/, "")
      .replace(/!\[([^\]\n]*)\]\([^)\s]*\)/g, "$1")
      .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1")
      .replace(/\bhttps?:\/\/[^\s<>()]+/g, "link")
      .replace(/`+([^`]*)`+/g, "$1")
      .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
      .replace(/(^|[^\w*])[*_](?=\S)([^*_\n]*?\S)[*_](?![\w*])/g, "$1$2");
    if (line.includes("|")) line = splitRow(line).filter(Boolean).join(", ");
    line = line.replace(/\s+/g, " ").trim();
    if (!line) continue;
    spoken.push(/[.!?:;,]$/.test(line) ? line : `${line}.`);
  }
  return spoken.join(" ");
}

// ---------------------------------------------------------------------------------------
// SSE parsing: feed decoded text chunks; complete events are delivered in order.
// ---------------------------------------------------------------------------------------
export function createSseParser(onEvent) {
  let buffer = "";
  return chunk => {
    buffer += String(chunk).replace(/\r\n?/g, "\n");
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = "message";
      const data = [];
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (!data.length) continue;
      let parsed;
      try { parsed = JSON.parse(data.join("\n")); } catch { parsed = data.join("\n"); }
      onEvent({ event, data: parsed });
    }
  };
}

// ---------------------------------------------------------------------------------------
// Thread list helpers
// ---------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------
// Continuations: a reply cut off at the token budget is continued as a further stored
// assistant message (usage.continuation_of). Display joins the pieces into one reply; the
// last piece decides its status and whether it can be continued again.
// ---------------------------------------------------------------------------------------
export function foldContinuations(messages) {
  const display = [];
  for (const message of messages) {
    const previous = display.at(-1);
    const continues = message.role === "assistant" && message.usage?.continuation_of &&
      previous?.role === "assistant" && previous.partIds.includes(message.usage.continuation_of);
    if (continues) {
      previous.content += message.content;
      previous.partIds.push(message.id);
      previous.last = message;
      continue;
    }
    display.push({ role: message.role, content: message.content, first: message, last: message, partIds: [message.id] });
  }
  return display.map(item => ({
    ...item.first,
    content: item.content,
    status: item.last.status,
    usage: item.last.usage,
    pending: item.last.pending,
    partIds: item.partIds
  }));
}

export function canContinue(displayMessages) {
  const last = displayMessages.at(-1);
  return Boolean(last && last.role === "assistant" && !last.pending && last.status === "complete" && last.usage?.truncated === true);
}

export function filterThreads(threads, query) {
  const needle = String(query || "").trim().toLowerCase();
  return needle ? threads.filter(thread => String(thread.title || "").toLowerCase().includes(needle)) : threads;
}

export function groupThreads(threads, now = new Date()) {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 24 * 60 * 60 * 1000;
  const buckets = [["Today", startOfToday], ["Yesterday", startOfToday - day], ["Previous 7 days", startOfToday - 7 * day], ["Previous 30 days", startOfToday - 30 * day], ["Older", -Infinity]];
  const groups = buckets.map(([label]) => ({ label, threads: [] }));
  for (const thread of [...threads].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))) {
    const time = Date.parse(thread.updated_at) || 0;
    groups[buckets.findIndex(([, from]) => time >= from)].threads.push(thread);
  }
  return groups.filter(group => group.threads.length);
}

// ---------------------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------------------
if (typeof document !== "undefined") {
  const $ = id => document.getElementById(id);
  const state = {
    threads: [],
    activeId: null,
    title: "New chat",
    messages: [],
    models: [],
    defaultModel: null,
    search: "",
    stream: null,
    editingId: null,
    renamingId: null,
    // Files in the composer: { key, file, name, size, status: "uploading"|"ready"|"error",
    // progress, error, retryable, attachment, threadId, request }
    pending: []
  };
  let pendingKey = 0;

  const store = {
    get(key) { try { return localStorage.getItem(STORAGE_PREFIX + key); } catch { return null; } },
    set(key, value) { try { value ? localStorage.setItem(STORAGE_PREFIX + key, value) : localStorage.removeItem(STORAGE_PREFIX + key); } catch {} }
  };
  const chatKey = () => state.activeId || DRAFT_KEY;
  const modelFor = () => store.get(`model:${chatKey()}`) || "";
  const instructionsFor = () => store.get(`instructions:${chatKey()}`) || "";

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      headers: { Accept: "application/json", ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) }
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(payload.error || `Request failed (${response.status}).`), { status: response.status, code: payload.code });
    return payload;
  }

  function showBanner(error) {
    const text = $("banner-text");
    text.replaceChildren();
    if (error?.status === 401) {
      text.append("Your FELTUS session has ended. ");
      const link = document.createElement("a");
      link.href = "/";
      link.textContent = "Sign in again";
      text.append(link);
    } else {
      text.textContent = error?.message || String(error || "Something went wrong.");
    }
    $("banner").hidden = false;
  }
  const hideBanner = () => { $("banner").hidden = true; };

  let toastTimer = null;
  function toast(message) {
    const node = $("toast");
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, 1800);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
  }

  const icon = path => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
  const ICONS = {
    copy: icon('<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 0 1 1-1h9"/>'),
    edit: icon('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>'),
    regenerate: icon('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    rename: icon('<path d="M4 20h4L19 9l-4-4L4 16z"/>'),
    file: icon('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>'),
    speaker: icon('<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
    close: icon('<path d="M6 6l12 12M18 6 6 18"/>'),
    retry: icon('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
    trash: icon('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>')
  };

  // ----- Sidebar -----------------------------------------------------------------------
  const narrow = () => window.matchMedia("(max-width: 820px)").matches;
  function setSidebar(open, remember = true) {
    $("chat-app").dataset.sidebar = open ? "open" : "closed";
    $("sidebar-scrim").hidden = !(open && narrow());
    if (remember && !narrow()) store.set("sidebar", open ? "open" : "closed");
  }

  function renderThreads() {
    const list = $("thread-list");
    list.replaceChildren();
    const visible = filterThreads(state.threads, state.search);
    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "thread-empty";
      empty.textContent = state.search ? "No chats match your search." : "Your chats will appear here.";
      list.append(empty);
      return;
    }
    for (const group of groupThreads(visible)) {
      const heading = document.createElement("h2");
      heading.className = "thread-group";
      heading.textContent = group.label;
      list.append(heading);
      for (const thread of group.threads) list.append(threadItem(thread));
    }
  }

  function threadItem(thread) {
    const item = document.createElement("div");
    item.className = "thread-item";
    item.dataset.threadId = thread.id;
    if (thread.id === state.activeId) item.setAttribute("aria-current", "page");
    if (state.renamingId === thread.id) {
      const input = document.createElement("input");
      input.className = "thread-rename";
      input.value = thread.title;
      input.maxLength = 200;
      input.setAttribute("aria-label", "Chat title");
      let done = false;
      const finish = async save => {
        if (done) return;
        done = true;
        state.renamingId = null;
        const title = input.value.replace(/\s+/g, " ").trim();
        if (save && title && title !== thread.title) {
          try {
            const result = await api(`/api/chat/threads/${encodeURIComponent(thread.id)}`, { method: "PATCH", body: JSON.stringify({ title }) });
            Object.assign(thread, result.thread);
            if (thread.id === state.activeId) setTitle(thread.title);
          } catch (error) { showBanner(error); }
        }
        renderThreads();
      };
      input.addEventListener("keydown", event => {
        if (event.key === "Enter") { event.preventDefault(); finish(true); }
        if (event.key === "Escape") { event.preventDefault(); finish(false); }
      });
      input.addEventListener("blur", () => finish(true));
      item.append(input);
      queueMicrotask(() => { input.focus(); input.select(); });
      return item;
    }
    const link = document.createElement("button");
    link.type = "button";
    link.className = "thread-link";
    link.textContent = thread.title;
    link.title = thread.title;
    link.addEventListener("click", () => { openThread(thread.id); if (narrow()) setSidebar(false, false); });
    const actions = document.createElement("div");
    actions.className = "thread-actions";
    const rename = document.createElement("button");
    rename.type = "button";
    rename.className = "thread-action";
    rename.innerHTML = ICONS.rename;
    rename.setAttribute("aria-label", `Rename ${thread.title}`);
    rename.title = "Rename";
    rename.addEventListener("click", () => { state.renamingId = thread.id; renderThreads(); });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "thread-action danger";
    remove.innerHTML = ICONS.trash;
    remove.setAttribute("aria-label", `Delete ${thread.title}`);
    remove.title = "Delete";
    remove.addEventListener("click", () => deleteThread(thread));
    actions.append(rename, remove);
    item.append(link, actions);
    return item;
  }

  async function loadThreads() {
    const result = await api("/api/chat/threads");
    state.threads = result.threads || [];
    renderThreads();
  }

  async function deleteThread(thread) {
    if (!window.confirm(`Delete "${thread.title}"? This permanently removes the chat and its messages.`)) return;
    try {
      if (state.activeId === thread.id) stopStream();
      await api(`/api/chat/threads/${encodeURIComponent(thread.id)}`, { method: "DELETE" });
      state.threads = state.threads.filter(item => item.id !== thread.id);
      store.set(`model:${thread.id}`, "");
      store.set(`instructions:${thread.id}`, "");
      if (state.activeId === thread.id) newChat();
      else renderThreads();
      toast("Chat deleted");
    } catch (error) {
      showBanner(error);
    }
  }

  // ----- Header controls -----------------------------------------------------------------
  function setTitle(title) {
    state.title = title || "New chat";
    $("chat-title").textContent = state.title;
    document.title = state.activeId ? `${state.title} · FELTUS Chat` : "FELTUS Chat";
  }

  function renderModels() {
    const select = $("model-select");
    const current = modelFor();
    select.replaceChildren();
    const auto = document.createElement("option");
    auto.value = "";
    auto.textContent = state.defaultModel ? `Auto (${state.defaultModel})` : "Auto";
    select.append(auto);
    const names = new Set(state.models);
    if (current && !names.has(current)) names.add(current);
    for (const name of names) {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = state.models.includes(name) ? name : `${name} (unavailable)`;
      select.append(option);
    }
    select.value = current;
  }

  async function loadModels() {
    try {
      const result = await api("/api/chat/models");
      state.models = result.models || [];
      state.defaultModel = result.default_model || null;
    } catch {
      state.models = [];
    }
    renderModels();
  }

  function renderInstructionsDot() {
    $("instructions-dot").hidden = !instructionsFor();
  }

  function openInstructions() {
    const input = $("instructions-input");
    input.value = instructionsFor();
    updateInstructionsCount();
    $("instructions-dialog").showModal();
    input.focus();
  }
  function updateInstructionsCount() {
    $("instructions-count").textContent = `${$("instructions-input").value.length} / ${MAX_INSTRUCTIONS}`;
  }

  // ----- Messages --------------------------------------------------------------------------
  const conversation = () => $("conversation");
  const nearBottom = () => { const node = conversation(); return node.scrollHeight - node.scrollTop - node.clientHeight < 120; };
  const scrollToBottom = (force = false) => { if (force || nearBottom()) conversation().scrollTop = conversation().scrollHeight; };

  function renderMessages() {
    const list = $("messages");
    list.replaceChildren();
    $("empty-state").hidden = state.messages.length > 0;
    const display = foldContinuations(state.messages);
    const lastAssistant = [...display].reverse().find(message => message.role === "assistant");
    for (const message of display) list.append(messageNode(message, { last: message === lastAssistant }));
    renderContinue();
  }

  function renderContinue() {
    $("continue-bar").hidden = Boolean(state.stream) || !canContinue(foldContinuations(state.messages));
  }

  function messageNode(message, { last = false } = {}) {
    const item = document.createElement("li");
    item.className = `message ${message.role}${last ? " last" : ""}`;
    item.dataset.messageId = message.id || "";
    if (message.role === "user" && state.editingId && state.editingId === message.id) {
      item.append(editBox(message));
      return item;
    }
    const files = message.role === "user" && Array.isArray(message.usage?.attachments) ? message.usage.attachments : [];
    if (files.length) {
      const list = document.createElement("ul");
      list.className = "message-attachments";
      list.setAttribute("aria-label", "Attached files");
      for (const file of files) {
        const notes = [formatBytes(file.size_bytes)];
        if (file.truncated) notes.push("beginning only");
        if (file.redacted) notes.push("secrets redacted");
        list.append(attachmentChip({ name: file.name, detail: notes.join(" · ") }));
      }
      item.append(list);
    }
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (message.role === "user" && message.usage?.attachment_only) bubble.hidden = true;
    if (message.role === "assistant") {
      bubble.classList.add("markdown");
      if (message.pending && !message.content) bubble.innerHTML = '<span class="thinking" aria-label="FELTUS is thinking"><i></i><i></i><i></i></span>';
      else bubble.innerHTML = renderMarkdown(message.content) + (message.pending ? '<span class="cursor" aria-hidden="true"></span>' : "");
    } else {
      bubble.textContent = message.content;
    }
    item.append(bubble);
    if (!message.pending) item.append(messageMeta(message, last));
    return item;
  }

  function actionButton(label, iconHtml, onClick, text = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "message-action";
    button.innerHTML = `${iconHtml}${text ? `<span>${escapeHtml(text)}</span>` : ""}`;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function messageMeta(message, last) {
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.append(actionButton("Copy message", ICONS.copy, async () => { await copyText(message.content); toast("Copied"); }));
    const busy = Boolean(state.stream);
    if (message.role === "user" && message.id && !busy) {
      meta.append(actionButton("Edit message", ICONS.edit, () => { state.editingId = message.id; renderMessages(); }));
    }
    if (message.role === "assistant" && message.status === "complete" && message.content) {
      meta.append(actionButton("Read aloud", ICONS.speaker, () => voice.speak(message.content), "Listen"));
    }
    if (message.role === "assistant" && last && !busy) {
      meta.append(actionButton("Regenerate response", ICONS.regenerate, () => regenerate(), "Regenerate"));
    }
    if (message.status === "interrupted" || message.status === "failed") {
      const label = document.createElement("span");
      label.className = `message-state ${message.status}`;
      label.textContent = message.status === "interrupted" ? "Stopped" : "Reply failed";
      meta.append(label);
    }
    return meta;
  }

  function editBox(message) {
    const box = document.createElement("div");
    box.className = "edit-box";
    // An edit keeps the message's files; a files-only message starts with an empty text box.
    const fileIds = (message.usage?.attachments || []).map(file => file.id);
    const area = document.createElement("textarea");
    area.value = message.usage?.attachment_only ? "" : message.content;
    area.maxLength = MAX_MESSAGE;
    area.setAttribute("aria-label", "Edit message");
    const actions = document.createElement("div");
    actions.className = "edit-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "secondary-button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => { state.editingId = null; renderMessages(); });
    const save = document.createElement("button");
    save.type = "button";
    save.className = "primary-button";
    save.textContent = "Send";
    const submit = () => {
      const content = area.value.trim();
      if (!content && !fileIds.length) return;
      state.editingId = null;
      send(content, { editMessageId: message.id, attachments: message.usage?.attachments || [] });
    };
    save.addEventListener("click", submit);
    area.addEventListener("input", () => { save.disabled = !area.value.trim() && !fileIds.length; });
    area.addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); }
      if (event.key === "Escape") { event.preventDefault(); cancel.click(); }
    });
    actions.append(cancel, save);
    box.append(area, actions);
    queueMicrotask(() => { area.focus(); area.setSelectionRange(area.value.length, area.value.length); });
    return box;
  }

  // ----- Threads -------------------------------------------------------------------------
  function setUrl() {
    const url = state.activeId ? `/chat?thread=${encodeURIComponent(state.activeId)}` : "/chat";
    if (`${location.pathname}${location.search}` !== url) history.replaceState(null, "", url);
  }

  function newChat() {
    stopStream();
    discardPending();
    voice.interrupt();
    state.activeId = null;
    state.messages = [];
    state.editingId = null;
    store.set(`model:${DRAFT_KEY}`, "");
    store.set(`instructions:${DRAFT_KEY}`, "");
    setTitle("New chat");
    setUrl();
    renderThreads();
    renderMessages();
    renderModels();
    renderInstructionsDot();
    hideBanner();
    $("prompt").focus();
  }

  async function openThread(id) {
    if (id === state.activeId && state.messages.length) return;
    stopStream();
    // Switching chats silences the previous chat's reply and stops listening.
    voice.interrupt();
    try {
      const result = await api(`/api/chat/threads/${encodeURIComponent(id)}`);
      if (result.thread.id !== state.activeId) discardPending();
      state.activeId = result.thread.id;
      state.messages = result.messages || [];
      state.editingId = null;
      setTitle(result.thread.title);
      setUrl();
      renderThreads();
      renderMessages();
      renderModels();
      renderInstructionsDot();
      hideBanner();
      scrollToBottom(true);
    } catch (error) {
      if (error.status === 404) { newChat(); showBanner(new Error("That chat no longer exists.")); }
      else showBanner(error);
    }
  }

  // Several files attached at once share one new chat rather than each creating their own.
  let creatingThread = null;
  function ensureThread() {
    if (state.activeId) return Promise.resolve(state.activeId);
    creatingThread ||= createThread().finally(() => { creatingThread = null; });
    return creatingThread;
  }

  async function createThread() {
    const result = await api("/api/chat/threads", { method: "POST", body: JSON.stringify({}) });
    const thread = result.thread;
    // Carry the draft chat's model and instructions over to the new chat.
    store.set(`model:${thread.id}`, store.get(`model:${DRAFT_KEY}`) || "");
    store.set(`instructions:${thread.id}`, store.get(`instructions:${DRAFT_KEY}`) || "");
    store.set(`model:${DRAFT_KEY}`, "");
    store.set(`instructions:${DRAFT_KEY}`, "");
    state.activeId = thread.id;
    state.threads = [thread, ...state.threads.filter(item => item.id !== thread.id)];
    setTitle(thread.title);
    setUrl();
    renderThreads();
    return thread.id;
  }

  // ----- Streaming -----------------------------------------------------------------------
  function setStreaming(active) {
    $("stop").hidden = !active;
    $("send").hidden = active;
    if (active) $("continue-bar").hidden = true;
    $("chat-app").classList.toggle("streaming", active);
    conversation().setAttribute("aria-busy", String(active));
    updateSend();
  }

  function stopStream() {
    if (state.stream) state.stream.abort();
  }

  async function send(content, { editMessageId = null, attachments = [] } = {}) {
    if (state.stream) return;
    hideBanner();
    let threadId;
    try {
      threadId = await ensureThread();
    } catch (error) {
      showBanner(error);
      return;
    }
    if (editMessageId) {
      const index = state.messages.findIndex(message => message.id === editMessageId);
      if (index >= 0) state.messages = state.messages.slice(0, index);
    }
    const usage = attachments.length ? { attachments, ...(content ? {} : { attachment_only: true }) } : {};
    state.messages.push({ id: null, role: "user", content, status: "complete", usage, local: true });
    await streamReply(threadId, {
      content,
      ...(editMessageId ? { edit_message_id: editMessageId } : {}),
      ...(attachments.length || editMessageId ? { attachment_ids: attachments.map(file => file.id) } : {})
    });
  }

  async function regenerate() {
    if (state.stream || !state.activeId) return;
    hideBanner();
    const lastUser = [...state.messages].reverse().find(message => message.role === "user");
    if (!lastUser) return;
    state.messages = state.messages.slice(0, state.messages.indexOf(lastUser) + 1);
    await streamReply(state.activeId, { regenerate: true });
  }

  // The last reply stopped at the token budget: stream the rest into the same bubble.
  async function continueReply() {
    if (state.stream || !state.activeId || !canContinue(foldContinuations(state.messages))) return;
    hideBanner();
    const lastPart = state.messages.at(-1);
    await streamReply(state.activeId, { continue: true }, { continuationOf: lastPart.id });
  }

  async function streamReply(threadId, body, { continuationOf = null } = {}) {
    const reply = { id: null, role: "assistant", content: "", pending: true, status: "complete", usage: continuationOf ? { continuation_of: continuationOf } : {} };
    state.messages.push(reply);
    const conversationAtStart = state.messages;
    // The user may open another chat mid-stream; only that same conversation is updated.
    const stillShown = () => state.activeId === threadId && state.messages === conversationAtStart;
    renderMessages();
    scrollToBottom(true);
    const controller = new AbortController();
    state.stream = controller;
    setStreaming(true);
    let frame = 0;
    const paint = () => {
      frame = 0;
      if (!stillShown()) return;
      const node = $("messages").lastElementChild?.querySelector(".bubble");
      if (!node) return;
      const follow = nearBottom();
      // A continuation streams into the reply it continues, so paint the joined text.
      const shownText = foldContinuations(state.messages).at(-1)?.content || "";
      node.innerHTML = shownText ? renderMarkdown(shownText) + '<span class="cursor" aria-hidden="true"></span>' : node.innerHTML;
      if (follow) scrollToBottom(true);
    };
    let finished = false;
    let streamError = null;
    let newTitle = null;
    try {
      const model = modelFor();
      const instructions = instructionsFor();
      const response = await fetch(`/api/chat/threads/${encodeURIComponent(threadId)}/messages`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ ...body, ...(model ? { model } : {}), ...(instructions ? { instructions } : {}) }),
        signal: controller.signal
      });
      if (!(response.headers.get("content-type") || "").startsWith("text/event-stream")) {
        const payload = await response.json().catch(() => ({}));
        throw Object.assign(new Error(payload.error || `Request failed (${response.status}).`), { status: response.status, code: payload.code });
      }
      const parse = createSseParser(({ event, data }) => {
        if (event === "message.created") {
          const user = [...state.messages].reverse().find(message => message.role === "user");
          if (user && data.message && !data.continued) Object.assign(user, data.message, { local: false });
        } else if (event === "token") {
          reply.content += data.text || "";
          if (!frame) frame = requestAnimationFrame(paint);
        } else if (event === "done") {
          finished = true;
          Object.assign(reply, data.message || {}, { pending: false });
          if (data.title) newTitle = data.title;
        } else if (event === "error") {
          streamError = Object.assign(new Error(data.error || "The reply could not be completed."), { code: data.code });
        }
      });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(decoder.decode(value, { stream: true }));
      }
    } catch (error) {
      if (error?.name !== "AbortError") streamError = error;
    } finally {
      if (frame) cancelAnimationFrame(frame);
      state.stream = null;
      reply.pending = false;
      if (!finished) reply.status = controller.signal.aborted ? "interrupted" : "failed";
      // A request refused before streaming (validation, rate limit) leaves nothing to show.
      const shown = stillShown();
      if (shown && !finished && !reply.content) state.messages = state.messages.filter(message => message !== reply);
      setStreaming(false);
      if (newTitle) {
        if (state.activeId === threadId) setTitle(newTitle);
        const thread = state.threads.find(item => item.id === threadId);
        if (thread) thread.title = newTitle;
      }
      const thread = state.threads.find(item => item.id === threadId);
      if (thread) thread.updated_at = new Date().toISOString();
      renderThreads();
      if (shown) { renderMessages(); scrollToBottom(); }
      // Voice mode reads each completed reply aloud (the whole reply, continuations joined).
      if (shown && finished && !streamError && voice.active()) {
        const spokenReply = foldContinuations(state.messages).at(-1);
        if (spokenReply?.role === "assistant" && spokenReply.content) voice.speak(spokenReply.content);
      }
      if (streamError && shown) {
        showBanner(streamError);
        // Re-read the stored conversation so the screen matches what was saved.
        if (state.activeId === threadId && !reply.content) {
          api(`/api/chat/threads/${encodeURIComponent(threadId)}`).then(result => {
            if (state.activeId !== threadId || state.stream) return;
            state.messages = result.messages || [];
            renderMessages();
          }).catch(() => {});
        }
      }
    }
  }

  // ----- Composer ------------------------------------------------------------------------
  function autosize() {
    const prompt = $("prompt");
    prompt.style.height = "auto";
    prompt.style.height = `${Math.min(prompt.scrollHeight, window.innerHeight * 0.4)}px`;
  }
  // Files still uploading or failed hold the message back until they are retried or removed.
  const pendingBlocked = () => state.pending.some(item => item.status !== "ready");
  const readyFiles = () => state.pending.filter(item => item.status === "ready");
  function updateSend() {
    const value = $("prompt").value;
    const blocked = pendingBlocked();
    $("send").disabled = Boolean(state.stream) || blocked || (!value.trim() && !readyFiles().length) || value.length > MAX_MESSAGE;
    $("send").title = blocked ? "Wait for files to finish uploading, or remove the ones that failed" : "Send message";
    $("char-count").textContent = value.length > MAX_MESSAGE - 1000 ? `${value.length} / ${MAX_MESSAGE}` : "";
  }
  function submitPrompt() {
    const prompt = $("prompt");
    const content = prompt.value.trim();
    const files = readyFiles();
    if ((!content && !files.length) || state.stream || content.length > MAX_MESSAGE || pendingBlocked()) return;
    prompt.value = "";
    state.pending = [];
    renderPending();
    autosize();
    updateSend();
    send(content, { attachments: files.map(item => item.attachment) });
  }

  // ----- Attachments ---------------------------------------------------------------------
  function attachmentChip({ name, detail, status = "ready", progress = 0 }) {
    const chip = document.createElement("li");
    chip.className = `attachment-chip ${status}`;
    chip.title = name;
    chip.innerHTML = ICONS.file;
    const text = document.createElement("span");
    text.className = "attachment-text";
    const label = document.createElement("span");
    label.className = "attachment-name";
    label.textContent = name;
    const info = document.createElement("span");
    info.className = "attachment-detail";
    info.textContent = detail;
    text.append(label, info);
    chip.append(text);
    if (status === "uploading") {
      const bar = document.createElement("span");
      bar.className = "attachment-progress";
      bar.style.width = `${Math.round(progress * 100)}%`;
      chip.setAttribute("aria-busy", "true");
      chip.append(bar);
    }
    return chip;
  }

  function chipButton(label, iconHtml, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "attachment-action";
    button.innerHTML = iconHtml;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function renderPending() {
    const tray = $("attachment-tray");
    tray.replaceChildren();
    tray.hidden = !state.pending.length;
    for (const item of state.pending) {
      const detail = item.status === "uploading"
        ? `Uploading… ${Math.round(item.progress * 100)}%`
        : item.status === "error"
          ? item.error
          : [formatBytes(item.size), item.attachment?.truncated ? "beginning only" : "", item.attachment?.redacted ? "secrets redacted" : ""].filter(Boolean).join(" · ");
      const chip = attachmentChip({ name: item.name, detail, status: item.status, progress: item.progress });
      chip.dataset.pendingKey = String(item.key);
      if (item.status === "error" && item.retryable) chip.append(chipButton(`Retry ${item.name}`, ICONS.retry, () => uploadPending(item)));
      chip.append(chipButton(`Remove ${item.name}`, ICONS.close, () => removePending(item)));
      tray.append(chip);
    }
    updateSend();
  }

  function addFiles(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    hideBanner();
    const room = ATTACHMENT_LIMITS.maxPerMessage - state.pending.length;
    if (files.length > room) showBanner(new Error(`You can attach up to ${ATTACHMENT_LIMITS.maxPerMessage} files per message.`));
    for (const file of files.slice(0, Math.max(0, room))) {
      const problem = attachmentProblem(file);
      const item = { key: (pendingKey += 1), file, name: file.name || "file", size: file.size, status: problem ? "error" : "uploading", progress: 0, error: problem, retryable: false, attachment: null, threadId: null, request: null };
      state.pending.push(item);
      if (!problem) uploadPending(item);
    }
    renderPending();
    $("prompt").focus();
  }

  async function uploadPending(item) {
    Object.assign(item, { status: "uploading", progress: 0, error: null, retryable: false });
    renderPending();
    let threadId;
    try {
      threadId = await ensureThread();
    } catch (error) {
      return failPending(item, error?.message || "Couldn't start a chat for this file.", true);
    }
    if (!state.pending.includes(item)) return;
    item.threadId = threadId;
    const request = new XMLHttpRequest();
    item.request = request;
    request.open("POST", `/api/chat/threads/${encodeURIComponent(threadId)}/attachments?name=${encodeURIComponent(item.name)}`);
    request.setRequestHeader("Accept", "application/json");
    request.setRequestHeader("Content-Type", item.file.type || "application/octet-stream");
    request.upload.addEventListener("progress", event => {
      if (!event.lengthComputable || item.request !== request) return;
      item.progress = Math.min(0.99, event.loaded / Math.max(1, event.total));
      const chip = $("attachment-tray").querySelector(`[data-pending-key="${item.key}"]`);
      const bar = chip?.querySelector(".attachment-progress");
      if (bar) bar.style.width = `${Math.round(item.progress * 100)}%`;
      const detail = chip?.querySelector(".attachment-detail");
      if (detail) detail.textContent = `Uploading… ${Math.round(item.progress * 100)}%`;
    });
    request.addEventListener("load", () => {
      if (item.request !== request) return;
      item.request = null;
      let payload = {};
      try { payload = JSON.parse(request.responseText || "{}"); } catch {}
      if (request.status === 201 && payload.attachment?.id) {
        Object.assign(item, { status: "ready", progress: 1, attachment: payload.attachment });
        renderPending();
        return;
      }
      if (request.status === 401) showBanner(Object.assign(new Error("Your FELTUS session has ended."), { status: 401 }));
      // Validation refusals (type, size, content) won't change on retry; other failures may.
      const retryable = request.status === 0 || request.status === 429 || request.status >= 500;
      failPending(item, payload.error || `Upload failed (${request.status}).`, retryable);
    });
    request.addEventListener("error", () => { if (item.request === request) { item.request = null; failPending(item, "Upload failed. Check your connection.", true); } });
    request.addEventListener("abort", () => { if (item.request === request) item.request = null; });
    request.send(item.file);
  }

  function failPending(item, message, retryable) {
    if (!state.pending.includes(item)) return;
    Object.assign(item, { status: "error", error: message, retryable });
    renderPending();
  }

  function forgetUpload(item) {
    item.request?.abort();
    item.request = null;
    // An uploaded but unsent file is removed from the server (best effort).
    if (item.status === "ready" && item.attachment?.id && item.threadId) {
      fetch(`/api/chat/threads/${encodeURIComponent(item.threadId)}/attachments/${encodeURIComponent(item.attachment.id)}`, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
    }
  }

  function removePending(item) {
    forgetUpload(item);
    state.pending = state.pending.filter(entry => entry !== item);
    renderPending();
    $("prompt").focus();
  }

  function discardPending() {
    if (!state.pending.length) return;
    for (const item of state.pending) forgetUpload(item);
    state.pending = [];
    renderPending();
  }

  const draggingFiles = event => [...(event.dataTransfer?.types || [])].includes("Files");
  function bindFileDrop() {
    let depth = 0;
    const overlay = $("drop-overlay");
    document.addEventListener("dragenter", event => {
      if (!draggingFiles(event)) return;
      event.preventDefault();
      depth += 1;
      overlay.hidden = false;
    });
    document.addEventListener("dragover", event => {
      if (!draggingFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });
    document.addEventListener("dragleave", event => {
      if (!draggingFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) overlay.hidden = true;
    });
    document.addEventListener("drop", event => {
      if (!draggingFiles(event)) return;
      event.preventDefault();
      depth = 0;
      overlay.hidden = true;
      addFiles(event.dataTransfer.files);
    });
  }

  // ----- Voice -----------------------------------------------------------------------------
  // Dictation uses the browser's SpeechRecognition; spoken replies use speechSynthesis.
  // Either may be missing or refused: that is reported in the voice bar and never thrown.
  const voice = (() => {
    let mode = false;
    let recognition = null;
    let listening = false;
    let speaking = false;
    // Bumped on every new or cancelled utterance so a late onend from a cancelled one
    // (browsers fire it on cancel) never resumes listening.
    let speechToken = 0;
    let statusTimer = null;

    const Recognition = () => window.SpeechRecognition || window.webkitSpeechRecognition || null;
    const synth = () => (typeof window.speechSynthesis?.speak === "function" && typeof window.SpeechSynthesisUtterance === "function" ? window.speechSynthesis : null);

    function status(text, kind = "") {
      clearTimeout(statusTimer);
      const node = $("voice-status");
      node.textContent = text;
      node.className = `voice-status${kind ? ` ${kind}` : ""}`;
      // Problems clear themselves; they never block typing or sending.
      if (kind === "error") statusTimer = setTimeout(() => { if (node.classList.contains("error")) status(""); }, 8000);
      renderBar();
    }
    function renderBar() {
      $("stop-speaking").hidden = !speaking;
      $("voice-bar").hidden = !speaking && !$("voice-status").textContent;
    }
    function renderMic() {
      const mic = $("mic");
      mic.classList.toggle("listening", listening);
      mic.setAttribute("aria-pressed", String(listening));
      const label = listening ? "Stop voice input" : "Start voice input";
      mic.setAttribute("aria-label", label);
      mic.title = label;
      const toggle = $("voice-mode");
      toggle.setAttribute("aria-pressed", String(mode));
      toggle.title = mode ? "Turn off voice mode" : "Voice mode: speak your message and hear FELTUS reply";
    }

    function listen() {
      stopSpeaking();
      if (listening) return;
      const Constructor = Recognition();
      if (!Constructor) {
        status(mode
          ? "Voice input isn't supported in this browser, so type your messages. Replies will still be read aloud."
          : "Voice input isn't supported in this browser. Try Chrome or Edge, or type your message.", "error");
        return;
      }
      const prompt = $("prompt");
      const base = prompt.value.replace(/\s+$/, "");
      let heard = "";
      let failed = false;
      let cancelled = false;
      let instance;
      try {
        instance = new Constructor();
        instance.continuous = false;
        instance.interimResults = true;
        instance.lang = navigator.language || "en-US";
      } catch {
        status("Voice input couldn't start in this browser.", "error");
        return;
      }
      instance.onresult = event => {
        let finalText = "";
        let interim = "";
        for (let index = 0; index < event.results.length; index += 1) {
          const result = event.results[index];
          if (result.isFinal) finalText += result[0].transcript;
          else interim += result[0].transcript;
        }
        heard = (finalText + interim).trim();
        prompt.value = [base, heard].filter(Boolean).join(" ").slice(0, MAX_MESSAGE);
        autosize();
        updateSend();
      };
      instance.onerror = event => {
        if (event?.error === "aborted") return;
        failed = true;
        const messages = {
          "not-allowed": "Microphone access is blocked. Allow the microphone for this site to talk to FELTUS.",
          "service-not-allowed": "Voice input isn't allowed in this browser. Type your message instead.",
          "no-speech": "No speech was heard. Try again.",
          "audio-capture": "No microphone was found.",
          network: "Voice input needs a network connection. Try again."
        };
        status(messages[event?.error] || "Voice input stopped unexpectedly. Try again.", "error");
      };
      instance.onend = () => {
        if (recognition !== instance) return;
        recognition = null;
        listening = false;
        renderMic();
        if (!failed) status("");
        // Voice mode: a finished utterance is sent like a typed message.
        if (mode && !failed && !cancelled && heard) submitPrompt();
      };
      instance.cancelUtterance = () => { cancelled = true; };
      recognition = instance;
      try {
        instance.start();
      } catch {
        recognition = null;
        status("Voice input couldn't start. Try again.", "error");
        return;
      }
      listening = true;
      renderMic();
      status(mode ? "Listening… speak, and FELTUS will answer when you pause." : "Listening…", "listening");
    }

    // Stopping by hand keeps the words in the composer without sending them.
    function stopListening({ abort = false } = {}) {
      const instance = recognition;
      if (!instance) return;
      instance.cancelUtterance?.();
      try { abort ? instance.abort() : instance.stop(); } catch {}
      if (abort) {
        recognition = null;
        listening = false;
        renderMic();
        status("");
      }
    }

    function speak(markdown) {
      const engine = synth();
      if (!engine) { status("Spoken replies aren't supported in this browser.", "error"); return; }
      const text = speakableText(markdown);
      if (!text) return;
      stopListening({ abort: true });
      stopSpeaking();
      const token = (speechToken += 1);
      const utterance = new window.SpeechSynthesisUtterance(text);
      utterance.lang = navigator.language || "en-US";
      const finish = ({ resume }) => {
        if (token !== speechToken) return;
        speaking = false;
        status("");
        // Hands-free: listen for the next question once the reply has been read.
        if (resume && mode && !state.stream) listen();
      };
      utterance.onend = () => finish({ resume: true });
      utterance.onerror = event => {
        if (token !== speechToken) return;
        if (event?.error && !["interrupted", "canceled"].includes(event.error)) {
          speaking = false;
          status("The reply couldn't be read aloud.", "error");
          return;
        }
        finish({ resume: false });
      };
      speaking = true;
      status("Speaking…", "speaking");
      try {
        engine.speak(utterance);
      } catch {
        speaking = false;
        status("The reply couldn't be read aloud.", "error");
      }
    }

    function stopSpeaking() {
      speechToken += 1;
      const wasSpeaking = speaking;
      speaking = false;
      try { synth()?.cancel(); } catch {}
      if (wasSpeaking) status("");
      renderBar();
    }

    function setMode(on) {
      mode = Boolean(on);
      renderMic();
      if (mode) listen();
      else { stopListening({ abort: true }); stopSpeaking(); status(""); }
    }

    return {
      active: () => mode,
      listening: () => listening,
      speaking: () => speaking,
      toggleMic: () => (listening ? stopListening() : listen()),
      toggleMode: () => setMode(!mode),
      speak,
      stopSpeaking,
      // Leaving a chat: silence the reply and stop listening, but keep voice mode on.
      interrupt() { stopListening({ abort: true }); stopSpeaking(); },
      render: renderMic
    };
  })();

  // ----- Wiring ----------------------------------------------------------------------------
  function bind() {
    $("composer").addEventListener("submit", event => { event.preventDefault(); submitPrompt(); });
    $("prompt").addEventListener("input", () => { autosize(); updateSend(); });
    $("prompt").addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submitPrompt(); }
    });
    $("attach").addEventListener("click", () => $("file-input").click());
    $("file-input").accept = ATTACHMENT_EXTENSIONS.join(",");
    $("file-input").addEventListener("change", event => { addFiles(event.target.files); event.target.value = ""; });
    // Pasting files (or a screenshot) attaches them; pasted text is left to the textarea.
    $("prompt").addEventListener("paste", event => {
      const files = event.clipboardData?.files;
      if (files?.length) { event.preventDefault(); addFiles(files); }
    });
    bindFileDrop();
    $("mic").addEventListener("click", () => voice.toggleMic());
    $("voice-mode").addEventListener("click", () => voice.toggleMode());
    $("stop-speaking").addEventListener("click", () => voice.stopSpeaking());
    $("stop").addEventListener("click", stopStream);
    $("continue-generating").addEventListener("click", () => continueReply());
    $("new-chat").addEventListener("click", () => { newChat(); if (narrow()) setSidebar(false, false); });
    $("thread-search").addEventListener("input", event => { state.search = event.target.value; renderThreads(); });
    $("collapse-sidebar").addEventListener("click", () => setSidebar(false));
    $("open-sidebar").addEventListener("click", () => setSidebar(true));
    $("sidebar-scrim").addEventListener("click", () => setSidebar(false, false));
    $("banner-close").addEventListener("click", hideBanner);
    $("model-select").addEventListener("change", event => { store.set(`model:${chatKey()}`, event.target.value); });
    $("open-instructions").addEventListener("click", openInstructions);
    $("instructions-input").addEventListener("input", updateInstructionsCount);
    $("instructions-clear").addEventListener("click", () => { $("instructions-input").value = ""; updateInstructionsCount(); $("instructions-input").focus(); });
    $("instructions-cancel").addEventListener("click", () => $("instructions-dialog").close());
    $("instructions-form").addEventListener("submit", () => {
      store.set(`instructions:${chatKey()}`, $("instructions-input").value.trim().slice(0, MAX_INSTRUCTIONS));
      renderInstructionsDot();
      toast("Instructions saved for this chat");
    });
    document.querySelectorAll("[data-suggestion]").forEach(button => button.addEventListener("click", () => {
      $("prompt").value = button.dataset.suggestion;
      autosize();
      updateSend();
      submitPrompt();
    }));
    // Copy buttons inside rendered code blocks.
    $("messages").addEventListener("click", async event => {
      const button = event.target.closest("[data-copy-code]");
      if (!button) return;
      const code = button.closest(".code-block")?.querySelector("code")?.textContent || "";
      await copyText(code);
      const label = button.querySelector("span");
      if (label) { label.textContent = "Copied"; setTimeout(() => { label.textContent = "Copy"; }, 1500); }
    });
    document.addEventListener("keydown", event => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "o") { event.preventDefault(); newChat(); }
      if (event.key === "Escape" && state.stream && document.activeElement === $("prompt")) stopStream();
      else if (event.key === "Escape" && voice.speaking()) voice.stopSpeaking();
    });
    window.addEventListener("resize", () => { $("sidebar-scrim").hidden = !(narrow() && $("chat-app").dataset.sidebar === "open"); });
  }

  async function boot() {
    bind();
    setSidebar(narrow() ? false : store.get("sidebar") !== "closed", false);
    setStreaming(false);
    autosize();
    const requested = new URLSearchParams(location.search).get("thread");
    loadModels();
    try {
      await loadThreads();
    } catch (error) {
      renderThreads();
      showBanner(error);
      return;
    }
    if (requested && state.threads.some(thread => thread.id === requested)) await openThread(requested);
    else newChat();
  }

  window.feltusChat = { state };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}
