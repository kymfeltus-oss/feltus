import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ensureBackupIgnored, replaceFileAtomically } from "./change-set.mjs";
import { assertNoSymlinkTraversal, resolveInside } from "./security.mjs";

// Durable FELTUS CODE agent executions.
//
// Each execution checkpoint lives in the project's private, git-excluded backup folder
// (`.feltus-code-backups/executions/<id>.json`, mode 0600) next to the existing undo
// snapshots. Workspace tools never list, read, or write that folder, and every lookup is
// scoped to one project's repoRoot, so an execution can only be resumed inside the project
// that created it and only by the actor who started it.

const EXECUTIONS_FOLDER = ".feltus-code-backups/executions";
const LOCK_FILE = ".feltus-code-backups/.mutation.lock";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANCE_ID = crypto.randomUUID();
// Read-modify-write operations on one execution are serialized in-process so a lease
// heartbeat can never overwrite a newer checkpoint written by the running loop.
const writeQueues = new Map();
function serialized(key, task) {
  const previous = writeQueues.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  writeQueues.set(key, next);
  next.finally(() => { if (writeQueues.get(key) === next) writeQueues.delete(key); }).catch(() => {});
  return next;
}

export const EXECUTION_SCHEMA_VERSION = 1;
export const TERMINAL_EXECUTION_STATUSES = Object.freeze(["completed", "cancelled", "failed"]);
export const RESUMABLE_EXECUTION_STATUSES = Object.freeze(["interrupted", "blocked", "awaiting_approval"]);
export const EXECUTION_RETENTION = Object.freeze({ maxRecords: 50, maxAgeMs: 14 * 24 * 60 * 60 * 1000 });

