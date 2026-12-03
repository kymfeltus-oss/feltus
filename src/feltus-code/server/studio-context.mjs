import { buildRepoMap } from "./repo-map.mjs";
import { createFileTools } from "./file-tools.mjs";
import { createGitTools } from "./git-tools.mjs";
import { redactSecrets } from "./security.mjs";

const CONTEXT_LIMITS = Object.freeze({
  selectedFiles: 12,
  relatedFiles: 8,
  selectedBytes: 160000,
  repoMapBytes: 40000,
  errors: 30,
  taskOutputBytes: 30000,
  folderDirectories: 48,
  folderDepth: 8,
  threadTurns: 12,
  threadBytes: 24000,
  threadToolEvents: 24
});

function boundedText(value, max) {
  return redactSecrets(String(value ?? "")).slice(0, max);
}

// Prior turns of a FELTUS CODE thread, redacted and bounded so follow-up prompts keep
// awareness of earlier requests, tool calls, diffs, and validation without exceeding caps.
// Oldest turns are dropped first when the serialized history exceeds the byte budget.
export function normalizeThreadHistory(history = []) {
  const turns = (Array.isArray(history) ? history : []).slice(-CONTEXT_LIMITS.threadTurns).map(turn => {
    const details = turn?.details && typeof turn.details === "object" ? turn.details : {};
    return {
      prompt: boundedText(turn?.prompt, 2000),
      summary: boundedText(turn?.summary, 1500),
      result_status: boundedText(turn?.result_status || "complete", 32),
      created_at: turn?.created_at || null,
      approval_mode: details.approval_mode ? boundedText(details.approval_mode, 20) : null,
      paths: (Array.isArray(details.paths) ? details.paths : []).slice(0, 24).map(item => boundedText(item, 300)),
      validation_code: Number.isInteger(details.validation_code) ? details.validation_code : null,
      pending_paths: (Array.isArray(details.pending_paths) ? details.pending_paths : []).slice(0, 24).map(item => boundedText(item, 300)),
      tool_events: (Array.isArray(details.tool_events) ? details.tool_events : []).slice(-CONTEXT_LIMITS.threadToolEvents).map(event => ({
        type: boundedText(event?.type, 20),
        tool: event?.tool ? boundedText(event.tool, 40) : null,
        path: event?.path ? boundedText(event.path, 300) : null,
        task: event?.task ? boundedText(event.task, 80) : null,
        code: Number.isInteger(event?.code) ? event.code : null,
        summary: boundedText(event?.summary, 300)
      }))
    };
  });
  while (turns.length > 1 && Buffer.byteLength(JSON.stringify(turns)) > CONTEXT_LIMITS.threadBytes) turns.shift();
  if (turns.length && Buffer.byteLength(JSON.stringify(turns)) > CONTEXT_LIMITS.threadBytes) turns[0].tool_events = turns[0].tool_events.slice(-4);
  return turns;
}

function uniqueStrings(values, max) {
  return [...new Set((Array.isArray(values) ? values : [])
    .filter(value => typeof value === "string" && value.trim())
    .map(value => value.trim()))].slice(0, max);
}

function searchTerms(prompt) {
  return [...new Set(String(prompt || "").toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) || [])]
    .filter(term => !new Set(["build", "create", "change", "please", "this", "that", "with", "from", "have", "make", "into", "your", "app"]).has(term))
    .slice(0, 6);
}

async function selectedContext(files, paths) {
  const context = [];
  let used = 0;
  for (const relativePath of uniqueStrings(paths, CONTEXT_LIMITS.selectedFiles)) {
    const file = await files.inspect(relativePath, { forAI: true });
    if (used + Buffer.byteLength(file.content) > CONTEXT_LIMITS.selectedBytes) break;
    used += Buffer.byteLength(file.content);
    context.push({ path: relativePath, content: file.content, sha256: file.sha256 });
  }
  return context;
}

async function resolveContextReferences(files, references) {
  const paths = [];
  const resolved = [];
  const seen = new Set();
  let codebaseRequested = false;
  let truncated = false;
  let visitedDirectories = 0;
  const addPath = value => {
    if (!seen.has(value) && paths.length < CONTEXT_LIMITS.selectedFiles) {
      seen.add(value);
      paths.push(value);
    } else if (!seen.has(value)) {
      truncated = true;
    }
  };

  for (const reference of Array.isArray(references) ? references.slice(0, 12) : []) {
    if (reference?.type === "codebase") {
      codebaseRequested = true;
      resolved.push({ type: "codebase" });
      continue;
    }
    if (!["file", "folder"].includes(reference?.type) || typeof reference.path !== "string" || !reference.path.trim()) {
      throw Object.assign(new Error("A context reference must name a project-relative file, folder, or codebase."), { code: "INVALID_CONTEXT_REFERENCE" });
    }
    const relativePath = reference.path.trim();
    if (reference.type === "file") {
      addPath(relativePath);
      resolved.push({ type: "file", path: relativePath });
      continue;
    }

    const queue = [{ path: relativePath, depth: 0 }];
    const included = [];
    while (queue.length && paths.length < CONTEXT_LIMITS.selectedFiles) {
      if (visitedDirectories >= CONTEXT_LIMITS.folderDirectories) {
        truncated = true;
        break;
      }
      const directory = queue.shift();
      visitedDirectories += 1;
      const entries = await files.list(directory.path);
      for (const entry of entries) {
        if (entry.type === "file") {
          addPath(entry.path);
          if (seen.has(entry.path)) included.push(entry.path);
          if (paths.length >= CONTEXT_LIMITS.selectedFiles) {
            truncated = queue.length > 0 || entries.indexOf(entry) < entries.length - 1;
            break;
          }
        } else if (directory.depth < CONTEXT_LIMITS.folderDepth) {
          queue.push({ path: entry.path, depth: directory.depth + 1 });
        } else {
          truncated = true;
        }
      }
    }
    if (queue.length) truncated = true;
    resolved.push({ type: "folder", path: relativePath, included_files: [...new Set(included)] });
  }
  return { paths, references: resolved, codebaseRequested, truncated };
}

