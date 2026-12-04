// FELTUS Chat web UI (/chat). Talks only to /api/chat/*; replies stream over SSE.
// Pure helpers are exported for tests; the UI boots only when a document exists.

const MAX_MESSAGE = 8000;
const MAX_INSTRUCTIONS = 4000;
const STORAGE_PREFIX = "feltus-chat:";
const DRAFT_KEY = "draft";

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
    renamingId: null
  };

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
    const bubble = document.createElement("div");
    bubble.className = "bubble";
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
    const area = document.createElement("textarea");
    area.value = message.content;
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
      if (!content) return;
      state.editingId = null;
      send(content, { editMessageId: message.id });
    };
    save.addEventListener("click", submit);
    area.addEventListener("input", () => { save.disabled = !area.value.trim(); });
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
    try {
      const result = await api(`/api/chat/threads/${encodeURIComponent(id)}`);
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

  async function ensureThread() {
    if (state.activeId) return state.activeId;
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

  async function send(content, { editMessageId = null } = {}) {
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
    state.messages.push({ id: null, role: "user", content, status: "complete", local: true });
    await streamReply(threadId, { content, ...(editMessageId ? { edit_message_id: editMessageId } : {}) });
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
  function updateSend() {
    const value = $("prompt").value;
    $("send").disabled = Boolean(state.stream) || !value.trim() || value.length > MAX_MESSAGE;
    $("char-count").textContent = value.length > MAX_MESSAGE - 1000 ? `${value.length} / ${MAX_MESSAGE}` : "";
  }
  function submitPrompt() {
    const prompt = $("prompt");
    const content = prompt.value.trim();
    if (!content || state.stream || content.length > MAX_MESSAGE) return;
    prompt.value = "";
    autosize();
    updateSend();
    send(content);
  }

  // ----- Wiring ----------------------------------------------------------------------------
  function bind() {
    $("composer").addEventListener("submit", event => { event.preventDefault(); submitPrompt(); });
    $("prompt").addEventListener("input", () => { autosize(); updateSend(); });
    $("prompt").addEventListener("keydown", event => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); submitPrompt(); }
    });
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
