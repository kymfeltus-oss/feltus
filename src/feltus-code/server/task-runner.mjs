import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { redactSecrets, isSensitivePath, normalizeRelativePath, assertNoSymlinkTraversal, safeProjectEnvironment } from "./security.mjs";
import { assertExactGitRoot, isolatedGitEnvironment } from "./git-tools.mjs";
import { normalizeChangeSet, reviewChangeSet } from "./change-set.mjs";
import { createFileTools } from "./file-tools.mjs";

export const DEFAULT_TASKS = Object.freeze({
  "git-status": { command: "git", args: ["status", "--short", "--branch"] },
  "git-diff": { command: "git", args: ["diff", "--no-ext-diff"] },
  "npm-check": { command: "npm", args: ["run", "check"] },
  "npm-test": { command: "npm", args: ["test"] },
  "npm-build": { command: "npm", args: ["run", "build"] },
  "npm-test-core": { command: "npm", args: ["run", "test:core"] },
  "npm-regression": { command: "npm", args: ["run", "regression"] },
  "compose-config": { command: "docker", args: ["compose", "--env-file", ".env.example", "--file", "compose.production.yaml", "config", "--quiet"] }
});

const IGNORED_VALIDATION_PATHS = new Set([
  ".git", "node_modules", ".feltus-code-backups", ".next", "dist", "build", "coverage", ".cache",
  "output", "tmp", "temp", "artifacts", "logs", ".supabase", ".temp", ".venv", "venv", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", "target", "vendor", ".terraform", ".vercel"
]);
const MAX_VALIDATION_FILES = 2500;
const MAX_VALIDATION_FILE_BYTES = 64 * 1024 * 1024;
const MAX_VALIDATION_TOTAL_BYTES = 256 * 1024 * 1024;
const NPM_SCRIPTS = Object.freeze({
  "npm-check": "check",
  "npm-test": "test",
  "npm-build": "build",
  "npm-test-core": "test:core",
  "npm-regression": "regression"
});
const WINDOWS_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
// Tasks that resolve packages from node_modules (npx included).
const DEPENDENCY_COMMANDS = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const OTHER_MANAGER_LOCKFILES = Object.freeze({ "yarn.lock": "yarn", "pnpm-lock.yaml": "pnpm", "bun.lockb": "bun", "bun.lock": "bun" });
const NPM_REGISTRY = "https://registry.npmjs.org/";
const DEPENDENCY_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
export const DEPENDENCIES_NOT_INSTALLED = "DEPENDENCIES_NOT_INSTALLED";
// Sandboxed npm must never read the host's npmrc. npm refuses to load one file as both the user
// and the global config ("double-loading config"), so each gets its own path on the container's
// private /tmp tmpfs. The files never exist there, and npm treats a missing config file as empty.
export const SANDBOX_NPM_USERCONFIG = "/tmp/.feltus-user-npmrc";
export const SANDBOX_NPM_GLOBALCONFIG = "/tmp/.feltus-global-npmrc";

// Deterministic dependency state of a project: package.json declares packages and whether they
// are installed, either in the project's dependency volume (current lockfile hash, see
// dependency-volumes.mjs) or as a real (non-linked) node_modules directory. Nothing is executed
// or installed here. `where: "host"` ignores the volume, for tasks that run directly on the host.
export function inspectDependencies(repoRoot, { dependencyVolumes = null, where = "any" } = {}) {
  const none = { manifest: false, valid: false, declared: 0, required: false, installed: false, missing: false, lockfile: null, manager: null, location: null, volume: null };
  const manifestStat = requireStat(path.join(repoRoot, "package.json"));
  if (!manifestStat?.isFile() || manifestStat.isSymbolicLink()) return none;
  let manifest;
  try { manifest = JSON.parse(requireText(path.join(repoRoot, "package.json"))); } catch { return { ...none, manifest: true }; }
  const declared = DEPENDENCY_FIELDS.reduce((sum, field) => {
    const value = manifest?.[field];
    return sum + (value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).length : 0);
  }, 0);
  const modules = requireStat(path.join(repoRoot, "node_modules"));
  const inProject = Boolean(modules?.isDirectory() && !modules.isSymbolicLink());
  const volume = where === "host" ? null : dependencyVolumes?.readyVolume?.(repoRoot) || null;
  const installed = inProject || Boolean(volume);
  const lockfileExists = name => Boolean(requireStat(path.join(repoRoot, name))?.isFile());
  const npmLock = ["package-lock.json", "npm-shrinkwrap.json"].find(lockfileExists) || null;
  const otherLock = npmLock ? null : Object.keys(OTHER_MANAGER_LOCKFILES).find(lockfileExists) || null;
  return {
    manifest: true,
    valid: true,
    declared,
    required: declared > 0,
    installed,
    missing: declared > 0 && !installed,
    lockfile: npmLock || otherLock,
    manager: npmLock ? "npm" : otherLock ? OTHER_MANAGER_LOCKFILES[otherLock] : "npm",
    location: volume ? "volume" : inProject ? "project" : null,
    volume
  };
}