function fail(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

export function assertExecutionId(executionId) {
  if (!UUID.test(String(executionId || ""))) throw fail("A valid execution ID is required.", "INVALID_EXECUTION_ID", 400);
  return String(executionId).toLowerCase();
}

async function ensureFolder(repoRoot, relative) {
  await ensureBackupIgnored(repoRoot);
  await assertNoSymlinkTraversal(repoRoot, relative);
  await fs.mkdir(resolveInside(repoRoot, relative), { recursive: true, mode: 0o700 });
  await assertNoSymlinkTraversal(repoRoot, relative);
  return resolveInside(repoRoot, relative);
}

async function writeJsonAtomically(target, value) {
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await replaceFileAtomically(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export function createExecutionStore({ repoRoot, leaseMs = 120000, now = () => Date.now(), instanceId = INSTANCE_ID } = {}) {
  if (!repoRoot) throw new Error("Execution store requires a repository root.");

  async function filePath(executionId) {
    const folder = await ensureFolder(repoRoot, EXECUTIONS_FOLDER);
    return path.join(folder, `${assertExecutionId(executionId)}.json`);
  }

  async function read(executionId) {
    try {
      return JSON.parse(await fs.readFile(await filePath(executionId), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
  }

  function leaseActive(record) {
    return Boolean(record?.lease?.expires_at && Date.parse(record.lease.expires_at) > now());
  }

  // Status as observed now: a running execution whose lease lapsed (server restart,
  // crashed process) is reported as interrupted and becomes resumable.
  function effectiveStatus(record) {
    if (!record) return null;
    if (record.status === "running" && !leaseActive(record)) return "interrupted";
    return record.status;
  }

  function authorize(record, { actorId, appId }) {
    if (!record) throw fail("Execution was not found.", "EXECUTION_NOT_FOUND", 404);
    if (appId && record.app_id !== appId) throw fail("Execution was not found.", "EXECUTION_NOT_FOUND", 404);
    if (!actorId || record.actor_id !== actorId) throw fail("Execution was not found.", "EXECUTION_NOT_FOUND", 404);
    return record;
  }

  async function save(record) {
    const next = { ...record, schema: EXECUTION_SCHEMA_VERSION, updated_at: new Date(now()).toISOString() };
    await writeJsonAtomically(await filePath(next.execution_id), next);
    return next;
  }

  function newLease() {
    return { holder: instanceId, token: crypto.randomUUID(), expires_at: new Date(now() + leaseMs).toISOString() };
  }

  async function create({ executionId = crypto.randomUUID(), appId, ownerId, actorId, threadId = null, prompt, approvalMode, approvedPlan = null, model = null }) {
    const id = assertExecutionId(executionId);
    if (await read(id)) throw fail("Execution already exists.", "EXECUTION_EXISTS", 409);
    const timestamp = new Date(now()).toISOString();
    return save({
      execution_id: id,
      app_id: appId,
      owner_id: ownerId,
      actor_id: actorId,
      thread_id: threadId,
      prompt: String(prompt || "").slice(0, 8000),
      approval_mode: approvalMode,
      ...(approvedPlan ? { approved_plan: approvedPlan } : {}),
      model,
      status: "running",
      stage: "starting",
      created_at: timestamp,
      lease: newLease(),
      checkpoint: null,
      result: null,
      applied: null,
      error: null,
      history: [{ status: "running", at: timestamp }]
    });
  }

  // Takes the execution lease for a resume. A live lease held elsewhere blocks it; an
  // expired lease (restart/crash) is recoverable. Terminal executions are not resumable.
  async function acquire(executionId, { actorId, appId }) {
    return serialized(`${repoRoot}:${executionId}`, () => acquireNow(executionId, { actorId, appId }));
  }

  async function acquireNow(executionId, { actorId, appId }) {
    const record = authorize(await read(executionId), { actorId, appId });
    if (leaseActive(record) && record.status === "running") throw fail("This execution is already running.", "EXECUTION_IN_PROGRESS", 409);
    if (TERMINAL_EXECUTION_STATUSES.includes(record.status)) throw fail(`This execution is ${record.status} and cannot be resumed.`, "EXECUTION_NOT_RESUMABLE", 409);
    const timestamp = new Date(now()).toISOString();
    return save({ ...record, status: "running", stage: "resuming", cancel_requested: false, lease: newLease(), history: [...(record.history || []).slice(-30), { status: "running", at: timestamp, resumed: true }] });
  }

  async function checkpoint(executionId, update, options = {}) {
    return serialized(`${repoRoot}:${executionId}`, () => checkpointNow(executionId, update, options));
  }

  // Extends the lease of a running execution held by this process (heartbeat during long
  // model calls). Never changes status or checkpoint contents.
  async function renewLease(executionId) {
    return serialized(`${repoRoot}:${executionId}`, async () => {
      const record = await read(executionId);
      if (!record || record.status !== "running" || record.lease?.holder !== instanceId) return record;
      return save({ ...record, lease: newLease() });
    });
  }

  // Durable cancel request: the instance holding the lease sees it on its next heartbeat and
  // aborts the run. Never changes the lease or status here.
  async function requestCancel(executionId) {
    return serialized(`${repoRoot}:${executionId}`, async () => {
      const record = await read(executionId);
      if (!record) return null;
      return save({ ...record, cancel_requested: true, cancel_requested_at: new Date(now()).toISOString() });
    });
  }

  async function checkpointNow(executionId, update, { lease = true } = {}) {
    const record = await read(executionId);
    if (!record) throw fail("Execution was not found.", "EXECUTION_NOT_FOUND", 404);
    const status = update.status || record.status;
    const timestamp = new Date(now()).toISOString();
    return save({
      ...record,
      ...update,
      status,
      lease: lease && status === "running" ? newLease() : null,
      history: status !== record.status ? [...(record.history || []).slice(-30), { status, at: timestamp }] : record.history
    });
  }

  async function list({ actorId, appId, threadId = null, limit = 20 } = {}) {
    const folder = await ensureFolder(repoRoot, EXECUTIONS_FOLDER);
    const names = (await fs.readdir(folder)).filter(name => /^[0-9a-f-]{36}\.json$/i.test(name));
    const records = [];
    for (const name of names) {
      try {
        const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"));
        if (record.actor_id !== actorId || (appId && record.app_id !== appId) || (threadId && record.thread_id !== threadId)) continue;
        records.push(record);
      } catch {}
    }
    return records
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
      .slice(0, Math.min(Math.max(Number(limit) || 20, 1), 50));
  }

  // Bounded retention (checkpoints hold staged source): anything older than maxAgeMs is
  // removed unless it is running under a live lease, and beyond the newest maxRecords only
  // terminal executions are removed, so recent resumable work is kept.
  async function prune({ maxRecords = EXECUTION_RETENTION.maxRecords, maxAgeMs = EXECUTION_RETENTION.maxAgeMs } = {}) {
    const folder = await ensureFolder(repoRoot, EXECUTIONS_FOLDER);
    const entries = [];
    for (const name of (await fs.readdir(folder)).filter(item => /^[0-9a-f-]{36}\.json$/i.test(item))) {
      try {
        const record = JSON.parse(await fs.readFile(path.join(folder, name), "utf8"));
        entries.push({ name, record });
      } catch {
        entries.push({ name, record: null });
      }
    }
    entries.sort((a, b) => String(b.record?.updated_at || "").localeCompare(String(a.record?.updated_at || "")));
    const removed = [];
    entries.forEach((entry, index) => {
      const age = now() - Date.parse(entry.record?.updated_at || 0);
      const terminal = !entry.record || TERMINAL_EXECUTION_STATUSES.includes(entry.record.status);
      const live = entry.record?.status === "running" && leaseActive(entry.record);
      if ((!live && age > maxAgeMs) || (index >= maxRecords && terminal)) removed.push(entry.name);
    });
    for (const name of removed) await fs.rm(path.join(folder, name), { force: true });
    return removed.length;
  }

  return { read, save, create, acquire, checkpoint, renewLease, requestCancel, list, prune, authorize, effectiveStatus, leaseActive, instanceId, leaseMs };
}

// Project-scoped mutation lock shared by Apply, Undo, and agent auto-apply. It is a lock
// file (cross-process, restart-safe) with an expiry so a crashed holder cannot block the
// project forever.
export async function withProjectMutationLock(repoRoot, task, { timeoutMs = 15000, staleMs = 120000, pollMs = 50, owner = "mutation" } = {}) {
  await ensureFolder(repoRoot, ".feltus-code-backups");
  const lockPath = resolveInside(repoRoot, LOCK_FILE);
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fs.writeFile(lockPath, JSON.stringify({ token, owner, holder: INSTANCE_ID, expires_at: new Date(Date.now() + staleMs).toISOString() }), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let current = null;
      try { current = JSON.parse(await fs.readFile(lockPath, "utf8")); } catch {}
      if (!current || Date.parse(current.expires_at || 0) < Date.now()) {
        await fs.rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw fail("Another change is being applied to this project. Try again in a moment.", "PROJECT_MUTATION_LOCKED", 409);
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
  try {
    return await task();
  } finally {
    try {
      const current = JSON.parse(await fs.readFile(lockPath, "utf8"));
      if (current.token === token) await fs.rm(lockPath, { force: true });
    } catch {}
  }
}
