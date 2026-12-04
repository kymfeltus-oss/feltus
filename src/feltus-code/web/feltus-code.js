const $ = id => document.getElementById(id);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const studioParams = new URLSearchParams(location.search);
const projectId = studioParams.get("app_id");
const embedded = studioParams.get("embedded") === "1" && studioParams.get("surface") !== "code";
const compactSidebar = matchMedia("(max-width: 760px)");
const compactPanel = matchMedia("(max-width: 850px)");
if (embedded) document.body.classList.add("embedded-studio");
if (projectId) {
  const appPath = `/apps/${encodeURIComponent(projectId)}`;
  $("connections-link").href = `${appPath}/relationships`;
  $("my-app-link").href = appPath;
  $("code-source-link").href = `${appPath}/source`;
  $("open-builds").href = `${appPath}/builds`;
}
let previewHeartbeatTimer = null;
let previewHeartbeatBusy = false;

const state = {
  activePane: "chat",
  activePath: null,
  files: new Map(),
  expanded: new Set(),
  searchGeneration: 0,
  projectMapBusy: false,
  capabilities: {},
  role: "viewer",
  isAppOwner: false,
  tasks: [],
  unavailableTasks: [],
  aiMode: "Build",
  plan: null,
  planPrompt: null,
  appName: "Your application",
  appDescription: "",
  applicationCreated: false,
  appliedSummary: "",
  changeSet: null,
  changeSetApplyOperations: null,
  remainingChangeSet: null,
  selectedChangeIds: new Set(),
  contextReferences: [],
  approvalMode: "auto_edit",
  activeExecutionId: null,
  cancellingExecutionId: null,
  pendingResumeExecutionId: null,
  executionStatus: null,
  executionPollTimer: null,
  codeThreadId: null,
  threadPresentationGeneration: 0,
  codeThreads: [],
  executionSteps: new Map(),
  aiRequest: null,
  taskRequest: null,
  context: null,
  preview: { status: "stopped", errors: [] },
  previewGeneration: 0,
  previewOperation: null,
  dependencyInstallRequest: null,
  undo: null,
  approvedCheckpoints: [],
  checkpointBusy: false,
  lastAppliedPaths: [],
  gitStatus: "",
  version: null,
  environments: [],
  schemaBusy: false,
  versionBusy: false,
  productionization: null,
  productionizationRunId: null,
  productionizationBusy: false,
  productionizationPlanning: false,
  releaseReadiness: null,
  releaseReadinessBusy: false,
  lastAppliedProductionizationRunId: null,
  deploymentBusy: false,
  idempotencyKey: null,
  design: null,
  designLoaded: false,
  designLoading: false,
  designViewport: "desktop",
  designPageId: "",
  designComponentId: "",
  designProposal: null,
  designReview: null,
  designBusy: false
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers: {
      Accept: "application/json",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });
  const contentType = response.headers.get("content-type") || "";
  const data = contentType.includes("application/json") ? await response.json().catch(() => ({})) : await response.text();
  if (!response.ok || data?.ok === false) {
    const error = new Error(data?.error || `Request failed (${response.status}).`);
    error.code = data?.code;
    error.requestId = data?.request_id || response.headers.get("x-request-id");
    throw error;
  }
  return data;
}

function projectQuery(path) {
  const url = new URL(path, location.origin);
  url.searchParams.set("app_id", projectId || "");
  return url.pathname + url.search;
}

function setStatus(message, error = false) {
  $("status").textContent = message;
  $("status").dataset.error = error ? "true" : "false";
}

function setAssistantError(error = null) {
  const node = $("assistant-error");
  if (!node) return;
  renderFriendlyError(node, error);
}

function renderFriendlyError(node, error) {
  node.replaceChildren();
  node.hidden = !error;
  if (!error) return;
  const message = document.createElement("p");
  message.textContent = "FELTUS couldn’t complete that request. Please try again. If it continues, open technical details.";
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Technical details";
  const technical = document.createElement("pre");
  technical.textContent = errorMessage(error);
  details.append(summary, technical);
  node.append(message, details);
}

function updateAssistantAction() {
  const button = $("send-ai");
  if (!button) return;
  const label = state.aiMode === "Plan"
    ? "Create my app"
    : state.aiMode === "Build"
      ? "Run agent"
      : `Send ${state.aiMode.toLowerCase()}`;
  const icon = document.createElement("span");
  icon.textContent = "↑";
  icon.setAttribute("aria-hidden", "true");
  button.replaceChildren(document.createTextNode(label), icon);
  button.setAttribute("aria-label", state.aiMode === "Build" ? "Run FELTUS CODE agent" : label);
}

function setAssistantMode(mode) {
  state.aiMode = mode;
  $$('[data-ai-mode]').forEach(button => button.classList.toggle("active", button.dataset.aiMode === mode));
  updateAssistantAction();
}