// Only the public Supabase variables may be added to a sandbox container, as plain values.
const PROJECT_ENV_NAMES = new Set(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]);
function safeProjectEnvArgs(projectEnvArgs) {
  if (!Array.isArray(projectEnvArgs) || !projectEnvArgs.length) return [];
  if (projectEnvArgs.length % 2) throw Object.assign(new Error("Project runtime variables are invalid."), { code: "PROJECT_ENV_UNSAFE", status: 409 });
  for (let index = 0; index < projectEnvArgs.length; index += 2) {
    const pair = String(projectEnvArgs[index + 1] || "");
    if (projectEnvArgs[index] !== "--env" || !PROJECT_ENV_NAMES.has(pair.slice(0, pair.indexOf("="))) ||
        pair.length > 4200 || /[\u0000-\u001f\u007f]/.test(pair)) {
      throw Object.assign(new Error("Project runtime variables are invalid."), { code: "PROJECT_ENV_UNSAFE", status: 409 });
    }
  }
  return projectEnvArgs;
}

// The node_modules mount for a sandbox container: a dependency volume ({ volume }) or a host
// directory (string). Both are mounted read-only.
function dependencyMountArgs(dependencyRoot) {
  if (typeof dependencyRoot === "string" && dependencyRoot) {
    return ["--mount", `type=bind,source=${dependencyRoot},target=/workspace/node_modules,readonly`];
  }
  if (dependencyRoot?.volume) {
    return ["--mount", `type=volume,source=${dependencyRoot.volume},target=/workspace/node_modules,readonly`];
  }
  return [];
}

export function dependenciesNotInstalledError(taskName, dependencies) {
  const subject = taskName ? `to run ${taskName}` : "to run this project";
  return Object.assign(
    new Error(`Dependencies are not installed: package.json declares ${dependencies.declared} package(s) but node_modules is missing. Install dependencies ${subject}.`),
    { code: DEPENDENCIES_NOT_INSTALLED, status: 409, task: taskName || null, dependencies }
  );
}

function taskInvocation(task) {
  if (process.platform !== "win32" || !WINDOWS_PACKAGE_MANAGERS.has(task.command)) {
    return { command: task.command, args: task.args };
  }
  if (task.args.some(argument => !/^[A-Za-z0-9_:@./+-]+$/.test(argument))) {
    throw Object.assign(new Error("Package-manager arguments contain unsupported characters."), { code: "TASK_ARGUMENTS_INVALID" });
  }
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
  return {
    command: path.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", [task.command, ...task.args].join(" ")]
  };
}

async function removeValidationWorkspace(workspace) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rm(workspace, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 12 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

function gitSetup(repoRoot, args) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = spawn("git", args, {
      cwd: repoRoot,
      shell: false,
      windowsHide: true,
      env: isolatedGitEnvironment({ CI: "1" })
    });
    let stderr = "";
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 30000);
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (timedOut) {
        reject(Object.assign(new Error("Temporary Git initialization timed out."), { code: "VALIDATION_WORKSPACE_TIMEOUT" }));
        return;
      }
      if (code === 0) return resolve();
      reject(Object.assign(new Error(redactSecrets(stderr).trim() || `Temporary Git initialization failed (${code}).`), { code: "VALIDATION_WORKSPACE_FAILED" }));
    });
  });
}

async function initializeValidationGit(repoRoot) {
  await gitSetup(repoRoot, ["init", "--initial-branch=main"]);
  await gitSetup(repoRoot, ["config", "user.name", "FELTUS CODE Validation"]);
  await gitSetup(repoRoot, ["config", "user.email", "feltus-code-validation@localhost"]);
  await gitSetup(repoRoot, ["add", "--all", "--force"]);
  const noHooks = path.join(repoRoot, ".git", "feltus-code-no-hooks");
  await fs.mkdir(noHooks);
  await gitSetup(repoRoot, ["-c", `core.hooksPath=${noHooks}`, "commit", "--quiet", "--allow-empty", "-m", "Temporary validation baseline"]);
}

