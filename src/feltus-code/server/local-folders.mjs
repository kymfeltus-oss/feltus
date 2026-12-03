import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { replaceFileAtomically } from "./change-set.mjs";
import { EXCLUDED_PARTS, canonicalDirectory, comparable, isInside, isSamePath } from "./local-source-seeder.mjs";

// FELTUS CODE local folders (local development only).
//
// When FELTUS runs on the developer's own machine, a project can be linked to a folder on the
// local drive so the agent reads and edits it in place, like a desktop coding agent. Access is
// limited to approved root folders (FELTUS_CODE_LOCAL_ROOTS); every resolution is canonical
// (no symlinks), must stay inside an approved root, and must not overlap FELTUS's own storage.
// All edits still go through the change-set lifecycle (backups, undo tokens, locks, approval
// modes). This is never enabled in production.

const APP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BROWSE_ENTRIES = 300;

function folderError(message, code, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

// FELTUS_CODE_LOCAL_ROOTS: absolute folders separated by ";" or newlines (Windows paths
// contain ":" so ":" is not a separator).
export function parseLocalRoots(value) {
  return [...new Set(String(value || "")
    .split(/[;\n]+/)
    .map(item => item.trim())
    .filter(Boolean)
    .filter(item => path.isAbsolute(item))
    .map(item => path.resolve(item)))];
}

export function isLocalFolderAccessEnabled({ environment, localDevMode, roots } = {}) {
  return String(environment || "").trim().toLowerCase() === "development" && localDevMode === true && Array.isArray(roots) && roots.length > 0;
}

function isFilesystemRoot(value) {
  const resolved = path.resolve(value);
  return path.dirname(resolved) === resolved;
}

export function createLocalFolderRegistry({ roots = [], protectedRoots = [], storagePath, enabled = false } = {}) {
  if (!storagePath) throw new Error("Local folder registry requires a storage path.");
  let links = null;

  async function load() {
    if (links) return links;
    try {
      const parsed = JSON.parse(await fs.readFile(storagePath, "utf8"));
      links = parsed && typeof parsed === "object" && parsed.links && typeof parsed.links === "object" ? parsed.links : {};
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      links = {};
    }
    return links;
  }

  async function persist() {
    await fs.mkdir(path.dirname(storagePath), { recursive: true, mode: 0o700 });
    const temporary = `${storagePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ version: 1, links }), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await replaceFileAtomically(temporary, storagePath);
  }

  function requireEnabled() {
    if (!enabled) throw folderError("Local folder access is available only when FELTUS runs locally in development mode with FELTUS_CODE_LOCAL_ROOTS set.", "LOCAL_FOLDERS_DISABLED", 404);
  }

  // Approved roots that exist, are canonical, are not a drive/filesystem root unless listed
  // explicitly, and do not overlap FELTUS storage or workspaces.
  async function approvedRoots() {
    const approved = [];
    for (const root of roots) {
      try {
        const canonical = await canonicalDirectory(root, "LOCAL_ROOT_UNAVAILABLE", "Approved local root is unavailable.");
        // A root inside FELTUS storage is never usable. A root that merely contains a protected
        // folder (e.g. the user's home containing the FELTUS install) stays usable; linking the
        // protected folder or any parent of it is refused in resolveFolder.
        if (protectedRoots.some(item => isInside(item, canonical))) continue;
        approved.push(canonical);
      } catch {}
    }
    return approved;
  }

  // Resolves a requested absolute folder to a canonical path inside an approved root.
  // forLink=false is used for browsing: it may pass through a parent of a protected folder to
  // reach project folders below it. Linking (forLink=true) refuses protected folders and any
  // folder that contains one.
  async function resolveFolder(requested, { forLink = true } = {}) {
    requireEnabled();
    const raw = String(requested || "").trim();
    if (!raw || !path.isAbsolute(raw) || raw.includes("\0")) throw folderError("Choose an absolute folder path inside an approved local root.", "LOCAL_FOLDER_INVALID", 400);
    const canonical = await canonicalDirectory(raw, "LOCAL_FOLDER_UNAVAILABLE", "The folder does not exist, is not a directory, or is reached through a link.");
    const approved = await approvedRoots();
    const root = approved.find(item => isInside(item, canonical));
    if (!root) throw folderError("That folder is outside the approved local roots (FELTUS_CODE_LOCAL_ROOTS).", "LOCAL_FOLDER_NOT_ALLOWED", 403);
    if (protectedRoots.some(item => isInside(item, canonical) || (forLink && isInside(canonical, item)))) {
      throw folderError("FELTUS storage and workspace folders cannot be linked.", "LOCAL_FOLDER_PROTECTED", 403);
    }
    if (isFilesystemRoot(canonical) && !roots.some(item => isSamePath(item, canonical))) {
      throw folderError("A whole drive cannot be linked as a project.", "LOCAL_FOLDER_NOT_ALLOWED", 403);
    }
    // Every path segment below the root must be a regular, non-excluded directory.
    const relative = path.relative(root, canonical);
    for (const part of relative ? relative.split(path.sep) : []) {
      if (EXCLUDED_PARTS.has(part.toLowerCase()) || part === ".feltus-code-backups") {
        throw folderError(`Folders inside "${part}" cannot be linked as a project.`, "LOCAL_FOLDER_NOT_ALLOWED", 403);
      }
    }
    return { path: canonical, root };
  }

  async function describe(folder) {
    const [git, packageJson] = await Promise.all([
      fs.lstat(path.join(folder, ".git")).then(stat => stat.isDirectory() || stat.isFile()).catch(() => false),
      fs.lstat(path.join(folder, "package.json")).then(stat => stat.isFile()).catch(() => false)
    ]);
    return { git, package_json: packageJson };
  }

  // Lists approved roots, or the child folders of a folder inside an approved root.
  async function browse(requested = null) {
    requireEnabled();
    if (!requested) {
      const approved = await approvedRoots();
      return { path: null, parent: null, entries: await Promise.all(approved.map(async root => ({ name: root, path: root, root: true, ...(await describe(root)) }))) };
    }
    const { path: folder, root } = await resolveFolder(requested, { forLink: false });
    const entries = [];
    for (const entry of (await fs.readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (EXCLUDED_PARTS.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) continue;
      const child = path.join(folder, entry.name);
      if (protectedRoots.some(item => isInside(item, child))) continue;
      entries.push({ name: entry.name, path: child, ...(await describe(child)) });
      if (entries.length >= MAX_BROWSE_ENTRIES) break;
    }
    return { path: folder, parent: isSamePath(folder, root) ? null : path.dirname(folder), root, ...(await describe(folder)), entries };
  }

  async function link(appId, requested, { actorId } = {}) {
    requireEnabled();
    if (!APP_ID_PATTERN.test(String(appId || ""))) throw folderError("A valid FELTUS app is required.", "INVALID_PROJECT_ID", 400);
    const { path: folder } = await resolveFolder(requested);
    const current = await load();
    const owner = Object.entries(current).find(([otherApp, record]) => otherApp !== appId && comparable(record.path) === comparable(folder));
    if (owner) throw folderError("That folder is already linked to another FELTUS project.", "LOCAL_FOLDER_IN_USE", 409);
    current[appId] = { path: folder, actor_id: actorId || null, linked_at: new Date().toISOString() };
    await persist();
    return { app_id: appId, path: folder, ...(await describe(folder)) };
  }

  async function unlink(appId) {
    requireEnabled();
    const current = await load();
    const existed = Boolean(current[appId]);
    delete current[appId];
    if (existed) await persist();
    return { app_id: appId, unlinked: existed };
  }

  // The linked folder for an app (null when none). Re-validated on every use so a moved,
  // deleted, or no-longer-approved folder is reported instead of silently used.
  async function linkedFolder(appId) {
    if (!enabled) return null;
    const record = (await load())[appId];
    if (!record) return null;
    try {
      const { path: folder } = await resolveFolder(record.path);
      return { path: folder, linked_at: record.linked_at, available: true };
    } catch (error) {
      return { path: record.path, linked_at: record.linked_at, available: false, code: error?.code || "LOCAL_FOLDER_UNAVAILABLE", message: error?.message || "The linked folder is unavailable." };
    }
  }

  // Synchronous view of the persisted links (call load() once at startup).
  function cachedPath(appId) {
    return enabled && links?.[appId]?.path ? links[appId].path : null;
  }

  return { enabled, load, approvedRoots, resolveFolder, browse, link, unlink, linkedFolder, cachedPath };
}
