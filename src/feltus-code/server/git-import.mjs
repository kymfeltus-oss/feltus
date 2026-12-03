// Import a Git repository into a project's private FELTUS CODE workspace.
//
// The clone is shallow, never runs repository hooks, never follows submodules, checks symlinks out
// as plain files, and only speaks HTTPS (plus file:// for an approved local folder in local
// development). Credentials are never accepted in the URL. Hosted FELTUS never uses ambient server
// credentials; local development may use the Git sign-in already saved on this computer.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { redactSecrets, safeProjectEnvironment } from "./security.mjs";

export const GIT_IMPORT_TIMEOUT_MS = 180_000;
export const DEFAULT_GIT_IMPORT_HOSTS = Object.freeze(["github.com"]);
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;
const MACHINE_CREDENTIAL_VARIABLES = [
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "USERNAME", "USERDOMAIN", "XDG_CONFIG_HOME"
];
const NETWORK_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR"];

function importError(message, code, status = 400) {
  // Server errors hide their message from clients; recovery carries the user-facing guidance.
  return Object.assign(new Error(message), { code, status, ...(status >= 500 ? { recovery: message } : {}) });
}

export function parseGitImportHosts(value) {
  const hosts = String(value || "").split(",").map(item => item.trim().toLowerCase()).filter(Boolean);
  const valid = hosts.filter(host => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host));
  return valid.length ? [...new Set(valid)] : [...DEFAULT_GIT_IMPORT_HOSTS];
}

export function normalizeGitBranch(value) {
  const branch = String(value ?? "").trim();
  if (!branch) return null;
  if (!BRANCH_PATTERN.test(branch) || branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") ||
      branch.endsWith(".lock") || branch.includes("..") || branch.includes("//") || branch.includes("@{")) {
    throw importError("Enter a valid branch name, such as main.", "GIT_IMPORT_BRANCH_INVALID");
  }
  return branch;
}

// Accepts https://github.com/owner/repo(.git), github.com/owner/repo, owner/repo, and
// https://github.com/owner/repo/tree/<branch> (which also selects the branch).
export function parseRepositoryReference(input, { allowedHosts = DEFAULT_GIT_IMPORT_HOSTS, branch = null } = {}) {
  const raw = String(input ?? "").trim();
  if (!raw) throw importError("Enter a GitHub repository, such as owner/repository.", "GIT_IMPORT_URL_REQUIRED");
  if (raw.length > 500) throw importError("That repository address is too long.", "GIT_IMPORT_URL_INVALID");
  if (/^git@|^ssh:|^git:/i.test(raw)) {
    throw importError("Use the repository's HTTPS address, such as https://github.com/owner/repository.", "GIT_IMPORT_URL_UNSUPPORTED");
  }
  const shorthand = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(raw) ?`https://github.com/${raw}` : raw;
  let candidate = shorthand;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  let url;
  try { url = new URL(candidate); } catch { throw importError("Enter a valid repository address.", "GIT_IMPORT_URL_INVALID"); }
  if (url.protocol !== "https:") throw importError("Only HTTPS repository addresses are supported.", "GIT_IMPORT_URL_UNSUPPORTED");
  if (url.username || url.password) {
    throw importError("Remove the user name or token from the address. FELTUS never takes credentials in a repository URL.", "GIT_IMPORT_CREDENTIALS_IN_URL");
  }
  if (url.port || url.search || url.hash) throw importError("Enter the repository address without a port, query, or fragment.", "GIT_IMPORT_URL_INVALID");
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!allowedHosts.includes(host)) {
    throw importError(`Repositories can be imported from ${allowedHosts.join(", ")}.`, "GIT_IMPORT_HOST_UNSUPPORTED");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2) throw importError("Include both the owner and the repository, such as owner/repository.", "GIT_IMPORT_URL_INVALID");
  const owner = parts[0];
  const repository = parts[1].replace(/\.git$/i, "");
  if (!OWNER_PATTERN.test(owner) || !REPO_PATTERN.test(repository) || repository === "." || repository === "..") {
    throw importError("That does not look like a repository address.", "GIT_IMPORT_URL_INVALID");
  }
  let selectedBranch = normalizeGitBranch(branch);
  if (parts.length > 2) {
    if (parts[2] !== "tree" || parts.length < 4) {
      throw importError("Use the repository's main address, or a /tree/<branch> address.", "GIT_IMPORT_URL_INVALID");
    }
    selectedBranch ||= normalizeGitBranch(parts.slice(3).map(decodeURIComponent).join("/"));
  }
  return {
    kind: "remote",
    host,
    owner,
    repository,
    branch: selectedBranch,
    url: `https://${host}/${owner}/${repository}.git`,
    display: `${host}/${owner}/${repository}`,
    suggested_name: repository
  };
}

