// Project-scoped Docker volumes for installed dependencies.
//
// node_modules read through a host bind mount is very slow on Docker Desktop (Windows/OneDrive
// paths especially), so the sandboxed `npm ci` installs into a named volume that preview and
// validation containers mount read-only. A volume is keyed by project ID and a hash of the
// lockfile (or, with no lockfile, of package.json's dependency fields), so a dependency change
// selects a new volume instead of silently reusing stale packages.
//
// The host keeps a small record of the last completed install (<stateRoot>/<appId>.json) so
// dependency state can be read synchronously. The record is never trusted on its own: callers
// verify the volume still exists before mounting it, and a stale record is forgotten.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const APP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VOLUME_NAME_PATTERN = /^feltus-deps-[0-9a-f-]{36}-[0-9a-f]{16}$/;
const DOCKER_TIMEOUT_MS = 60000;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const NPM_LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json"];
export const DEPENDENCY_VOLUME_MANAGED_LABEL = "com.feltus.deps.managed=true";
export const DEPENDENCY_VOLUME_APP_LABEL = "com.feltus.deps.app-id";
export const DEPENDENCY_VOLUME_HASH_LABEL = "com.feltus.deps.hash";
// The sandbox user every FELTUS container runs as.
const SANDBOX_UID = "1000:1000";