async function createValidationWorkspace(repoRoot, validationTempRoot = os.tmpdir()) {
  await fs.mkdir(validationTempRoot, { recursive: true });
  const snapshotRoot = await fs.mkdtemp(path.join(validationTempRoot, "feltus-code-validation-"));
  let copiedFiles = 0;
  let copiedBytes = 0;
  try {
    const canonicalRoot = path.resolve(repoRoot);
    await fs.cp(canonicalRoot, snapshotRoot, {
      recursive: true,
      dereference: false,
      filter: async source => {
        const relative = path.relative(canonicalRoot, source);
        if (!relative) return true;
        const segments = relative.split(path.sep);
        if (segments.some(segment => IGNORED_VALIDATION_PATHS.has(segment) || segment.startsWith(".phase")) ||
            segments.some(segment => /^\.feltus-build-studio-/i.test(segment)) ||
            segments.some(segment => segment.toLowerCase() === ".feltus-dev-auth.json")) return false;
        const isComposeExample = relative.replaceAll(path.sep, "/") === ".env.example";
        if (!isComposeExample && isSensitivePath(relative.replaceAll(path.sep, "/"))) return false;
        const stat = await fs.lstat(source);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) return false;
        if (stat.isDirectory()) return true;
        copiedFiles += 1;
        copiedBytes += stat.size;
        if (copiedFiles > MAX_VALIDATION_FILES || stat.size > MAX_VALIDATION_FILE_BYTES || copiedBytes > MAX_VALIDATION_TOTAL_BYTES) {
          throw Object.assign(new Error("The isolated validation snapshot exceeds the configured file or size limit."), { code: "VALIDATION_WORKSPACE_LIMIT" });
        }
        return true;
      }
    });
    await initializeValidationGit(snapshotRoot);
    return snapshotRoot;
  } catch (error) {
    await removeValidationWorkspace(snapshotRoot).catch(() => {});
    throw error;
  }
}

// Commands that execute project-controlled code (scripts, tests, builds). Git tasks only read
// repository metadata in a freshly initialised snapshot repository.
export const PROJECT_CODE_COMMANDS = new Set(["npm", "pnpm", "yarn", "bun", "node", "npx", "go", "python", "python3", "docker"]);

function sandboxUnavailable(message) {
  return Object.assign(new Error(message), { code: "TASK_SANDBOX_UNAVAILABLE" });
}