// A folder on this computer that is itself a Git repository (local development only).
export function localRepositoryReference(directory, { branch = null } = {}) {
  return {
    kind: "local",
    branch: normalizeGitBranch(branch),
    url: pathToFileURL(directory).href,
    display: directory,
    suggested_name: path.basename(directory)
  };
}

export function gitImportEnvironment({ useMachineCredentials = false, base = process.env } = {}) {
  const env = safeProjectEnvironment();
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  const wanted = new Set([...NETWORK_VARIABLES, ...(useMachineCredentials ? MACHINE_CREDENTIAL_VARIABLES : [])]);
  for (const [key, value] of Object.entries(base)) {
    if (wanted.has(key.toUpperCase()) && typeof value === "string") env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.GIT_LFS_SKIP_SMUDGE = "1";
  if (!useMachineCredentials) {
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  }
  return env;
}

export function gitCloneArguments(reference, destination, { useMachineCredentials = false } = {}) {
  const nullHooks = process.platform === "win32" ? "NUL" : "/dev/null";
  const args = [
    "-c", "core.symlinks=false",
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${nullHooks}`,
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    ...(reference.kind === "local" ? ["-c", "protocol.file.allow=always"] : []),
    ...(useMachineCredentials ? [] : ["-c", "credential.helper="]),
    "clone", "--depth", "1", "--single-branch", "--no-tags", "--no-recurse-submodules",
    ...(reference.branch ? ["--branch", reference.branch] : []),
    "--", reference.url, destination
  ];
  return args;
}

export function classifyCloneFailure(stderr = "", { reference, useMachineCredentials = false } = {}) {
  const text = String(stderr);
  if (/Remote branch .* not found|couldn't find remote ref/i.test(text)) {
    return importError(`The branch "${reference?.branch}" was not found in this repository.`, "GIT_IMPORT_BRANCH_NOT_FOUND", 404);
  }
  if (/Repository not found|not found|could not read Username|Authentication failed|terminal prompts disabled|403|401/i.test(text)) {
    const hint = reference?.kind === "local"
      ? "Check that the folder is a Git repository."
      : useMachineCredentials
        ? "Public repositories import without signing in. For a private repository, sign in to GitHub with Git on this computer once (for example run git clone with this address in a terminal and complete the browser sign-in), then try again."
        : "Public repositories import without signing in. Private repositories are not available here yet: choose \"Folder on this computer\" instead after cloning it yourself.";
    return importError(`FELTUS could not open this repository. It may be private or the address may be wrong. ${hint}`, "GIT_IMPORT_NOT_FOUND_OR_PRIVATE", 404);
  }
  if (/Could not resolve host|unable to access|Failed to connect|Connection timed out|SSL/i.test(text)) {
    return importError("FELTUS could not reach the repository host. Check the network connection and try again.", "GIT_IMPORT_NETWORK", 502);
  }
  return importError(`The repository could not be cloned. ${redactSecrets(text).split(/\r?\n/).filter(Boolean).slice(-1)[0] || ""}`.trim(), "GIT_IMPORT_FAILED", 502);
}

export async function cloneRepository({ reference, destination, useMachineCredentials = false, timeoutMs = GIT_IMPORT_TIMEOUT_MS, spawnImpl = spawn } = {}) {
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const args = gitCloneArguments(reference, destination, { useMachineCredentials });
  return await new Promise((resolve, reject) => {
    const child = spawnImpl("git", args, {
      cwd: path.dirname(destination),
      shell: false,
      windowsHide: true,
      env: gitImportEnvironment({ useMachineCredentials })
    });
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stderr?.on("data", chunk => { if (stderr.length < 20000) stderr += chunk.toString(); });
    child.on("error", error => {
      clearTimeout(timer);
      reject(error?.code === "ENOENT" ? importError("Git is not installed on the FELTUS server.", "GIT_UNAVAILABLE", 503) : error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (timedOut) reject(importError("The repository took too long to download. Try a smaller repository or a specific branch.", "GIT_IMPORT_TIMEOUT", 504));
      else if (code === 0) resolve({ ok: true });
      else reject(classifyCloneFailure(stderr, { reference, useMachineCredentials }));
    });
  });
}
