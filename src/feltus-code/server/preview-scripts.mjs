// Shared allowlist for framework preview scripts (Vite / Next.js).
//
// `npm run <script>` executes the script through a shell, so any extra tokens the project adds
// after the framework command must be plain CLI flags: no shell operators, quoting, expansion,
// redirection, paths, or positional arguments (which could select another subcommand or root).
// FELTUS appends its own host/port flags last; both Vite (filterDuplicateOptions) and Next.js
// keep the last value of a repeated option, so the sandbox binding always wins.

// readyTimeoutMs: how long Preview waits for the first HTTP response when longer than the
// manager's general default (null = use that default). `next dev` must boot and then compile the
// first page inside a 1-CPU sandbox reading node_modules through a bind mount; on a mid-sized app
// on Docker Desktop for Windows that measured 43–162s to "Ready" plus 83s for the first page,
// so it gets 300s.
// memory: the project container's memory (and swap) limit; Next.js's dev compiler needs more.
export const DEFAULT_PREVIEW_MEMORY = "512m";
const viteArgs = port => ["--host", "0.0.0.0", "--port", String(port), "--strictPort"];
const nextArgs = port => ["--hostname", "0.0.0.0", "--port", String(port)];
const FRAMEWORK_SCRIPTS = Object.freeze([
  Object.freeze({ script: "dev", base: "vite", previewArgs: viteArgs, readyTimeoutMs: null, memory: DEFAULT_PREVIEW_MEMORY }),
  Object.freeze({ script: "preview", base: "vite preview", previewArgs: viteArgs, readyTimeoutMs: null, memory: DEFAULT_PREVIEW_MEMORY }),
  Object.freeze({ script: "dev", base: "next dev", previewArgs: nextArgs, readyTimeoutMs: 300000, memory: "1024m" }),
  Object.freeze({ script: "start", base: "next start", previewArgs: nextArgs, readyTimeoutMs: null, memory: "1024m" })
]);

const MAX_SCRIPT_LENGTH = 300;
const MAX_EXTRA_TOKENS = 16;
const SAFE_FLAG = /^--?[A-Za-z][A-Za-z0-9-]*(?:=[A-Za-z0-9_][A-Za-z0-9_.:@,+-]*)?$/;
const SAFE_VALUE = /^[A-Za-z0-9_][A-Za-z0-9_.:@,+-]*$/;

export function normalizeScriptValue(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

export function areSafeCliFlags(tokens) {
  if (tokens.length > MAX_EXTRA_TOKENS) return false;
  let previousWasFlag = false;
  for (const token of tokens) {
    if (SAFE_FLAG.test(token)) {
      previousWasFlag = !token.includes("=");
      continue;
    }
    // A bare value is only accepted as the value of the flag right before it.
    if (!previousWasFlag || !SAFE_VALUE.test(token)) return false;
    previousWasFlag = false;
  }
  return true;
}

// Returns the matching framework entry when `scriptValue` is exactly the framework command,
// optionally followed by safe CLI flags; otherwise null.
export function matchFrameworkPreviewScript(scriptName, scriptValue) {
  const command = normalizeScriptValue(scriptValue);
  if (!command || command.length > MAX_SCRIPT_LENGTH) return null;
  for (const entry of FRAMEWORK_SCRIPTS) {
    if (entry.script !== scriptName) continue;
    if (command === entry.base) return entry;
    if (!command.startsWith(`${entry.base} `)) continue;
    if (areSafeCliFlags(command.slice(entry.base.length + 1).split(" "))) return entry;
  }
  return null;
}

// Every framework entry for a given npm script name (used before the manifest is read, so the
// launcher can reject any argument list FELTUS would never have produced).
export function frameworkPreviewEntries(scriptName) {
  return FRAMEWORK_SCRIPTS.filter(entry => entry.script === scriptName);
}

// FELTUS_PREVIEW_READY_TIMEOUT_MS: an operator override for every script, clamped to 5s–10min.
// Anything unset or invalid means "use each script's own default" (null).
export function readyTimeoutFromEnvironment(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.min(600000, Math.max(5000, Math.round(parsed)));
}

export const STATIC_PREVIEW_CANDIDATES = Object.freeze(["index.html", "src/index.html", "public/index.html"]);
export const STATIC_PREVIEW_ROOTS = Object.freeze([".", "src", "public"]);