// One-shot Docker sandbox for isolated validation: no network, read-only root filesystem,
// all capabilities dropped, non-root user, CPU/memory/PID limits, a timeout that removes the
// container, and only the disposable validation snapshot mounted.
export function createDockerValidationSandbox({ dockerCommand = "docker", image = "node:22-alpine", spawnImpl = spawn, memory = "768m", cpus = "1", pids = "256" } = {}) {
  if (!/^node:22(?:\.[0-9]+)?-alpine[\w.-]*(?:@sha256:[a-f0-9]{64})?$/i.test(image)) throw new TypeError("Validation image must be an official Node 22 Alpine image reference.");
  function docker(args, { timeoutMs = 15000, signal } = {}) {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve({ code: null, stdout: "", stderr: "", aborted: true }); return; }
      let stdout = "";
      let stderr = "";
      let settled = false;
      let child;
      try {
        child = spawnImpl(dockerCommand, args, { shell: false, windowsHide: true });
      } catch (error) {
        resolve({ code: null, stdout: "", stderr: String(error?.message || error), spawnError: true });
        return;
      }
      const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      const timer = setTimeout(() => { child.kill("SIGKILL"); finish({ code: null, stdout, stderr, timedOut: true }); }, timeoutMs);
      signal?.addEventListener?.("abort", () => { child.kill("SIGKILL"); finish({ code: null, stdout, stderr, aborted: true }); }, { once: true });
      child.stdout?.on("data", chunk => { stdout += chunk; });
      child.stderr?.on("data", chunk => { stderr += chunk; });
      child.on("error", error => finish({ code: null, stdout, stderr: `${stderr}${error.message}`, spawnError: true }));
      child.on("close", code => finish({ code, stdout, stderr }));
    });
  }
  let imageReady = null;
  async function ensureImage() {
    if (!imageReady) {
      imageReady = (async () => {
        const inspect = await docker(["image", "inspect", image]);
        if (inspect.spawnError) throw sandboxUnavailable("Docker is not available for isolated validation.");
        if (inspect.code === 0) return;
        const pull = await docker(["pull", image], { timeoutMs: 180000 });
        if (pull.code !== 0) throw sandboxUnavailable(`The isolated validation image could not be prepared. ${String(pull.stderr || pull.stdout).slice(-400)}`);
      })().catch(error => { imageReady = null; throw error; });
    }
    return imageReady;
  }
  return {
    kind: "docker",
    // projectEnvArgs: the project's public runtime variables (["--env", "NEXT_PUBLIC_...=..."]),
    // already validated by the server. The container stays offline (--network none).
    async run({ cwd, command, args, timeoutMs = 120000, signal, dependencyRoot = null, projectEnvArgs = [] }) {
      await ensureImage();
      const name = `feltus-validate-${crypto.randomUUID().replaceAll("-", "")}`;
      const runArgs = [
        "run", "--rm", "--init", "--name", name,
        "--label", "com.feltus.validation.managed=true",
        "--network", "none",
        "--cpus", cpus, "--memory", memory, "--memory-swap", memory, "--pids-limit", pids,
        "--security-opt", "no-new-privileges:true", "--cap-drop", "ALL", "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
        "--user", "1000:1000", "--workdir", "/workspace",
        "--mount", `type=bind,source=${cwd},target=/workspace`,
        ...dependencyMountArgs(dependencyRoot),
        "--env", "CI=1", "--env", "NO_COLOR=1", "--env", "HOME=/tmp", "--env", "NPM_CONFIG_CACHE=/tmp/npm-cache",
        "--env", `NPM_CONFIG_USERCONFIG=${SANDBOX_NPM_USERCONFIG}`, "--env", `NPM_CONFIG_GLOBALCONFIG=${SANDBOX_NPM_GLOBALCONFIG}`,
        "--env", "NPM_CONFIG_AUDIT=false", "--env", "NPM_CONFIG_FUND=false", "--env", "NPM_CONFIG_OFFLINE=true",
        ...safeProjectEnvArgs(projectEnvArgs),
        image, command, ...args
      ];
      const result = await docker(runArgs, { timeoutMs, signal });
      if (result.timedOut || result.aborted) await docker(["rm", "--force", name]).catch(() => {});
      if (result.aborted) throw Object.assign(new Error("Validation was cancelled."), { code: "REQUEST_CANCELLED" });
      if (result.spawnError) throw sandboxUnavailable("Docker is not available for isolated validation.");
      return { code: result.timedOut ? null : result.code, stdout: result.stdout, stderr: result.timedOut ? `${result.stderr}\nValidation timed out after ${Math.round(timeoutMs / 1000)}s.` : result.stderr, sandbox: "docker", timedOut: result.timedOut === true };
    },
    // User-approved dependency installation. Same container hardening as validation, except
    // that it needs registry network access and writes node_modules into the mounted project.
    // Callers pass npm arguments that always include --ignore-scripts, so no package lifecycle
    // script (preinstall, install, postinstall, prepare) runs.
    // With `dependencyVolume`, npm writes into that named volume instead of the bind-mounted
    // project, and `cwd` holds only package.json and the lockfile.
    async install({ cwd, args, timeoutMs = DEPENDENCY_INSTALL_TIMEOUT_MS, signal, dependencyVolume = null }) {
      if (!Array.isArray(args) || !args.includes("--ignore-scripts")) throw new TypeError("Dependency installation must ignore package scripts.");
      await ensureImage();
      const name = `feltus-install-${crypto.randomUUID().replaceAll("-", "")}`;
      const runArgs = [
        "run", "--rm", "--init", "--name", name,
        "--label", "com.feltus.validation.managed=true",
        "--network", "bridge",
        "--cpus", cpus, "--memory", "1g", "--memory-swap", "1g", "--pids-limit", pids,
        "--security-opt", "no-new-privileges:true", "--cap-drop", "ALL", "--read-only",
        "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m",
        "--user", "1000:1000", "--workdir", "/workspace",
        "--mount", `type=bind,source=${cwd},target=/workspace`,
        ...(dependencyVolume ? ["--mount", `type=volume,source=${dependencyVolume},target=/workspace/node_modules`] : []),
        "--env", "CI=1", "--env", "NO_COLOR=1", "--env", "HOME=/tmp", "--env", "NPM_CONFIG_CACHE=/tmp/npm-cache",
        "--env", `NPM_CONFIG_USERCONFIG=${SANDBOX_NPM_USERCONFIG}`, "--env", `NPM_CONFIG_GLOBALCONFIG=${SANDBOX_NPM_GLOBALCONFIG}`,
        "--env", "NPM_CONFIG_AUDIT=false", "--env", "NPM_CONFIG_FUND=false", "--env", "NPM_CONFIG_UPDATE_NOTIFIER=false",
        image, "npm", ...args
      ];
      const result = await docker(runArgs, { timeoutMs, signal });
      if (result.timedOut || result.aborted) await docker(["rm", "--force", name]).catch(() => {});
      if (result.aborted) throw Object.assign(new Error("Dependency installation was cancelled."), { code: "REQUEST_CANCELLED" });
      if (result.spawnError) throw sandboxUnavailable("Docker is not available for isolated dependency installation.");
      return { code: result.timedOut ? null : result.code, stdout: result.stdout, stderr: result.timedOut ? `${result.stderr}\nDependency installation timed out after ${Math.round(timeoutMs / 1000)}s.` : result.stderr, sandbox: "docker", timedOut: result.timedOut === true };
    }
  };
}

