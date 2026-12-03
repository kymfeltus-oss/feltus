import crypto from "node:crypto";
import { createFileTools } from "./file-tools.mjs";
import { EXCLUDED_PARTS } from "./local-source-seeder.mjs";
import { isSensitivePath, normalizeRelativePath, redactSecrets } from "./security.mjs";

// Browser folder bridge for hosted FELTUS CODE.
//
// The browser holds a File System Access handle to a folder on the user's computer. Text files
// are uploaded into the project's private workspace (import) and, after the agent applies
// changes, the changed files are sent back for the browser to write to disk (diff). Both
// directions use last-sync hashes so neither side silently overwrites the other's edits.
// Secret-like files never leave the user's computer, and the server never sends redacted
// content back (which would corrupt a file on disk).

export const LOCAL_SYNC_LIMITS = Object.freeze({
  filesPerRequest: 300,
  fileBytes: 512 * 1024,
  responseBytes: 1_500_000,
  workspaceFiles: 3000
});

const BACKUP_FOLDER = ".feltus-code-backups";

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function syncError(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

// Same exclusions as local source seeding and the agent tools: dependencies, build output,
// VCS metadata, secrets, and FELTUS's own backup folder are never synced.
export function syncablePath(value) {
  let relative;
  try { relative = normalizeRelativePath(value); } catch { return null; }
  relative = relative.replace(/^(?:\.\/)+/, "");
  if (!relative || relative === "." || relative.endsWith("/")) return null;
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || EXCLUDED_PARTS.has(part.toLowerCase()) || part === BACKUP_FOLDER || /^\.env/i.test(part))) return null;
  if (isSensitivePath(relative)) return null;
  return relative;
}

export function createLocalSync({ repoRoot, fileTools = createFileTools({ repoRoot }) } = {}) {
  async function current(relativePath) {
    try {
      return await fileTools.inspect(relativePath);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  // Uploads files from the user's folder. A file is written only when the workspace still
  // matches the last-synced hash (or `replace` is set for the first connection), so agent
  // changes not yet written back are reported as conflicts instead of being overwritten.
  async function importFiles({ files, replace = false } = {}) {
    if (!Array.isArray(files) || files.length < 1 || files.length > LOCAL_SYNC_LIMITS.filesPerRequest) {
      throw syncError(`Send between 1 and ${LOCAL_SYNC_LIMITS.filesPerRequest} files per request.`, "LOCAL_SYNC_INVALID");
    }
    const written = [];
    const unchanged = [];
    const conflicts = [];
    const skipped = [];
    const seen = new Set();
    for (const file of files) {
      const relativePath = syncablePath(file?.path);
      if (!relativePath || seen.has(relativePath)) { skipped.push({ path: String(file?.path || "").slice(0, 300), reason: "This path is excluded from sync." }); continue; }
      seen.add(relativePath);
      if (typeof file.content !== "string") { skipped.push({ path: relativePath, reason: "Only text files are synced." }); continue; }
      if (Buffer.byteLength(file.content) > LOCAL_SYNC_LIMITS.fileBytes) { skipped.push({ path: relativePath, reason: "File is larger than the sync limit." }); continue; }
      if (redactSecrets(file.content) !== file.content) { skipped.push({ path: relativePath, reason: "Contains secret-like values; it stays on your computer." }); continue; }
      const contentHash = sha256(file.content);
      const base = typeof file.base_sha256 === "string" && file.base_sha256 ? file.base_sha256 : null;
      const existing = await current(relativePath);
      if (existing && existing.sha256 === contentHash) { unchanged.push({ path: relativePath, sha256: contentHash }); continue; }
      if (!existing) {
        if (base && !replace) { conflicts.push({ path: relativePath, reason: "Deleted in FELTUS since the last sync." }); continue; }
        await fileTools.createFile(relativePath, file.content);
        written.push({ path: relativePath, sha256: contentHash, created: true });
        continue;
      }
      if (!replace && existing.sha256 !== base) { conflicts.push({ path: relativePath, reason: "Changed in FELTUS since the last sync. Write FELTUS changes to your folder first." }); continue; }
      await fileTools.write(relativePath, file.content, { expectedSha256: existing.sha256 });
      written.push({ path: relativePath, sha256: contentHash });
    }
    return { written, unchanged, conflicts, skipped };
  }

  async function workspaceFiles() {
    const found = [];
    const queue = ["."];
    let truncated = false;
    while (queue.length) {
      const directory = queue.shift();
      let entries;
      try { entries = await fileTools.list(directory); } catch { continue; }
      for (const entry of entries) {
        if (!syncablePath(entry.path) && entry.type === "file") continue;
        if (entry.type === "directory") {
          const parts = entry.path.split("/");
          if (!parts.some(part => EXCLUDED_PARTS.has(part.toLowerCase()) || part === BACKUP_FOLDER)) queue.push(entry.path);
        } else {
          found.push(entry.path);
          if (found.length >= LOCAL_SYNC_LIMITS.workspaceFiles) { truncated = true; break; }
        }
      }
      if (truncated) break;
    }
    return { files: found.sort(), truncated };
  }

  // Files the browser must write to the user's folder: workspace files whose hash differs from
  // the browser's manifest (last-synced hashes), plus manifest files deleted in the workspace.
  // Paginated by bytes; never returns redacted (secret-bearing) content.
  async function diff({ manifest = {}, offset = 0 } = {}) {
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw syncError("A manifest object is required.", "LOCAL_SYNC_INVALID");
    const { files, truncated } = await workspaceFiles();
    const present = new Set(files);
    const changed = [];
    const skipped = [];
    let bytes = 0;
    let index = Math.max(0, Math.trunc(Number(offset) || 0));
    for (; index < files.length; index += 1) {
      const relativePath = files[index];
      const file = await current(relativePath);
      if (!file) continue;
      const base = typeof manifest[relativePath] === "string" ? manifest[relativePath] : null;
      if (base === file.sha256) continue;
      if (file.redacted) { skipped.push({ path: relativePath, reason: "Contains secret-like values; not written back." }); continue; }
      const size = Buffer.byteLength(file.content);
      if (changed.length && bytes + size > LOCAL_SYNC_LIMITS.responseBytes) break;
      bytes += size;
      changed.push({ path: relativePath, sha256: file.sha256, base_sha256: base, content: file.content });
    }
    const deleted = index >= files.length
      ? Object.keys(manifest).map(syncablePath).filter(Boolean).filter(relativePath => !present.has(relativePath)).map(relativePath => ({ path: relativePath, base_sha256: manifest[relativePath] }))
      : [];
    return { changed, deleted, skipped, next_offset: index < files.length ? index : null, workspace_truncated: truncated };
  }

  async function isEmpty() {
    const { files } = await workspaceFiles();
    return files.length === 0;
  }

  return { importFiles, diff, workspaceFiles, isEmpty };
}