function errorMessage(error) {
  return `${error.code || "REQUEST_FAILED"}: ${error.message}${error.requestId ? ` · request ${error.requestId}` : ""}`;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function setSidebarOpen(open) {
  $("code-sidebar").hidden = !open;
  $("code-shell").classList.toggle("sidebar-closed", !open);
  $("toggle-sidebar").setAttribute("aria-expanded", String(open));
  $("toggle-sidebar").setAttribute("aria-label", open ? "Hide sidebar" : "Show sidebar");
}

function switchPane(name, { showPanel = name !== "chat" || !compactPanel.matches } = {}) {
  if (!$("pane-" + name)) return;
  state.activePane = name;
  const splitPanes = ["chat", "changes", "preview", "design", "launch"];
  const splitWorkspace = splitPanes.includes(name);
  const workspace = document.querySelector(".workspace-panel");
  workspace.classList.toggle("split-workspace", splitWorkspace);
  $("code-shell").classList.toggle("panel-closed", !showPanel);
  $("panel-tabs").hidden = !showPanel;
  $("toggle-panel").setAttribute("aria-expanded", String(showPanel));
  $("toggle-panel").setAttribute("aria-label", showPanel ? "Hide side panel" : "Show side panel");
  const inspectionPane = name === "chat" ? "preview" : name;
  $$('[data-workspace-tab]').forEach(button => {
    const active = button.dataset.workspaceTab === (button.closest("#panel-tabs") ? inspectionPane : name);
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  $$('[data-pane]').forEach(pane => {
    const active = splitWorkspace
      ? pane.dataset.pane === "chat" || (showPanel && pane.dataset.pane === inspectionPane)
      : pane.dataset.pane === name;
    pane.hidden = !active;
    pane.classList.toggle("active", active);
  });
  if (name === "data") renderSchema();
  if (showPanel && inspectionPane === "preview") renderPreview();
  if (showPanel && name === "design") loadDesign().catch(showError);
  // Load or unload the Design canvas as its pane opens or closes.
  renderDesignPreview();
}

function closeSidePanel() {
  const isSplit = document.querySelector(".workspace-panel").classList.contains("split-workspace");
  switchPane(isSplit ? state.activePane : "chat", { showPanel: false });
  $("toggle-panel").focus();
}

function setChatProgress(message) {
  let progress = $("chat-progress");
  if (!progress) {
    progress = document.createElement("article");
    progress.id = "chat-progress";
    progress.className = "chat-message assistant chat-progress";
    progress.setAttribute("role", "status");
    const label = document.createElement("small");
    label.textContent = "FELTUS";
    const body = document.createElement("div");
    progress.append(label, body);
  }
  progress.lastElementChild.textContent = message;
  appendToConversation(progress);
  progress.scrollIntoView({ block: "nearest" });
}

// ---- Preview iframes ----------------------------------------------------------------------
// A running preview iframe is never reloaded by a status refresh or re-render: its src changes
// only when the preview URL changes, or when the user asks (Refresh / Restart / Start).
// Moving an iframe in the DOM also reloads it, so the chat preview card is never re-parented;
// new conversation nodes are inserted above it instead.

// Where the app is served (the server's frame_url: the project's dedicated preview origin in
// development, the same-origin path proxy otherwise).
function previewFrameUrl() {
  return state.preview?.frame_url || state.previewFrameUrl || projectQuery("/api/code/preview/frame");
}

// The Design Studio canvas edits the preview's DOM, so it always uses the same-origin proxy.
function designPreviewFrameUrl() {
  return projectQuery("/api/code/preview/frame");
}

function showPreviewFrame(frame, url, { force = false } = {}) {
  if (!frame || !url) return false;
  if (!force && frame.dataset.previewUrl === url && frame.hasAttribute("src")) return false;
  frame.dataset.previewUrl = url;
  // Setting src (even to the same value) navigates the frame: a forced reload.
  frame.setAttribute("src", url);
  return true;
}

function clearPreviewFrame(frame) {
  if (!frame) return;
  if (frame.hasAttribute("src")) frame.removeAttribute("src");
  delete frame.dataset.previewUrl;
}

// Statuses that mean there is no app to show. ("starting"/"stopping" during a restart keep the
// current frame until the restart finishes and sets the new one.)
function previewIsGone() {
  return ["stopped", "failed", "unavailable", "dependencies_not_installed"].includes(state.preview?.status);
}

function syncPreviewFrame(frame, url) {
  if (state.preview?.status === "running") showPreviewFrame(frame, url);
  else if (previewIsGone()) clearPreviewFrame(frame);
}

function previewStartDisabled() {
  return !state.capabilities.canUseTerminal || state.preview.available === false ||
    Boolean(state.previewOperation || state.dependencyInstallRequest) || ["starting", "stopping"].includes(state.preview.status);
}

// Adds a node to the conversation just above the chat preview card, which stays in place.
function appendToConversation(node) {
  const conversation = $("conversation");
  const previewCard = $("chat-preview-card");
  if (previewCard && node !== previewCard && previewCard.parentElement === conversation) {
    conversation.insertBefore(node, previewCard);
  } else {
    conversation.append(node);
  }
}

function renderChatPreviewCard() {
  const card = $("chat-preview-card");
  if (!card) return;
  const conversation = $("conversation");
  const running = state.preview.status === "running";
  const hasMessages = Boolean(conversation.querySelector(".chat-message:not(#chat-progress)"));
  card.hidden = !running && !hasMessages;
  if (card.hidden) return;
  const frame = $("chat-preview-frame");
  const status = $("chat-preview-status");
  const start = $("chat-start-preview");
  status.textContent = running ? "Your app is running in a safe preview."
    : state.preview.status === "dependencies_not_installed" ? "Install this project’s dependencies from Preview to see your app."
      : "See your app as it comes together.";
  frame.hidden = !running;
  start.hidden = running;
  start.disabled = previewStartDisabled();
  syncPreviewFrame(frame, previewFrameUrl());
  // Placed once; never moved afterwards (moving an iframe reloads it).
  if (card.parentElement !== conversation) conversation.append(card);
}

function renderApplicationResult() {
  const card = $("application-result-card");
  card.hidden = !state.applicationCreated;
  if (card.hidden) return;
  $("application-result-name").textContent = state.appName;
  $("application-result-summary").textContent = state.appliedSummary || state.appDescription || "Your approved app changes are ready.";
  $("application-result-status").textContent = state.preview.status === "running" ? "Preview is running" : "Changes applied";
  appendToConversation(card);
}

function setAgentState(agent = null) {
  $$('[data-agent]').forEach(item => item.classList.toggle("active", item.dataset.agent === agent));
}

function prepareAppChange() {
  setAssistantMode("Build");
  switchPane("chat");
  $("prompt").value = `Update ${state.appName}: `;
  $("prompt").focus();
}

function appendMessage(kind, label, content) {
  const conversation = $("conversation");
  $("chat-welcome").hidden = true;
  conversation.querySelector(".empty-card")?.remove();
  $("chat-progress")?.remove();
  const message = document.createElement("article");
  message.className = `chat-message ${kind}`;
  const small = document.createElement("small");
  small.textContent = label;
  const body = document.createElement("div");
  body.textContent = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  message.append(small, body);
  if (kind === "assistant") {
    const actions = document.createElement("div");
    actions.className = "chat-message-actions";
    const preview = document.createElement("button");
    preview.type = "button";
    preview.textContent = "Open Preview";
    preview.onclick = () => switchPane("preview");
    actions.append(preview);
    if (state.changeSet?.operations?.length) {
      const review = document.createElement("button");
      review.type = "button";
      review.textContent = "Review changes";
      review.onclick = () => switchPane("changes");
      actions.append(review);
    }
    const requestChange = document.createElement("button");
    requestChange.type = "button";
    requestChange.textContent = "Request a change";
    requestChange.onclick = prepareAppChange;
    actions.append(requestChange);
    message.append(actions);
  }
  appendToConversation(message);
  renderApplicationResult();
  renderChatPreviewCard();
  message.scrollIntoView({ block: "nearest" });
}

function applyPermissions() {
  const can = state.capabilities;
  $("role-badge").textContent = state.role.charAt(0).toUpperCase() + state.role.slice(1);
  for (const id of ["new-file", "new-folder", "rename-file", "delete-file", "save"]) {
    const element = $(id);
    if (element) element.dataset.permissionDisabled = can.canEditCode ? "false" : "true";
  }
  $("new-file").disabled = !can.canEditCode;
  $("new-folder").disabled = !can.canEditCode;
  $("rename-file").disabled = !can.canEditCode || !state.activePath;
  $("delete-file").disabled = !can.canEditCode || !state.activePath;
  $("replace-code").disabled = !can.canEditCode || !state.activePath || state.files.get(state.activePath)?.editable === false;
  $("send-ai").disabled = !can.canRunAgent || Boolean(state.aiRequest);
  $("run-agent").disabled = $("send-ai").disabled;
  $("view-project-map").disabled = !can.canViewCode || state.projectMapBusy;
  $("start-build").disabled = $("send-ai").disabled || !state.planPrompt;
  $("dismiss-plan").disabled = Boolean(state.aiRequest);
  $("run-task").disabled = !can.canUseTerminal || !state.tasks.length;
  $("start-preview").disabled = previewStartDisabled();
  $("chat-start-preview").disabled = previewStartDisabled();
  $("apply-all").disabled = !can.canApplyAIChanges;
  $("apply-selected").disabled = !can.canApplyAIChanges;
  updateCheckpointControls();
  $("design-initialize").disabled = !can.canEditCode || state.designBusy;
  $("design-reconcile").disabled = !can.canEditCode || state.designBusy;
  $("design-undo").disabled = !can.canApplyAIChanges || state.designBusy;
  $("design-ai-propose").disabled = !can.canRunAgent || state.designBusy;
  $("design-apply-property").disabled = !can.canEditCode || state.designBusy || selectedDesignComponent()?.ownership_state !== "FELTUS_MANAGED";
  $("design-select-recipe").disabled = !can.canEditCode || state.designBusy;
  $("design-save-guardrails").disabled = !can.canEditCode || state.designBusy;
  $("prepare-version").disabled = !can.canPrepareVersion || state.versionBusy;
  const testingArtifact = availableTestingArtifact();
  $("send-testing").disabled = !can.canDeployTesting || state.deploymentBusy || !testingArtifact;
  $("open-builds").hidden = !projectId || Boolean(testingArtifact) ||
    !Boolean(state.version?.latest_blueprint?.id || state.releaseReadiness?.build_eligibility?.eligible);
  $("apply-schema").disabled = !can.canManageSchema || state.schemaBusy;
  $("run-release-checks").disabled = !can.canRunAgent || state.productionizationBusy;
  $("propose-normalization").disabled = !can.canRunAgent || state.aiRequest !== null || state.productionizationPlanning || state.productionizationBusy;
  $("evaluate-release-readiness").disabled = !can.canRunAgent || state.releaseReadinessBusy;
  renderEditor();
}

function renderTabs() {
  const tabs = $("file-tabs");
  tabs.replaceChildren();
  for (const [filePath, file] of state.files) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `file-tab${state.activePath === filePath ? " active" : ""}`;
    button.textContent = `${file.dirty ? "● " : ""}${filePath}`;
    button.title = filePath;
    button.onclick = () => openFile(filePath).catch(showError);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "iconbtn";
    close.setAttribute("aria-label", `Close ${filePath}`);
    close.title = `Close ${filePath}`;
    close.textContent = "×";
    close.onclick = () => closeFileTab(filePath);
    tabs.append(button, close);
  }
}

function dirtyFileDrafts(paths = state.files.keys()) {
  const drafts = new Map();
  for (const path of paths) {
    const file = state.files.get(path);
    if (file?.dirty) drafts.set(path, { file, content: file.content });
  }
  return drafts;
}

function confirmDiscardDrafts(message, drafts) {
  if (!drafts.size) return window.confirm(message);
  return window.confirm(`${message}\n\nDiscard unsaved drafts for:\n${[...drafts.keys()].join("\n")}\n\nChoose Cancel to keep editing.`);
}

function discardFileBuffers(paths, confirmedDrafts) {
  for (const path of paths) {
    const file = state.files.get(path);
    const draft = confirmedDrafts.get(path);
    // A draft made or edited while the request was in flight was never approved for discard.
    if (file?.dirty && (draft?.file !== file || draft.content !== file.content)) {
      file.conflict = true;
    } else {
      state.files.delete(path);
    }
  }
  if (!state.files.has(state.activePath)) state.activePath = state.files.keys().next().value || null;
}

function closeFileTab(filePath) {
  const drafts = dirtyFileDrafts([filePath]);
  if (drafts.size && !confirmDiscardDrafts(`Close ${filePath}?`, drafts)) return;
  const paths = [...state.files.keys()];
  const index = paths.indexOf(filePath);
  const adjacentPath = paths[index + 1] || paths[index - 1] || null;
  state.files.delete(filePath);
  if (state.activePath === filePath) state.activePath = adjacentPath;
  renderTabs();
  renderEditor();
  updateSelectionState();
  const adjacentTab = $$(".file-tab", $("file-tabs")).find(tab => tab.title === adjacentPath);
  (adjacentTab || $("go-to-file")).focus();
}

function highlightCode(source, filePath = "") {
  let value = escapeHtml(source);
  if (/\.(?:html|xml|svg)$/i.test(filePath)) {
    return value.replace(/(&lt;\/?[A-Za-z][^&]*?&gt;)/g, '<span class="tag">$1</span>');
  }
  value = value
    .replace(/(&quot;[^&\n]*?&quot;|&#39;[^&\n]*?&#39;|`[^`\n]*?`)/g, '<span class="str">$1</span>')
    .replace(/(^|\s)(\/\/[^\n]*|#[^\n]*)/gm, '$1<span class="com">$2</span>')
    .replace(/\b(const|let|var|function|return|async|await|if|else|for|while|class|new|import|export|from|try|catch|throw|true|false|null|undefined|interface|type|extends)\b/g, '<span class="kw">$1</span>')
    .replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="num">$1</span>');
  return value + (source.endsWith("\n") ? " " : "");
}

function renderLineNumbers() {
  const count = Math.max(1, $("code").value.split("\n").length);
  $("line-numbers").textContent = Array.from({ length: count }, (_, index) => index + 1).join("\n");
  $("line-numbers").scrollTop = $("code").scrollTop;
  $("code-highlight").scrollTop = $("code").scrollTop;
  $("code-highlight").scrollLeft = $("code").scrollLeft;
}

function renderEditor() {
  const file = state.files.get(state.activePath);
  $("compare-saved-file").hidden = !file?.conflict;
  $("reload-saved-file").hidden = !file?.conflict;
  if (!file) {
    $("active-file").textContent = "No file selected";
    $("code").value = "";
    $("code").disabled = true;
    $("save").disabled = true;
    $("code-highlight").querySelector("code").innerHTML = "";
    $("line-numbers").textContent = "1";
    $("rename-file").disabled = true;
    $("delete-file").disabled = true;
    $("replace-code").disabled = true;
    return;
  }
  $("active-file").textContent = `${state.activePath}${file.dirty ? " · Modified" : ""}${file.conflict ? " · Changed on disk" : ""}${file.redacted ? " · Protected view" : ""}`;
  if ($("code").value !== file.content) $("code").value = file.content;
  const editable = state.capabilities.canEditCode && file.editable;
  $("code").disabled = !editable;
  $("save").disabled = !editable || !file.dirty || Boolean(file.saving || file.conflict);
  $("rename-file").disabled = !state.capabilities.canEditCode;
  $("delete-file").disabled = !state.capabilities.canEditCode;
  $("replace-code").disabled = !state.capabilities.canEditCode || !file.editable;
  $("code-highlight").querySelector("code").innerHTML = highlightCode(file.content, state.activePath);
  renderLineNumbers();
}

function updateDirtyState() {
  const file = state.files.get(state.activePath);
  if (!file) return;
  file.content = $("code").value;
  file.dirty = file.content !== file.original;
  $("code-highlight").querySelector("code").innerHTML = highlightCode(file.content, state.activePath);
  renderTabs();
  renderEditor();
}

async function saveFile() {
  const filePath = state.activePath;
  const file = state.files.get(filePath);
  if (!file || !file.editable || !file.dirty || file.saving || file.conflict || !state.capabilities.canEditCode) return;
  const content = file.content;
  file.saving = true;
  renderEditor();
  try {
    const result = await api(projectQuery("/api/code/file"), {
      method: "PUT",
      body: JSON.stringify({ app_id: projectId, path: filePath, content, expected_sha256: file.sha256 })
    });
    file.original = content;
    file.sha256 = result.sha256;
    file.dirty = file.content !== content;
  } catch (error) {
    if (error?.code !== "FILE_WRITE_CONFLICT") throw error;
    file.conflict = true;
    if (state.files.get(filePath) === file) setStatus(`${filePath} changed on disk. Your draft is kept. Compare or reload the saved file.`, true);
    return;
  } finally {
    file.saving = false;
    renderTabs();
    renderEditor();
  }
  await refreshGitStatus();
  setStatus(`Saved ${filePath}`);
  for (const issue of await syncLocalFolderAfterChange()) setStatus(issue, true);
}

async function readProjectFile(filePath) {
  const result = await api(projectQuery(`/api/code/file?path=${encodeURIComponent(filePath)}`));
  return {
    content: result.content || "",
    original: result.content || "",
    sha256: result.sha256,
    redacted: result.redacted === true,
    editable: result.editable !== false,
    dirty: false
  };
}

async function openFile(filePath) {
  if (state.files.has(filePath)) {
    state.activePath = filePath;
    renderTabs();
    renderEditor();
    switchPane("code");
    updateContextChips();
    return;
  }
  const file = await readProjectFile(filePath);
  if (!state.files.has(filePath)) state.files.set(filePath, file);
  state.activePath = filePath;
  renderTabs();
  renderEditor();
  switchPane("code");
  updateContextChips();
  setStatus(`Opened ${filePath}${state.files.get(filePath).redacted ? " in protected read-only view" : ""}`);
}

async function compareSavedFile() {
  const filePath = state.activePath;
  const draft = state.files.get(filePath);
  if (!draft?.conflict) return;
  const saved = await readProjectFile(filePath);
  if (state.activePath !== filePath || state.files.get(filePath) !== draft) return;
  const savedLines = saved.content.split("\n");
  const draftLines = draft.content.split("\n");
  let start = 0;
  while (start < savedLines.length && start < draftLines.length && savedLines[start] === draftLines[start]) start += 1;
  let savedEnd = savedLines.length;
  let draftEnd = draftLines.length;
  while (savedEnd > start && draftEnd > start && savedLines[savedEnd - 1] === draftLines[draftEnd - 1]) {
    savedEnd -= 1;
    draftEnd -= 1;
  }
  const diff = savedEnd === start && draftEnd === start ? "The saved file and draft have the same content." : [
    `--- saved/${filePath}`,
    `+++ draft/${filePath}`,
    `@@ -${start + 1},${savedEnd - start} +${start + 1},${draftEnd - start} @@`,
    ...savedLines.slice(start, savedEnd).map(line => `-${line}`),
    ...draftLines.slice(start, draftEnd).map(line => `+${line}`)
  ].join("\n");
  showTaskOutput({ task: `Compare with saved file · ${filePath}`, stdout: diff }, "Ready");
  switchPane("terminal");
}

async function reloadSavedFile() {
  const filePath = state.activePath;
  const draft = state.files.get(filePath);
  if (!draft?.conflict) return;
  const content = draft.content;
  if (!confirmDiscardDrafts(`Reload the saved version of ${filePath}?`, dirtyFileDrafts([filePath]))) return;
  const saved = await readProjectFile(filePath);
  if (state.files.get(filePath) !== draft) return;
  if (draft.content !== content) {
    setStatus(`The draft for ${filePath} changed while reloading. Your edits were kept.`, true);
    return;
  }
  state.files.set(filePath, saved);
  renderTabs();
  renderEditor();
  updateSelectionState();
  setStatus(`Reloaded ${filePath} from disk.`);
}

function makeTreeRow(item, depth) {
  const wrapper = document.createElement("div");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tree-item";
  button.style.paddingLeft = `${7 + depth * 13}px`;
  button.textContent = `${item.type === "directory" ? (state.expanded.has(item.path) ? "▾" : "▸") : "·"} ${item.name}`;
  if (state.gitStatus.includes(item.path)) button.classList.add("changed");
  wrapper.append(button);
  if (item.type === "directory") {
    const children = document.createElement("div");
    button.onclick = async () => {
      if (state.expanded.has(item.path)) {
        state.expanded.delete(item.path);
        children.replaceChildren();
        button.textContent = `▸ ${item.name}`;
      } else {
        state.expanded.add(item.path);
        button.textContent = `▾ ${item.name}`;
        await fillTree(children, item.path, depth + 1);
      }
    };
    wrapper.append(children);
  } else button.onclick = () => openFile(item.path).catch(showError);
  return wrapper;
}

async function fillTree(container, directory = ".", depth = 0, prefetched = null) {
  const result = prefetched || await api(projectQuery(`/api/code/tree?path=${encodeURIComponent(directory)}`));
  container.replaceChildren();
  const items = result.items || [];
  for (const item of items) container.append(makeTreeRow(item, depth));
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "tree-empty";
    empty.textContent = directory === "."
      ? "No files yet. Tell FELTUS AI what you want to build."
      : "This folder is empty.";
    empty.setAttribute("role", "status");
    container.append(empty);
  }
}

// Loaders take { prefetched } from the workspace bootstrap; without it they call their own route.
async function loadTree({ prefetched = null } = {}) {
  $("tree-path").textContent = ".";
  await fillTree($("tree"), ".", 0, prefetched);
}

async function refreshGitStatus({ prefetched = null } = {}) {
  try {
    const result = prefetched || await api(projectQuery("/api/code/git/status"));
    state.gitStatus = result.stdout || "";
    const branchLine = state.gitStatus.split(/\r?\n/)[0] || "";
    const branchName = branchLine.match(/^## No commits yet on (.+)$/)?.[1] || branchLine.match(/^## (.+?)(?:\.\.\..*)?$/)?.[1];
    $("branch").textContent = `Branch: ${branchName || "main"}`;
    $("git-status").textContent = state.gitStatus || "Working tree clean";
  } catch (error) {
    $("branch").textContent = "Git unavailable";
    $("git-status").textContent = error.message;
  }
}

function updateContextChips() {
  const chips = $("context-chips");
  for (const chip of $$(":scope > span", chips)) chip.remove();
  const values = ["Git state", "Data model"];
  if (state.activePath) values.unshift(state.activePath);
  if (selectedText()) values.unshift("Selected code");
  values.unshift(...state.contextReferences.map(reference =>
    reference.type === "codebase" ? "@codebase" : `@${reference.type} ${reference.path}`
  ));
  if (state.preview.errors?.length) values.push(`${state.preview.errors.length} preview error(s)`);
  for (const value of values) {
    const chip = document.createElement("span");
    chip.textContent = value;
    chips.append(chip);
  }
}

async function viewProjectMap() {
  const button = $("view-project-map");
  if (!state.capabilities.canViewCode || button.disabled) return;
  state.projectMapBusy = true;
  button.disabled = true;
  try {
    const result = await api(projectQuery("/api/code/repo-map"));
    showTaskOutput({ task: "Project map", stdout: result.map || "No project files found." }, "Ready");
    switchPane("terminal");
  } finally {
    state.projectMapBusy = false;
    button.disabled = !state.capabilities.canViewCode;
  }
}

function renderContextReferences() {
  const list = $("context-reference-list");
  list.replaceChildren();
  state.contextReferences.forEach((reference, index) => {
    const chip = document.createElement("span");
    chip.className = "context-reference-chip";
    chip.append(document.createTextNode(reference.type === "codebase"
      ? "@codebase"
      : `@${reference.type} ${reference.path}`));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${reference.type} context`);
    remove.onclick = () => {
      state.contextReferences.splice(index, 1);
      renderContextReferences();
      updateContextChips();
    };
    chip.append(remove);
    list.append(chip);
  });
}

function updateContextReferencePath() {
  const type = $("context-reference-type").value;
  const path = $("context-reference-path");
  path.disabled = type === "codebase";
  path.placeholder = type === "folder" ? "Project-relative folder" : "Project-relative file";
  if (type === "codebase") path.value = "";
}

function addContextReference() {
  const type = $("context-reference-type").value;
  const path = $("context-reference-path").value.trim().replaceAll("\\", "/");
  if (type !== "codebase" && (!path || path.startsWith("/") || path.includes(":") || path.split("/").includes("..") || path.length > 500)) {
    setAssistantError(Object.assign(new Error("Enter a safe project-relative file or folder path."), { code: "INVALID_CONTEXT_REFERENCE" }));
    return;
  }
  const reference = type === "codebase" ? { type } : { type, path };
  if (state.contextReferences.some(item => item.type === reference.type && item.path === reference.path)) return;
  if (state.contextReferences.length >= 12) {
    setAssistantError(Object.assign(new Error("Add no more than 12 context references."), { code: "CONTEXT_REFERENCE_LIMIT" }));
    return;
  }
  state.contextReferences.push(reference);
  $("context-reference-path").value = "";
  renderContextReferences();
  updateContextChips();
  setAssistantError();
}

function selectedText() {
  if (!state.activePath) return "";
  return $("code").value.slice($("code").selectionStart, $("code").selectionEnd);
}

function selectedPaths() {
  return state.activePath ? [state.activePath] : [];
}

function openPaths() {
  return [...state.files.keys()].slice(0, 12);
}

async function loadModels() {
  const [modelsResult, healthResult] = await Promise.allSettled([
    api("/api/ai/models"),
    api("/api/ai/runtime/health")
  ]);
  if (modelsResult.status === "rejected") throw modelsResult.reason;
  const health = healthResult.status === "fulfilled" ? healthResult.value : { status: "unavailable" };
  $("ai-runtime-status").className = `state-dot large ${health.status === "healthy" ? "running" : "failed"}`;
  $("ai-runtime-status").title = health.status === "healthy" ? `${health.provider} · ${health.model_count} models · ${health.latency_ms} ms` : "AI runtime unavailable";
  $("model").replaceChildren();
  const models = modelsResult.value.models || [];
  // FELTUS CODE prefers an installed coding model (router capability CODE), then the default.
  const preferred = models.find(model => (model.capabilities || []).includes("CODE")) || models.find(model => model.default) || null;
  for (const model of models) {
    const option = document.createElement("option");
    option.value = model.id;
    option.textContent = `${model.name} · ${model.provider || "FELTUS"}${(model.capabilities || []).includes("CODE") ? " · coding" : ""}`;
    if (model === preferred) option.selected = true;
    $("model").append(option);
  }
}

function renderTasks(catalog) {
  state.tasks = catalog.tasks || [];
  state.unavailableTasks = catalog.unavailable || [];
  $("agent-task").replaceChildren();
  for (const task of state.tasks) {
    const option = document.createElement("option");
    option.value = task;
    option.textContent = task;
    $("agent-task").append(option);
  }
  for (const unavailable of state.unavailableTasks) {
    const option = document.createElement("option");
    option.value = unavailable.task;
    option.textContent = `${unavailable.task} — ${unavailable.reason}`;
    option.disabled = true;
    $("agent-task").append(option);
  }
  if (state.tasks.includes(catalog.default_task)) $("agent-task").value = catalog.default_task;
  $$('[data-task]').forEach(button => {
    const unavailable = state.unavailableTasks.find(item => item.task === button.dataset.task);
    button.disabled = !state.capabilities.canUseTerminal || Boolean(unavailable) || !state.tasks.includes(button.dataset.task);
    if (unavailable) button.title = unavailable.reason;
  });
}

function renderConversationFromActivity() {
  const actions = state.context?.recent_activity || [];
  if (!actions.length) return;
  const conversation = $("conversation");
  const welcome = $("chat-welcome");
  const executionPanel = $("agent-execution");
  const resultCard = $("application-result-card");
  const previewCard = $("chat-preview-card");
  // Keep the welcome view and live panels mounted when rebuilding the thread from activity. The
  // chat preview card stays attached (detaching or moving its iframe would reload the app).
  for (const child of [...conversation.children]) if (child !== previewCard) child.remove();
  if (previewCard && previewCard.parentElement !== conversation) conversation.append(previewCard);
  appendToConversation(welcome);
  if (executionPanel) appendToConversation(executionPanel);
  if (resultCard) appendToConversation(resultCard);
  for (const action of [...actions].reverse().slice(-12)) {
    if (!action.summary) continue;
    appendMessage(action.action_type?.startsWith("ai.") ? "assistant" : "system", action.action_type || "Activity", action.summary);
  }
}

function renderPlan(plan, prompt = null) {
  state.plan = plan;
  state.planPrompt = plan ? prompt : null;
  $("plan-card").hidden = !plan;
  $("plan-steps").replaceChildren();
  $("plan-files").replaceChildren();
  updateAssistantAction();
  if (!plan) {
    renderSchemaProposal();
    return;
  }
  $("plan-title").textContent = plan.title || "Implementation plan";
  $("plan-summary").textContent = plan.summary || "Review the steps before FELTUS changes files.";
  for (const step of plan.steps || []) {
    const item = document.createElement("li");
    const strong = document.createElement("strong");
    strong.textContent = step.title;
    const small = document.createElement("small");
    small.textContent = `${String(step.agent || "code-agent").replaceAll("-", " ")} · ${step.details || "Planned"}`;
    item.append(strong, small);
    $("plan-steps").append(item);
  }
  for (const file of plan.files || []) {
    const path = typeof file === "string" ? file : file?.path || file?.name;
    if (!path) continue;
    const item = document.createElement("span");
    item.textContent = path;
    $("plan-files").append(item);
  }
  renderSchemaProposal();
}

function renderSchemaProposal() {
  const models = Array.isArray(state.plan?.data_models) ? state.plan.data_models.filter(item => item && typeof item === "object") : [];
  const relationships = Array.isArray(state.plan?.relationships) ? state.plan.relationships.filter(item => item && typeof item === "object") : [];
  $("schema-proposal").hidden = !models.length && !relationships.length;
  $("schema-proposal-content").replaceChildren();
  for (const model of models) {
    const article = document.createElement("article");
    article.className = "schema-card";
    article.innerHTML = `<h3>${escapeHtml(model.name || model.logical_name || "New information category")}</h3><p>${escapeHtml(model.description || "Proposed by App Architect")}</p>`;
    $("schema-proposal-content").append(article);
  }
  for (const relationship of relationships) {
    const article = document.createElement("article");
    article.className = "schema-card";
    article.innerHTML = `<h3>${escapeHtml(relationship.source || relationship.source_model || "Source")} → ${escapeHtml(relationship.target || relationship.target_model || "Target")}</h3><p>${escapeHtml(relationship.description || "Proposed relationship")}</p>`;
    $("schema-proposal-content").append(article);
  }
  applyPermissions();
}

function changePath(operation) {
  return operation.type === "rename" ? `${operation.from} → ${operation.to}` : operation.path;
}

function renderChangeSet(changeSet, { readOnly = false, remaining = null, applyOperations = null } = {}) {
  state.changeSet = readOnly ? null : changeSet;
  state.changeSetApplyOperations = applyOperations;
  state.remainingChangeSet = remaining;
  state.selectedChangeIds = new Set(readOnly ? [] : (changeSet?.operations || []).map(operation => operation.id));
  const count = changeSet?.operations?.length || 0;
  const pendingCount = remaining?.operations.length || count;
  $("change-count").hidden = !pendingCount;
  $("change-count").textContent = pendingCount;
  $("changes-empty").hidden = Boolean(pendingCount);
  $("remaining-changes").hidden = !remaining;
  $("changes-review").hidden = !count;
  $("change-files").replaceChildren();
  $("changes-review").querySelector(".sticky-actions").hidden = readOnly;
  if (!count) return;
  const protectedChanges = changeSet.contract_review?.blocked_operations || changeSet.productionization?.contract_review?.blocked_operations || [];
  const protectedPaths = [...new Set(protectedChanges.map(item => item.path))];
  const reviewRequired = changeSet.contract_review?.review_required_operations || changeSet.productionization?.contract_review?.review_required_operations || [];
  $("changes-summary").textContent = `FELTUS ${readOnly ? "applied" : "proposed"} ${count} file change${count === 1 ? "" : "s"} · ${changeSet.summary || "Review before applying"}${reviewRequired.length ? ` · ${reviewRequired.length} medium-risk change(s) require explicit review` : ""}${protectedPaths.length ? ` · Protected paths excluded: ${protectedPaths.join(", ")}` : ""}`;
  for (const operation of changeSet.operations) {
    const details = document.createElement("details");
    details.className = "change-card";
    const summary = document.createElement("summary");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.hidden = readOnly;
    checkbox.disabled = readOnly;
    checkbox.setAttribute("aria-label", `Select ${changePath(operation)}`);
    if (!readOnly) {
      checkbox.onclick = event => event.stopPropagation();
      checkbox.onchange = () => checkbox.checked ? state.selectedChangeIds.add(operation.id) : state.selectedChangeIds.delete(operation.id);
    }
    const type = document.createElement("span");
    type.className = `operation-type ${operation.type}`;
    type.textContent = ({ create: "+", update: "~", rename: "→", delete: "−" })[operation.type];
    const name = document.createElement("strong");
    name.textContent = changePath(operation);
    const agent = document.createElement("small");
    agent.textContent = `${String(operation.agent || "code-agent").replaceAll("-", " ")} · ${operation.reason || "Project change"}`;
    summary.append(checkbox, type, name, agent);
    const diff = document.createElement("pre");
    diff.className = `diff-content ${operation.type}`;
    const before = operation.before_content ?? state.files.get(operation.path || operation.from)?.original ?? "";
    diff.textContent = operation.type === "create"
      ? `+++ ${operation.path}\n${operation.content}`
      : operation.type === "delete"
        ? `--- ${operation.path}\n${before}`
        : operation.type === "rename"
          ? `rename ${operation.from}\n   to ${operation.to}`
          : `--- current/${operation.path}\n${before}\n\n+++ proposed/${operation.path}\n${operation.content}`;
    const hunk = document.createElement("div");
    hunk.className = "diff-hunk";
    hunk.textContent = `@@ ${operation.type} ${changePath(operation)} @@`;
    details.append(summary, hunk, diff);
    $("change-files").append(details);
  }
  applyPermissions();
  switchPane("changes");
}

function requestBody(prompt) {
  return {
    app_id: projectId,
    prompt,
    model: $("model").value,
    paths: selectedPaths(),
    open_paths: openPaths(),
    selected_text: selectedText(),
    context_refs: state.contextReferences,
    task_state: state.taskResult || null,
    approval_mode: state.approvalMode,
    thread_id: state.codeThreadId || undefined
  };
}

function setApprovalMode(value) {
  const mode = ["suggest", "auto_edit", "full_auto"].includes(value) ? value : "auto_edit";
  state.approvalMode = mode;
  const control = $("approval-mode");
  if (control) control.value = mode;
  updateContextChips();
}

function threadTitle(thread) {
  const title = String(thread?.title || thread?.summary || "Untitled thread").trim();
  return title.slice(0, 72) || "Untitled thread";
}

function renderCodeThreads() {
  const select = $("code-thread-select");
  if (!select) return;
  const selected = state.codeThreadId || "";
  select.replaceChildren();
  const current = document.createElement("option");
  current.value = "";
  current.textContent = state.codeThreads.length ? "Choose a thread" : "Current thread";
  select.append(current);
  for (const thread of state.codeThreads) {
    if (!thread?.id) continue;
    const option = document.createElement("option");
    option.value = thread.id;
    option.textContent = threadTitle(thread);
    select.append(option);
  }
  select.value = selected;
}

function clearThreadPresentation() {
  state.threadPresentationGeneration += 1;
  const conversation = $("conversation");
  conversation?.querySelectorAll(".chat-message, #chat-progress, .agent-error-banner").forEach(node => node.remove());
  resetExecutionTimeline();
  renderPlan(null);
  renderChangeSet(null);
  state.applicationCreated = false;
  state.undo = null;
  $("undo-section").hidden = true;
  $("chat-welcome").hidden = false;
}

function rememberCodeThread(thread) {
  if (!thread?.id) return;
  state.codeThreadId = thread.id;
  const index = state.codeThreads.findIndex(item => item.id === thread.id);
  if (index >= 0) state.codeThreads[index] = { ...state.codeThreads[index], ...thread };
  else state.codeThreads.unshift(thread);
  renderCodeThreads();
}

function renderPersistedMessages(messages) {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    const role = message?.role === "assistant" ? "assistant" : "user";
    appendMessage(role, role === "assistant" ? "FELTUS CODE" : "You", message?.content || message?.summary || "");
  }
}

async function loadCodeThreads({ includeCurrent = false } = {}) {
  try {
    const suffix = includeCurrent && state.codeThreadId ? `?thread_id=${encodeURIComponent(state.codeThreadId)}` : "";
    const result = await api(projectQuery(`/api/code/threads${suffix}`));
    state.codeThreads = Array.isArray(result.threads) ? result.threads : [];
    if (!state.codeThreadId && result.thread_id) state.codeThreadId = result.thread_id;
    renderCodeThreads();
    if (includeCurrent && Array.isArray(result.messages)) {
      clearThreadPresentation();
      renderPersistedMessages(result.messages);
    }
  } catch {
    // Threads are an enhancement: older servers remain usable while they roll out.
    renderCodeThreads();
  }
}

async function createCodeThread() {
  const result = await api(projectQuery("/api/code/threads"), {
    method: "POST",
    body: JSON.stringify({ app_id: projectId, title: "New coding thread" })
  });
  const thread = result.thread || result;
  rememberCodeThread(thread);
  clearThreadPresentation();
  switchPane("chat");
  if (compactSidebar.matches || embedded) setSidebarOpen(false);
  $("prompt").focus();
  setStatus("New coding thread started.");
}

async function selectCodeThread(threadId) {
  state.codeThreadId = threadId || null;
  renderCodeThreads();
  if (!state.codeThreadId) return clearThreadPresentation();
  await loadCodeThreads({ includeCurrent: true });
  setStatus("Coding thread selected.");
}

function resetExecutionTimeline() {
  state.executionSteps.clear();
  const panel = $("agent-execution");
  const list = $("agent-execution-list");
  if (list) list.replaceChildren();
  if (panel) {
    panel.hidden = true;
    // Keep the live timeline directly under the newest prompt so steps read chronologically
    // (above the chat preview card, which never moves).
    if ($("conversation")) appendToConversation(panel);
  }
  const label = $("agent-execution-state");
  if (label) label.textContent = "Waiting";
}

function safeExecutionText(value, limit = 8000) {
  if (value === undefined || value === null || value === "") return "";
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n…output truncated` : text;
}

function toolTitle(tool) {
  const labels = {
    list_files: "Listed files",
    search_code: "Searched codebase",
    read_file: "Read file",
    edit_file: "Edited file",
    write_file: "Wrote file",
    delete_file: "Proposed deletion",
    run_command: "Ran command",
    apply: "Applied changes"
  };
  return labels[tool] || String(tool || "Agent action").replaceAll("_", " ");
}

function eventBody(data) {
  if (data?.diff) return safeExecutionText(data.diff);
  if (data?.tool === "run_command" && (data?.stdout || data?.stderr || data?.status)) {
    const header = `$ ${data.task_or_cmd || "task"}`;
    const status = data.status === "approval_required" ? "\nPaused: this command needs your approval." : "";
    return safeExecutionText([header + status, data.stdout, data.stderr].filter(Boolean).join("\n"));
  }
  return safeExecutionText(
    data?.stdout || data?.stderr || data?.snippet || data?.summary || data?.message || data?.result || data?.arguments || data?.input || ""
  );
}

function executionBadge(type, data) {
  if (type === "agent.thinking") return "…";
  if (type === "tool.call") return "→";
  if (type === "file.diff") return data?.operation === "delete" ? "−" : `+${Number(data?.added) || 0}/−${Number(data?.removed) || 0}`;
  if (data?.status === "approval_required") return "⏸";
  if (data?.error) return "!";
  if (Number.isFinite(Number(data?.code)) && data?.code !== null) return Number(data.code) === 0 ? "exit 0" : `exit ${data.code}`;
  return "✓";
}

function addExecutionStep(type, data = {}) {
  const panel = $("agent-execution");
  const list = $("agent-execution-list");
  if (!panel || !list) return;
  panel.hidden = false;
  $("chat-welcome").hidden = true;
  const tool = data.tool || data.name || data.tool_name;
  const callId = String(data.call_id || data.tool_call_id || data.id || `${type}-${state.executionSteps.size + 1}`);
  let step = state.executionSteps.get(callId);
  if (!step) {
    step = document.createElement("details");
    step.className = `agent-execution-step ${type.replaceAll(".", "-")}`;
    const summary = document.createElement("summary");
    const badge = document.createElement("span");
    badge.className = "agent-execution-badge";
    const label = document.createElement("strong");
    const meta = document.createElement("small");
    const output = document.createElement("pre");
    output.className = "agent-execution-output";
    summary.append(badge, label, meta);
    step.append(summary, output);
    list.append(step);
    state.executionSteps.set(callId, step);
  }
  const badge = step.querySelector(".agent-execution-badge");
  const label = step.querySelector("strong");
  const meta = step.querySelector("small");
  const output = step.querySelector("pre");
  const isCommand = tool === "run_command";
  badge.textContent = executionBadge(type, data);
  label.textContent = type === "agent.thinking" ? "Thinking" : type === "turn.error" ? "Agent stopped" : toolTitle(tool);
  meta.textContent = data.path || data.dir || data.query || data.task_or_cmd || data.command || (isCommand ? "Validation command" : "");
  output.textContent = eventBody(data);
  if (isCommand) step.classList.add("command");
  if (type === "tool.result" || type === "file.diff") {
    step.classList.add("complete");
    const failed = data.error || (data.code !== null && data.code !== undefined && Number.isFinite(Number(data.code)) && Number(data.code) !== 0);
    step.classList.toggle("failed", Boolean(failed));
    step.classList.toggle("paused", data.status === "approval_required");
    if (failed && isCommand) step.open = true;
  }
  if (type === "agent.thinking") step.open = true;
  return step;
}

function updateStreamedChangeSet(changeSet) {
  if (!changeSet?.operations?.length) return;
  const count = changeSet.operations.length;
  $("change-count").hidden = false;
  $("change-count").textContent = count;
}

function renderPendingCommands(tasks = []) {
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const step = addExecutionStep("tool.result", {
      call_id: `pending-command-${task}`,
      tool: "run_command",
      task_or_cmd: task,
      status: "approval_required",
      stdout: "FELTUS CODE paused before running this command. Run it when you have reviewed the changes."
    });
    if (!step || step.querySelector(".agent-execution-approve")) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "agent-execution-approve";
    button.textContent = `Run ${task}`;
    button.disabled = !state.capabilities.canUseTerminal;
    button.onclick = () => runTask(task).catch(showError);
    step.append(button);
  }
}

const EXECUTION_STATUS_LABELS = Object.freeze({
  running: "Running",
  completed: "Complete",
  awaiting_approval: "Awaiting approval",
  blocked: "Blocked",
  interrupted: "Interrupted",
  cancelled: "Cancelled",
  failed: "Failed"
});

// Never shows "Complete" for blocked, cancelled, interrupted, failed, or pending work.
function executionStatusLabel(status, counts = null) {
  const label = EXECUTION_STATUS_LABELS[status] || "Needs attention";
  if (!counts) return label;
  const parts = [];
  if (counts.applied) parts.push(`${counts.applied} applied`);
  if (counts.pending_approval) parts.push(`${counts.pending_approval} pending`);
  if (!counts.applied && !counts.pending_approval && counts.staged) parts.push(`${counts.staged} staged`);
  return parts.length ? `${label} · ${parts.join(" · ")}` : label;
}

function setExecutionLabel(text) {
  const label = $("agent-execution-state");
  if (label) label.textContent = text;
}

function handleStudioAgentEvent(eventName, data = {}) {
  const type = data?.event || data?.type || eventName || "message";
  const executionId = data?.execution_id || null;
  if (type === "thread.started") {
    state.activeExecutionId = executionId || state.activeExecutionId;
    state.executionStatus = "running";
  } else if (executionId && state.activeExecutionId && executionId !== state.activeExecutionId) {
    // Stale event from a previous execution: ignore it.
    return;
  }
  if (data?.thread_id) {
    state.codeThreadId = data.thread_id;
    renderCodeThreads();
  }
  if (type === "thread.started") {
    setExecutionLabel(data.resumed ? "Resuming" : "Running");
    return;
  }
  if (type === "execution.checkpoint") {
    const staged = Array.isArray(data.staged_paths) ? data.staged_paths.length : 0;
    setExecutionLabel(`Running · checkpoint saved${staged ? ` · ${staged} staged` : ""}`);
    return;
  }
  if (["agent.thinking", "tool.call", "tool.result"].includes(type)) {
    addExecutionStep(type, data);
    const label = $("agent-execution-state");
    if (label) label.textContent = type === "tool.result" ? "Working" : "Thinking";
    return;
  }
  if (type === "file.diff") {
    updateStreamedChangeSet(data.change_set || data.changeSet || data);
    addExecutionStep(type, { ...data, tool: data.tool === "apply" ? "apply" : data.tool || "edit_file", summary: data.summary || "Updated proposed file diff" });
    return;
  }
  if (type === "turn.completed") {
    const status = data.status || data.result?.status || "completed";
    state.executionStatus = status;
    setExecutionLabel(executionStatusLabel(status, data.result?.counts || null));
    return;
  }
  if (type === "turn.error") {
    const label = $("agent-execution-state");
    if (label) label.textContent = "Needs attention";
    addExecutionStep(type, { ...data, call_id: "turn-error", tool: "agent", error: data.code || "AGENT_FAILED", summary: data.error || data.message || "Agent request failed" });
  }
}

function parseSseBlock(block) {
  let event = "message";
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return null;
  const raw = data.join("\n");
  try { return { event, data: JSON.parse(raw) }; } catch { return { event, data: { message: raw } }; }
}

async function requestStudioAgentResponse(body, controller, endpoint = "/api/code/ai/studio-agent") {
  const response = await fetch(projectQuery(endpoint), {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    signal: controller.signal,
    headers: { Accept: "text/event-stream, application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const payload = contentType.includes("application/json") ? await response.json().catch(() => ({})) : {};
    const statusText = response.statusText ? ` ${response.statusText}` : "";
    throw Object.assign(new Error(payload.error || `FELTUS CODE request failed (HTTP ${response.status}${statusText}).`), { code: payload.code || `HTTP_${response.status}`, requestId: payload.request_id });
  }
  if (!contentType.includes("text/event-stream")) return response.json();
  const reader = response.body?.getReader();
  if (!reader) throw new Error("FELTUS CODE did not provide an agent event stream.");
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = null;
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (error?.name === "AbortError" || controller.signal.aborted) throw Object.assign(new Error("The FELTUS CODE request was cancelled before the agent finished."), { code: "REQUEST_CANCELLED" });
        throw Object.assign(new Error(`The connection to FELTUS CODE was lost before the agent finished (${errorMessage(error)}).`), { code: "STREAM_DISCONNECTED" });
      }
      const { done, value } = chunk;
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const frame = parseSseBlock(block);
        if (!frame) continue;
        handleStudioAgentEvent(frame.event, frame.data);
        if (frame.event === "turn.error") throw Object.assign(new Error(frame.data?.error || frame.data?.message || "FELTUS CODE agent failed."), { code: frame.data?.code, requestId: frame.data?.request_id });
        if (frame.event === "turn.completed") completed = frame.data?.result ? { ...frame.data, result: frame.data.result } : frame.data;
      }
      if (done) break;
    }
  } finally {
    if (!completed) reader.cancel().catch(() => {});
  }
  if (!completed?.result) throw Object.assign(new Error("The FELTUS CODE stream closed before the agent finished. No further changes were made."), { code: "STREAM_DISCONNECTED" });
  return completed;
}

// A failed or interrupted agent turn is reported in the thread with the exact message and a
// Retry action. The submitted prompt is never put back into the composer.
function renderAgentErrorBanner(error, retryAction) {
  $("chat-progress")?.remove();
  const conversation = $("conversation");
  conversation.querySelectorAll(".agent-error-banner").forEach(node => node.remove());
  const banner = document.createElement("article");
  banner.className = "agent-error-banner";
  banner.setAttribute("role", "alert");
  const title = document.createElement("strong");
  title.textContent = error?.code === "REQUEST_CANCELLED" ? "Agent request stopped" : "FELTUS CODE couldn’t finish this request";
  const message = document.createElement("p");
  message.textContent = errorMessage(error);
  banner.append(title, message);
  if (retryAction) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "agent-error-retry";
    retry.textContent = "Retry";
    retry.onclick = () => {
      if (state.aiRequest) return;
      banner.remove();
      retryAction().catch(showError);
    };
    banner.append(retry);
  }
  appendToConversation(banner);
  banner.scrollIntoView({ block: "nearest" });
  return banner;
}

function beginAI(agent) {
  if (state.aiRequest) return null;
  const controller = new AbortController();
  state.aiRequest = controller;
  clearTimeout(state.executionPollTimer);
  state.executionPollTimer = null;
  state.activeExecutionId = null;
  state.executionStatus = null;
  $("cancel-ai").hidden = false;
  $("cancel-ai").disabled = false;
  $("send-ai").disabled = true;
  $("run-agent").disabled = true;
  $("start-build").disabled = true;
  $("dismiss-plan").disabled = true;
  setAssistantError();
  setAgentState(agent);
  return controller;
}

function finishAI(controller) {
  if (state.aiRequest === controller) state.aiRequest = null;
  if (state.pendingResumeExecutionId && !state.aiRequest) {
    const executionId = state.pendingResumeExecutionId;
    state.pendingResumeExecutionId = null;
    setTimeout(() => runStudioAgent(null, { resumeExecutionId: executionId }).catch(showError), 0);
  }
  $("chat-progress")?.remove();
  $("cancel-ai").hidden = true;
  $("cancel-ai").disabled = false;
  setAgentState(null);
  applyPermissions();
}

async function requestArchitectPlan(body, retry) {
  const controller = beginAI("app-architect");
  if (!controller) return;
  if (!retry) appendMessage("user", "You", body.prompt);
  setChatProgress("Understanding your idea and organizing the first steps…");
  setStatus("FELTUS is organizing your idea…");
  try {
    const result = await api(projectQuery("/api/code/ai/architect"), {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify(body)
    });
    renderPlan(result.result, body.prompt);
    appendMessage("assistant", "App Architect", result.result.summary || result.result.title);
    setStatus("Plan ready for review.");
    switchPane("chat");
  } finally {
    finishAI(controller);
  }
}

async function streamFileAction(mode, body, retry) {
  const controller = beginAI("code-agent");
  if (!controller) return;
  const prompt = `${mode}: ${body.prompt}`;
  if (!retry) appendMessage("user", "You", prompt);
  setChatProgress(`Reading the relevant app details to ${mode.toLowerCase()}…`);
  try {
    const response = await fetch(projectQuery("/api/code/ai/plan/stream"), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
      headers: { Accept: "application/x-ndjson", "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, prompt, mode: mode.toLowerCase() })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || `Request failed (${response.status}).`), { code: data.code });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw Object.assign(new Error(event.error.message), { code: event.error.code });
        if (event.delta) content += event.delta;
      }
      if (done) break;
    }
    appendMessage("assistant", `Code Agent · ${mode}`, content || "No response content was returned.");
    setStatus(`${mode} complete.`);
    switchPane("chat");
  } finally {
    finishAI(controller);
  }
}

async function requestChangeSet(body, retry) {
  const controller = beginAI(body.mode === "fix" ? "code-agent" : "project-agent");
  if (!controller) return;
  if (!retry) appendMessage("user", "You", body.prompt);
  setChatProgress("Preparing app changes for your review…");
  setStatus("Preparing app changes for your review…");
  try {
    const result = await api(projectQuery("/api/code/ai/change-set"), {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify(body)
    });
    const reviewed = await api(projectQuery("/api/code/change-set/review"), {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify({ app_id: projectId, change_set: result.result })
    });
    renderChangeSet(reviewed.result);
    appendMessage("assistant", body.mode === "fix" ? "Code Agent" : "Project Agent", `${result.result.summary}\n${result.result.operations.length} file change(s) ready for review.`);
    setStatus("Change set ready. Review it before applying.");
    await refreshStudioActivity();
  } finally {
    finishAI(controller);
  }
}

async function runStudioAgent(promptOverride = null, { retry = false, resumeExecutionId = null, approvedPlan = null } = {}) {
  const prompt = String(promptOverride ?? $("prompt").value).trim();
  if (!prompt && !resumeExecutionId) throw new Error("Describe what you want FELTUS to build.");
  const controller = beginAI("code-agent");
  if (!controller) return;
  if (!approvedPlan && !resumeExecutionId) $("prompt").value = "";
  $("conversation").querySelectorAll(".agent-error-banner, .agent-execution-banner").forEach(node => node.remove());
  if (!retry && !resumeExecutionId && !approvedPlan) appendMessage("user", "You", prompt);
  resetExecutionTimeline();
  state.activeExecutionId = resumeExecutionId;
  setChatProgress(resumeExecutionId ? "Resuming the saved agent execution…" : "FELTUS CODE is reading your project and working through the request…");
  setStatus(approvedPlan ? "Preparing changes from your approved plan…" : `FELTUS CODE is working (${state.approvalMode.replace("_", " ")} mode)…`);
  const retryAction = prompt && !resumeExecutionId ? () => runStudioAgent(prompt, { retry: true, approvedPlan }) : null;
  try {
    if (localBridge.handle && !localFolder.linked) {
      if (localBridge.busy) throw new Error("Wait for the connected folder to finish syncing, then retry.");
      await withBridgeBusy(() => uploadLocalChanges({ quiet: true }));
    }
    const result = resumeExecutionId
      ? await requestStudioAgentResponse({ app_id: projectId, execution_id: resumeExecutionId, model: $("model").value || undefined }, controller, "/api/code/ai/resume")
      : await requestStudioAgentResponse({
        ...requestBody(prompt),
        task: $("agent-task").value || undefined,
        auto_apply: !approvedPlan,
        ...(approvedPlan ? { approved_plan: approvedPlan, approval_mode: "suggest" } : {})
      }, controller);
    if (result.thread_id) {
      if (state.codeThreads.some(thread => thread.id === result.thread_id)) {
        state.codeThreadId = result.thread_id;
        renderCodeThreads();
      } else {
        rememberCodeThread({ id: result.thread_id, title: prompt });
      }
    }
    const value = result.result || {};
    if (approvedPlan && state.plan === approvedPlan) renderPlan(null);
    const validation = value.validation;
    if (validation) {
      state.taskResult = validation;
      const validationLabel = validation.skipped && validation.code === 0
        ? "Structural checks passed"
        : validation.skipped ? "Unavailable" : validation.code === 0 ? "Passed" : "Failed";
      showTaskOutput(validation, validationLabel);
    }
    const status = value.status || "completed";
    state.executionStatus = status;
    state.activeExecutionId = value.execution_id || state.activeExecutionId;
    setExecutionLabel(executionStatusLabel(status, value.counts || null));
    const lines = [value.summary || "Agent turn complete."];
    const applied = value.applied;
    if (applied?.undo_token) {
      state.undo = { token: applied.undo_token, summary: applied.summary, autoApplied: true };
      state.applicationCreated = true;
      state.appliedSummary = applied.summary || value.summary || "";
      state.lastAppliedPaths = (applied.applied || []).flatMap(operation => operation.type === "rename" ? [operation.from, operation.to] : [operation.path]);
      $("undo-section").hidden = false;
      const validationSummary = !validation
        ? "No validation command ran in this mode."
        : validation.status === "dependencies_not_installed" ? `Validation skipped: dependencies are not installed (${validation.task}).`
          : validation.skipped ? "Structural checks passed; no project test task was available." : `Validation ${validation.code === 0 ? "passed" : "failed"} (${validation.task}).`;
      $("undo-description").textContent = `${applied.summary} ${validationSummary} One click undoes every file from this turn.`;
      renderChangeSet(applied.review, { readOnly: true });
      lines.push(`Applied ${(applied.applied || []).length} file change(s). ${validationSummary} Use Undo to roll back this whole turn.`);
      // Post-apply UI refreshes are separate from the build result: a failed refresh never
      // hides the files that were applied.
      const refreshIssues = await refreshAfterAgentApply(state.lastAppliedPaths);
      if (refreshIssues.length) lines.push(`Changes were applied, but part of the workspace view could not refresh: ${refreshIssues.join(" ")}`);
    }
    const pending = value.pending_approval;
    if (pending?.change_set?.operations?.length) {
      const reviewed = await api(projectQuery("/api/code/change-set/review"), {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({ app_id: projectId, change_set: pending.change_set })
      });
      renderChangeSet({ ...reviewed.result, execution_id: value.execution_id || pending.change_set.execution_id || null });
      const reasons = [...new Set((pending.operations || []).map(item => item.reason).filter(Boolean))];
      lines.push(`${pending.change_set.operations.length} change(s) are waiting for your approval in Changes.${reasons.length ? ` ${reasons.join(" ")}` : ""}`);
    }
    if (value.pending_commands?.length) {
      renderPendingCommands(value.pending_commands);
      lines.push(`Paused before running: ${value.pending_commands.join(", ")}.`);
    }
    if (value.blocker) lines.push(`${value.blocker_code ? `${value.blocker_code}: ` : ""}${value.blocker}`);
    for (const warning of value.warnings || []) lines.push(`Note: ${warning}`);
    appendMessage("assistant", "FELTUS CODE", lines.join("\n"));
    if (!["completed", "awaiting_approval"].includes(status)) renderExecutionBanner(value, retryAction);
    const statusMessage = status === "completed"
      ? (applied?.undo_token ? "Agent changes applied. One-click Undo is available." : value.no_changes ? "Agent finished: no changes were needed." : "Agent turn complete.")
      : status === "awaiting_approval" ? "Agent work is ready for your review."
        : `${executionStatusLabel(status)}: ${value.blocker || "the execution did not finish."}`;
    setStatus(statusMessage, !["completed", "awaiting_approval"].includes(status));
    await refreshStudioActivity().catch(() => {});
  } catch (error) {
    $("chat-progress")?.remove();
    handleStudioAgentEvent("turn.error", { error: errorMessage(error), code: error?.code });
    renderAgentErrorBanner(error, retryAction || (resumeExecutionId ? () => runStudioAgent(null, { resumeExecutionId }) : null));
    setStatus(errorMessage(error), true);
  } finally {
    finishAI(controller);
  }
}

// ---------------------------------------------------------------------------------------------
// Local drive access.
//   Native (FELTUS running on this computer, development): link a folder inside the approved
//   roots; the agent edits it in place through the normal change-set lifecycle.
//   Browser bridge (any FELTUS, Chrome/Edge): connect a folder with the File System Access API;
//   local edits are uploaded before agent runs and applied changes are written back, with
//   last-sync hashes so neither side silently overwrites the other.
// ---------------------------------------------------------------------------------------------
const LOCAL_SYNC_DB = "feltus-code-local-sync";
const LOCAL_SYNC_EXCLUDED = new Set([".git", ".hg", ".svn", "node_modules", "bower_components", "vendor", "dist", "build", "out", ".next", ".nuxt", ".output", ".svelte-kit", ".angular", ".cache", ".turbo", ".vite", ".parcel-cache", ".npm", ".pnpm-store", ".yarn", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", "coverage", "playwright-report", "test-results", "tmp", "temp", "logs", ".ssh", ".aws", ".gnupg", ".supabase", ".vercel", ".netlify", ".idea", ".vscode", ".feltus-code-backups", ".feltus-storage", ".preview-sandboxes"]);
const LOCAL_SYNC_FILE_BYTES = 512 * 1024;
const LOCAL_SYNC_BATCH_BYTES = 1_400_000;
const LOCAL_SYNC_MAX_FILES = 3000;
const localFolder = { enabled: false, linked: null, browsePath: null, entries: [] };
const localBridge = { supported: typeof window !== "undefined" && typeof window.showDirectoryPicker === "function", handle: null, name: null, manifest: {}, permission: "none", busy: false, synced: false };

function localSyncDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LOCAL_SYNC_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("projects");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function localSyncStore(mode, operation) {
  const db = await localSyncDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("projects", mode);
      const request = operation(transaction.objectStore("projects"));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

const loadBridgeRecord = () => localSyncStore("readonly", store => store.get(projectId));
const saveBridgeRecord = () => localSyncStore("readwrite", store => store.put({ handle: localBridge.handle, name: localBridge.name, manifest: localBridge.manifest }, projectId));
const deleteBridgeRecord = () => localSyncStore("readwrite", store => store.delete(projectId));

function syncablePathClient(relativePath) {
  const parts = String(relativePath || "").split("/");
  if (parts.some(part => !part || LOCAL_SYNC_EXCLUDED.has(part.toLowerCase()) || /^\.env/i.test(part))) return false;
  const leaf = parts.at(-1);
  return !/\.(?:pem|key|p12|pfx|keystore|jks|kdbx)$/i.test(leaf) && !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?(?:\..*)?|secrets?(?:\..*)?)$/i.test(leaf);
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Reads a local file as text; binary, invalid UTF-8, and oversized files are not synced.
async function readLocalText(fileHandle, retry = true) {
  let bytes;
  try {
    const file = await fileHandle.getFile();
    if (file.size > LOCAL_SYNC_FILE_BYTES) return { skipped: "File is larger than the sync limit." };
    bytes = await file.arrayBuffer();
  } catch (error) {
    // A File snapshot can become unreadable after its handle was obtained.
    if (retry && error?.name === "NotReadableError") return readLocalText(fileHandle, false);
    throw error;
  }
  if (new Uint8Array(bytes.slice(0, 8000)).includes(0)) return { skipped: "Binary files are not synced." };
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return { skipped: "Only UTF-8 text files are synced." }; }
  return { text, sha256: await sha256Hex(bytes) };
}

async function* walkLocalFolder(directory, prefix = "") {
  for await (const [name, handle] of directory.entries()) {
    const relativePath = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") {
      if (!LOCAL_SYNC_EXCLUDED.has(name.toLowerCase())) yield* walkLocalFolder(handle, relativePath);
    } else if (syncablePathClient(relativePath)) {
      yield { path: relativePath, handle };
    }
  }
}

async function localFileHandle(relativePath, { create = false } = {}) {
  const parts = relativePath.split("/");
  let directory = localBridge.handle;
  for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create });
  return directory.getFileHandle(parts.at(-1), { create });
}

async function currentLocalHash(relativePath) {
  try {
    const read = await readLocalText(await localFileHandle(relativePath));
    return read.sha256 || null;
  } catch (error) {
    if (error?.name === "NotFoundError" || error?.name === "TypeMismatchError") return null;
    throw error;
  }
}

function setLocalFolderError(message = "") {
  const node = $("local-folder-error");
  node.textContent = message;
  node.hidden = !message;
}

async function bridgePermission(request = false) {
  if (!localBridge.handle) return "none";
  const options = { mode: "readwrite" };
  let permission = await localBridge.handle.queryPermission(options);
  if (permission === "prompt" && request) permission = await localBridge.handle.requestPermission(options);
  localBridge.permission = permission;
  return permission;
}

function renderLocalFolderControls() {
  const control = $("local-folder-control");
  const linked = localFolder.linked;
  control.hidden = !localFolder.enabled && !localBridge.supported;
  $("setup-local-folder").hidden = control.hidden || !state.capabilities.canEditCode;
  $("local-folder-native").hidden = !localFolder.enabled;
  $("local-folder-bridge").hidden = !localBridge.supported || Boolean(linked);
  const bridgeStatus = localBridge.permission !== "granted" ? "reconnect"
    : localBridge.busy ? "syncing" : localBridge.synced ? "synced" : "sync needed";
  $("local-folder-summary").textContent = linked
    ? `📁 ${String(linked.path).split(/[\\/]/).filter(Boolean).at(-1) || linked.path}${linked.available === false ? " (unavailable)" : ""}`
    : localBridge.handle ? `📁 ${localBridge.name} · ${bridgeStatus}` : "Local folder";
  $("local-folder-current").textContent = linked
    ? `${linked.available === false ? "Unavailable: " : "Editing in place: "}${linked.path}${linked.available === false && linked.message ? ` (${linked.message})` : ""}`
    : "No folder linked. FELTUS uses its private workspace.";
  $("local-folder-unlink").hidden = !linked;
  $("local-folder-path").textContent = localFolder.browsePath || "Approved folders";
  $("local-folder-up").disabled = !localFolder.browsePath;
  $("local-folder-link").disabled = !localFolder.browsePath || !state.isAppOwner;
  const list = $("local-folder-list");
  list.replaceChildren();
  for (const entry of localFolder.entries) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "local-folder-entry";
    button.textContent = `${entry.name}${entry.git ? " · git" : ""}${entry.package_json ? " · npm" : ""}`;
    button.onclick = () => browseLocalFolder(entry.path).catch(error => setLocalFolderError(errorMessage(error)));
    item.append(button);
    list.append(item);
  }
  $("local-bridge-status").textContent = localBridge.handle
    ? `${localBridge.permission === "granted" ? "Connected" : "Permission needed for"} “${localBridge.name}”. ${Object.keys(localBridge.manifest).length} file(s) tracked.`
    : "Connect a folder from this computer. FELTUS uploads it to this project and writes applied changes back to it.";
  $("local-bridge-connect").textContent = localBridge.handle ? (localBridge.permission === "granted" ? "Change folder" : "Reconnect folder") : "Connect folder";
  $("local-bridge-upload").hidden = localBridge.permission !== "granted";
  $("local-bridge-write").hidden = localBridge.permission !== "granted";
  $("local-bridge-disconnect").hidden = !localBridge.handle;
  $("local-bridge-disconnect").disabled = localBridge.busy;
  for (const id of ["local-bridge-connect", "local-bridge-upload", "local-bridge-write"]) $(id).disabled = localBridge.busy || !state.capabilities.canEditCode;
}

async function browseLocalFolder(folderPath = null) {
  setLocalFolderError();
  const result = await api(projectQuery(`/api/code/local-folder/browse${folderPath ? `?path=${encodeURIComponent(folderPath)}` : ""}`));
  localFolder.browsePath = result.path;
  localFolder.parent = result.parent;
  localFolder.entries = result.entries || [];
  renderLocalFolderControls();
}

let localFolderPromptShown = false;
async function loadLocalFolderControls() {
  try {
    const status = await api(projectQuery("/api/code/local-folder"));
    localFolder.enabled = status.enabled === true;
    localFolder.linked = status.linked || null;
  } catch {
    localFolder.enabled = false;
  }
  if (localBridge.supported && !localBridge.handle) {
    try {
      const record = await loadBridgeRecord();
      if (record?.handle) Object.assign(localBridge, { handle: record.handle, name: record.name, manifest: record.manifest || {} });
      await bridgePermission(false);
    } catch {}
  }
  renderLocalFolderControls();
  if (localFolder.enabled && !localFolder.entries.length && !localFolder.linked) await browseLocalFolder(null).catch(() => {});
  // Arriving from "Add a project → Folder on this computer": open the folder panel once so the
  // user can pick the folder. The browser's folder picker itself needs a click, so it is not opened.
  if (!localFolderPromptShown && new URLSearchParams(location.search).get("connect") === "folder" &&
      !localFolder.linked && !localBridge.handle && !$("local-folder-control").hidden) {
    localFolderPromptShown = true;
    setSidebarOpen(true);
    $("local-folder-control").open = true;
    (localFolder.enabled ? $("local-folder-list") : $("local-bridge-connect"))?.scrollIntoView?.({ block: "nearest" });
    setStatus(localFolder.enabled
      ? "Choose the folder for this project, then select Open this folder."
      : "Select Connect folder to pick the folder on this computer for this project.");
  }
}

async function linkLocalFolder() {
  const folder = localFolder.browsePath;
  if (!folder) return;
  if (!window.confirm(`FELTUS CODE will read and edit files directly in:\n${folder}\n\nChanges still go through review, approval modes, backups, and Undo. Continue?`)) return;
  await api(projectQuery("/api/code/local-folder"), { method: "POST", body: JSON.stringify({ app_id: projectId, action: "link", path: folder }) });
  $("local-folder-control").open = false;
  setStatus(`Linked ${folder}. FELTUS CODE now edits it in place.`);
  state.files.clear();
  state.activePath = null;
  await loadWorkspace();
}

async function unlinkLocalFolder() {
  if (!window.confirm("Unlink this folder? Your files stay on disk; FELTUS will use its private workspace again.")) return;
  await api(projectQuery("/api/code/local-folder"), { method: "POST", body: JSON.stringify({ app_id: projectId, action: "unlink" }) });
  localFolder.linked = null;
  setStatus("Local folder unlinked.");
  state.files.clear();
  state.activePath = null;
  await loadWorkspace();
}

// Uploads local files that changed since the last sync. With `replace`, the folder becomes the
// source for files that also exist in the workspace (first connection only).
async function uploadLocalChanges({ replace = false, quiet = false } = {}) {
  localBridge.synced = false;
  setLocalFolderError();
  if (await bridgePermission(false) !== "granted") {
    throw Object.assign(new Error("Select Reconnect folder to restore access, then retry."), { code: "LOCAL_SYNC_PERMISSION_REQUIRED" });
  }
  const summary = { written: [], unchanged: [], conflicts: [], skipped: [] };
  let batch = [];
  let batchBytes = 0;
  let count = 0;
  const flush = async () => {
    if (!batch.length) return;
    const result = await api(projectQuery("/api/code/local-sync/import"), { method: "POST", body: JSON.stringify({ app_id: projectId, files: batch, replace }) });
    for (const key of Object.keys(summary)) summary[key].push(...(result[key] || []));
    for (const file of [...(result.written || []), ...(result.unchanged || [])]) localBridge.manifest[file.path] = file.sha256;
    await saveBridgeRecord();
    batch = [];
    batchBytes = 0;
  };
  for await (const entry of walkLocalFolder(localBridge.handle)) {
    if (++count > LOCAL_SYNC_MAX_FILES) { summary.skipped.push({ path: "(more files)", reason: `Only the first ${LOCAL_SYNC_MAX_FILES} files are synced.` }); break; }
    let read;
    try {
      read = await readLocalText(entry.handle);
    } catch (error) {
      if (!["NotReadableError", "NotFoundError", "NotAllowedError"].includes(error?.name)) throw error;
      throw Object.assign(new Error(`Could not read “${entry.path}” from “${localBridge.name}”. Make sure the file opens on this computer and is available offline, then retry. Use Change folder to select a readable copy.`), { code: "LOCAL_SYNC_READ_FAILED", cause: error });
    }
    if (read.skipped) { summary.skipped.push({ path: entry.path, reason: read.skipped }); continue; }
    if (!replace && localBridge.manifest[entry.path] === read.sha256) continue;
    const size = new TextEncoder().encode(read.text).length;
    if (batch.length && (batchBytes + size > LOCAL_SYNC_BATCH_BYTES || batch.length >= 250)) await flush();
    batch.push({ path: entry.path, content: read.text, base_sha256: localBridge.manifest[entry.path] || null });
    batchBytes += size;
  }
  await flush();
  localBridge.synced = !summary.conflicts.length && count <= LOCAL_SYNC_MAX_FILES;
  if (!quiet || summary.written.length || summary.conflicts.length) {
    setStatus(`Uploaded ${summary.written.length} file(s) from “${localBridge.name}”.${summary.conflicts.length ? ` ${summary.conflicts.length} conflict(s): ${summary.conflicts.slice(0, 3).map(item => item.path).join(", ")}.` : ""}${summary.skipped.length ? ` ${summary.skipped.length} skipped.` : ""}`, summary.conflicts.length > 0);
  }
  return summary;
}

// Writes workspace changes (agent applies, Undo, saves) back to the local folder. A local file
// is only overwritten or deleted when it still matches the last-synced hash.
async function writeChangesToLocalFolder({ quiet = false } = {}) {
  if (!localBridge.handle || await bridgePermission(false) !== "granted") return { written: [], conflicts: [] };
  const summary = { written: [], deleted: [], conflicts: [], skipped: [] };
  let offset = 0;
  do {
    const result = await api(projectQuery("/api/code/local-sync/diff"), { method: "POST", body: JSON.stringify({ app_id: projectId, manifest: localBridge.manifest, offset }) });
    for (const change of result.changed || []) {
      const local = await currentLocalHash(change.path);
      const expected = localBridge.manifest[change.path] || null;
      if (local !== expected && local !== change.sha256) { summary.conflicts.push({ path: change.path, reason: "Edited on this computer since the last sync." }); continue; }
      if (local !== change.sha256) {
        const writable = await (await localFileHandle(change.path, { create: true })).createWritable();
        await writable.write(change.content);
        await writable.close();
      }
      localBridge.manifest[change.path] = change.sha256;
      summary.written.push(change.path);
    }
    if (result.next_offset === null) {
      for (const removed of result.deleted || []) {
        const local = await currentLocalHash(removed.path);
        if (local && local !== removed.base_sha256) { summary.conflicts.push({ path: removed.path, reason: "Edited on this computer since the last sync; not deleted." }); continue; }
        if (local) {
          const parts = removed.path.split("/");
          let directory = localBridge.handle;
          for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part);
          await directory.removeEntry(parts.at(-1));
        }
        delete localBridge.manifest[removed.path];
        summary.deleted.push(removed.path);
      }
    }
    summary.skipped.push(...(result.skipped || []));
    offset = result.next_offset;
  } while (offset !== null && offset !== undefined);
  await saveBridgeRecord();
  if (!quiet || summary.written.length || summary.deleted.length || summary.conflicts.length) {
    setStatus(`Wrote ${summary.written.length} file(s)${summary.deleted.length ? ` and removed ${summary.deleted.length}` : ""} to “${localBridge.name}”.${summary.conflicts.length ? ` ${summary.conflicts.length} conflict(s) left untouched: ${summary.conflicts.slice(0, 3).map(item => item.path).join(", ")}.` : ""}`, summary.conflicts.length > 0);
  }
  return summary;
}

async function withBridgeBusy(task) {
  if (localBridge.busy) return null;
  localBridge.busy = true;
  renderLocalFolderControls();
  try {
    return await task();
  } catch (error) {
    if (error?.name !== "AbortError") setLocalFolderError(errorMessage(error));
    throw error;
  } finally {
    localBridge.busy = false;
    renderLocalFolderControls();
  }
}

async function connectBrowserFolder() {
  setLocalFolderError();
  if (localBridge.handle && localBridge.permission !== "granted") {
    if (await bridgePermission(true) === "granted") { renderLocalFolderControls(); await withBridgeBusy(() => uploadLocalChanges()); await loadTree().catch(() => {}); }
    return;
  }
  const handle = await window.showDirectoryPicker({ id: `feltus-${String(projectId).slice(0, 8)}`, mode: "readwrite" });
  const status = await api(projectQuery("/api/code/local-sync/status"));
  let replace = false;
  if (!status.workspace_empty) {
    replace = window.confirm(`This project already has files in FELTUS.\n\nOK: use “${handle.name}” as the source (matching files in FELTUS are replaced; FELTUS-only files are kept and written to the folder).\nCancel: keep the current connection.`);
    if (!replace) return;
  }
  Object.assign(localBridge, { handle, name: handle.name, manifest: {}, permission: "granted", synced: false });
  await saveBridgeRecord();
  await withBridgeBusy(async () => {
    await uploadLocalChanges({ replace });
    await writeChangesToLocalFolder({ quiet: true });
  });
  await Promise.all([loadTree(), refreshGitStatus()]).catch(() => {});
}

async function disconnectBrowserFolder() {
  if (!window.confirm(`Disconnect “${localBridge.name}”? Files stay on your computer and in FELTUS; they just stop syncing.`)) return;
  await deleteBridgeRecord();
  Object.assign(localBridge, { handle: null, name: null, manifest: {}, permission: "none", synced: false });
  setLocalFolderError();
  renderLocalFolderControls();
  setStatus("Folder disconnected.");
}

// Called after agent applies, manual applies, and Undo.
async function syncLocalFolderAfterChange() {
  if (!localBridge.handle || localBridge.permission !== "granted") return [];
  try {
    const result = await withBridgeBusy(() => writeChangesToLocalFolder({ quiet: true }));
    return result?.conflicts?.length ? [`${result.conflicts.length} file(s) were not written to “${localBridge.name}” because they changed on this computer.`] : [];
  } catch (error) {
    return [`Changes are in FELTUS but could not be written to “${localBridge.name}”: ${errorMessage(error)}`];
  }
}

async function reloadOpenFiles(paths) {
  const changed = new Set(paths || []);
  const issues = [];
  for (const filePath of [...state.files.keys()]) {
    if (!changed.has(filePath)) continue;
    const file = state.files.get(filePath);
    try {
      const result = await api(projectQuery(`/api/code/file?path=${encodeURIComponent(filePath)}`));
      if (file.dirty) {
        // Keep unsaved edits; the saved hash now differs so Save reports the conflict.
        issues.push(`${filePath} changed on disk while it had unsaved edits; your edits were kept.`);
        continue;
      }
      state.files.set(filePath, { ...file, content: result.content || "", original: result.content || "", sha256: result.sha256, redacted: result.redacted === true, editable: result.editable !== false, dirty: false });
    } catch (error) {
      if (/not found|ENOENT|404/i.test(errorMessage(error))) {
        state.files.delete(filePath);
        if (state.activePath === filePath) state.activePath = state.files.keys().next().value || null;
      } else {
        issues.push(`${filePath}: ${errorMessage(error)}`);
      }
    }
  }
  renderTabs();
  renderEditor();
  return issues;
}

async function refreshAfterAgentApply(paths) {
  const issues = [];
  const attempt = async (label, task) => { try { await task(); } catch (error) { issues.push(`${label} (${errorMessage(error)})`); } };
  await attempt("editor", async () => { issues.push(...await reloadOpenFiles(paths)); });
  await attempt("files", loadTree);
  await attempt("Git status", refreshGitStatus);
  await attempt("checkpoints", loadCheckpoints);
  await attempt("preview status", loadPreviewStatus);
  issues.push(...await syncLocalFolderAfterChange());
  // Show a working preview after an authorized apply when the project supports one.
  if (state.preview.status === "running") {
    await attempt("preview restart", restartPreview);
  } else if (state.capabilities.canUseTerminal && state.preview.available !== false && !["starting", "failed", "dependencies_not_installed"].includes(state.preview.status)) {
    try {
      await startPreview();
    } catch (error) {
      issues.push(`Preview could not start: ${errorMessage(error)}. Your files were applied and kept.`);
    }
  }
  return issues;
}

function renderExecutionBanner(execution, retryAction = null) {
  const conversation = $("conversation");
  conversation.querySelectorAll(".agent-execution-banner").forEach(node => node.remove());
  const banner = document.createElement("article");
  banner.className = "agent-error-banner agent-execution-banner";
  banner.setAttribute("role", "alert");
  banner.dataset.executionId = execution.execution_id || "";
  const title = document.createElement("strong");
  title.textContent = `${executionStatusLabel(execution.status)}${execution.blocker_code ? ` · ${execution.blocker_code}` : ""}`;
  const message = document.createElement("p");
  const staged = execution.counts?.staged ?? execution.staged_paths?.length ?? 0;
  message.textContent = `${execution.blocker || execution.error?.message || "The execution did not finish."}${staged ? ` ${staged} staged file change(s) were saved.` : ""}`;
  banner.append(title, message);
  if (execution.resumable && execution.execution_id) {
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "agent-execution-resume";
    resume.textContent = "Resume";
    // The banner is drawn while the failed request is still finishing, so in-flight state is
    // checked on click (runStudioAgent refuses duplicates) rather than frozen at render time.
    resume.disabled = !state.capabilities.canRunAgent;
    resume.onclick = () => {
      if (state.aiRequest) {
        // The failed request is still finishing: queue the resume for finishAI instead of
        // dropping the click.
        state.pendingResumeExecutionId = execution.execution_id;
        resume.disabled = true;
        resume.textContent = "Resuming…";
        return;
      }
      banner.remove();
      runStudioAgent(null, { resumeExecutionId: execution.execution_id }).catch(showError);
    };
    banner.append(resume);
  }
  if (retryAction && execution.status !== "running") {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "agent-error-retry";
    retry.textContent = "Retry";
    retry.onclick = () => { banner.remove(); retryAction().catch(showError); };
    banner.append(retry);
  }
  appendToConversation(banner);
  banner.scrollIntoView({ block: "nearest" });
  return banner;
}

function scheduleExecutionPoll(delay = 4000) {
  clearTimeout(state.executionPollTimer);
  state.executionPollTimer = setTimeout(() => reconcileExecutions().catch(() => {}), delay);
}

async function cancelActiveExecution() {
  const executionId = state.activeExecutionId;
  const request = state.aiRequest;
  const button = $("cancel-ai");
  if (button.disabled) return;
  if (!executionId) { request?.abort(); return; }
  button.disabled = true;
  state.cancellingExecutionId = executionId;
  try {
    await api(projectQuery("/api/code/ai/cancel"), { method: "POST", body: JSON.stringify({ app_id: projectId, execution_id: executionId }) });
    if (state.aiRequest !== request || state.activeExecutionId !== executionId || (!request && state.executionStatus !== "running")) return;
    setExecutionLabel("Cancelling");
    setStatus("Cancelling the agent; staged work is being saved…");
    if (request) {
      // The stream ends with the cancelled status; abort only if the server does not respond.
      setTimeout(() => { if (state.aiRequest === request) request.abort(); }, 20000);
    } else {
      const banner = $("conversation").querySelector(".agent-execution-banner");
      if (banner?.dataset.executionId === executionId) banner.remove();
      scheduleExecutionPoll(1000);
    }
  } catch (error) {
    if (request) {
      request.abort();
    } else if (!state.aiRequest && state.activeExecutionId === executionId && state.executionStatus === "running") {
      const message = `FELTUS couldn’t stop the agent. ${errorMessage(error)}`;
      button.disabled = false;
      setStatus(message, true);
      renderExecutionBanner({ execution_id: executionId, status: "running", blocker: message });
    }
  } finally {
    if (state.cancellingExecutionId === executionId) state.cancellingExecutionId = null;
  }
}

function pendingExecutionChanges(execution) {
  const pending = execution?.result?.pending_approval?.change_set;
  if (execution?.status !== "awaiting_approval" || !pending?.operations?.length) return null;
  const appliedIds = new Set(execution.applied?.ids || []);
  const operations = pending.operations.filter(operation => !appliedIds.has(operation.id));
  return operations.length ? { ...pending, operations, execution_id: execution.execution_id } : null;
}

async function reviewCurrentChanges(changeSet) {
  const reviewed = await api(projectQuery("/api/code/change-set/review"), {
    method: "POST",
    body: JSON.stringify({ app_id: projectId, change_set: changeSet })
  });
  return { ...reviewed.result, execution_id: changeSet.execution_id || null };
}

function renderReviewedExecutionChanges(reviewed, execution) {
  // Keep the execution's original operation count in the Apply request so the server
  // still validates a partial approval, even when only the remaining files are shown.
  const original = execution?.result?.pending_approval?.change_set?.operations;
  const refreshed = new Map(reviewed.operations.map(operation => [operation.id, operation]));
  const applyOperations = original?.map(operation => refreshed.get(operation.id) || operation) || null;
  renderChangeSet(reviewed, { applyOperations });
}

async function reviewRemainingChanges() {
  const pending = state.remainingChangeSet;
  const button = $("review-remaining-changes");
  if (!pending || button.disabled) return;
  button.disabled = true;
  try {
    let remaining = pending;
    let execution = null;
    if (pending.execution_id) {
      ({ execution } = await api(projectQuery(`/api/code/ai/execution?execution_id=${encodeURIComponent(pending.execution_id)}`)));
      remaining = pendingExecutionChanges(execution);
      if (remaining) {
        const remainingIds = new Set(pending.operations.map(operation => operation.id));
        remaining.operations = remaining.operations.filter(operation => remainingIds.has(operation.id));
      }
    }
    if (state.remainingChangeSet !== pending) return;
    if (!remaining?.operations.length) {
      renderChangeSet(null);
      setStatus("There are no remaining changes awaiting approval.");
      return;
    }
    const reviewed = await reviewCurrentChanges(remaining);
    if (state.remainingChangeSet !== pending) return;
    renderReviewedExecutionChanges(reviewed, execution);
    setStatus(`${remaining.operations.length} remaining change(s) ready for review.`);
  } finally {
    button.disabled = false;
  }
}

// After a refresh or reconnect, show the authoritative state of the latest execution.
async function reconcileExecutions() {
  if (state.aiRequest) return;
  const pollTimer = state.executionPollTimer;
  const threadId = state.codeThreadId;
  let latest;
  try {
    const query = threadId ? `?thread_id=${encodeURIComponent(threadId)}` : "";
    latest = (await api(projectQuery(`/api/code/ai/executions${query}`))).executions?.[0];
  } catch {
    if (!state.aiRequest && pollTimer === state.executionPollTimer && state.executionStatus === "running") scheduleExecutionPoll();
    return;
  }
  if (state.aiRequest || pollTimer !== state.executionPollTimer) return;
  if (threadId !== state.codeThreadId) {
    scheduleExecutionPoll();
    return;
  }
  const wasRunning = state.executionStatus === "running";
  const sameExecution = state.activeExecutionId === latest?.execution_id;
  const button = $("cancel-ai");
  state.activeExecutionId = latest?.execution_id || null;
  state.executionStatus = latest?.status || null;
  if (latest?.status === "running") {
    $("agent-execution").hidden = false;
    button.hidden = false;
    button.disabled = state.cancellingExecutionId === latest.execution_id;
    setExecutionLabel("Running");
    if (!wasRunning || !sameExecution) setStatus("An agent execution is still running on the server. This view will update when it stops.");
    scheduleExecutionPoll();
    return;
  }
  clearTimeout(state.executionPollTimer);
  state.executionPollTimer = null;
  button.hidden = true;
  button.disabled = false;
  if (wasRunning) {
    if (latest) {
      const label = executionStatusLabel(latest.status);
      setExecutionLabel(label);
      setStatus(`Agent execution: ${label}.`);
    } else {
      resetExecutionTimeline();
      setStatus("No agent execution is running in this thread.");
    }
  }
  if (!latest) return;
  const undoToken = latest.applied?.undo_token;
  if (undoToken && !state.undo) {
    try {
      const inspected = await api(projectQuery(`/api/code/change-set/undo?undo_token=${encodeURIComponent(undoToken)}`));
      if (inspected.available) {
        state.undo = { token: undoToken, summary: inspected.summary || latest.result?.summary || "the last agent change", autoApplied: false };
        $("undo-section").hidden = false;
        $("undo-description").textContent = `${inspected.summary || "Last agent change"} can still be undone.`;
      }
    } catch {
      // Undo availability is optional state; the server re-verifies on Undo.
    }
  }
  if (["interrupted", "blocked"].includes(latest.status)) {
    const retryAction = latest.prompt ? () => runStudioAgent(latest.prompt, { retry: true, approvedPlan: latest.approved_plan || null }) : null;
    renderExecutionBanner({ ...latest, ...(latest.result || {}), status: latest.status, resumable: latest.resumable, execution_id: latest.execution_id, staged_paths: latest.staged_paths }, retryAction);
    setStatus(`${executionStatusLabel(latest.status)}: ${latest.result?.blocker || latest.error?.message || "saved work can be resumed."}`, true);
    return;
  }
  const remaining = pendingExecutionChanges(latest);
  if (remaining) {
    try {
      renderReviewedExecutionChanges(await reviewCurrentChanges(remaining), latest);
      setStatus(`${remaining.operations.length} change(s) from the last agent execution are waiting for your approval.`);
    } catch (error) {
      setStatus(`Pending agent changes could not be reloaded: ${errorMessage(error)}`, true);
    }
  }
}

async function runAssistantRequest(mode, body, retry = false) {
  const generation = state.threadPresentationGeneration;
  try {
    if (mode === "Plan") await requestArchitectPlan(body, retry);
    else if (mode === "Explain" || mode === "Review") await streamFileAction(mode, body, retry);
    else await requestChangeSet(body, retry);
  } catch (error) {
    if (error?.name === "AbortError" || generation !== state.threadPresentationGeneration) return;
    renderAgentErrorBanner(error, async () => {
      if (generation !== state.threadPresentationGeneration) return;
      setAssistantMode(mode);
      switchPane("chat");
      await runAssistantRequest(mode, body, true);
    });
    setStatus(errorMessage(error), true);
  }
}

async function handleAI() {
  const prompt = $("prompt").value.trim();
  if (!prompt) throw new Error("Describe what you want FELTUS to do.");
  const mode = state.aiMode;
  if (mode === "Test") {
    switchPane("terminal");
    return runTask($("agent-task").value);
  }
  if (state.aiRequest) return;
  if (mode === "Build") return runStudioAgent(prompt);
  if ((mode === "Explain" || mode === "Review") && !state.activePath) throw new Error(`Open a file before using ${mode}.`);
  const body = structuredClone({
    ...requestBody(prompt),
    ...(mode === "Edit" || mode === "Fix" ? { mode: mode.toLowerCase(), plan: state.plan } : {})
  });
  $("prompt").value = "";
  return runAssistantRequest(mode, body);
}

async function applyChanges(selectedOnly) {
  const changeSet = state.changeSet;
  if (!changeSet) return;
  if (state.lastAppliedProductionizationRunId && !state.changeSet.productionization) {
    throw new Error("Checkpoint or undo the validated productionization before applying another change set.");
  }
  const selectedIds = selectedOnly ? [...state.selectedChangeIds] : state.changeSet.operations.map(operation => operation.id);
  if (!selectedIds.length) throw new Error("Select at least one file change.");
  const selectedOperations = state.changeSet.operations.filter(operation => selectedIds.includes(operation.id));
  const destructive = selectedOperations.some(operation => operation.type === "delete");
  const contractChanges = (state.changeSet.contract_review?.blocked_operations || state.changeSet.productionization?.contract_review?.blocked_operations || [])
    .filter(item => selectedIds.includes(item.operation_id));
  const contractPaths = [...new Set(contractChanges.map(item => item.path))].sort();
  if (contractChanges.length && state.changeSet.productionization) throw new Error("Automatic productionization is blocked from changing protected contracts. Use a separately authorized, versioned migration or compatibility workflow.");
  if (contractChanges.length && !state.isAppOwner) throw new Error("Only the application owner can approve changes to protected contracts.");
  const impact = contractChanges.map(item => `${item.path}: ${item.affected_contracts?.map(contract => `${contract.kind} ${contract.value}`).join(", ") || item.reason}`).join("\n");
  const productionization = state.changeSet.productionization || null;
  const productionizationRunId = productionization?.run_id || null;
  if (productionization) {
    const validation = productionization.release_readiness;
    if (!validation || validation.status !== "VALIDATED_FOR_REVIEW" || validation.checks?.some(check => check.blocking)) {
      throw new Error("Productionization changes can be applied only after isolated validation passes.");
    }
    if (selectedIds.length !== state.changeSet.operations.length) {
      throw new Error("Apply the complete validated productionization plan together, or prepare and validate a new plan for the selected files.");
    }
  }
  const mediumReview = state.changeSet.contract_review?.review_required_operations || productionization?.contract_review?.review_required_operations || [];
  const mediumPaths = [...new Set(mediumReview.filter(item => selectedIds.includes(item.operation_id)).map(item => item.path))].sort();
  const drafts = dirtyFileDrafts(new Set(selectedOperations.flatMap(operation => operation.type === "rename" ? [operation.from, operation.to] : [operation.path])));
  const wording = contractChanges.length
    ? `Owner approval required for protected contract changes. Review the exact diff and potential compatibility, migration, and rollback impact before continuing.\n\n${impact}\n\nApprove these exact paths?`
    : productionization && mediumPaths.length
      ? `Review the complete diff and approve these medium-risk files before applying:\n\n${mediumPaths.join("\n")}\n\nApply the validated productionization plan?`
      : destructive ? "This selection deletes a file. Apply the selected changes?" : `Apply ${selectedOperations.length} reviewed file change(s)?`;
  if (!confirmDiscardDrafts(wording, drafts)) return;
  const result = await api(projectQuery("/api/code/change-set/apply"), {
    method: "POST",
    body: JSON.stringify({
      app_id: projectId,
      change_set: state.changeSetApplyOperations ? { ...changeSet, operations: state.changeSetApplyOperations } : changeSet,
      selected_ids: selectedIds,
      confirm_destructive: destructive,
      ...(productionization && mediumPaths.length ? { confirm_review_required: true, reviewed_medium_paths: mediumPaths } : {}),
      ...(contractChanges.length ? { approve_contract_changes: true, contract_approval_paths: contractPaths } : {})
    })
  });
  if (productionizationRunId) {
    state.productionizationRunId = productionizationRunId;
    state.lastAppliedProductionizationRunId = productionizationRunId;
  } else {
    state.lastAppliedProductionizationRunId = null;
  }
  state.undo = { token: result.result.undo_token, summary: result.result.summary };
  state.applicationCreated = true;
  state.appliedSummary = result.result.summary || changeSet.summary || "";
  state.lastAppliedPaths = result.result.applied.flatMap(operation => operation.type === "rename" ? [operation.from, operation.to] : [operation.path]);
  $("undo-section").hidden = false;
  $("undo-description").textContent = result.result.summary;
  discardFileBuffers(state.lastAppliedPaths, drafts);
  const appliedIds = new Set(selectedIds);
  const operations = changeSet.operations.filter(operation => !appliedIds.has(operation.id));
  const remaining = operations.length ? { ...changeSet, operations } : null;
  if (state.changeSet === changeSet) renderChangeSet(null, { remaining });
  renderTabs();
  renderEditor();
  const taskCatalogPromise = api(projectQuery("/api/code/tasks"));
  await Promise.all([loadTree(), refreshGitStatus(), loadCheckpoints(), refreshStudioActivity(), loadProductionization(), loadReleaseReadiness(), loadPreviewStatus()]);
  renderTasks(await taskCatalogPromise);
  const firstAppliedPath = state.lastAppliedPaths.find(path => !selectedOperations.some(operation => operation.type === "delete" && operation.path === path));
  if (!remaining && firstAppliedPath) await openFile(firstAppliedPath).catch(() => {});
  if (state.preview.status === "running") await restartPreview();
  renderApplicationResult();
  setStatus(`${result.result.applied.length} reviewed change(s) applied. Undo remains available until those files change again.${result.warnings?.length ? ` Note: ${result.warnings.join(" ")}` : ""}`);
  switchPane(remaining && state.remainingChangeSet === remaining ? "changes" : "chat");
  appendMessage("assistant", "FELTUS", `${result.result.summary} was applied by you.`);
  for (const issue of await syncLocalFolderAfterChange()) setStatus(issue, true);
  if (productionizationRunId) {
    const checkpointed = await createCheckpoint({ messageOverride: `Productionization: ${result.result.summary}` });
    if (!checkpointed) setStatus("Productionization is applied and validated. Create its CODE checkpoint to complete the handoff.", true);
  }
}

async function rejectChanges() {
  if (!state.changeSet || !window.confirm("Reject this proposed change set? No project files will change.")) return;
  await api(projectQuery("/api/code/change-set/reject"), {
    method: "POST",
    body: JSON.stringify({
      app_id: projectId,
      change_set_id: state.changeSet.id,
      summary: state.changeSet.summary,
      ...(state.changeSet.execution_id ? { execution_id: state.changeSet.execution_id, operation_ids: state.changeSet.operations.map(operation => operation.id) } : {})
    })
  });
  state.changeSet = null;
  renderChangeSet(null);
  switchPane("chat");
  setStatus("Proposed changes rejected. Project files were not changed.");
  appendMessage("assistant", "FELTUS", "Those proposed changes were rejected. Your app files were not changed.");
  await refreshStudioActivity();
}

async function undoChanges() {
  if (!state.undo) return;
  const drafts = dirtyFileDrafts();
  if ((!state.undo.autoApplied || drafts.size) && !confirmDiscardDrafts("Undo the last applied change set? FELTUS will stop if any affected file changed afterward.", drafts)) return;
  const result = await api(projectQuery("/api/code/change-set/undo"), {
    method: "POST",
    body: JSON.stringify({ app_id: projectId, undo_token: state.undo.token, confirm: true })
  });
  state.undo = null;
  state.lastAppliedProductionizationRunId = null;
  discardFileBuffers(state.files.keys(), drafts);
  $("undo-section").hidden = true;
  renderTabs();
  renderEditor();
  await Promise.all([loadTree(), refreshGitStatus(), refreshStudioActivity()]);
  for (const issue of await syncLocalFolderAfterChange()) setStatus(issue, true);
  if (state.preview.status === "running") await restartPreview();
  setStatus(`Undid ${result.result.summary}.${result.warnings?.length ? ` Note: ${result.warnings.join(" ")}` : ""}`);
}

function showTaskOutput(result, label) {
  $("output-title").textContent = result?.task || "Project task";
  const exitCode = Number.isInteger(result?.code) ? result.code : null;
  const resultBadge = $("task-result");
  resultBadge.textContent = exitCode === null ? label : `EXIT ${exitCode}`;
  resultBadge.classList.toggle("success", exitCode === 0 || ["Passed", "Structural checks passed"].includes(label));
  resultBadge.classList.toggle("failed", exitCode !== null && exitCode !== 0 || label === "Failed");
  resultBadge.classList.remove("running");
  $("output").textContent = result?.skipped
    ? result.reason
    : [`$ ${result?.task || "task"}`, result?.stdout || "", result?.stderr || "", `Exit code: ${result?.code ?? "not available"}`].filter(Boolean).join("\n");
  $("copy-output").disabled = !$("output").textContent;
}

async function copyTerminalOutput() {
  try {
    await navigator.clipboard.writeText($("output").textContent);
    setStatus("Output copied to clipboard.");
  } catch {
    setStatus("FELTUS couldn’t copy the output to the clipboard.", true);
  }
}

async function runTask(taskName) {
  if (state.taskRequest) return;
  if (!state.tasks.includes(taskName)) {
    const unavailable = state.unavailableTasks.find(item => item.task === taskName);
    throw new Error(unavailable?.reason || "This task is unavailable for the current project.");
  }
  const controller = new AbortController();
  state.taskRequest = controller;
  $("cancel-task").hidden = false;
  $("run-task").disabled = true;
  switchPane("terminal");
  $("output-title").textContent = taskName;
  $("copy-output").disabled = true;
  $("task-result").textContent = "Running";
  $("task-result").classList.remove("success", "failed");
  $("task-result").classList.add("running");
  $("output").textContent = `$ ${taskName}\nRunning…`;
  setStatus(`Running ${taskName}…`);
  try {
    const result = await api(projectQuery("/api/code/task"), {
      method: "POST",
      signal: controller.signal,
      body: JSON.stringify({ app_id: projectId, task: taskName })
    });
    state.taskResult = result.result;
    showTaskOutput(result.result, result.result.code === 0 ? "Passed" : "Failed");
    setStatus(`${taskName} ${result.result.code === 0 ? "passed" : "failed"}.`, result.result.code !== 0);
    await refreshStudioActivity();
  } finally {
    if (state.taskRequest === controller) state.taskRequest = null;
    $("cancel-task").hidden = true;
    applyPermissions();
  }
}

function renderPreview() {
  const running = state.preview.status === "running";
  const available = state.preview.available !== false;
  const starting = state.preview.status === "starting" || ["starting", "restarting"].includes(state.previewOperation);
  const stopping = state.previewOperation === "stopping" || (!state.previewOperation && state.preview.status === "stopping");
  const installing = Boolean(state.dependencyInstallRequest);
  $("preview-dot").className = `state-dot ${running ? "running" : state.preview.status === "failed" ? "failed" : ""}`;
  const needsDependencies = state.preview.status === "dependencies_not_installed";
  let status = running ? `Running · npm run ${state.preview.script}` : state.preview.status === "failed" ? "Startup failed" : needsDependencies ? "Dependencies not installed" : !available ? "Preview unavailable" : "Not running";
  if (stopping) status = "Stopping project preview…";
  else if (starting) status = state.previewOperation === "restarting" ? "Restarting…" : "Starting the project…";
  else if (installing) status = "Installing dependencies…";
  $("preview-status").textContent = status;
  $("install-dependencies").hidden = !needsDependencies && !installing;
  $("install-dependencies").disabled = previewStartDisabled();
  $("cancel-dependency-install").hidden = !installing;
  $("cancel-dependency-install").disabled = state.dependencyInstallRequest?.signal.aborted === true;
  $("preview-empty").hidden = running;
  $("preview-frame").hidden = !running;
  syncPreviewFrame($("preview-frame"), previewFrameUrl());
  $("start-preview").hidden = running || needsDependencies;
  $("start-preview").disabled = previewStartDisabled();
  const previewMessage = $("preview-empty").querySelector("p");
  if (previewMessage) {
    previewMessage.textContent = state.preview.reason || "Start Preview to run this project’s isolated development script.";
    // A failure reason carries the project's last output lines; keep its line breaks.
    previewMessage.style.whiteSpace = "pre-line";
  }
  $("reload-preview").disabled = !running || previewStartDisabled();
  $("refresh-preview").disabled = !running;
  $("open-preview").disabled = !running;
  $("stop-preview").disabled = stopping || (!running && !starting) || !state.capabilities.canUseTerminal;
  const errors = state.preview.errors || [];
  $("preview-errors").replaceChildren();
  if (!errors.length) {
    const empty = document.createElement("p");
    empty.textContent = "No preview errors recorded.";
    $("preview-errors").append(empty);
  } else {
    for (const error of [...errors].reverse()) {
      const item = document.createElement("div");
      item.className = "error-item";
      item.textContent = `${error.type}: ${error.message}${error.source ? `\n${error.source}` : ""}`;
      $("preview-errors").append(item);
    }
  }
  $("fix-preview-errors").disabled = !errors.length || !state.capabilities.canRunAgent;
  updateContextChips();
  renderDesignPreview();
  renderApplicationResult();
  renderChatPreviewCard();
}

const DESIGN_PROPERTY_VALUES = {
  alignment: ["start", "center", "end", "stretch"],
  layout: ["stack", "row", "grid", "split", "overlay"],
  width: ["full", "wide", "medium", "narrow", "auto"],
  padding: ["0px", "8px", "12px", "16px", "20px", "24px", "32px", "40px", "48px", "64px"],
  gap: ["0px", "8px", "12px", "16px", "20px", "24px", "32px", "40px", "48px"],
  radius: ["small", "medium", "large", "pill"],
  shadow: ["none", "small", "medium", "large"],
  font_size: ["12px", "14px", "16px", "20px", "24px", "32px", "40px", "48px", "64px"],
  visible: ["true", "false"]
};
const DESIGN_COMPONENT_VARIANTS = {
  page: ["default", "wide", "reading"], section: ["default", "compact", "spacious"], hero: ["split", "centered", "stacked", "compact"],
  header: ["default", "compact", "centered"], navigation: ["horizontal", "centered", "compact", "sidebar"], sidebar: ["default", "compact", "rail"],
  card: ["elevated", "outlined", "flat", "compact"], form: ["stacked", "inline", "compact"], table: ["comfortable", "compact", "striped"],
  button: ["primary", "secondary", "outline", "quiet"], media: ["wide", "contained", "cover"], "dashboard-region": ["grid", "wide", "compact"],
  modal: ["default", "compact", "wide"], footer: ["default", "compact", "columns"]
};

function designState() { return state.design?.design_state || null; }
function selectedDesignComponent() { return designState()?.components?.find(item => item.id === state.designComponentId) || null; }

async function loadDesign() {
  if (!projectId || state.designLoading) return;
  state.designLoading = true;
  try {
    let result = await api(projectQuery("/api/code/design"));
    const decisions = result.reconciliation || [];
    const automaticallyReconciled = result.initialized && decisions.length > 0 && decisions.every(item => ["AUTOMATIC_RECONCILIATION", "DEVELOPER_VERSION_PRESERVED"].includes(item.outcome));
    if (automaticallyReconciled) {
      const saved = await api(projectQuery("/api/code/design/reconcile"), { method: "POST", body: JSON.stringify({ app_id: projectId }) });
      result = { ...result, ...saved, initialized: true, recipes: result.recipes, recommendations: result.recommendations, reconciliation: saved.reconciliation || decisions };
    }
    state.design = result;
    state.designLoaded = true;
    if (!state.designComponentId || !result.design_state?.components?.some(item => item.id === state.designComponentId)) {
      state.designComponentId = result.design_state?.components?.[0]?.id || "";
    }
    state.designPageId = result.design_state?.components?.find(item => item.id === state.designComponentId)?.page_id || result.design_state?.pages?.[0]?.id || "";
    renderDesign();
  } finally {
    state.designLoading = false;
  }
}

function renderDesign() {
  const result = state.design;
  const initialized = Boolean(result?.initialized);
  $("design-empty").hidden = initialized;
  $("design-content").hidden = !initialized;
  $("design-initialize").disabled = !state.capabilities.canEditCode || state.designBusy;
  if (!initialized) return;
  const value = designState();
  if (!value) return;
  const counts = result.sync_summary || { synchronized: 0, developer_managed: 0, reconciliation_required: 0, reconciliation_available: 0 };
  $("design-profile-name").textContent = value.profile?.name || "Custom Design Profile";
  const top = result.recommendations?.[0];
  const topRecipe = result.recipes?.find(recipe => recipe.id === top?.recipe_id);
  $("design-recommendation-note").textContent = topRecipe
    ? `${top.recommendation} starting point: ${topRecipe.name}${top.confidence === "low" ? " · low confidence, suggestion only" : ""}`
    : "Browse the full Design Recipe catalog. Recommendations do not alter application classification.";
  $("design-sync-summary").replaceChildren();
  for (const [number, label] of [
    [counts.synchronized || 0, "synchronized"],
    [counts.developer_managed || 0, "developer managed"],
    [(counts.reconciliation_required || 0) + (counts.stylesheet_reconciliation_required || 0), "needs review"],
    [counts.reconciliation_available || 0, "reconnect available"]
  ]) {
    const card = document.createElement("div");
    card.className = "design-metric";
    const strong = document.createElement("strong"); strong.textContent = String(number);
    const small = document.createElement("small"); small.textContent = label;
    card.append(strong, small); $("design-sync-summary").append(card);
  }
  const identity = result.source_identity || value.sync || {};
  $("design-source-status").textContent = result.source_clean === false
    ? "Source has uncheckpointed edits. Preserve and checkpoint them in FELTUS CODE before proposing a visual change."
    : `Bound to ${identity.branch || value.sync?.source_branch || "branch unavailable"} · ${String(identity.checkpoint || value.sync?.source_checkpoint || "no checkpoint").slice(0, 12)} · ${identity.classifier_version || value.sync?.classifier_version || "classifier unavailable"}.`;
  $("design-recipe-count").textContent = `${result.recipes?.length || 0} recipes`;
  const recipe = $("design-recipe");
  if (!recipe.options.length || recipe.dataset.designHash !== result.design_state_hash) {
    recipe.replaceChildren();
    const recommendById = new Map((result.recommendations || []).map(item => [item.recipe_id, item]));
    for (const item of result.recipes || []) {
      const option = document.createElement("option"); option.value = item.id;
      const rec = recommendById.get(item.id);
      option.textContent = `${item.name} · ${item.family}${rec?.recommendation === "Recommended" ? " · Recommended" : ""}`;
      recipe.append(option);
    }
    recipe.dataset.designHash = result.design_state_hash || "";
  }
  recipe.value = value.active_recipe_id;
  $("design-recommendations").replaceChildren();
  for (const recommendation of (result.recommendations || []).slice(0, 4)) {
    const item = result.recipes?.find(recipeItem => recipeItem.id === recommendation.recipe_id);
    if (!item) continue;
    const button = document.createElement("button"); button.type = "button"; button.className = "design-recommendation";
    const label = document.createElement("span"); label.textContent = item.name;
    const note = document.createElement("small"); note.textContent = `${recommendation.recommendation} · ${recommendation.confidence} confidence`;
    button.append(label, note); button.onclick = () => { recipe.value = item.id; selectDesignRecipe().catch(showError); };
    $("design-recommendations").append(button);
  }
  const pages = $("design-page"); pages.replaceChildren();
  for (const page of value.pages || []) {
    const option = document.createElement("option"); option.value = page.id; option.textContent = `${page.title || page.id} · ${page.path || "/"}`; pages.append(option);
  }
  if (!value.pages?.some(page => page.id === state.designPageId)) state.designPageId = value.pages?.[0]?.id || "";
  pages.value = state.designPageId;
  const components = $("design-component");
  components.replaceChildren();
  const targets = $("design-component-targets");
  targets.replaceChildren();
  const placeholder = document.createElement("option"); placeholder.value = ""; placeholder.textContent = "Choose a component"; components.append(placeholder);
  for (const component of (value.components || []).filter(item => !state.designPageId || item.page_id === state.designPageId)) {
    const option = document.createElement("option"); option.value = component.id;
    option.textContent = `${component.name} · ${component.type} · ${component.ownership_state === "FELTUS_MANAGED" ? "FELTUS Managed" : "Developer Managed"}`;
    components.append(option);
    const target = document.createElement("button");
    target.type = "button";
    target.dataset.designSelection = component.id;
    target.textContent = `Select ${component.name}`;
    target.onclick = () => {
      if (components.value === component.id) return;
      components.value = component.id;
      components.dispatchEvent(new Event("change"));
    };
    targets.append(target);
  }
  targets.hidden = !targets.childElementCount;
  components.value = state.designComponentId;
  $("design-sync-details").replaceChildren();
  for (const component of value.components || []) {
    const card = document.createElement("div"); card.className = "design-component-sync";
    const title = document.createElement("strong"); title.textContent = `${component.name} · ${component.type}`;
    const details = document.createElement("small"); details.textContent = `${component.ownership_state.replaceAll("_", " ")} · ${component.reconciliation_state.replaceAll("_", " ")} · ${component.sync_state.replaceAll("_", " ")}`;
    card.append(title, details); $("design-sync-details").append(card);
  }
  $("design-reconciliation-evidence").replaceChildren();
  for (const item of result.reconciliation || []) {
    const evidence = document.createElement("div"); evidence.className = "design-evidence";
    evidence.textContent = `${item.component_id || "Application stylesheet"}: ${item.outcome}${item.transition ? ` · ${item.transition}` : ""} · ${item.reason}`;
    $("design-reconciliation-evidence").append(evidence);
  }
  $("design-reconcile").disabled = !state.capabilities.canEditCode || state.designBusy || !result.source_identity;
  $("design-undo-card").hidden = !result.undo_available;
  const guardrails = value.brand_guardrails || {};
  $("design-allowed-colors").value = (guardrails.allowed_colors || []).join(", ");
  $("design-prohibited-colors").value = (guardrails.prohibited_colors || []).join(", ");
  $("design-logo-assets").value = (guardrails.allowed_logos || []).join(", ");
  renderDesignSelection();
  renderDesignPreview();
  renderDesignProposal();
}

function renderDesignSelection() {
  const component = selectedDesignComponent();
  for (const target of $$('[data-design-selection]', $("design-component-targets"))) {
    const selected = target.dataset.designSelection === component?.id;
    target.classList.toggle("primary", selected);
    target.setAttribute("aria-pressed", String(selected));
  }
  highlightDesignSelection($("design-preview-frame").contentDocument);
  const managed = component?.ownership_state === "FELTUS_MANAGED";
  $("design-owner-state").textContent = component ? `${component.ownership_state.replaceAll("_", " ")} · ${component.sync_state.replaceAll("_", " ")}` : "No component selected";
  $("design-toggle-ownership").textContent = managed ? "Detach from Design Studio" : "Reconnect visual editing";
  $("design-toggle-ownership").disabled = !component || !state.capabilities.canEditCode || state.designBusy;
  $("design-apply-property").disabled = !managed || !state.capabilities.canEditCode || state.designBusy;
  $("design-ai-propose").disabled = !state.capabilities.canRunAgent || state.designBusy || Boolean(component && !managed);
  $("design-ai-scope").textContent = component && !managed
    ? `${component.name} is Developer Managed. Reconnect visual editing before applying an AI design proposal.`
    : component
    ? `AI will target ${component.name} (${component.id}) on ${state.designViewport} unless you explicitly ask for broader changes.`
    : "AI will use the selected page or the application design context. Select a component to narrow the scope.";
  const property = $("design-property").value;
  const datalist = $("design-value-options"); datalist.replaceChildren();
  let values = DESIGN_PROPERTY_VALUES[property] || [];
  if (["background", "color"].includes(property)) values = ["surface", "background", "primary", "secondary", "accent", "text", "muted", "transparent", ...Object.values(designState()?.tokens?.colors || {})];
  if (property === "variant" && component) values = DESIGN_COMPONENT_VARIANTS[component.type] || [];
  if (property === "content") $("design-value").value = component?.content || "";
  else if (component && property in (component.responsive?.[state.designViewport] || {})) $("design-value").value = String(component.responsive[state.designViewport][property]);
  else if (component && property in (component.properties || {})) $("design-value").value = String(component.properties[property]);
  else if (property === "variant") $("design-value").value = component?.variant || "";
  else if (["background", "color"].includes(property)) $("design-value").value = component?.properties?.[property] || (property === "background" ? "surface" : "text");
  else if (values.length) $("design-value").value = values[0];
  for (const value of values) { const option = document.createElement("option"); option.value = value; datalist.append(option); }
  $("design-value").disabled = !managed || !component || property === "content" && component.content === null;
  $("design-apply-property").disabled = !managed || !component || !state.capabilities.canEditCode || state.designBusy || property === "content" && component.content === null;
  $("design-toggle-ownership").disabled = !component || !state.capabilities.canEditCode || state.designBusy;
}

function renderDesignPreview() {
  if (!$("design-preview-frame")) return;
  const frame = $("design-preview-frame");
  const running = state.preview.status === "running";
  frame.hidden = !running;
  $("design-preview-empty").hidden = running;
  $("design-start-preview").disabled = previewStartDisabled() || state.designBusy;
  $("design-refresh-preview").disabled = !running;
  const widths = { desktop: "100%", tablet: "768px", mobile: "390px" };
  frame.style.width = widths[state.designViewport] || "100%";
  // Lazy: the canvas loads the app only while the Design tab is open, and unloads when it
  // closes, so the app never runs in a hidden canvas (or reports its errors from there).
  if (designPaneOpen()) syncPreviewFrame(frame, designPreviewFrameUrl());
  else clearPreviewFrame(frame);
}

function designPaneOpen() {
  const pane = $("pane-design");
  return Boolean(pane && !pane.hidden);
}

function highlightDesignSelection(doc) {
  if (!doc?.head) return;
  const id = selectedDesignComponent()?.id;
  let overlay = doc.getElementById("feltus-design-selection-style");
  if (!id) {
    overlay?.remove();
    return;
  }
  if (!overlay) {
    overlay = doc.createElement("style");
    overlay.id = "feltus-design-selection-style";
    doc.head.append(overlay);
  }
  overlay.textContent = `[data-feltus-id="${CSS.escape(id)}"] { outline: 2px dashed #7467dd !important; outline-offset: 2px !important; }`;
}

function wireDesignPreviewFrame() {
  const frame = $("design-preview-frame");
  try {
    const doc = frame.contentDocument;
    if (!doc) return;
    highlightDesignSelection(doc);
    if (state.designProposal?.proposal?.preview_css) {
      let draft = doc.getElementById("feltus-design-draft");
      if (!draft) { draft = doc.createElement("style"); draft.id = "feltus-design-draft"; doc.head?.append(draft); }
      draft.textContent = state.designProposal.proposal.preview_css;
      state.designDraftVisible = true;
      for (const component of state.designProposal.proposal.after_state?.components || []) {
        const node = doc.querySelector(`[data-feltus-id="${component.id}"]`);
        if (!node) continue;
        node.setAttribute("data-feltus-variant", component.variant);
        if (component.content !== null && component.content !== undefined && !node.children.length) node.textContent = component.content;
      }
    } else {
      doc.getElementById("feltus-design-draft")?.remove();
      if (state.designDraftVisible) { state.designDraftVisible = false; refreshDesignPreview(); }
    }
  } catch {
    // The component controls remain usable if the embedded app leaves the preview origin.
  }
}

function renderDesignProposal() {
  const proposal = state.designProposal?.proposal;
  const card = $("design-proposal-card");
  card.hidden = !proposal;
  if (!proposal) { wireDesignPreviewFrame(); return; }
  $("design-proposal-summary").textContent = proposal.summary;
  $("design-proposal-paths").replaceChildren();
  for (const operation of proposal.operations || []) {
    const chip = document.createElement("span"); chip.className = "design-path-chip"; chip.textContent = `${operation.type} · ${operation.path}`;
    $("design-proposal-paths").append(chip);
  }
  $("design-contract-review").replaceChildren();
  if (state.designReview?.contract_review) {
    const review = state.designReview.contract_review;
    const status = document.createElement("p");
    status.textContent = `${review.safe_operations?.length || 0} safe · ${review.review_required_operations?.length || 0} medium risk requiring your review · ${review.blocked_operations?.length || 0} blocked.`;
    $("design-contract-review").append(status);
    for (const item of review.review_required_operations || []) {
      const evidence = document.createElement("div"); evidence.className = "design-review-item";
      evidence.textContent = `${item.path}: ${item.impact || item.reason}`;
      $("design-contract-review").append(evidence);
    }
  }
  const diff = $("design-source-diff-content"); diff.replaceChildren();
  for (const operation of state.designReview?.changes?.operations || []) {
    const details = document.createElement("details"); details.className = "design-source-file";
    const summary = document.createElement("summary"); summary.textContent = `${operation.type} · ${operation.path}`; details.append(summary);
    const before = document.createElement("pre"); before.textContent = `Before\n${operation.before_content ?? "(new file)"}`;
    const after = document.createElement("pre"); after.textContent = `After\n${operation.content ?? "(deleted)"}`;
    details.append(before, after); diff.append(details);
  }
  $("design-review-proposal").hidden = Boolean(state.designReview);
  $("design-apply-proposal").hidden = !state.designReview;
  $("design-review-proposal").disabled = state.designBusy || !state.capabilities.canApplyAIChanges;
  $("design-apply-proposal").disabled = state.designBusy || !state.capabilities.canApplyAIChanges;
  $("design-cancel-proposal").disabled = state.designBusy;
  wireDesignPreviewFrame();
}

function refreshDesignPreview() {
  const frame = $("design-preview-frame");
  if (state.preview.status !== "running" || !frame || !designPaneOpen()) return;
  showPreviewFrame(frame, designPreviewFrameUrl(), { force: true });
}

// Start / Restart: the app was (re)launched, so every frame that shows it loads it again.
function reloadPreviewFrames() {
  if (state.preview.status !== "running") return;
  showPreviewFrame($("preview-frame"), previewFrameUrl(), { force: true });
  if ($("chat-preview-frame")?.hasAttribute("src")) showPreviewFrame($("chat-preview-frame"), previewFrameUrl(), { force: true });
  if ($("design-preview-frame")?.hasAttribute("src")) showPreviewFrame($("design-preview-frame"), designPreviewFrameUrl(), { force: true });
}

async function submitDesignActions(actions, summary) {
  const current = designState();
  if (!current || !state.design?.design_state_hash) throw new Error("Initialize Design Studio before proposing changes.");
  state.designBusy = true; applyPermissions();
  try {
    const result = await api(projectQuery("/api/code/design/proposal"), { method: "POST", body: JSON.stringify({ app_id: projectId, base_state_hash: state.design.design_state_hash, actions, summary }) });
    state.designProposal = result; state.designReview = null; renderDesign(); setStatus("Design proposal created. Preview it, then review the exact CODE diff.");
  } finally { state.designBusy = false; applyPermissions(); }
}

async function selectDesignRecipe() {
  await submitDesignActions([{ type: "select_recipe", recipe_id: $("design-recipe").value }], `Use the ${$("design-recipe").selectedOptions[0]?.textContent || "selected"} recipe`);
}

async function proposeDesignProperty() {
  const component = selectedDesignComponent();
  if (!component || component.ownership_state !== "FELTUS_MANAGED") throw new Error("Choose a FELTUS Managed component before editing its visual properties.");
  const property = $("design-property").value;
  let value = $("design-value").value;
  if (property === "visible") value = value === "true";
  const change = { target: "component", component_id: component.id, property, value, responsive_target: state.designViewport };
  await submitDesignActions([{ type: "edit", changes: [change] }], `Update ${component.name} ${property} on ${state.designViewport}`);
}

async function changeDesignOwnership() {
  const component = selectedDesignComponent(); if (!component) return;
  const ownership_state = component.ownership_state === "FELTUS_MANAGED" ? "DEVELOPER_MANAGED" : "FELTUS_MANAGED";
  await submitDesignActions([{ type: "ownership", component_id: component.id, ownership_state }], `${ownership_state === "DEVELOPER_MANAGED" ? "Detach" : "Reconnect"} ${component.name}`);
}

async function proposeDesignGuardrails() {
  const current = designState(); if (!current) return;
  const parseList = value => value.split(",").map(item => item.trim()).filter(Boolean);
  const guardrails = structuredClone(current.brand_guardrails || {});
  guardrails.allowed_colors = parseList($("design-allowed-colors").value);
  guardrails.prohibited_colors = parseList($("design-prohibited-colors").value);
  guardrails.allowed_logos = parseList($("design-logo-assets").value);
  const lockPath = $("design-lock-path").value;
  const lockValue = $("design-lock-value").value.trim();
  guardrails.locked_values ||= {};
  if (lockValue) guardrails.locked_values[lockPath] = lockValue;
  else delete guardrails.locked_values[lockPath];
  await submitDesignActions([{ type: "guardrails", value: guardrails }], "Update Brand Guardrails");
}

async function proposeDesignAI() {
  const prompt = $("design-ai-prompt").value.trim(); if (!prompt) throw new Error("Describe a design change first.");
  state.designBusy = true; applyPermissions();
  try {
    const result = await api(projectQuery("/api/code/design/ai-proposal"), { method: "POST", body: JSON.stringify({ app_id: projectId, prompt, base_state_hash: state.design.design_state_hash, selected_page_id: state.designPageId || null, selected_component_id: state.designComponentId || null, responsive_target: state.designViewport }) });
    if (result.blocked) { setStatus(result.message, true); return; }
    state.designProposal = result; state.designReview = null; renderDesign(); setStatus("AI proposed bounded visual changes. Review the preview before applying.");
  } finally { state.designBusy = false; applyPermissions(); }
}

async function reviewDesignProposal() {
  if (!state.designProposal?.proposal) return;
  state.designBusy = true; applyPermissions();
  try {
    state.designReview = await api(projectQuery("/api/code/design/review"), { method: "POST", body: JSON.stringify({ app_id: projectId, proposal_id: state.designProposal.proposal.id }) });
    renderDesign(); setStatus("Exact source diff and protected-contract review are ready. Read them before applying.");
  } finally { state.designBusy = false; applyPermissions(); }
}

async function applyDesignProposal() {
  if (!state.designReview || !state.designProposal?.proposal) return;
  if (!window.confirm("Apply this reviewed Design Studio change through FELTUS CODE, run isolated validation, stage only its files, and create a checkpoint?")) return;
  state.designBusy = true; applyPermissions();
  try {
    const result = await api(projectQuery("/api/code/design/apply"), { method: "POST", body: JSON.stringify({ app_id: projectId, proposal_id: state.designProposal.proposal.id, confirm_review: true }) });
    state.designProposal = null; state.designReview = null;
    if (state.preview.status === "running") await restartPreview();
    await loadDesign();
    await Promise.all([refreshGitStatus(), loadCheckpoints()]);
    setStatus(`Design changes validated and checkpointed at ${String(result.checkpoint).slice(0, 12)}.`);
  } finally { state.designBusy = false; applyPermissions(); }
}

async function reconcileDesign() {
  state.designBusy = true; applyPermissions();
  try {
    const result = await api(projectQuery("/api/code/design/reconcile"), { method: "POST", body: JSON.stringify({ app_id: projectId }) });
    state.design = { ...state.design, ...result, initialized: true, undo_available: state.design.undo_available };
    renderDesign(); setStatus("Component-scoped source reconciliation saved with evidence.");
  } finally { state.designBusy = false; applyPermissions(); }
}

async function undoDesign() {
  if (!window.confirm("Undo the last Design Studio change and create a new checkpoint?")) return;
  state.designBusy = true; applyPermissions();
  try {
    const result = await api(projectQuery("/api/code/design/undo"), { method: "POST", body: JSON.stringify({ app_id: projectId }) });
    state.designProposal = null; state.designReview = null;
    if (state.preview.status === "running") await restartPreview();
    await loadDesign(); await refreshGitStatus();
    setStatus(`Design change undone in checkpoint ${String(result.checkpoint).slice(0, 12)}.`);
  } finally { state.designBusy = false; applyPermissions(); }
}

async function initializeDesign() {
  state.designBusy = true; applyPermissions();
  try { await api(projectQuery("/api/code/design/initialize"), { method: "POST", body: JSON.stringify({ app_id: projectId }) }); await loadDesign(); setStatus("Design State initialized for this application."); }
  finally { state.designBusy = false; applyPermissions(); }
}

async function loadPreviewStatus({ prefetched = null } = {}) {
  const { previewGeneration, previewOperation } = state;
  const result = prefetched || await api(projectQuery("/api/code/preview/status"));
  if (previewGeneration !== state.previewGeneration || previewOperation !== state.previewOperation) return;
  state.preview = result.preview;
  renderPreview();
  syncPreviewHeartbeat();
}

function syncPreviewHeartbeat() {
  if (previewHeartbeatTimer) clearInterval(previewHeartbeatTimer);
  previewHeartbeatTimer = null;
  if (state.previewOperation || !["running", "starting", "stopping"].includes(state.preview.status)) return;
  const generation = state.previewGeneration;
  previewHeartbeatTimer = setInterval(async () => {
    if (previewHeartbeatBusy) return;
    previewHeartbeatBusy = true;
    try {
      const result = await api(projectQuery("/api/code/preview/heartbeat"));
      if (generation !== state.previewGeneration) return;
      state.preview = result.preview;
      renderPreview();
      if (previewIsGone()) syncPreviewHeartbeat();
    } catch {
      // The server's idle lease still cleans up if the browser loses its connection.
    } finally {
      previewHeartbeatBusy = false;
    }
  }, 5000);
}

async function startPreview({ restart = false } = {}) {
  if (previewStartDisabled()) return;
  const generation = ++state.previewGeneration;
  state.previewOperation = restart ? "restarting" : "starting";
  syncPreviewHeartbeat();
  renderPreview();
  setStatus(restart ? "Restarting project preview…" : "Starting the controlled project preview…");
  try {
    const route = restart ? "/api/code/preview/reload" : "/api/code/preview/start";
    const result = await api(projectQuery(route), { method: "POST", body: JSON.stringify({ app_id: projectId }) });
    if (generation !== state.previewGeneration) return;
    state.preview = result.preview;
    if (result.frame_url) state.previewFrameUrl = result.frame_url;
    reloadPreviewFrames();
    if (result.preview.status === "dependencies_not_installed") setStatus("Preview needs this project’s dependencies. Use Install dependencies to add them.");
    else if (result.preview.status === "running") setStatus(restart ? "Preview restarted with current project files." : "Preview is running.");
    else if (result.preview.status === "stopped") setStatus("Preview stopped.");
  } catch (error) {
    if (generation !== state.previewGeneration) return;
    // Show the failed state and its reason (which carries the project's last output).
    await loadPreviewStatus().catch(() => {});
    if (generation === state.previewGeneration) throw error;
  } finally {
    if (generation === state.previewGeneration) {
      state.previewOperation = null;
      renderPreview();
      syncPreviewHeartbeat();
    } else if (generation + 1 === state.previewGeneration && !state.previewOperation) {
      await loadPreviewStatus().catch(() => {});
    }
  }
}

async function restartPreview() {
  return startPreview({ restart: true });
}

// Explicit, user-approved install: npm runs with --ignore-scripts in an isolated container,
// so no package install script executes. Preview starts again once it succeeds.
async function installDependencies() {
  if (previewStartDisabled()) return;
  const declared = state.preview.dependencies?.declared;
  const wording = `Install ${declared ? `${declared} package(s) declared in` : "the packages declared in"} package.json?\n\n` +
    "FELTUS downloads them from the public npm registry and runs npm with --ignore-scripts in an isolated container, so no package install scripts run. The packages go into this project's own isolated dependency volume; the project's files are not changed.";
  if (!window.confirm(wording)) return;
  const controller = new AbortController();
  state.dependencyInstallRequest = controller;
  renderPreview();
  setStatus("Installing dependencies in an isolated container…");
  try {
    const { result } = await api(projectQuery("/api/code/dependencies/install"), { method: "POST", signal: controller.signal, body: JSON.stringify({ app_id: projectId, confirm: true }) });
    controller.signal.throwIfAborted();
    if (result.code !== 0) {
      const detail = String(result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ");
      throw Object.assign(new Error(`Dependency installation failed (${result.command} exited ${result.code}).${detail ? ` ${detail}` : ""}`), { code: "DEPENDENCY_INSTALL_FAILED" });
    }
  } catch (error) {
    if (!controller.signal.aborted || error?.name !== "AbortError") throw error;
    setStatus("Dependency installation cancelled.");
    return;
  } finally {
    state.dependencyInstallRequest = null;
    renderPreview();
  }
  setStatus("Dependencies installed. Starting Preview…");
  await startPreview();
}

async function stopPreview() {
  if ($("stop-preview").disabled) return;
  const cancellingStartup = Boolean(state.previewOperation) || state.preview.status === "starting";
  state.previewGeneration += 1;
  state.previewOperation = "stopping";
  syncPreviewHeartbeat();
  renderPreview();
  setStatus("Stopping project preview…");
  try {
    const result = await api(projectQuery("/api/code/preview/stop"), { method: "POST", body: JSON.stringify({ app_id: projectId }) });
    state.preview = result.preview;
    if (cancellingStartup) await loadPreviewStatus().catch(() => {});
    if (state.preview.status === "stopped") setStatus("Preview stopped.");
  } catch (error) {
    await loadPreviewStatus().catch(() => {});
    throw error;
  } finally {
    state.previewOperation = null;
    renderPreview();
    syncPreviewHeartbeat();
  }
}

function renderSchema() {
  const schema = state.context?.data || { models: [], relationships: [] };
  $("schema-content").replaceChildren();
  if (!schema.models?.length) {
    const empty = document.createElement("div");
    empty.className = "empty-card";
    empty.innerHTML = '<strong>No information categories yet</strong><p>Ask FELTUS to add customers, invoices, bookings, or another category.</p>';
    $("schema-content").append(empty);
  }
  for (const model of schema.models || []) {
    const card = document.createElement("article");
    card.className = "schema-card";
    const fields = model.fields || [];
    card.innerHTML = `<h3>${escapeHtml(model.logical_name || model.name)}</h3><p>${model.rls_enabled ? "Row privacy is on" : "Row privacy is off"}</p><div class="schema-fields">${fields.map(field => `<span>${escapeHtml(field.column_name)} · ${escapeHtml(field.data_type)}</span>`).join("")}</div>`;
    $("schema-content").append(card);
  }
  renderSchemaProposal();
}

function normalizeModelProposal(model) {
  const name = String(model.name || model.logical_name || "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(name)) throw new Error(`The proposed category name is invalid: ${name || "unnamed"}`);
  const fields = Array.isArray(model.fields) ? model.fields : Array.isArray(model.columns) ? model.columns : [];
  const columns = fields.map(field => ({
    name: String(field.name || field.column_name || "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_"),
    type: String(field.type || field.data_type || "text").toLowerCase(),
    nullable: field.nullable !== false && field.required !== true
  })).filter(field => /^[a-z][a-z0-9_]{0,39}$/.test(field.name));
  if (!columns.length) throw new Error(`${name} needs at least one valid field.`);
  return { name, columns };
}

async function applySchemaProposal() {
  if (state.schemaBusy || !state.capabilities.canManageSchema) return;
  const proposedModels = (state.plan?.data_models || []).filter(item => item && typeof item === "object").map(normalizeModelProposal);
  const proposedRelationships = (state.plan?.relationships || []).filter(item => item && typeof item === "object");
  if (!proposedModels.length && !proposedRelationships.length) throw new Error("The current plan has no structured data changes to apply.");
  if (!window.confirm(`Apply ${proposedModels.length} new information categor${proposedModels.length === 1 ? "y" : "ies"} and ${proposedRelationships.length} relationship proposal(s)? Existing data will not be removed.`)) return;
  state.schemaBusy = true;
  applyPermissions();
  try {
    const existing = new Set((state.context?.data?.models || []).map(model => model.logical_name));
    for (const model of proposedModels) {
      if (existing.has(model.name)) continue;
      await api("/api/models", {
        method: "POST",
        body: JSON.stringify({ app_id: projectId, table_name: model.name, columns: model.columns, enable_rls: true })
      });
    }
    await refreshContext();
    const models = state.context?.data?.models || [];
    for (const relationship of proposedRelationships) {
      const sourceName = String(relationship.source || relationship.source_model || "").toLowerCase();
      const targetName = String(relationship.target || relationship.target_model || "").toLowerCase();
      const source = models.find(model => model.logical_name === sourceName);
      const target = models.find(model => model.logical_name === targetName);
      if (!source || !target) throw new Error(`Relationship models are unavailable: ${sourceName} → ${targetName}`);
      await api("/api/relationships", {
        method: "POST",
        body: JSON.stringify({
          app_id: projectId,
          source_model_id: source.id,
          source_column: relationship.source_column,
          target_model_id: target.id,
          target_column: relationship.target_column || "id",
          on_delete: relationship.on_delete || "RESTRICT"
        })
      });
    }
    await refreshContext();
    setStatus("Approved data changes applied through the FELTUS data APIs.");
  } finally {
    state.schemaBusy = false;
    applyPermissions();
  }
}

function renderCheckpoints(checkpoints = state.checkpoints || []) {
  state.checkpoints = checkpoints;
  const exportSelect = $("export-checkpoint");
  const exportValue = exportSelect.value;
  exportSelect.replaceChildren(new Option("Latest approved checkpoint", ""));
  for (const checkpoint of state.approvedCheckpoints) {
    const option = new Option(`${checkpoint.label || "Checkpoint"} · ${checkpoint.git_commit}`, checkpoint.git_commit);
    exportSelect.append(option);
  }
  if ([...exportSelect.options].some(option => option.value === exportValue)) exportSelect.value = exportValue;
  $("export-application").disabled = !state.capabilities.canViewCode || !state.approvedCheckpoints.length;
  $("checkpoint-list").replaceChildren();
  if (!checkpoints.length) {
    const empty = document.createElement("p");
    empty.textContent = "No checkpoints yet.";
    $("checkpoint-list").append(empty);
    return;
  }
  for (const checkpoint of checkpoints) {
    const item = document.createElement("article");
    item.className = "checkpoint-item";
    const details = document.createElement("div");
    details.innerHTML = `<strong>${escapeHtml(checkpoint.label || "Checkpoint")}</strong><small>${escapeHtml(checkpoint.git_commit)} · ${new Date(checkpoint.created_at).toLocaleString()} · by ${escapeHtml(String(checkpoint.actor_id || "unknown").slice(0, 8))}</small>`;
    const actions = document.createElement("div");
    const compare = document.createElement("button");
    compare.type = "button";
    compare.textContent = "Compare";
    compare.onclick = () => compareCheckpoint(checkpoint.git_commit).catch(showError);
    const restore = document.createElement("button");
    restore.type = "button";
    restore.textContent = "Restore";
    restore.disabled = !state.capabilities.canEditCode;
    restore.onclick = () => restoreCheckpoint(checkpoint.git_commit).catch(showError);
    actions.append(compare, restore);
    item.append(details, actions);
    $("checkpoint-list").append(item);
  }
}

function renderStudioActivity(actions = state.context?.recent_activity || []) {
  const container = $("studio-activity");
  if (!container) return;
  container.replaceChildren();
  if (!actions.length) {
    const empty = document.createElement("p");
    empty.textContent = "No project activity yet.";
    container.append(empty);
    return;
  }
  for (const action of actions.slice(0, 12)) {
    const item = document.createElement("article");
    item.className = "checkpoint-item";
    const details = document.createElement("div");
    const summary = document.createElement("strong");
    summary.textContent = action.summary || String(action.action_type || "Project update").replaceAll(".", " ");
    const meta = document.createElement("small");
    const actor = String(action.actor_id || "unknown user");
    const date = action.created_at ? new Date(action.created_at).toLocaleString() : "Time unavailable";
    meta.textContent = `by ${actor === "unknown user" ? actor : actor.slice(0, 8)} · ${date}${action.result_status === "failed" ? " · failed" : ""}`;
    details.append(summary, meta);
    item.append(details);
    container.append(item);
  }
}

function localGitCheckpoints(logText, savedCheckpoints = []) {
  const saved = Array.isArray(savedCheckpoints) ? savedCheckpoints : [];
  return String(logText || "").split(/\r?\n/).filter(Boolean).map(line => {
    const [commit, date, ...subjectParts] = line.split("\t");
    if (!/^[0-9a-f]{7,64}$/i.test(commit || "") || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return null;
    const existing = saved.find(item => {
      const savedCommit = String(item.git_commit || "").toLowerCase();
      const localCommit = commit.toLowerCase();
      return savedCommit && (savedCommit === localCommit || savedCommit.startsWith(localCommit) || localCommit.startsWith(savedCommit));
    });
    return {
      ...(existing || {}),
      id: existing?.id || `local-git-${commit}`,
      git_commit: commit,
      label: existing?.label || subjectParts.join("\t") || "Git commit",
      created_at: existing?.created_at || `${date}T00:00:00.000Z`,
      actor_id: existing?.actor_id || "local Git"
    };
  }).filter(Boolean);
}

async function loadCheckpoints(savedCheckpoints = null) {
  const [history, saved] = await Promise.all([
    api(projectQuery("/api/code/git/log?limit=100")),
    savedCheckpoints === null
      ? api(projectQuery("/api/code/checkpoints")).then(result => result.checkpoints || [])
      : Promise.resolve(savedCheckpoints)
  ]);
  state.approvedCheckpoints = saved;
  renderCheckpoints(localGitCheckpoints(history.stdout, saved));
}

async function compareCheckpoint(commit) {
  const result = await api(projectQuery(`/api/code/checkpoint/compare?commit=${encodeURIComponent(commit)}`));
  showTaskOutput({ task: `Compare ${commit}`, code: result.code, stdout: result.stdout || "No differences.", stderr: result.stderr }, "Ready");
  switchPane("terminal");
}

async function restoreCheckpoint(commit) {
  const drafts = dirtyFileDrafts();
  if (!confirmDiscardDrafts("Restore tracked project files to this checkpoint? Git history will remain intact and the restore will appear as working changes.", drafts)) return;
  const result = await api(projectQuery("/api/code/checkpoint/restore"), { method: "POST", body: JSON.stringify({ app_id: projectId, commit, confirm: true }) });
  discardFileBuffers(state.files.keys(), drafts);
  renderTabs();
  renderEditor();
  await Promise.all([loadTree(), refreshGitStatus()]);
  if (state.preview.status === "running") await restartPreview();
  setStatus(`Restored ${result.paths?.length || 0} file(s) from checkpoint ${commit}.`);
}

function decodeGitStatusPath(path) {
  if (!path.startsWith('"')) return path;
  const escapes = { a: "\u0007", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, escaped => {
    if (escaped.length === 2) return escapes[escaped[1]] ?? escaped[1];
    const bytes = [...escaped.matchAll(/\\([0-7]{3})/g)].map(match => Number.parseInt(match[1], 8));
    return new TextDecoder().decode(Uint8Array.from(bytes));
  });
}

function gitStatusEntries(stdout) {
  return (stdout || "").split(/\r?\n/).filter(line => line.length > 3 && !line.startsWith("## ")).map(line => {
    const status = line.slice(0, 2);
    const value = line.slice(3);
    if (/[RC]/.test(status)) {
      const paths = /^("(?:[^"\\]|\\.)*"|.*?) -> (.+)$/.exec(value);
      if (!paths) throw new Error("FELTUS could not read the renamed or copied Git path.");
      const renameSource = status.includes("R") ? decodeGitStatusPath(paths[1]) : null;
      const destination = decodeGitStatusPath(paths[2]);
      // An already-staged rename's source is gone from the index, so Git cannot add it again.
      const candidates = renameSource && status[0] !== "R" ? [renameSource, destination] : [destination];
      return { status, paths: candidates, renameSource };
    }
    return { status, paths: [decodeGitStatusPath(value)] };
  });
}

function stagedCheckpointPaths(stdout, selectedPaths) {
  return gitStatusEntries(stdout).filter(entry => ![" ", "?", "!"].includes(entry.status[0])).flatMap(entry => {
    // Git may collapse a selected deletion and addition into one staged rename.
    if (entry.status[0] === "R" && selectedPaths.includes(entry.renameSource)) return [...entry.paths, entry.renameSource];
    return entry.paths;
  });
}

function sameCheckpointPaths(expected, actual) {
  if (!Array.isArray(actual)) return false;
  const paths = new Set(actual);
  return paths.size === expected.length && expected.every(path => paths.has(path));
}

function updateCheckpointControls() {
  const inputs = $$("input[type=checkbox]", $("checkpoint-paths"));
  const selected = inputs.filter(input => input.checked).map(input => input.value);
  const disabled = state.checkpointBusy || !state.capabilities.canEditCode;
  $("create-checkpoint").disabled = disabled;
  $("confirm-checkpoint").disabled = disabled || !selected.length || selected.length > 100;
  $("cancel-checkpoint").disabled = state.checkpointBusy;
  for (const input of inputs) input.disabled = disabled;
  $("checkpoint-selection-status").textContent = !selected.length ? "Select at least one file." :
    selected.length > 100 ? "Select at most 100 files." : `${selected.length} file(s) selected.`;
  return selected;
}

async function openCheckpointReview() {
  if (!state.capabilities.canEditCode || state.checkpointBusy) return;
  const form = $("checkpoint-review");
  form.hidden = true;
  state.checkpointBusy = true;
  updateCheckpointControls();
  try {
    const status = await api(projectQuery("/api/code/git/status"));
    const pending = gitStatusEntries(status.stdout).flatMap(entry => entry.paths);
    const files = new Set();
    // The short status may group new files under a directory. Review individual paths.
    for (let index = 0; index < pending.length; index += 1) {
      const path = pending[index];
      if (path.endsWith("/")) {
        const { items } = await api(projectQuery(`/api/code/tree?path=${encodeURIComponent(path.slice(0, -1))}`));
        for (const item of items || []) pending.push(item.type === "directory" ? `${item.path}/` : item.path);
      } else {
        files.add(path);
      }
    }
    if (!files.size) throw new Error("There are no project changes to checkpoint.");
    const list = $("checkpoint-paths");
    list.replaceChildren();
    for (const path of [...files].sort()) {
      const label = document.createElement("label");
      label.className = "action-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.value = path;
      checkbox.onchange = updateCheckpointControls;
      label.append(checkbox, path);
      list.append(label);
    }
    if (!state.lastAppliedProductionizationRunId) form.hidden = false;
  } finally {
    state.checkpointBusy = false;
    updateCheckpointControls();
  }
  if (!form.hidden) $("checkpoint-paths").querySelector("input")?.focus();
}

async function createCheckpoint({ paths: selectedPaths = null, messageOverride = null } = {}) {
  if (!state.capabilities.canEditCode || state.checkpointBusy) return false;
  const productionizationRunId = state.lastAppliedProductionizationRunId;
  if (productionizationRunId && selectedPaths) throw new Error("Reopen Create checkpoint to checkpoint the exact validated productionization paths.");
  const paths = [...new Set(productionizationRunId ? state.lastAppliedPaths : selectedPaths || [])].sort();
  if (!paths.length || paths.length > 100) throw new Error("Select between 1 and 100 files for the checkpoint.");
  const message = messageOverride || window.prompt("Checkpoint name:", state.changeSet?.summary || "Build Studio checkpoint");
  if (!message || !window.confirm(`Stage these files and create this checkpoint?\n\n${paths.join("\n")}`)) return false;
  const latestRun = state.productionization?.latest_run || null;
  const productionizationFields = productionizationRunId ? {
    productionization_run_id: productionizationRunId,
    source_checkpoint_before: latestRun?.source_commit || null,
    source_snapshot_sha256: latestRun?.after_source_snapshot_sha256 || null,
    change_set_sha256: latestRun?.change_set_sha256 || null
  } : {};
  state.checkpointBusy = true;
  updateCheckpointControls();
  try {
    if (!productionizationRunId) {
      const { stdout } = await api(projectQuery("/api/code/git/status"));
      const excluded = stagedCheckpointPaths(stdout, paths).filter(path => !paths.includes(path));
      if (excluded.length) throw new Error(`Other files are already staged. Review these paths before creating a checkpoint: ${excluded.join(", ")}`);
    }
    const staged = await api(projectQuery("/api/code/git/stage"), { method: "POST", body: JSON.stringify({ app_id: projectId, paths, ...productionizationFields }) });
    if (!sameCheckpointPaths(paths, staged.paths)) throw new Error("Git staged different paths than those selected. Review the Git state before trying again.");
    if (!productionizationRunId) {
      const { stdout } = await api(projectQuery("/api/code/git/status"));
      if (!sameCheckpointPaths(paths, stagedCheckpointPaths(stdout, paths))) throw new Error("The Git staged files do not match your selection. Review the Git state before trying again.");
    }
    const result = await api(projectQuery("/api/code/git/checkpoint"), { method: "POST", body: JSON.stringify({
      app_id: projectId,
      message,
      confirm: true,
      ...productionizationFields
    }) });
    $("checkpoint-review").hidden = true;
    state.lastAppliedPaths = [];
    state.lastAppliedProductionizationRunId = null;
    await Promise.all([refreshGitStatus(), loadCheckpoints(), loadVersion(), refreshStudioActivity(), loadProductionization(), loadReleaseReadiness()]);
    setStatus(`Checkpoint ${result.commit} created.`);
    return true;
  } finally {
    state.checkpointBusy = false;
    updateCheckpointControls();
  }
}

function availableTestingArtifact() {
  const staging = state.environments.find(environment => environment.kind === "staging");
  const artifact = staging?.available_artifact || null;
  const blueprintId = state.version?.latest_blueprint?.id;
  return artifact && blueprintId && artifact.blueprint_id === blueprintId ? artifact : null;
}

function renderVersion() {
  const container = $("version-state");
  container.replaceChildren();
  const current = state.version;
  if (!current) {
    container.innerHTML = "<p>Version state is unavailable.</p>";
    applyPermissions();
    return;
  }
  const blueprint = current.latest_blueprint;
  const build = current.builds?.[0];
  const artifact = availableTestingArtifact();
  container.innerHTML = `<p><strong>${blueprint ? `Version ${escapeHtml(blueprint.version)}` : "No prepared version"}</strong><br>${blueprint ? `State ${escapeHtml(String(blueprint.state_hash || "").slice(0, 12))}` : "Prepare a version after a clean checkpoint."}</p><p>Build: ${escapeHtml(build?.status || "not started")}<br>Testing artifact: ${artifact ? "verified" : "not ready"}</p>`;
  const changedDeltas = (current.delta || []).filter(item => item.status === "changed");
  const controls = $("reconciliation-controls");
  controls.hidden = changedDeltas.length === 0;
  $("reconciliation-summary").textContent = changedDeltas.length
    ? `${changedDeltas.length} observed change${changedDeltas.length === 1 ? "" : "s"} need review.`
    : "No observed deployment differences are waiting for review.";
  const canAccept = state.isAppOwner && changedDeltas.some(item => item.key === "desired_state.unpersisted") && Boolean(current.state?.observed_state?.id);
  $("accept-observed-change").hidden = !canAccept;
  const targetSelect = $("restore-target");
  const selectedBlueprint = targetSelect.value;
  targetSelect.replaceChildren();
  for (const item of current.blueprints || []) {
    targetSelect.append(new Option(`Version ${item.version} · ${String(item.state_hash || "").slice(0, 12)}`, item.id));
  }
  if ([...targetSelect.options].some(option => option.value === selectedBlueprint)) targetSelect.value = selectedBlueprint;
  else if (blueprint?.id && [...targetSelect.options].some(option => option.value === blueprint.id)) targetSelect.value = blueprint.id;
  const environmentSelect = $("restore-environment");
  const selectedEnvironment = environmentSelect.value;
  environmentSelect.replaceChildren();
  for (const item of state.environments) {
    if (item.deployment?.id) environmentSelect.append(new Option(item.kind, item.kind));
  }
  if ([...environmentSelect.options].some(option => option.value === selectedEnvironment)) environmentSelect.value = selectedEnvironment;
  const hasRestoreTarget = (current.blueprints || []).length > 1 && state.environments.some(item => item.deployment?.id);
  controls.hidden = changedDeltas.length === 0 && !hasRestoreTarget;
  const restoreAllowed = environmentSelect.value === "production" ? state.capabilities.canPublishProduction : state.capabilities.canDeployTesting;
  $("restore-desired-state").disabled = !hasRestoreTarget || !environmentSelect.value || !restoreAllowed;
  applyPermissions();
}

function renderProductionization(value) {
  state.productionization = value;
  const detail = $("productionization-detail-content");
  const latest = value?.latest_run || state.productionization?.run || null;
  const matchesSource = !latest?.source_snapshot_sha256 || latest.source_snapshot_sha256 === value?.source_snapshot_sha256 || latest.after_source_snapshot_sha256 === value?.source_snapshot_sha256;
  const status = latest && matchesSource ? latest.status : "NOT_RUN";
  const labels = {
    READY_FOR_RELEASE: "Ready to publish",
    BLOCKED: "Finalization needs attention",
    CHECKPOINT_REQUIRED: "Create a source checkpoint",
    VALIDATED_FOR_REVIEW: "Review required",
    READY_FOR_REVIEW: "Productionization plan ready for review",
    NOT_RUN: "Run required checks before release"
  };
  $("productionization-state").textContent = labels[status] || "Finalization in progress";
  detail.replaceChildren();
  const standards = value?.engineering_standard?.standards || [];
  const latestPlan = value?.latest_plan || null;
  const behavioralBaseline = latestPlan?.baseline || latest?.behavioral_baseline || null;
  if (behavioralBaseline) {
    const baselineSummary = document.createElement("p");
    baselineSummary.textContent = behavioralBaseline.evidence_status === "NO_CONFIGURED_CHECKS"
      ? "Behavioral baseline: no repository test or build check was configured; only deterministic transformation checks can establish safety."
      : `Behavioral baseline: ${behavioralBaseline.checks?.filter(check => check.required).length || 0} existing check(s) recorded.`;
    detail.append(baselineSummary);
  }
  if (latestPlan) {
    const planSummary = document.createElement("p");
    planSummary.textContent = `${latestPlan.automatic_safe?.length || 0} safe changes · ${latestPlan.review_required?.length || 0} standards need review · ${latestPlan.protected_skipped?.length || 0} protected files excluded`;
    detail.append(planSummary);
    for (const reason of latestPlan.unresolved || []) {
      const item = document.createElement("p");
      item.textContent = `Blocked: ${reason}`;
      detail.append(item);
    }
    for (const recommendation of latestPlan.review_required || []) {
      const item = document.createElement("p");
      item.textContent = `${recommendation.ecosystem} ${recommendation.name}: ${recommendation.status} · review ${recommendation.recommendation.join(", ") || "repository tooling"}`;
      detail.append(item);
    }
  }
  const standardSummary = value?.engineering_standard?.summary;
  if (standardSummary) {
    const attention = standardSummary.partial + standardSummary.missing + standardSummary.unknown;
    $("productionization-state").textContent += " · Engineering readiness: " +
      standardSummary.satisfied + " ready, " + attention + " need attention";
  }
  const stack = document.createElement("p");
  const languages = value?.classification?.languages?.map(item => item.name) || [];
  const frameworks = value?.classification?.frameworks || [];
  stack.textContent = `Detected stack: ${[...languages, ...frameworks].join(", ") || "not detected"}`;
  detail.append(stack);
  const classification = value?.classification || {};
  const packageManagers = classification.package_manager_status === "CONFLICT"
    ? "conflict detected"
    : (classification.package_managers || []).map(item => item.name).join(", ") || "not detected";
  const technicalSummary = [
    ["Runtime", (classification.runtimes || []).map(item => item.name + (item.version ? " " + item.version : "")).join(", ") || "not detected"],
    ["Package manager", packageManagers],
    ["Formatter", (classification.formatters || []).map(item => item.name).join(", ") || "not configured"],
    ["Linter", (classification.linters || []).map(item => item.name).join(", ") || "not configured"],
    ["Type checker", (classification.type_checkers || []).map(item => item.name).join(", ") || "not configured"],
    ["Test runner", (classification.test_runners || []).map(item => item.name).join(", ") || "not detected"],
    ["Database", (classification.databases || []).join(", ") || "not detected"],
    ["Migration tooling", (classification.migration_tools || []).map(item => item.name).join(", ") || "not detected"],
    ["Provider evidence", (classification.provider_evidence || []).map(item => item.name).join(", ") || "not detected"]
  ];
  for (const [label, result] of technicalSummary) {
    const item = document.createElement("p");
    item.textContent = label + ": " + result;
    detail.append(item);
  }
  if (standards.length) {
    const heading = document.createElement("p");
    heading.textContent = "Engineering standards";
    detail.append(heading);
    const list = document.createElement("ul");
    for (const standard of standards) {
      const item = document.createElement("li");
      const tools = standard.configured_tools?.length
        ? standard.configured_tools.join(", ")
        : "recommended: " + (standard.recommended_tools || []).join(", ");
      item.textContent = standard.name + ": " + standard.status + " · " + tools;
      list.append(item);
    }
    detail.append(list);
  }
  if (classification.classification_message) {
    const message = document.createElement("p");
    message.textContent = classification.classification_message;
    detail.append(message);
  }
  const checks = latest?.checks || value?.required_checks || [];
  for (const check of checks) {
    const item = document.createElement("p");
    item.textContent = `${check.status || (check.available ? "REQUIRED" : "UNAVAILABLE")} · ${check.tool}${check.output_summary ? ` — ${check.output_summary.slice(0, 500)}` : check.reason ? ` — ${check.reason}` : ""}`;
    detail.append(item);
  }
  for (const reason of latest?.release_readiness?.blocking_reasons || []) {
    const item = document.createElement("p");
    item.textContent = `Action required: ${reason}`;
    detail.append(item);
  }
  if (value?.classification?.source_commit || latest?.source_commit) {
    const source = document.createElement("p");
    source.textContent = `Source checkpoint: ${value.classification?.source_commit || latest.source_commit}`;
    detail.append(source);
  }
  if (latest?.run_id) state.productionizationRunId = latest.run_id;
  applyPermissions();
}

async function loadProductionization({ prefetched = null } = {}) {
  const value = prefetched || await api(projectQuery("/api/code/productionization"));
  renderProductionization(value.result || value);
}

function releaseReadinessHeadline(readiness) {
  const headline = readiness?.progressive_disclosure?.executive?.headline || readiness?.summary?.executive_state;
  if (headline) return headline;
  if (readiness?.state === "READY") return "Ready to Release";
  if (readiness?.state === "REVIEW_REQUIRED") return "Review required before release";
  if (readiness?.state === "STALE") return "Release readiness is stale — reevaluate before building";
  if (readiness?.state === "VALIDATING") return "Release readiness is validating";
  return "Release readiness needs attention";
}

function renderReleaseReadiness(value) {
  const readiness = value?.readiness || value || null;
  state.releaseReadiness = readiness;
  const executive = $("release-readiness-executive");
  const categories = $("release-readiness-categories");
  const detail = $("release-readiness-detail-content");
  executive.replaceChildren();
  categories.replaceChildren();
  detail.replaceChildren();
  if (!readiness) {
    executive.textContent = "Evaluate this source to see whether it is ready to release.";
    categories.textContent = "Category summary appears after evaluation.";
    detail.textContent = "Technical evidence stays here until you need it.";
    applyPermissions();
    return;
  }
  const headline = document.createElement("p");
  const summary = readiness.summary || {};
  headline.textContent = releaseReadinessHeadline(readiness);
  executive.append(headline);
  const count = document.createElement("p");
  const blocking = Number(summary.blocking_count || 0);
  const review = Number(summary.review_required_count || 0);
  count.textContent = readiness.state === "READY"
    ? "All applicable release checks passed. Build remains an explicit lifecycle action."
    : readiness.state === "STALE"
      ? "This result is no longer authoritative for the current source."
      : `${blocking} blocking · ${review} review required`;
  executive.append(count);
  if (readiness.source_identity?.checkpoint) {
    const source = document.createElement("small");
    source.textContent = `Source checkpoint: ${String(readiness.source_identity.checkpoint).slice(0, 16)}`;
    executive.append(source);
  }
  const categoryRows = readiness.progressive_disclosure?.categories || [];
  if (!categoryRows.length) {
    const message = document.createElement("p");
    message.textContent = readiness.reason || "Category summary will be available after evaluation.";
    categories.append(message);
  }
  for (const category of categoryRows) {
    const row = document.createElement("p");
    const counts = [
      category.blocking_count ? `${category.blocking_count} blocking` : null,
      category.review_required_count ? `${category.review_required_count} review` : null,
      category.warning_count ? `${category.warning_count} warning` : null,
      category.not_applicable_count === category.check_count && category.check_count ? "not applicable" : null
    ].filter(Boolean).join(" · ");
    row.textContent = `${category.category}: ${category.state}${counts ? ` — ${counts}` : ""}`;
    categories.append(row);
  }
  const checks = readiness.progressive_disclosure?.detailed_evidence || readiness.checks || [];
  for (const check of checks) {
    const item = document.createElement("section");
    const title = document.createElement("p");
    title.textContent = `${check.name} · ${check.result} · ${check.gate}`;
    item.append(title);
    const evidence = document.createElement("p");
    evidence.textContent = `Evidence: ${check.evidence?.summary || "No additional evidence recorded."}`;
    item.append(evidence);
    const expectation = document.createElement("p");
    expectation.textContent = `Expected: ${check.expected_state || "not specified"} · Observed: ${check.observed_state || "not specified"}`;
    item.append(expectation);
    if (check.remediation) {
      const remediation = document.createElement("p");
      remediation.textContent = `Next step: ${check.remediation}`;
      item.append(remediation);
    }
    const provenance = document.createElement("small");
    provenance.textContent = `Source: ${String(check.source_identity?.checkpoint || "unknown").slice(0, 16)} · ${check.evaluated_at || readiness.evaluated_at || "time unavailable"}`;
    item.append(provenance);
    detail.append(item);
  }
  for (const reason of readiness.stale_reasons || []) {
    const item = document.createElement("p");
    item.textContent = `Stale binding: ${reason.field}`;
    detail.append(item);
  }
  const eligibility = document.createElement("p");
  eligibility.textContent = readiness.build_eligibility?.eligible
    ? "This evaluation permits the existing explicit build action; no build has started."
    : readiness.build_eligibility?.reason || "Build eligibility is not established.";
  detail.append(eligibility);
  applyPermissions();
}

async function loadReleaseReadiness({ prefetched = null } = {}) {
  const value = prefetched || await api(projectQuery("/api/code/release-readiness"));
  renderReleaseReadiness(value);
}

async function evaluateReleaseReadiness() {
  if (state.releaseReadinessBusy || !state.capabilities.canRunAgent) return;
  state.releaseReadinessBusy = true;
  applyPermissions();
  $("release-readiness-executive").textContent = "Evaluating this exact source…";
  try {
    const value = await api(projectQuery("/api/code/release-readiness/evaluations"), {
      method: "POST",
      body: JSON.stringify({ app_id: projectId })
    });
    renderReleaseReadiness(value);
    await refreshStudioActivity();
    const readiness = value.readiness || value;
    setStatus(readiness.state === "READY"
      ? "Release readiness is established. Build remains an explicit next action."
      : releaseReadinessHeadline(readiness), readiness.state !== "READY");
  } finally {
    state.releaseReadinessBusy = false;
    applyPermissions();
  }
}

async function runReleaseChecks(changeSet = null) {
  if (state.productionizationBusy || !state.capabilities.canRunAgent) return;
  state.productionizationBusy = true;
  applyPermissions();
  $("productionization-state").textContent = "Finalizing application…";
  try {
    const result = await api(projectQuery("/api/code/productionization/validate"), {
      method: "POST",
      body: JSON.stringify({ app_id: projectId, ...(changeSet ? {
        change_set: changeSet,
        source_checkpoint_id: changeSet.productionization?.source_checkpoint,
        source_snapshot_sha256: changeSet.productionization?.source_snapshot_sha256,
        classifier_version: changeSet.productionization?.classifier_version
      } : {}) })
    });
    const data = result.result;
    state.productionizationRunId = data.run.run_id;
    renderProductionization({
      ...(state.productionization || {}),
      source_snapshot_sha256: data.run.source_snapshot_sha256,
      classification: data.classification,
      engineering_standard: data.engineering_standard,
      latest_run: data.run
    });
    return data;
  } finally {
    state.productionizationBusy = false;
    applyPermissions();
  }
}

async function proposeNormalization() {
  if (!state.capabilities.canRunAgent) throw new Error("You do not have permission to prepare repository productionization.");
  if (state.productionizationPlanning || state.productionizationBusy) return;
  state.productionizationPlanning = true;
  applyPermissions();
  $("productionization-state").textContent = "Checking the source checkpoint and preparing the plan…";
  setStatus("Establishing the behavioral baseline and preparing deterministic improvements…");
  try {
    const response = await api(projectQuery("/api/code/productionization/plan"), {
      method: "POST",
      body: JSON.stringify({ app_id: projectId })
    });
    const plan = response.result;
    state.productionizationRunId = plan.run_id;
    renderProductionization({ ...(state.productionization || {}), latest_run: plan.run, latest_plan: plan });
    if (!plan.change_set) {
      setStatus(plan.status === "BLOCKED" ? "Productionization is blocked by the repository classification or source state." : "No safe automatic source changes were found. Review the engineering-standard recommendations.", plan.status === "BLOCKED");
      await refreshStudioActivity();
      return;
    }
    const reviewed = await api(projectQuery("/api/code/change-set/review"), {
      method: "POST",
      body: JSON.stringify({ app_id: projectId, change_set: plan.change_set })
    });
    const changeSet = {
      ...reviewed.result,
      productionization: { ...plan.change_set.productionization, plan_id: plan.id }
    };
    renderChangeSet(changeSet);
    state.productionizationPlanning = false;
    applyPermissions();
    const validation = await runReleaseChecks(changeSet);
    changeSet.productionization.release_readiness = validation.release_readiness;
    changeSet.productionization.run = validation.run;
    changeSet.productionization.contract_review = reviewed.result.contract_review;
    renderChangeSet(changeSet);
    const checksPassed = validation.release_readiness.checks.every(check => !check.blocking);
    appendMessage("assistant", "FELTUS", `${changeSet.summary}\n${checksPassed ? "Isolated validation passed. Review the diff, then apply and checkpoint the plan." : "Validation needs attention. The proposal remains reviewable and the source is unchanged."}`);
    setStatus(checksPassed ? "Isolated validation passed. Review the changes before applying." : "The proposal remains available for review; validation must pass before application.", !checksPassed);
    await refreshStudioActivity();
  } finally {
    state.productionizationPlanning = false;
    applyPermissions();
  }
}

async function loadVersion() {
  const [stateResult, environmentsResult, buildsResult, blueprintsResult] = await Promise.all([
    api(`/api/apps/${encodeURIComponent(projectId)}/state`),
    api(`/api/apps/${encodeURIComponent(projectId)}/environments`),
    api(`/api/apps/${encodeURIComponent(projectId)}/builds`),
    api(`/api/apps/${encodeURIComponent(projectId)}/blueprints`)
  ]);
  state.version = { ...stateResult, builds: buildsResult.builds || [], blueprints: blueprintsResult.blueprints || [] };
  state.environments = environmentsResult.environments || [];
  renderVersion();
}

async function acceptObservedChange() {
  const current = state.version;
  const delta = current?.delta?.find(item => item.key === "desired_state.unpersisted" && item.status === "changed");
  const observationId = current?.state?.observed_state?.id;
  if (!state.isAppOwner || !delta || !observationId) throw new Error("An application owner and a current unpersisted desired-state change are required.");
  const sourceCommit = current.state.observed_state.commit_sha;
  const previousVersion = current.latest_blueprint?.version || 0;
  const nextVersion = previousVersion + 1;
  const previousHash = delta.observed?.state_hash || "none";
  const nextHash = current.state_hash || "unavailable";
  if (!window.confirm(`After required checks pass, create immutable Blueprint version ${nextVersion} from source commit ${sourceCommit || "(unknown)"}? Desired-state hash changes from ${previousHash} to ${nextHash}.`)) return;
  const result = await api(`/api/apps/${encodeURIComponent(projectId)}/state/reconciliation/accept`, {
    method: "POST",
    body: JSON.stringify({ app_id: projectId, observation_id: observationId, delta_key: delta.key, confirm: true })
  });
  await Promise.all([loadVersion(), refreshStudioActivity()]);
  setStatus(`Observed change accepted as Blueprint version ${result.blueprint?.version}.`);
}

async function restoreDesiredState() {
  const target = $("restore-target").selectedOptions[0];
  const environment = $("restore-environment").value;
  const reason = $("restore-reason").value.trim();
  if (!target?.value || !environment || !reason) throw new Error("Choose a desired version and environment, then enter a reason.");
  const permitted = environment === "production" ? state.capabilities.canPublishProduction : state.capabilities.canDeployTesting;
  if (!permitted) throw new Error("You do not have permission to restore this environment.");
  if (!window.confirm(`Queue restoration of ${environment} to ${target.textContent}? The existing deployment worker will perform the rollback.`)) return;
  const result = await api(`/api/apps/${encodeURIComponent(projectId)}/state/reconciliation/restore`, {
    method: "POST",
    body: JSON.stringify({
      app_id: projectId,
      target_blueprint_id: target.value,
      environment,
      reason,
      confirm: true
    })
  });
  await Promise.all([loadVersion(), refreshStudioActivity()]);
  setStatus(`Restoration to Blueprint version ${result.target_blueprint?.version} was queued.`);
}

async function prepareVersion() {
  if (state.versionBusy || !state.capabilities.canPrepareVersion) return;
  if (state.gitStatus.split(/\r?\n/).slice(1).some(Boolean)) throw new Error("Create a checkpoint or clear working changes before preparing a version.");
  if (!window.confirm("Prepare a FELTUS version from the current authoritative app state?")) return;
  state.versionBusy = true;
  applyPermissions();
  try {
    const result = await api(`/api/apps/${encodeURIComponent(projectId)}/blueprints`, {
      method: "POST",
      body: JSON.stringify({ confirm: true })
    });
    state.version = { ...(state.version || {}), latest_blueprint: result.blueprint, state_hash: result.state_hash, persisted: true };
    renderVersion();
    setStatus(`Version ${result.blueprint.version} prepared.`);
    appendMessage("assistant", "DevOps Agent", `Version ${result.blueprint.version} is prepared from state ${String(result.blueprint.state_hash).slice(0, 12)}.`);
  } finally {
    state.versionBusy = false;
    applyPermissions();
  }
}

async function sendToTesting() {
  const artifact = availableTestingArtifact();
  if (!artifact || state.deploymentBusy || !state.capabilities.canDeployTesting) return;
  if (!window.confirm("Send this verified version to Staging for testing? This uses the existing FELTUS deployment records and worker.")) return;
  state.deploymentBusy = true;
  state.idempotencyKey ||= crypto.randomUUID();
  applyPermissions();
  try {
    const result = await api(`/api/apps/${encodeURIComponent(projectId)}/deployments`, {
      method: "POST",
      body: JSON.stringify({ environment: "staging", artifact_id: artifact.id, idempotency_key: state.idempotencyKey })
    });
    setStatus(`Testing deployment ${String(result.deployment.id).slice(0, 8)} queued.`);
    appendMessage("assistant", "DevOps Agent", "The verified version was sent to Staging through the FELTUS deployment flow.");
    state.idempotencyKey = null;
    await loadVersion();
  } finally {
    state.deploymentBusy = false;
    applyPermissions();
  }
}

async function refreshContext() {
  const result = await api(projectQuery("/api/code/context"));
  state.context = result.context;
  await loadCheckpoints(result.checkpoints || []);
  renderStudioActivity();
  renderSchema();
  updateContextChips();
}

async function refreshStudioActivity() {
  try {
    const result = await api(projectQuery("/api/code/activity?limit=12"));
    if (state.context) state.context.recent_activity = result.actions || [];
    renderStudioActivity(result.actions || []);
  } catch {
    const container = $("studio-activity");
    if (container) container.textContent = "Recent activity is unavailable.";
  }
}

async function refreshStudio() {
  setStatus("Refreshing project state…");
  await Promise.all([loadTree(), refreshGitStatus(), refreshContext(), loadPreviewStatus(), loadVersion(), loadProductionization(), loadReleaseReadiness()]);
  setStatus("Build Studio is up to date.");
}

async function initializeWorkspace() {
  if (!state.capabilities.canEditCode) throw new Error("Ask an app editor to prepare this workspace.");
  const button = $("initialize-workspace");
  const errorNode = $("workspace-initialize-error");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Preparing your app…";
  errorNode.textContent = "";
  try {
    const result = await api(projectQuery("/api/code/workspace"), { method: "POST", body: JSON.stringify({ app_id: projectId, action: "initialize" }) });
    if (result.workspace?.initialized !== true) throw new Error("FELTUS could not confirm the new workspace. Try again.");
    await loadWorkspace();
  } catch (error) {
    renderFriendlyError(errorNode, error);
    setStatus("FELTUS couldn’t prepare this app. Please try again.", true);
  } finally {
    if (button.isConnected) {
      button.disabled = !state.capabilities.canEditCode;
      button.textContent = "Get started";
    }
  }
}

// One /api/code/bootstrap request replaces the startup burst of individual /api/code calls.
// A section the bootstrap could not load (or an older server without the route) falls back to
// that section's own route, so startup behaves exactly as before.
async function loadCodeBootstrap() {
  try {
    const bootstrap = await api(projectQuery("/api/code/bootstrap"));
    return bootstrap?.sections && typeof bootstrap.sections === "object" ? bootstrap.sections : {};
  } catch {
    return {};
  }
}

async function loadWorkspace() {
  const sections = await loadCodeBootstrap();
  const prefetched = name => sections[name]?.ok === true ? sections[name].data : null;
  const section = (name, route) => prefetched(name) || api(projectQuery(route));
  const workspace = await section("workspace", "/api/code/workspace");
  $("workspace-boot-error").hidden = true;
  if (!workspace.initialized) {
    const access = await section("capabilities", "/api/code/capabilities");
    state.capabilities = access.capabilities || {};
    state.role = access.role || "viewer";
    state.isAppOwner = access.is_app_owner === true;
    document.body.classList.add("workspace-not-initialized");
    $("workspace-setup").hidden = false;
    $("workspace-app").hidden = true;
    $("toggle-panel").hidden = true;
    $("primary-nav").hidden = true;
    $("initialize-workspace").disabled = !state.capabilities.canEditCode;
    setStatus(state.capabilities.canEditCode ? "Your application is ready to set up." : "Ask an app editor to prepare this workspace.");
    loadLocalFolderControls().catch(() => {});
    return;
  }
  document.body.classList.remove("workspace-not-initialized");
  $("workspace-setup").hidden = true;
  $("primary-nav").hidden = false;
  $("workspace-app").hidden = false;
  $("toggle-panel").hidden = false;
  const [sessionResult, access, taskCatalog, contextResult, appResult] = await Promise.all([
    section("session", "/api/code/session"),
    section("capabilities", "/api/code/capabilities"),
    section("tasks", "/api/code/tasks"),
    section("context", "/api/code/context"),
    api(`/api/apps/${encodeURIComponent(projectId)}`),
    loadModels(),
    loadTree({ prefetched: prefetched("tree") }),
    refreshGitStatus({ prefetched: prefetched("git_status") }),
    loadPreviewStatus({ prefetched: prefetched("preview") }),
    loadVersion(),
    loadProductionization({ prefetched: prefetched("productionization") }),
    loadReleaseReadiness({ prefetched: prefetched("release_readiness") })
  ]);
  state.capabilities = access.capabilities || {};
  state.role = access.role || "viewer";
  state.isAppOwner = access.is_app_owner === true;
  state.context = contextResult.context;
  state.appName = appResult.app?.app_name || sessionResult.session?.title || "Your application";
  state.appDescription = appResult.app?.description || "";
  $("session-title").textContent = state.appName;
  $("activity-owner").textContent = `${access.current_actor?.label || "Signed-in user"} · ${state.role}`;
  renderTasks(taskCatalog);
  await loadCheckpoints(contextResult.checkpoints || []);
  renderStudioActivity();
  renderConversationFromActivity();
  loadCodeThreads().catch(() => {}).finally(() => reconcileExecutions().catch(() => {}));
  loadLocalFolderControls().catch(() => {});
  renderApplicationResult();
  renderSchema();
  applyPermissions();
  const requestedPane = new URLSearchParams(location.search).get("pane");
  switchPane(["preview", "design", "data", "launch"].includes(requestedPane) ? requestedPane : "chat");
  setStatus("Your app workspace is ready.");
}

function showError(error) {
  if (error?.name === "AbortError") return;
  setStatus("FELTUS couldn’t complete that request. Please try again.", true);
  setAssistantError(error);
  if (state.activePane === "terminal") showTaskOutput({ task: "Stopped", code: null, stderr: error.message }, "Failed");
}

async function retryLoadWorkspace() {
  const button = $("retry-load-workspace");
  if (button.disabled) return;
  button.disabled = true;
  try {
    await loadWorkspace();
  } catch (error) {
    $("workspace-setup").hidden = true;
    $("workspace-app").hidden = true;
    $("toggle-panel").hidden = true;
    renderFriendlyError($("workspace-boot-error-details"), error);
    $("workspace-boot-error").hidden = false;
    setStatus("FELTUS couldn’t load the workspace. Please try again.", true);
  } finally {
    button.disabled = false;
  }
}

async function createProjectFile(kind) {
  const label = kind === "folder" ? "folder" : "file";
  const name = window.prompt(`New ${label} path, relative to this project:`);
  if (!name) return;
  if (kind === "folder") {
    await api(projectQuery("/api/code/directory"), { method: "POST", body: JSON.stringify({ app_id: projectId, path: name }) });
  } else {
    await api(projectQuery("/api/code/file/create"), { method: "POST", body: JSON.stringify({ app_id: projectId, path: name, content: "" }) });
  }
  await Promise.all([loadTree(), refreshGitStatus()]);
  if (kind === "file") await openFile(name);
}

function clearProjectSearch() {
  state.searchGeneration += 1;
  $("search").value = "";
  $("search-results").replaceChildren();
  $("clear-search").disabled = true;
  setStatus("Project search cleared.");
}

async function searchProject() {
  const query = $("search").value.trim();
  if (!query) return clearProjectSearch();
  const generation = ++state.searchGeneration;
  const results = $("search-results");
  results.textContent = "Searching project…";
  $("clear-search").disabled = false;
  let result;
  try {
    result = await api(projectQuery(`/api/code/search?q=${encodeURIComponent(query)}`));
  } catch (error) {
    if (generation !== state.searchGeneration) return;
    results.replaceChildren();
    throw error;
  }
  if (generation !== state.searchGeneration) return;
  results.replaceChildren();
  for (const item of result.results || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "search-result";
    button.textContent = `${item.path}:${item.line}  ${item.preview}`;
    button.onclick = () => openFile(item.path).then(() => goToLine(item.line)).catch(showError);
    results.append(button);
  }
  setStatus(`${result.results?.length || 0} search result(s).`);
}

function goToLine(value) {
  const line = Number(value || window.prompt("Go to line:"));
  if (!Number.isInteger(line) || line < 1) return;
  const positions = $("code").value.split("\n");
  const offset = positions.slice(0, line - 1).reduce((total, part) => total + part.length + 1, 0);
  $("code").focus();
  $("code").setSelectionRange(offset, offset);
  $("code").scrollTop = Math.max(0, (line - 3) * 19.2);
  renderLineNumbers();
}

function findInFile() {
  const query = window.prompt("Find in this file:", selectedText());
  if (!query) return;
  const start = $("code").value.indexOf(query, $("code").selectionEnd);
  const index = start >= 0 ? start : $("code").value.indexOf(query);
  if (index < 0) return setStatus(`“${query}” was not found.`, true);
  $("code").focus();
  $("code").setSelectionRange(index, index + query.length);
  updateSelectionState();
}

function replaceInFile() {
  const file = state.files.get(state.activePath);
  if (!file?.editable || !state.capabilities.canEditCode) throw new Error("Open an editable project file before replacing text.");
  const currentSelection = selectedText();
  const query = window.prompt("Find text to replace:", currentSelection);
  if (!query) return;
  const value = $("code").value;
  const selectionMatches = value.slice($("code").selectionStart, $("code").selectionEnd) === query;
  const startAt = selectionMatches ? $("code").selectionStart : Math.max(0, $("code").selectionEnd);
  const foundAt = value.indexOf(query, startAt);
  const index = foundAt >= 0 ? foundAt : value.indexOf(query);
  if (index < 0) return setStatus(`“${query}” was not found.`, true);
  const replacement = window.prompt("Replace it with:", query);
  if (replacement === null) return;
  $("code").focus();
  $("code").setRangeText(replacement, index, index + query.length, "select");
  updateDirtyState();
  updateSelectionState();
  setStatus("Text replaced. Save the file to keep this change.");
}

function updateSelectionState() {
  const text = selectedText();
  $("selection-state").textContent = text ? `${text.split("\n").length} selected line(s) will be included.` : "Select code to ask FELTUS about it.";
  updateContextChips();
}

function bindEvents() {
  $("toggle-sidebar").onclick = () => setSidebarOpen($("code-sidebar").hidden);
  $("toggle-panel").onclick = () => {
    if ($("panel-tabs").hidden) switchPane(state.activePane, { showPanel: true });
    else closeSidePanel();
  };
  $("close-panel").onclick = closeSidePanel;
  compactSidebar.addEventListener("change", () => setSidebarOpen(!embedded && !compactSidebar.matches));
  compactPanel.addEventListener("change", () => {
    if (state.activePane === "chat" && !$("workspace-app").hidden) switchPane("chat");
  });
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.key !== "Escape") return;
    if ((compactSidebar.matches || embedded) && !$("code-sidebar").hidden) {
      setSidebarOpen(false);
      $("toggle-sidebar").focus();
    } else if (compactPanel.matches && !$("workspace-app").hidden && !$("panel-tabs").hidden) {
      closeSidePanel();
    }
  });
  $$('[data-workspace-tab]').forEach(button => button.addEventListener("click", () => {
    switchPane(button.dataset.workspaceTab);
    if ((compactSidebar.matches || embedded) && button.closest("#code-sidebar")) {
      setSidebarOpen(false);
      $("toggle-sidebar").focus();
    }
  }));
  $$('[data-ai-mode]').forEach(button => button.addEventListener("click", () => setAssistantMode(button.dataset.aiMode)));
  $$('[data-selection-action]').forEach(button => button.addEventListener("click", () => {
    if (!state.activePath) return;
    setAssistantMode(button.dataset.selectionAction);
    $("prompt").value ||= `${state.aiMode} the selected code in ${state.activePath}.`;
    switchPane("chat");
    $("prompt").focus();
  }));
  $$('[data-task]').forEach(button => button.addEventListener("click", () => runTask(button.dataset.task).catch(showError)));

  $("code").addEventListener("input", updateDirtyState);
  $("code").addEventListener("scroll", renderLineNumbers);
  $("code").addEventListener("select", updateSelectionState);
  $("save").onclick = () => saveFile().catch(showError);
  $("compare-saved-file").onclick = () => compareSavedFile().catch(showError);
  $("reload-saved-file").onclick = () => reloadSavedFile().catch(showError);
  $("initialize-workspace").onclick = () => initializeWorkspace().catch(showError);
  $("retry-load-workspace").onclick = retryLoadWorkspace;
  $("refresh-tree").onclick = () => loadTree().catch(showError);
  $("tree-up").onclick = () => { state.expanded.clear(); loadTree().catch(showError); };
  $("new-file").onclick = () => createProjectFile("file").catch(showError);
  $("new-folder").onclick = () => createProjectFile("folder").catch(showError);
  $("go-to-file").onclick = () => { const name = window.prompt("Open project file:"); if (name) openFile(name).catch(showError); };
  $("project-search").onsubmit = event => {
    event.preventDefault();
    searchProject().catch(showError);
  };
  $("clear-search").onclick = () => { clearProjectSearch(); $("search").focus(); };
  $("search").addEventListener("input", () => {
    if (!$("search").value) { clearProjectSearch(); return; }
    state.searchGeneration += 1;
    $("search-results").replaceChildren();
    $("clear-search").disabled = false;
  });
  $("search").addEventListener("search", () => { if (!$("search").value.trim()) clearProjectSearch(); });
  $("view-project-map").onclick = () => viewProjectMap().catch(showError);
  $("copy-output").onclick = copyTerminalOutput;
  $("rename-file").onclick = async () => {
    if (!state.activePath) return;
    const previous = state.activePath;
    const next = window.prompt("Move or rename this project file:", previous);
    if (!next || next === previous) return;
    try {
      await api(projectQuery("/api/code/rename"), { method: "POST", body: JSON.stringify({ app_id: projectId, from: previous, to: next }) });
      state.files.delete(previous); state.activePath = null; renderTabs(); renderEditor(); await Promise.all([loadTree(), refreshGitStatus()]);
    } catch (error) { showError(error); }
  };
  $("delete-file").onclick = async () => {
    if (!state.activePath || !window.confirm(`Delete ${state.activePath}? This direct file action cannot be undone through the AI change-set control.`)) return;
    try {
      await api(projectQuery(`/api/code/file?path=${encodeURIComponent(state.activePath)}&confirm=true`), { method: "DELETE" });
      state.files.delete(state.activePath); state.activePath = null; renderTabs(); renderEditor(); await Promise.all([loadTree(), refreshGitStatus()]);
    } catch (error) { showError(error); }
  };
  $("find-code").onclick = findInFile;
  $("replace-code").onclick = () => replaceInFile();
  $("goto-line").onclick = () => goToLine();
  $("send-ai").onclick = () => handleAI().catch(showError);
  $("approval-mode").onchange = event => setApprovalMode(event.target.value);
  $("new-code-thread").onclick = () => createCodeThread().catch(showError);
  $("code-thread-select").onchange = event => selectCodeThread(event.target.value).catch(showError);
  $$("[data-chat-prompt]").forEach(button => button.addEventListener("click", () => {
    $("prompt").value = button.dataset.chatPrompt;
    handleAI().catch(showError);
  }));
  $("request-app-change").onclick = prepareAppChange;
  $("prompt").addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      handleAI().catch(showError);
    }
  });
  $("context-reference-type").addEventListener("change", updateContextReferencePath);
  $("context-reference-path").addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      addContextReference();
    }
  });
  $("add-context-reference").onclick = addContextReference;
  updateContextReferencePath();
  $("chat-start-preview").onclick = () => startPreview().catch(showError);
  $("run-agent").onclick = () => runStudioAgent().catch(showError);
  $("cancel-ai").onclick = () => cancelActiveExecution().catch(() => state.aiRequest?.abort());
  $("start-build").onclick = () => {
    if (!state.plan || !state.planPrompt || !state.capabilities.canRunAgent || state.aiRequest) return;
    runStudioAgent(state.planPrompt, { approvedPlan: state.plan }).catch(showError);
  };
  $("dismiss-plan").onclick = () => renderPlan(null);
  $("apply-all").onclick = () => applyChanges(false).catch(showError);
  $("apply-selected").onclick = () => applyChanges(true).catch(showError);
  $("review-remaining-changes").onclick = () => reviewRemainingChanges().catch(showError);
  $("reject-changes").onclick = () => rejectChanges().catch(showError);
  $("undo-changes").onclick = () => undoChanges().catch(showError);
  $("run-task").onclick = () => runTask($("agent-task").value).catch(showError);
  $("cancel-task").onclick = () => state.taskRequest?.abort();
  $("quick-run").onclick = () => runTask(state.tasks.includes("npm-check") ? "npm-check" : state.tasks[0]).catch(showError);
  $("working-diff").onclick = () => compareDiff(false).catch(showError);
  $("staged-diff").onclick = () => compareDiff(true).catch(showError);
  $("git-log").onclick = () => { switchPane("changes"); loadCheckpoints().catch(showError); };
  $("create-checkpoint").onclick = () => (state.lastAppliedProductionizationRunId ? createCheckpoint() : openCheckpointReview()).catch(showError);
  $("cancel-checkpoint").onclick = () => {
    $("checkpoint-review").hidden = true;
    $("create-checkpoint").focus();
  };
  $("checkpoint-review").onsubmit = event => {
    event.preventDefault();
    const paths = updateCheckpointControls();
    if ($("confirm-checkpoint").disabled) return;
    createCheckpoint({ paths }).catch(error => {
      $("checkpoint-selection-status").textContent = error.message;
      showError(error);
    });
  };
  $("start-preview").onclick = () => startPreview().catch(showError);
  $("install-dependencies").onclick = () => installDependencies().catch(showError);
  $("cancel-dependency-install").onclick = () => state.dependencyInstallRequest?.abort();
  $("reload-preview").onclick = () => restartPreview().catch(showError);
  $("refresh-preview").onclick = () => { if (state.preview.status === "running") showPreviewFrame($("preview-frame"), previewFrameUrl(), { force: true }); };
  $("open-preview").onclick = () => window.open(projectQuery("/api/code/preview/frame"), "_blank", "noopener,noreferrer");
  $("stop-preview").onclick = () => stopPreview().catch(showError);
  $("design-refresh").onclick = () => loadDesign().catch(showError);
  $("design-initialize").onclick = () => initializeDesign().catch(showError);
  $("design-select-recipe").onclick = () => selectDesignRecipe().catch(showError);
  $("design-apply-property").onclick = () => proposeDesignProperty().catch(showError);
  $("design-toggle-ownership").onclick = () => changeDesignOwnership().catch(showError);
  $("design-save-guardrails").onclick = () => proposeDesignGuardrails().catch(showError);
  $("design-ai-propose").onclick = () => proposeDesignAI().catch(showError);
  $("design-review-proposal").onclick = () => reviewDesignProposal().catch(showError);
  $("design-apply-proposal").onclick = () => applyDesignProposal().catch(showError);
  $("design-cancel-proposal").onclick = () => { state.designProposal = null; state.designReview = null; renderDesignProposal(); setStatus("Design proposal discarded; application source is unchanged."); };
  $("design-reconcile").onclick = () => reconcileDesign().catch(showError);
  $("design-undo").onclick = () => undoDesign().catch(showError);
  $("design-component").onchange = () => { state.designComponentId = $("design-component").value; state.designPageId = selectedDesignComponent()?.page_id || state.designPageId; $("design-page").value = state.designPageId; renderDesignSelection(); };
  $("design-page").onchange = () => { state.designPageId = $("design-page").value; state.designComponentId = designState()?.components?.find(item => item.page_id === state.designPageId && item.ownership_state === "FELTUS_MANAGED")?.id || ""; renderDesign(); };
  $("design-property").onchange = renderDesignSelection;
  $$('[data-design-viewport]').forEach(button => button.addEventListener("click", () => {
    state.designViewport = button.dataset.designViewport;
    $$('[data-design-viewport]').forEach(item => item.classList.toggle("active", item === button));
    renderDesignSelection(); renderDesignPreview();
  }));
  $$('[data-design-variation]').forEach(button => button.addEventListener("click", () => submitDesignActions([{ type: "variation", variation: button.dataset.designVariation }], `Preview the ${button.dataset.designVariation} variation`).catch(showError)));
  $("design-start-preview").onclick = async () => { try { await startPreview(); renderDesignPreview(); } catch (error) { showError(error); } };
  $("design-refresh-preview").onclick = refreshDesignPreview;
  $("design-preview-frame").addEventListener("load", wireDesignPreviewFrame);
  $("fix-preview-errors").onclick = () => {
    const errors = state.preview.errors.map(error => `${error.type}: ${error.message}${error.source ? ` (${error.source})` : ""}`).join("\n");
    const prompt = `Fix the current Preview errors below. Keep the repair focused, validate the proposed change, and preserve the rest of the project.\n\n${errors}`;
    state.aiMode = "Fix";
    runStudioAgent(prompt).catch(showError);
  };
  $("refresh-data").onclick = () => refreshContext().catch(showError);
  $("review-schema-plan").onclick = () => {
    if (!state.plan) return;
    switchPane("chat");
    $("plan-card").focus();
  };
  $("apply-schema").onclick = () => applySchemaProposal().catch(showError);
  $("refresh-version").onclick = () => loadVersion().catch(showError);
  $("run-release-checks").onclick = () => runReleaseChecks().catch(showError);
  $("evaluate-release-readiness").onclick = () => evaluateReleaseReadiness().catch(showError);
  $("propose-normalization").onclick = () => proposeNormalization().catch(showError);
  $("export-application").onclick = () => exportApplication().catch(showError);
  $("prepare-version").onclick = () => prepareVersion().catch(showError);
  $("send-testing").onclick = () => sendToTesting().catch(showError);
  $("accept-observed-change").onclick = () => acceptObservedChange().catch(showError);
  $("restore-desired-state").onclick = () => restoreDesiredState().catch(showError);
  $("restore-environment").onchange = () => {
    const allowed = $("restore-environment").value === "production" ? state.capabilities.canPublishProduction : state.capabilities.canDeployTesting;
    $("restore-desired-state").disabled = !allowed || !state.version?.blueprints?.length;
  };
  $("refresh-studio").onclick = () => refreshStudio().catch(showError);
  const folderAction = task => () => task().catch(error => { if (error?.name !== "AbortError") setLocalFolderError(errorMessage(error)); });
  $("local-folder-up").onclick = folderAction(() => browseLocalFolder(localFolder.parent || null));
  $("local-folder-link").onclick = folderAction(linkLocalFolder);
  $("local-folder-unlink").onclick = folderAction(unlinkLocalFolder);
  $("local-bridge-connect").onclick = folderAction(connectBrowserFolder);
  $("local-bridge-upload").onclick = folderAction(() => withBridgeBusy(() => uploadLocalChanges()).then(() => loadTree()));
  $("local-bridge-write").onclick = folderAction(() => withBridgeBusy(() => writeChangesToLocalFolder()));
  $("local-bridge-disconnect").onclick = folderAction(disconnectBrowserFolder);
  $("setup-local-folder").onclick = folderAction(async () => {
    if (localFolder.enabled) { $("local-folder-control").open = true; return; }
    await initializeWorkspace();
    if (!document.body.classList.contains("workspace-not-initialized")) await connectBrowserFolder();
  });
  window.addEventListener("message", event => {
    if (event.origin === location.origin && event.data?.type === "feltus-preview-ready") setStatus("Preview loaded successfully.");
  });
  window.addEventListener("pagehide", () => {
    if (!state.previewOperation && !["running", "starting"].includes(state.preview.status)) return;
    if (previewHeartbeatTimer) clearInterval(previewHeartbeatTimer);
    previewHeartbeatTimer = null;
    fetch(projectQuery("/api/code/preview/stop"), {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: projectId })
    }).catch(() => {});
  });
  document.addEventListener("keydown", event => {
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === "s") { event.preventDefault(); saveFile().catch(showError); }
    if (event.key.toLowerCase() === "p") { event.preventDefault(); $("go-to-file").click(); }
    if (event.key.toLowerCase() === "g") { event.preventDefault(); goToLine(); }
    if (event.key.toLowerCase() === "f" && state.activePane === "code") { event.preventDefault(); findInFile(); }
    if (event.key.toLowerCase() === "h" && state.activePane === "code" && state.capabilities.canEditCode) { event.preventDefault(); replaceInFile(); }
  });
}

async function compareDiff(staged) {
  const result = await api(projectQuery(`/api/code/git/diff?staged=${staged}`));
  showTaskOutput({ task: staged ? "Staged diff" : "Working diff", code: 0, stdout: result.stdout || "No changes.", stderr: result.stderr }, "Ready");
  switchPane("terminal");
}

async function exportApplication() {
  const commit = $("export-checkpoint").value;
  const query = commit ? `?commit=${encodeURIComponent(commit)}` : "";
  setStatus("Preparing a portable application export…");
  const response = await fetch(projectQuery(`/api/code/export${query}`), {
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/x-tar" }
  });
  if (!response.ok) {
    let payload = {};
    try { payload = await response.json(); } catch {}
    throw new Error(payload.error || `Export failed (${response.status}).`);
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] || "feltus-application.tar";
  link.click();
  URL.revokeObjectURL(objectUrl);
  setStatus("Portable application export ready.");
}

async function boot() {
  setSidebarOpen(!embedded && !compactSidebar.matches);
  bindEvents();
  if (!projectId) {
    setStatus("No authorized FELTUS app was selected.", true);
    $("initialize-workspace").disabled = true;
    return;
  }
  await retryLoadWorkspace();
}

boot();