function volumeError(message, code = "DEPENDENCY_VOLUME_UNAVAILABLE", status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function readRegularFile(file) {
  try {
    const stat = fsSync.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return fsSync.readFileSync(file);
  } catch {
    return null;
  }
}

// The dependency key of a project: which file it came from and a 16-hex-digit hash. Only an npm
// lockfile or the package.json dependency fields count, so editing scripts or other fields never
// invalidates an install. Returns null without a valid package.json.
export function dependencyKey(repoRoot) {
  const manifestBytes = readRegularFile(path.join(repoRoot, "package.json"));
  if (!manifestBytes) return null;
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")); } catch { return null; }
  for (const lockfile of NPM_LOCKFILES) {
    const bytes = readRegularFile(path.join(repoRoot, lockfile));
    if (bytes) {
      const hash = crypto.createHash("sha256").update(`feltus-deps-v1\0${lockfile}\0`).update(bytes).digest("hex").slice(0, 16);
      return { source: lockfile, lockfile, hash };
    }
  }
  const fields = Object.fromEntries(DEPENDENCY_FIELDS.map(field => [field, manifest?.[field] && typeof manifest[field] === "object" ? manifest[field] : {}]));
  const hash = crypto.createHash("sha256").update(`feltus-deps-v1\0package.json\0${stableJson(fields)}`).digest("hex").slice(0, 16);
  return { source: "package.json", lockfile: null, hash };
}

export function dependencyVolumeName(appId, hash) {
  if (!APP_ID_PATTERN.test(String(appId || "")) || !/^[0-9a-f]{16}$/.test(String(hash || ""))) {
    throw new TypeError("A dependency volume needs a project ID and a dependency hash.");
  }
  return `feltus-deps-${String(appId).toLowerCase()}-${hash}`;
}

function runDocker(dockerCommand, args, { spawnImpl, timeoutMs = DOCKER_TIMEOUT_MS }) {
  return new Promise(resolve => {
    let child;
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    try {
      child = spawnImpl(dockerCommand, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish({ code: null, stdout: "", stderr: String(error?.message || error), spawnError: error?.code || "SPAWN_FAILED" });
      return;
    }
    const timer = setTimeout(() => { child.kill?.("SIGKILL"); finish({ code: null, stdout, stderr: `${stderr}\nDocker did not respond in time.`, timedOut: true }); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", chunk => { stdout = `${stdout}${chunk}`.slice(-20000); });
    child.stderr?.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-8000); });
    child.once("error", error => finish({ code: null, stdout, stderr: String(error?.message || error), spawnError: error?.code || "SPAWN_FAILED" }));
    child.once("close", code => finish({ code, stdout, stderr }));
  });
}

// Short-lived helper containers that touch only the volume: no network, no project files, a
// read-only root, and every capability dropped except the one a step needs.
function helperArgs({ volume, image, user, capAdd = [], command }) {
  return [
    "run", "--rm", "--network", "none", "--read-only",
    "--cap-drop", "ALL", ...capAdd.flatMap(cap => ["--cap-add", cap]),
    "--security-opt", "no-new-privileges:true",
    "--memory", "128m", "--pids-limit", "32",
    "--user", user,
    "--label", DEPENDENCY_VOLUME_MANAGED_LABEL,
    "--mount", `type=volume,source=${volume},target=/deps`,
    image, ...command
  ];
}

export function createDependencyVolumes({
  appId,
  stateRoot,
  dockerCommand = "docker",
  image = "node:22-alpine",
  spawnImpl = spawn
} = {}) {
  if (!APP_ID_PATTERN.test(String(appId || ""))) throw new TypeError("Dependency volumes require a project ID.");
  if (!stateRoot) throw new TypeError("Dependency volumes require a state directory.");
  const projectId = String(appId).toLowerCase();
  const recordPath = path.join(path.resolve(stateRoot), `${projectId}.json`);
  const docker = (args, options = {}) => runDocker(dockerCommand, args, { spawnImpl, ...options });

  function record() {
    const bytes = readRegularFile(recordPath);
    if (!bytes) return null;
    try {
      const parsed = JSON.parse(bytes.toString("utf8"));
      if (parsed?.app_id !== projectId || !VOLUME_NAME_PATTERN.test(String(parsed?.volume || "")) || parsed.volume !== dependencyVolumeName(projectId, parsed.hash)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async function writeRecord(value) {
    await fs.mkdir(path.dirname(recordPath), { recursive: true });
    const temporary = `${recordPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, recordPath);
  }

  async function forget() {
    await fs.rm(recordPath, { force: true }).catch(() => {});
  }

  // The completed volume for the project's current dependencies, or null (none recorded, or the
  // lockfile changed since). Synchronous; existence is checked separately with verify().
  function readyVolume(repoRoot) {
    const key = dependencyKey(repoRoot);
    const current = record();
    if (!key || !current || current.hash !== key.hash) return null;
    return current.volume;
  }

  async function verify(volume) {
    if (!VOLUME_NAME_PATTERN.test(String(volume || ""))) return false;
    const inspected = await docker(["volume", "inspect", "--format", `{{ index .Labels "${DEPENDENCY_VOLUME_APP_LABEL}" }}`, volume]);
    return inspected.code === 0 && inspected.stdout.trim() === projectId;
  }

  // Verified before every mount: a recorded volume that no longer exists is forgotten, so stale
  // state never stays authoritative (and Docker never auto-creates an empty one at mount time).
  async function usableVolume(repoRoot) {
    const volume = readyVolume(repoRoot);
    if (!volume) return null;
    if (await verify(volume)) return volume;
    await forget();
    return null;
  }

  // A fresh, empty volume for the project's current dependencies, owned by the sandbox user.
  async function prepare(repoRoot) {
    const key = dependencyKey(repoRoot);
    if (!key) throw volumeError("A valid package.json is required to install dependencies.", "PACKAGE_JSON_UNAVAILABLE", 409);
    const volume = dependencyVolumeName(projectId, key.hash);
    if (record()?.volume === volume) await forget();
    const removed = await docker(["volume", "rm", "--force", volume]);
    if (removed.spawnError) throw volumeError("Docker is not available for dependency installation.");
    if (removed.code !== 0) throw volumeError("The previous dependency volume is still in use. Stop Preview and try again.", "DEPENDENCY_VOLUME_IN_USE", 409);
    const created = await docker([
      "volume", "create",
      "--label", DEPENDENCY_VOLUME_MANAGED_LABEL,
      "--label", `${DEPENDENCY_VOLUME_APP_LABEL}=${projectId}`,
      "--label", `${DEPENDENCY_VOLUME_HASH_LABEL}=${key.hash}`,
      volume
    ]);
    if (created.code !== 0) throw volumeError("The dependency volume could not be created.");
    // A new volume's root belongs to root; hand it to the sandbox user (CAP_CHOWN only).
    const owned = await docker(helperArgs({ volume, image, user: "0:0", capAdd: ["CHOWN"], command: ["chown", SANDBOX_UID, "/deps"] }));
    if (owned.code !== 0) {
      await docker(["volume", "rm", "--force", volume]);
      throw volumeError("The dependency volume could not be prepared.");
    }
    return { volume, hash: key.hash, source: key.source };
  }

  // After a successful install: create the Vite cache mount point (the volume is mounted
  // read-only later), record the volume, and remove this project's older volumes.
  async function complete({ volume, hash, source }) {
    const finished = await docker(helperArgs({ volume, image, user: SANDBOX_UID, command: ["mkdir", "-p", "/deps/.vite"] }));
    if (finished.code !== 0) throw volumeError("The dependency volume could not be finalized.");
    await writeRecord({ app_id: projectId, volume, hash, source, installed_at: new Date().toISOString() });
    await removeVolumes({ keep: volume });
  }

  async function discard(volume) {
    if (!VOLUME_NAME_PATTERN.test(String(volume || ""))) return;
    if (record()?.volume === volume) await forget();
    await docker(["volume", "rm", "--force", volume]);
  }

  async function listVolumes() {
    const listed = await docker(["volume", "ls", "--quiet", "--filter", `label=${DEPENDENCY_VOLUME_APP_LABEL}=${projectId}`]);
    if (listed.spawnError === "ENOENT") return { available: false, volumes: [] };
    if (listed.code !== 0) throw volumeError("Docker could not list this project's dependency volumes.");
    const volumes = listed.stdout.split(/\r?\n/).map(line => line.trim())
      .filter(name => VOLUME_NAME_PATTERN.test(name) && name.startsWith(`feltus-deps-${projectId}-`));
    return { available: true, volumes };
  }

  // Removes this project's dependency volumes (all of them, or all but `keep`). Volumes still
  // mounted by a running container are left for the next cleanup.
  async function removeVolumes({ keep = null } = {}) {
    const { volumes } = await listVolumes();
    const removed = [];
    const inUse = [];
    for (const volume of volumes) {
      if (volume === keep) continue;
      const result = await docker(["volume", "rm", volume]);
      (result.code === 0 ? removed : inUse).push(volume);
    }
    return { removed, in_use: inUse };
  }

  // Project removal: every volume and the record. Fails (so cleanup retries) while a volume is
  // still mounted or Docker is unreachable; without a Docker CLI there are no volumes to remove.
  async function removeAll() {
    const result = await removeVolumes();
    if (result.in_use.length) throw volumeError("A dependency volume for this project is still in use.", "DEPENDENCY_VOLUME_IN_USE", 409);
    await forget();
    return result;
  }

  return { appId: projectId, record, readyVolume, verify, usableVolume, prepare, complete, discard, removeVolumes, removeAll, forget };
}
