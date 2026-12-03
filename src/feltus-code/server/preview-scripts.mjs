// Shared allowlist for framework preview scripts (Vite / Next.js).
//
// `npm run <script>` executes the script through a shell, so any extra tokens the project adds
// after the framework command must be plain CLI flags: no shell operators, quoting, expansion,
// redirection, paths, or positional arguments (which could select another subcommand or root).
// FELTUS appends its own host/port flags last; both Vite (filterDuplicateOptions) and Next.js
// keep the last value of a repeated option, so the sandbox binding always wins.

const FRAMEWORK_SCRIPTS = Object.freeze([
  { script: "dev", base: "vite", previewArgs: port => ["--host", "0.0.0.0", "--port", String(port), "--strictPort"] },
  { script: "preview", base: "vite preview", previewArgs: port => ["--host", "0.0.0.0", "--port", String(port), "--strictPort"] },
  { script: "dev", base: "next dev", previewArgs: port => ["--hostname", "0.0.0.0", "--port", String(port)] },
  { script: "start", base: "next start", previewArgs: port => ["--hostname", "0.0.0.0", "--port", String(port)] }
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

// Every argument list FELTUS may append for a given npm script name (used before the manifest
// is read, so the launcher can reject anything it would never have produced).
export function frameworkPreviewArgSets(scriptName, port) {
  return FRAMEWORK_SCRIPTS.filter(entry => entry.script === scriptName).map(entry => entry.previewArgs(port));
}

export const STATIC_PREVIEW_CANDIDATES = Object.freeze(["index.html", "src/index.html", "public/index.html"]);
export const STATIC_PREVIEW_ROOTS = Object.freeze([".", "src", "public"]);