async function relatedContext(files, prompt, selectedPaths) {
  const selected = new Set(selectedPaths);
  const matches = [];
  for (const term of searchTerms(prompt)) {
    for (const result of await files.search(term, { limit: 12 })) {
      if (!selected.has(result.path) && !matches.some(match => match.path === result.path)) matches.push(result);
      if (matches.length >= CONTEXT_LIMITS.relatedFiles) break;
    }
    if (matches.length >= CONTEXT_LIMITS.relatedFiles) break;
  }
  const related = [];
  for (const match of matches) {
    try {
      const file = await files.inspect(match.path, { forAI: true });
      related.push({ path: match.path, sha256: file.sha256, content: file.content, matched_line: match.line });
    } catch {}
  }
  return related;
}

function safeArray(value, max = 100) {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

export async function buildStudioContext({
  repoRoot,
  app,
  capabilities,
  prompt = "",
  selectedPaths = [],
  openPaths = [],
  selectedText = "",
  schema = {},
  preview = {},
  taskState = {},
  contextReferences = [],
  recentActions = [],
  currentVersion = null,
  threadHistory = []
}) {
  const files = createFileTools({ repoRoot });
  const git = createGitTools({ repoRoot });
  const references = await resolveContextReferences(files, contextReferences);
  const requestedPaths = uniqueStrings([...references.paths, ...selectedPaths, ...openPaths], CONTEXT_LIMITS.selectedFiles);
  const selectedFiles = await selectedContext(files, requestedPaths);
  const relatedFiles = await relatedContext(files, prompt, selectedFiles.map(file => file.path));
  const [repoMap, gitStatus, gitDiff] = await Promise.all([
    buildRepoMap(repoRoot).then(value => value.slice(0, CONTEXT_LIMITS.repoMapBytes)),
    git.status().then(result => result.stdout).catch(error => `Git status unavailable: ${error.message}`),
    git.diff().then(result => result.stdout.slice(0, 50000)).catch(error => `Git diff unavailable: ${error.message}`)
  ]);
  const errors = safeArray(preview.errors, CONTEXT_LIMITS.errors).map(error => ({
    type: String(error.type || "runtime"),
    message: redactSecrets(String(error.message || "")).slice(0, 2000),
    source: redactSecrets(String(error.source || "")).slice(0, 1000),
    at: error.at || null
  }));
  const dataSignInEnabled = app?.setup_data?.platform_services?.selected_service_ids?.includes("data_sign_in") === true;
  const backendFunctions = dataSignInEnabled && Array.isArray(app?.setup_data?.backend_functions)
    ? app.setup_data.backend_functions.map(item => String(item?.name || "")).filter(name => /^[a-z][a-z0-9_-]{0,39}$/.test(name)).slice(0, 50)
    : [];

  return {
    app: app ? {
      id: app.id,
      name: app.app_name,
      type: app.app_type || null,
      data_sign_in: dataSignInEnabled,
      realtime: dataSignInEnabled,
      functions: backendFunctions
    } : null,
    workspace: { project_id: app?.id || null, isolated: true },
    capabilities: capabilities || {},
    repo: {
      summary: repoMap,
      git_status: redactSecrets(gitStatus),
      diff: redactSecrets(gitDiff)
    },
    editor: {
      current_file: selectedFiles[0]?.path || null,
      open_files: selectedFiles.map(file => file.path),
      selected_text: redactSecrets(String(selectedText || "")).slice(0, 12000),
      selected_files: selectedFiles,
      related_files: relatedFiles,
      context_references: references.references,
      codebase_requested: references.codebaseRequested,
      context_truncated: references.truncated
    },
    data: {
      models: safeArray(schema.models, 100),
      relationships: safeArray(schema.relationships, 200)
    },
    runtime: {
      preview: {
        status: preview.status || "stopped",
        script: preview.script || null,
        errors
      },
      task: taskState?.task ? {
        task: taskState.task,
        code: taskState.code,
        stdout: redactSecrets(String(taskState.stdout || "")).slice(-CONTEXT_LIMITS.taskOutputBytes),
        stderr: redactSecrets(String(taskState.stderr || "")).slice(-CONTEXT_LIMITS.taskOutputBytes)
      } : null
    },
    current_version: currentVersion,
    conversation: normalizeThreadHistory(threadHistory),
    recent_activity: safeArray(recentActions, 20).map(action => ({
      action_type: action.action_type,
      summary: String(action.summary || "").slice(0, 1000),
      result_status: action.result_status,
      actor_id: action.actor_id,
      created_at: action.created_at
    }))
  };
}

export function serializeStudioContext(context, maxBytes = 180000) {
  const serialized = JSON.stringify(context);
  if (Buffer.byteLength(serialized) <= maxBytes) return serialized;
  const compact = {
    ...context,
    repo: { ...context.repo, diff: String(context.repo?.diff || "").slice(0, 10000) },
    conversation: Array.isArray(context.conversation) ? context.conversation.slice(-4) : [],
    editor: {
      ...context.editor,
      selected_files: context.editor?.selected_files?.map(file => ({ ...file, content: file.content.slice(0, 12000) })),
      related_files: context.editor?.related_files?.map(file => ({ ...file, content: file.content.slice(0, 6000) }))
    }
  };
  return JSON.stringify(compact).slice(0, maxBytes);
}

export const AGENT_CONTEXT_BYTES = 12000;
export const AGENT_THREAD_BYTES = 6000;

// Compact project context for the iterative agent. The agent can read and search files
// with its tools, so this keeps paths, a short project map, and small excerpts instead of
// whole files. It always returns valid JSON within maxBytes, so a small (4k–8k token)
// local model does not lose the tool rules to prompt truncation.
export function serializeAgentContext(context = {}, { maxBytes = AGENT_CONTEXT_BYTES } = {}) {
  const editor = context.editor || {};
  const runtime = context.runtime || {};
  const build = ({ mapBytes, excerptBytes, statusBytes, outputBytes }) => ({
    app: context.app ? { id: context.app.id, name: context.app.name, type: context.app.type, data_sign_in: context.app.data_sign_in === true, functions: (context.app.functions || []).slice(0, 20) } : null,
    project_map: String(context.repo?.summary || "").slice(0, mapBytes),
    git_status: String(context.repo?.git_status || "").slice(0, statusBytes),
    current_file: editor.current_file || null,
    open_files: (editor.open_files || []).slice(0, 12),
    selected_text: String(editor.selected_text || "").slice(0, excerptBytes),
    selected_files: (editor.selected_files || []).slice(0, 6).map(file => ({ path: file.path, excerpt: String(file.content || "").slice(0, excerptBytes) })),
    related_files: (editor.related_files || []).slice(0, 8).map(file => ({ path: file.path, line: file.matched_line ?? null })),
    preview_errors: (runtime.preview?.errors || []).slice(0, 5).map(error => ({ type: error.type, message: String(error.message || "").slice(0, 300) })),
    last_task: runtime.task ? { task: runtime.task.task, code: runtime.task.code, output: `${runtime.task.stdout || ""}\n${runtime.task.stderr || ""}`.trim().slice(-outputBytes) } : null
  });
  for (const budget of [
    { mapBytes: 4000, excerptBytes: 1200, statusBytes: 1500, outputBytes: 1500 },
    { mapBytes: 2000, excerptBytes: 600, statusBytes: 800, outputBytes: 800 },
    { mapBytes: 800, excerptBytes: 200, statusBytes: 300, outputBytes: 300 },
    { mapBytes: 0, excerptBytes: 0, statusBytes: 0, outputBytes: 0 }
  ]) {
    const serialized = JSON.stringify(build(budget));
    if (Buffer.byteLength(serialized) <= maxBytes) return serialized;
  }
  return JSON.stringify({ app: context.app ? { id: context.app.id, name: context.app.name } : null, open_files: (editor.open_files || []).slice(0, 4) });
}

// Most recent thread turns that fit the byte budget, as valid JSON (oldest first).
export function serializeAgentThread(conversation = [], { maxBytes = AGENT_THREAD_BYTES } = {}) {
  const turns = (Array.isArray(conversation) ? conversation : []).map(turn => ({
    prompt: String(turn?.prompt || "").slice(0, 600),
    summary: String(turn?.summary || "").slice(0, 600),
    paths: (turn?.paths || []).slice(0, 12),
    validation_code: turn?.validation_code ?? null,
    tools: (turn?.tool_events || []).slice(-8).map(event => [event.tool, event.path || event.task, event.code].filter(value => value !== null && value !== undefined).join(" ")).filter(Boolean)
  }));
  const kept = [];
  for (const turn of turns.reverse()) {
    if (Buffer.byteLength(JSON.stringify([turn, ...kept])) > maxBytes) break;
    kept.unshift(turn);
  }
  return JSON.stringify(kept);
}