export function createTaskRunner({ repoRoot, tasks = DEFAULT_TASKS, timeoutMs = 120000, validationTempRoot = os.tmpdir(), isolatedValidationWorkspace = false, sandbox = null, sandboxRequired = false, dependencyRoot = null, installSandbox = null, dependencyVolumes = null, projectEnvironment = null }) {
  // The dependency volume only reaches sandbox containers; a task run directly on the host can
  // use only the project's own node_modules.
  const dependencyState = where => inspectDependencies(repoRoot, { dependencyVolumes, where });

  // Checked against the real project before a snapshot is made (snapshots never copy
  // node_modules; it is mounted or linked in from the project).
  function assertDependenciesReady(taskName, where = sandbox ? "any" : "host") {
    if (!DEPENDENCY_COMMANDS.has(tasks[taskName]?.command)) return;
    const dependencies = dependencyState(where);
    if (dependencies.missing) throw dependenciesNotInstalledError(taskName, dependencies);
  }

  // Runs only on an explicit, user-approved request. npm ci when an npm lockfile exists (the
  // lockfile is never rewritten), otherwise npm install without creating a lockfile, so the
  // project's own files stay untouched apart from node_modules.
  async function installDependencies({ signal } = {}) {
    const dependencies = dependencyState("any");
    if (!dependencies.manifest || !dependencies.valid) {
      throw Object.assign(new Error("A valid package.json is required to install dependencies."), { code: "PACKAGE_JSON_UNAVAILABLE", status: 409 });
    }
    if (dependencies.manager !== "npm") {
      throw Object.assign(new Error(`This project uses ${dependencies.manager} (${dependencies.lockfile}); only npm installation is supported.`), { code: "DEPENDENCY_MANAGER_UNSUPPORTED", status: 409 });
    }
    const modules = requireStat(path.join(repoRoot, "node_modules"));
    if (modules?.isSymbolicLink()) {
      throw Object.assign(new Error("node_modules is a link; FELTUS will not install through it."), { code: "DEPENDENCY_PATH_UNSAFE", status: 409 });
    }
    const runner = installSandbox || sandbox;
    if (typeof runner?.install !== "function") throw sandboxUnavailable("Dependency installation requires the isolated Docker sandbox, which is not available.");
    const args = dependencies.lockfile
      ? ["ci", "--ignore-scripts", "--no-audit", "--no-fund", `--registry=${NPM_REGISTRY}`]
      : ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", `--registry=${NPM_REGISTRY}`];
    if (signal?.aborted) throw Object.assign(new Error("Dependency installation was cancelled."), { code: "REQUEST_CANCELLED" });
    const result = dependencyVolumes
      ? await installIntoVolume({ runner, args, lockfile: dependencies.lockfile, signal })
      : await runner.install({ cwd: repoRoot, args, signal });
    return {
      command: `npm ${args.join(" ")}`,
      code: result.code,
      status: result.code === 0 ? "installed" : "failed",
      stdout: redactSecrets(String(result.stdout || "")).slice(-20000),
      stderr: redactSecrets(String(result.stderr || "")).slice(-20000),
      sandbox: result.sandbox || "sandbox",
      ...(result.volume ? { volume: result.volume } : {}),
      dependencies: dependencyState("any")
    };
  }

  // npm runs against a scratch copy of package.json and the lockfile only (no project .npmrc,
  // no source), writing node_modules into a fresh volume. Nothing is created in the project, so
  // its own node_modules (if any) is untouched. The volume is recorded only after npm succeeds.
  async function installIntoVolume({ runner, args, lockfile, signal }) {
    await fs.mkdir(validationTempRoot, { recursive: true });
    const manifestRoot = await fs.mkdtemp(path.join(validationTempRoot, "feltus-install-"));
    let target = null;
    try {
      for (const name of ["package.json", lockfile].filter(Boolean)) {
        const source = await assertNoSymlinkTraversal(repoRoot, name);
        const stat = await fs.lstat(source);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw Object.assign(new Error(`${name} must be a regular project file.`), { code: "DEPENDENCY_PATH_UNSAFE", status: 409 });
        }
        await fs.copyFile(source, path.join(manifestRoot, name));
      }
      target = await dependencyVolumes.prepare(repoRoot);
      const result = await runner.install({ cwd: manifestRoot, args, signal, dependencyVolume: target.volume });
      if (result.code === 0) {
        await dependencyVolumes.complete(target);
      } else {
        await dependencyVolumes.discard(target.volume);
      }
      return { ...result, volume: result.code === 0 ? target.volume : null };
    } catch (error) {
      if (target) await dependencyVolumes.discard(target.volume).catch(() => {});
      throw error;
    } finally {
      await removeValidationWorkspace(manifestRoot).catch(() => {});
    }
  }

  // Validation snapshots exclude node_modules (size/file limits). Installed dependencies are
  // made available instead: mounted read-only into the sandbox, or linked for the local
  // isolated-process runner. Linking happens after staged changes are written, so a change
  // set can never write through the link into the project's dependencies.
  async function attachDependencies(snapshotRoot) {
    // A sandbox prefers the project's dependency volume (verified to exist first, so Docker
    // never auto-creates an empty one).
    if (sandbox && dependencyVolumes) {
      const volume = await dependencyVolumes.usableVolume(repoRoot);
      if (volume) return { volume };
    }
    const candidate = path.join(repoRoot, "node_modules");
    const stat = requireStat(candidate);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return null;
    if (sandbox) return candidate;
    try {
      await fs.symlink(candidate, path.join(snapshotRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    return null;
  }

  function taskUnavailableReason(taskName, task) {
    if (taskName === "git-status" || taskName === "git-diff") {
      try {
        const gitEntry = requireStat(path.join(repoRoot, ".git"));
        if (!gitEntry || gitEntry.isSymbolicLink() || (!gitEntry.isDirectory() && !gitEntry.isFile())) {
          return "Initialize the project Git workspace before running Git validation tasks.";
        }
        return null;
      } catch {
        return "Initialize the project Git workspace before running Git validation tasks.";
      }
    }
    const npmScript = task?.command === "npm"
      ? task.args?.[0] === "run" ? task.args?.[1] : task.args?.[0] === "test" ? "test" : null
      : NPM_SCRIPTS[taskName];
    if (npmScript) {
      let packageJson;
      try {
        const packageStat = requireStat(path.join(repoRoot, "package.json"));
        if (!packageStat?.isFile() || packageStat.isSymbolicLink()) {
          return "package.json is missing; npm validation tasks are unavailable for this repository.";
        }
        packageJson = JSON.parse(requireText(path.join(repoRoot, "package.json")));
      } catch {
        return "package.json is missing or invalid; npm validation tasks are unavailable for this repository.";
      }
      const scriptName = npmScript;
      if (typeof packageJson?.scripts?.[scriptName] !== "string" || !packageJson.scripts[scriptName].trim()) {
        return `package.json does not define scripts.${scriptName}; this npm validation task is unavailable.`;
      }
      return null;
    }
    if (taskName === "compose-config") {
      for (const fileName of [".env.example", "compose.production.yaml"]) {
        try {
          const stat = requireStat(path.join(repoRoot, fileName));
          if (!stat?.isFile() || stat.isSymbolicLink()) return `${fileName} is missing; Compose validation is unavailable.`;
        } catch {
          return `${fileName} is missing; Compose validation is unavailable.`;
        }
      }
      return null;
    }
    return task?.available === false ? String(task.reason || "This validation task is unavailable.") : null;
  }

  function unavailable() {
    return Object.keys(tasks)
      .map(taskName => ({ task: taskName, reason: taskUnavailableReason(taskName, tasks[taskName]) }))
      .filter(item => item.reason);
  }

  function list() {
    const unavailableTasks = new Set(unavailable().map(item => item.task));
    return Object.keys(tasks).filter(taskName => !unavailableTasks.has(taskName));
  }

  function defaultTask() {
    const available = new Set(list());
    return ["npm-check", "npm-test", "npm-build", "npm-test-core", "npm-regression", "compose-config", "git-diff", "git-status"].find(name => available.has(name)) || null;
  }

  async function run(taskName, { signal } = {}) {
    const task = tasks[taskName];
    if (!task) {
      throw Object.assign(new Error("Task is not allowlisted."), { code: "TASK_NOT_ALLOWED" });
    }
    const reason = taskUnavailableReason(taskName, task);
    if (reason) throw Object.assign(new Error(reason), { code: "TASK_UNAVAILABLE", task: taskName, reason });

    // Dependencies installed only in the project's volume cannot reach a host process: run the
    // task in the sandbox (a fresh snapshot with the volume mounted read-only) instead.
    if (!isolatedValidationWorkspace && sandbox && DEPENDENCY_COMMANDS.has(task.command) &&
        dependencyState("host").missing && dependencyState("any").location === "volume") {
      return runIsolated(taskName, { signal });
    }
    if (!isolatedValidationWorkspace) assertDependenciesReady(taskName, "host");
    if (task.command === "git") await assertExactGitRoot(repoRoot);
    if (signal?.aborted) throw Object.assign(new Error("Task request was cancelled."), { code: "REQUEST_CANCELLED" });
    // Isolated validation of project-controlled code runs in the sandbox when one is configured;
    // when policy requires a sandbox and none is available the task is reported unavailable,
    // never silently run unsandboxed.
    if (isolatedValidationWorkspace && PROJECT_CODE_COMMANDS.has(task.command)) {
      if (sandbox) {
        const projectEnvArgs = projectEnvironment ? (await projectEnvironment())?.envArgs || [] : [];
        const sandboxed = await sandbox.run({ cwd: repoRoot, command: task.command, args: task.args, timeoutMs, signal, dependencyRoot, projectEnvArgs });
        return {
          task: taskName,
          code: sandboxed.code,
          signal: null,
          stdout: redactSecrets(String(sandboxed.stdout || "")).slice(-200000),
          stderr: redactSecrets(String(sandboxed.stderr || "")).slice(-200000),
          sandbox: sandboxed.sandbox || "sandbox"
        };
      }
      if (sandboxRequired) throw sandboxUnavailable("Isolated validation requires a sandbox (Docker), which is not available.");
    }

    return new Promise((resolve, reject) => {
      const invocation = taskInvocation(task);
      const child = spawn(invocation.command, invocation.args, {
        cwd: repoRoot,
        shell: false,
        windowsHide: true,
        ...(signal ? { signal } : {}),
        env: isolatedGitEnvironment({}, safeProjectEnvironment({
          extra: isolatedValidationWorkspace && ["go", "gofmt"].includes(task.command)
            ? {
                GOCACHE: path.join(repoRoot, ".feltus-code-go-cache", "build"),
                GOPATH: path.join(repoRoot, ".feltus-code-go-cache", "path"),
                GOMODCACHE: path.join(repoRoot, ".feltus-code-go-cache", "path", "pkg", "mod"),
                GOENV: "off",
                GOTOOLCHAIN: "local"
              }
            : {}
        }))
      });

      let stdout = "";
      let stderr = "";
      let childError = null;
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);

      child.stdout.on("data", d => { stdout += d; });
      child.stderr.on("data", d => { stderr += d; });
      child.on("error", error => {
        if (error?.name === "AbortError") {
          childError = Object.assign(error, { code: "REQUEST_CANCELLED" });
          return;
        }
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signalName) => {
        clearTimeout(timer);
        if (childError) return reject(childError);
        resolve({
          task: taskName,
          code,
          signal: signalName,
          stdout: redactSecrets(stdout).slice(-200000),
          stderr: redactSecrets(stderr).slice(-200000)
        });
      });
    });
  }

  async function runAgainstProposed(taskName, proposedFiles, { signal } = {}) {
    if (!Array.isArray(proposedFiles) || proposedFiles.length < 1 || proposedFiles.length > 12) {
      throw Object.assign(new Error("Validation requires between 1 and 12 proposed project files."), { code: "INVALID_EDIT_PROPOSAL" });
    }
    const reason = taskUnavailableReason(taskName, tasks[taskName]);
    if (reason) throw Object.assign(new Error(reason), { code: "TASK_UNAVAILABLE", task: taskName, reason });
    assertDependenciesReady(taskName);
    if (signal?.aborted) throw Object.assign(new Error("Validation was cancelled."), { code: "REQUEST_CANCELLED" });

    const normalizedFiles = [];
    const seen = new Set();
    for (const file of proposedFiles) {
      const relativePath = normalizeRelativePath(file?.path);
      if (!relativePath || relativePath === "." || isSensitivePath(relativePath) || seen.has(relativePath)) {
        throw Object.assign(new Error("Validation proposal contains an invalid or duplicate file path."), { code: "INVALID_EDIT_PROPOSAL" });
      }
      if (typeof file?.content !== "string" || typeof file?.before_sha256 !== "string") {
        throw Object.assign(new Error("Validation proposal is missing file contents or its source version."), { code: "INVALID_EDIT_PROPOSAL" });
      }
      const sourcePath = await assertNoSymlinkTraversal(repoRoot, relativePath);
      const sourceStat = await fs.lstat(sourcePath);
      if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        throw Object.assign(new Error("Only regular project files can be validated."), { code: "INVALID_REPO_TARGET" });
      }
      const sourceContent = await fs.readFile(sourcePath, "utf8");
      const sourceHash = crypto.createHash("sha256").update(sourceContent).digest("hex");
      if (sourceHash !== file.before_sha256) {
        throw Object.assign(new Error(`File changed before validation started: ${relativePath}`), { code: "EDIT_CONFLICT" });
      }
      seen.add(relativePath);
      normalizedFiles.push({ ...file, path: relativePath });
    }

      const snapshotRoot = await createValidationWorkspace(repoRoot, validationTempRoot);
    try {
      for (const file of normalizedFiles) {
        const snapshotPath = await assertNoSymlinkTraversal(snapshotRoot, file.path);
        const snapshotStat = await fs.lstat(snapshotPath).catch(error => error?.code === "ENOENT" ? null : Promise.reject(error));
        if (!snapshotStat?.isFile() || snapshotStat.isSymbolicLink()) {
          throw Object.assign(new Error(`Selected file is unavailable in the validation snapshot: ${file.path}`), { code: "EDIT_CONFLICT" });
        }
        const snapshotContent = await fs.readFile(snapshotPath, "utf8");
        const snapshotHash = crypto.createHash("sha256").update(snapshotContent).digest("hex");
        if (snapshotHash !== file.before_sha256) {
          throw Object.assign(new Error(`File changed while the validation snapshot was created: ${file.path}`), { code: "EDIT_CONFLICT" });
        }
        await fs.writeFile(snapshotPath, file.content, "utf8");
      }
      const dependencyMount = await attachDependencies(snapshotRoot);
      const snapshotRunner = createTaskRunner({ repoRoot: snapshotRoot, tasks, timeoutMs, isolatedValidationWorkspace: true, sandbox, sandboxRequired, dependencyRoot: dependencyMount, projectEnvironment });
      return await snapshotRunner.run(taskName, { signal });
    } finally {
      await removeValidationWorkspace(snapshotRoot);
    }
  }

  async function runAgainstChangeSet(taskName, changeSet, { signal } = {}) {
    const reason = taskUnavailableReason(taskName, tasks[taskName]);
    if (reason) throw Object.assign(new Error(reason), { code: "TASK_UNAVAILABLE", task: taskName, reason });
    assertDependenciesReady(taskName);
    if (signal?.aborted) throw Object.assign(new Error("Validation was cancelled."), { code: "REQUEST_CANCELLED" });
    const normalized = normalizeChangeSet(changeSet);
    await reviewChangeSet({ repoRoot, changeSet: normalized });
      const snapshotRoot = await createValidationWorkspace(repoRoot, validationTempRoot);
    try {
      const snapshotFiles = createFileTools({ repoRoot: snapshotRoot });
      for (const operation of normalized.operations) {
        if (signal?.aborted) throw Object.assign(new Error("Validation was cancelled."), { code: "REQUEST_CANCELLED" });
        if (operation.type === "create") {
          await snapshotFiles.createFile(operation.path, operation.content);
        } else if (operation.type === "update") {
          await snapshotFiles.write(operation.path, operation.content, { expectedSha256: operation.before_sha256 });
        } else if (operation.type === "rename") {
          await snapshotFiles.rename(operation.from, operation.to);
        } else if (operation.type === "delete") {
          await snapshotFiles.remove(operation.path, { confirm: true });
        }
      }
      const dependencyMount = await attachDependencies(snapshotRoot);
      const snapshotRunner = createTaskRunner({ repoRoot: snapshotRoot, tasks, timeoutMs, isolatedValidationWorkspace: true, sandbox, sandboxRequired, dependencyRoot: dependencyMount, projectEnvironment });
      return await snapshotRunner.run(taskName, { signal });
    } finally {
      await removeValidationWorkspace(snapshotRoot);
    }
  }

  async function runIsolated(taskName, { signal } = {}) {
    const task = tasks[taskName];
    if (!task) throw Object.assign(new Error("Task is not allowlisted."), { code: "TASK_NOT_ALLOWED" });
    const reason = taskUnavailableReason(taskName, task);
    if (reason) throw Object.assign(new Error(reason), { code: "TASK_UNAVAILABLE", task: taskName, reason });
    assertDependenciesReady(taskName);
    if (signal?.aborted) throw Object.assign(new Error("Validation was cancelled."), { code: "REQUEST_CANCELLED" });
    const snapshotRoot = await createValidationWorkspace(repoRoot, validationTempRoot);
    try {
      const dependencyMount = await attachDependencies(snapshotRoot);
      const snapshotRunner = createTaskRunner({ repoRoot: snapshotRoot, tasks, timeoutMs, isolatedValidationWorkspace: true, sandbox, sandboxRequired, dependencyRoot: dependencyMount, projectEnvironment });
      return await snapshotRunner.run(taskName, { signal });
    } finally {
      await removeValidationWorkspace(snapshotRoot);
    }
  }

  return { run, runAgainstProposed, runAgainstChangeSet, runIsolated, list, unavailable, defaultTask, dependencies: () => dependencyState("any"), installDependencies };
}

// Synchronous metadata reads keep the existing task-listing endpoint fast.
function requireStat(filePath) {
  try { return fsSync.lstatSync(filePath); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

function requireText(filePath) {
  return fsSync.readFileSync(filePath, "utf8");
}
