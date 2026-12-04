import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { assertNoSymlinkTraversal, isSensitivePath, normalizeRelativePath, redactSecrets } from "./security.mjs";
import { SANDBOX_NPM_GLOBALCONFIG, SANDBOX_NPM_USERCONFIG, dependenciesNotInstalledError, inspectDependencies } from "./task-runner.mjs";
import { DEFAULT_PREVIEW_MEMORY, STATIC_PREVIEW_ROOTS, frameworkPreviewEntries, matchFrameworkPreviewScript, normalizeScriptValue } from "./preview-scripts.mjs";

const DEFAULT_IMAGE = "node:22-alpine";
const IMAGE_PATTERN = /^node:22(?:\.[0-9]+)?-alpine[\w.-]*(?:@sha256:[a-f0-9]{64})?$/i;
const APP_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOCKER_COMMAND_TIMEOUT_MS = 15000;
const IMAGE_PULL_TIMEOUT_MS = 180000;
const MAX_SNAPSHOT_FILES = 15000;
const MAX_SNAPSHOT_BYTES = 250 * 1024 * 1024;

const PREVIEW_PROXY_SCRIPT = `
const http = require("node:http");
const host = process.env.FELTUS_UPSTREAM_HOST;
const upstreamPort = Number(process.env.FELTUS_UPSTREAM_PORT);
const port = Number(process.env.PORT);
const allowedRequestHeaders = new Set(["accept", "accept-language", "content-type", "content-length", "range", "if-none-match", "if-modified-since"]);
const allowedResponseHeaders = new Set(["content-type", "content-length", "content-encoding", "cache-control", "etag", "last-modified", "location", "accept-ranges"]);

const server = http.createServer((incoming, outgoing) => {
  const method = String(incoming.method || "GET").toUpperCase();

  if (method !== "GET" && method !== "HEAD") {
    incoming.resume();
    outgoing.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    outgoing.end("Preview accepts read-only requests.");
    return;
  }

  let target;
  try {
    target = new URL(incoming.url || "/", "http://preview.local");
  } catch {
    outgoing.writeHead(400);
    outgoing.end();
    return;
  }

  const headers = {};
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (allowedRequestHeaders.has(key.toLowerCase()) && typeof value === "string") {
      headers[key] = value;
    }
  }

  const request = http.request({
    hostname: host,
    port: upstreamPort,
    path: target.pathname + target.search,
    method,
    headers
  }, response => {
    const responseHeaders = {};

    for (const [key, value] of Object.entries(response.headers)) {
      if (allowedResponseHeaders.has(key.toLowerCase()) && value !== undefined) {
        responseHeaders[key] = value;
      }
    }

    outgoing.writeHead(response.statusCode || 502, responseHeaders);
    response.pipe(outgoing);
  });

  request.once("error", () => {
    if (!outgoing.headersSent) {
      // Marks the proxy's own answer (the app is not listening yet). Upstream headers are
      // allowlisted above, so the project can never send this header itself.
      outgoing.writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-feltus-preview-proxy": "upstream-unavailable" });
    }
    outgoing.end("Preview is starting or has stopped.");
  });

  request.end();
});

server.on("upgrade", (_request, socket) => {
  socket.end("HTTP/1.1 501 Not Implemented\\r\\nConnection: close\\r\\n\\r\\n");
});

server.listen(port, "0.0.0.0");

// Optional relay to exactly one registered address (the project's Supabase). The app container
// has no outbound network; its /etc/hosts maps that one hostname to this container.
const relayPort = Number(process.env.FELTUS_RELAY_LISTEN_PORT || 0);
if (relayPort) {
  const net = require("node:net");
  const relayHost = process.env.FELTUS_RELAY_UPSTREAM_HOST;
  const relayUpstreamPort = Number(process.env.FELTUS_RELAY_UPSTREAM_PORT);
  net.createServer(client => {
    const upstream = net.connect(relayUpstreamPort, relayHost);
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on("error", close);
    upstream.on("error", close);
    client.pipe(upstream);
    upstream.pipe(client);
  }).listen(relayPort, "0.0.0.0");
}
`;

const STATIC_PREVIEW_SCRIPT = `
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const workspace = "/workspace";
const configuredRoot = process.env.FELTUS_STATIC_ROOT || ".";
const root = path.resolve(workspace, configuredRoot);
const port = Number(process.env.PORT);

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

function inside(base, target) {
  const relative = path.relative(base, target);
  return relative === "" ||
    (!relative.startsWith(".." + path.sep) &&
     relative !== ".." &&
     !path.isAbsolute(relative));
}

http.createServer((req, res) => {
  const method = String(req.method || "GET").toUpperCase();

  if (method !== "GET" && method !== "HEAD") {
    req.resume();
    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    res.end("Preview accepts read-only requests.");
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(
      new URL(req.url || "/", "http://preview.local").pathname
    );
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }

  if (pathname === "/") pathname = "/index.html";

  let target = path.resolve(root, "." + pathname);

  if (!inside(root, target)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let stat;
  try {
    stat = fs.statSync(target);
  } catch {}

  if (stat?.isDirectory()) {
    target = path.join(target, "index.html");
    try { stat = fs.statSync(target); } catch { stat = null; }
  }

  if (!stat?.isFile()) {
    const fallback = path.join(root, "index.html");
    try {
      const fallbackStat = fs.statSync(fallback);
      if (fallbackStat.isFile()) {
        target = fallback;
        stat = fallbackStat;
      }
    } catch {}
  }

  if (!stat?.isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  res.writeHead(200, {
    "content-type": mime[path.extname(target).toLowerCase()] || "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });

  if (method === "HEAD") {
    res.end();
    return;
  }

  fs.createReadStream(target).pipe(res);
}).listen(port, "0.0.0.0");
`;

function runnerError(message, code = "PREVIEW_RUNNER_UNAVAILABLE", status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function comparable(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function trimOutput(value) {
  return redactSecrets(String(value || "")).slice(-4000);
}

function runDocker(command, args, { spawnImpl, timeoutMs = DOCKER_COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    try {
      child = spawnImpl(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish(runnerError(`Docker could not start: ${redactSecrets(error.message)}`));
      return;
    }
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(runnerError("Docker did not respond before the runner limit."));
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", chunk => { stdout = `${stdout}${chunk}`.slice(-12000); });
    child.stderr?.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-12000); });
    child.once("error", error => finish(runnerError(`Docker could not start: ${redactSecrets(error.message)}`)));
    child.once("close", code => finish(null, { code, stdout: trimOutput(stdout), stderr: trimOutput(stderr) }));
  });
}

function assertAllowedCommand(request) {
  const { command, args = [], port } = request;
  const scriptName = request.scriptName || request.script;
  const expectedPort = String(port);
  if (command === "feltus-static" && scriptName === "static") {
    const staticRoot = STATIC_PREVIEW_ROOTS.find(root => root === request.staticRoot) || null;
    if (!staticRoot) {
      throw runnerError("Static Preview root is invalid.", "PREVIEW_COMMAND_UNSAFE", 409);
    }
    return {
      command: "node",
      args: ["-e", STATIC_PREVIEW_SCRIPT],
      staticRoot
    };
  }

  if (command === "npm") {
    for (const framework of frameworkPreviewEntries(scriptName)) {
      const expected = ["run", scriptName, "--ignore-scripts", "--", ...framework.previewArgs(expectedPort)];
      if (JSON.stringify(args) === JSON.stringify(expected)) return { command, args: expected, memory: framework.memory };
    }
  }
  if (command === "node" && scriptName === "dev" && args.length === 1) {
    let entry;
    try {
      entry = normalizeRelativePath(args[0]);
    } catch {
      throw runnerError("Preview entry must stay inside this project.", "PREVIEW_COMMAND_UNSAFE", 409);
    }
    if (!/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs)$/i.test(entry)) {
      throw runnerError("Preview supports only a project JavaScript entry file.", "PREVIEW_COMMAND_UNSUPPORTED", 409);
    }
    return { command, args: [entry] };
  }
  throw runnerError("This project's preview command is not on the safe list.", "PREVIEW_COMMAND_UNSUPPORTED", 409);
}

async function assertSnapshotScript(snapshot, request, runSpec) {
  if (runSpec.staticRoot) {
    const indexPath =
      runSpec.staticRoot === "."
        ? "index.html"
        : `${runSpec.staticRoot}/index.html`;

    await assertNoSymlinkTraversal(snapshot, indexPath);
    const indexStat = await fs.stat(path.join(snapshot, indexPath)).catch(() => null);

    if (!indexStat?.isFile()) {
      throw runnerError(
        "Static Preview index.html is missing from the safe project copy.",
        "PREVIEW_ENTRY_UNAVAILABLE",
        409
      );
    }

    return;
  }

  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(snapshot, "package.json"), "utf8"));
  } catch {
    throw runnerError("Preview needs a valid package.json in this project.", "PREVIEW_PACKAGE_UNAVAILABLE", 409);
  }
  const scriptName = request.scriptName || request.script;
  const scriptValue = normalizeScriptValue(manifest?.scripts?.[scriptName]);
  const port = String(request.port);
  let valid = false;
  if (runSpec.command === "node") {
    valid = scriptValue === `node ${runSpec.args[0]}`;
  } else {
    // Re-check the script in the snapshot that will actually run: it must still be the framework
    // command (plus only safe CLI flags) that produced exactly these launcher arguments.
    const framework = matchFrameworkPreviewScript(scriptName, scriptValue);
    if (framework) {
      const expected = ["run", scriptName, "--ignore-scripts", "--", ...framework.previewArgs(port)];
      valid = JSON.stringify(runSpec.args) === JSON.stringify(expected) && runSpec.memory === framework.memory;
    }
  }
  if (!valid) throw runnerError("This project's preview command is not on the safe list.", "PREVIEW_COMMAND_UNSUPPORTED", 409);
  if (runSpec.command === "node") {
    const entryStat = await fs.stat(path.join(snapshot, runSpec.args[0])).catch(() => null);
    if (!entryStat?.isFile()) throw runnerError("Preview entry file is missing from the safe project copy.", "PREVIEW_ENTRY_UNAVAILABLE", 409);
  }
}

async function validateWorkspace({ workspaceRoot, appId, repoRoot, linkedRoot = null }) {
  if (!APP_ID_PATTERN.test(String(appId || ""))) {
    throw runnerError("Preview requires a valid project ID.", "INVALID_PROJECT_ID", 400);
  }
  if (linkedRoot) {
    // An approved local folder (validated by the server's local-folder registry) is only ever
    // copied into the scratch snapshot; the container never mounts it directly.
    if (comparable(repoRoot) !== comparable(linkedRoot)) {
      throw runnerError("Preview workspace is outside this project.", "PREVIEW_WORKSPACE_UNSAFE", 409);
    }
    const realLinked = await fs.realpath(linkedRoot).catch(() => {
      throw runnerError("This project's linked folder is missing.", "PREVIEW_WORKSPACE_UNAVAILABLE", 409);
    });
    if (comparable(realLinked) !== comparable(linkedRoot)) {
      throw runnerError("The linked folder cannot be reached through another link.", "PREVIEW_WORKSPACE_UNSAFE", 409);
    }
    if (!(await fs.stat(realLinked)).isDirectory()) throw runnerError("This project's linked folder is unavailable.", "PREVIEW_WORKSPACE_UNAVAILABLE", 409);
    return realLinked;
  }
  const base = path.resolve(workspaceRoot || "");
  const expected = path.resolve(base, appId);
  if (!workspaceRoot || comparable(repoRoot) !== comparable(expected)) {
    throw runnerError("Preview workspace is outside this project.", "PREVIEW_WORKSPACE_UNSAFE", 409);
  }
  await assertNoSymlinkTraversal(base, appId);
  const realRoot = await fs.realpath(repoRoot).catch(() => {
    throw runnerError("This project's workspace is missing.", "PREVIEW_WORKSPACE_UNAVAILABLE", 409);
  });
  if (comparable(realRoot) !== comparable(expected)) {
    throw runnerError("Preview workspace cannot use a linked folder.", "PREVIEW_WORKSPACE_UNSAFE", 409);
  }
  const stat = await fs.stat(realRoot);
  if (!stat.isDirectory()) throw runnerError("This project's workspace is unavailable.", "PREVIEW_WORKSPACE_UNAVAILABLE", 409);
  return realRoot;
}

async function createWorkspaceSnapshot({ repoRoot, workspaceRoot, scratchRoot, token }) {
  const safeScratchRoot = path.resolve(scratchRoot || "");
  if (!scratchRoot || !isInside(workspaceRoot, safeScratchRoot) || safeScratchRoot === path.resolve(workspaceRoot)) {
    throw runnerError("Preview scratch folder is invalid.", "PREVIEW_WORKSPACE_UNSAFE", 409);
  }
  await fs.mkdir(safeScratchRoot, { recursive: true, mode: 0o700 });
  const realScratchRoot = await fs.realpath(safeScratchRoot);
  if (comparable(realScratchRoot) !== comparable(safeScratchRoot)) {
    throw runnerError("Preview scratch folder cannot use a linked directory.", "PREVIEW_WORKSPACE_UNSAFE", 409);
  }
  const snapshot = path.join(realScratchRoot, `preview-${token}`);
  if (path.dirname(snapshot) !== realScratchRoot) throw runnerError("Preview snapshot path is invalid.", "PREVIEW_WORKSPACE_UNSAFE", 409);
  await fs.mkdir(snapshot, { mode: 0o700 });
  let fileCount = 0;
  let byteCount = 0;

  async function copyDirectory(sourceDir, targetDir, relativeDir = "") {
    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (isSensitivePath(relative)) continue;
      // Installed packages are mounted read-only instead of copied (see previewDependencyMount).
      if (relative === "node_modules") continue;
      const source = path.join(sourceDir, entry.name);
      const target = path.join(targetDir, entry.name);
      const stat = await fs.lstat(source);
      if (stat.isSymbolicLink()) {
        const linkTarget = await fs.readlink(source);
        if (path.isAbsolute(linkTarget) || /^[a-z]:[\\/]/i.test(linkTarget)) {
          throw runnerError("Preview cannot include a link that points outside the project.", "PREVIEW_SYMLINK_UNSAFE", 409);
        }
        const realLinkTarget = await fs.realpath(source).catch(() => null);
        if (!realLinkTarget || !isInside(repoRoot, realLinkTarget)) {
          throw runnerError("Preview cannot include a link that points outside the project.", "PREVIEW_SYMLINK_UNSAFE", 409);
        }
        const linkType = process.platform === "win32" ? ((await fs.stat(source)).isDirectory() ? "junction" : "file") : undefined;
        await fs.symlink(linkTarget, target, linkType);
        continue;
      }
      if (stat.isDirectory()) {
        await fs.mkdir(target, { mode: 0o700 });
        await copyDirectory(source, target, relative);
        continue;
      }
      if (!stat.isFile()) throw runnerError("Preview found an unsupported file type in this project.", "PREVIEW_FILE_UNSUPPORTED", 409);
      fileCount += 1;
      byteCount += stat.size;
      if (fileCount > MAX_SNAPSHOT_FILES || byteCount > MAX_SNAPSHOT_BYTES) {
        throw runnerError("This project is too large to copy into a safe preview.", "PREVIEW_WORKSPACE_TOO_LARGE", 413);
      }
      await fs.copyFile(source, target);
    }
  }

  try {
    await copyDirectory(repoRoot, snapshot);
    return snapshot;
  } catch (error) {
    await fs.rm(snapshot, { recursive: true, force: true });
    throw error;
  }
}

const VITE_CACHE_TMPFS = ["--mount", "type=tmpfs,destination=/workspace/node_modules/.vite,tmpfs-size=268435456"];

// Installed dependencies mounted read-only at /workspace/node_modules, so large installs never
// count against the snapshot limits and Preview can never modify them. Preferred: the project's
// dependency volume (a native Docker filesystem, far faster than a host bind mount on Docker
// Desktop), verified to exist first. Otherwise the project's own node_modules; only a real
// directory inside the project qualifies, a link is ignored. Vite writes its dependency cache
// under node_modules/.vite, so that one path gets a container-private tmpfs.
async function previewDependencyMount({ repoRoot, snapshot, runSpec, dependencyVolumes = null }) {
  if (runSpec.staticRoot) return [];
  const volume = await dependencyVolumes?.usableVolume?.(repoRoot);
  if (volume) {
    await fs.mkdir(path.join(snapshot, "node_modules"), { mode: 0o700 });
    // The volume was finalized with an empty .vite directory to mount the cache over.
    return [
      "--mount", `type=volume,source=${volume},target=/workspace/node_modules,readonly`,
      ...(runSpec.command === "npm" ? VITE_CACHE_TMPFS : [])
    ];
  }
  const source = path.join(repoRoot, "node_modules");
  const stat = await fs.lstat(source).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [];
  const realSource = await fs.realpath(source).catch(() => null);
  if (!realSource || comparable(realSource) !== comparable(source)) return [];
  await fs.mkdir(path.join(snapshot, "node_modules"), { mode: 0o700 });
  const args = ["--mount", `type=bind,source=${realSource},target=/workspace/node_modules,readonly`];
  if (runSpec.command === "npm") {
    const viteCache = path.join(realSource, ".vite");
    const cacheStat = await fs.lstat(viteCache).catch(() => null);
    if (cacheStat?.isSymbolicLink()) return args;
    if (!cacheStat) await fs.mkdir(viteCache).catch(() => {});
    if ((await fs.lstat(viteCache).catch(() => null))?.isDirectory()) {
      args.push(...VITE_CACHE_TMPFS);
    }
  }
  return args;
}

async function removeWorkspaceSnapshot(snapshot, scratchRoot) {
  if (!snapshot || path.dirname(path.resolve(snapshot)) !== path.resolve(scratchRoot) || !path.basename(snapshot).startsWith("preview-")) return;
  await fs.rm(snapshot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
}

function cleanupNetwork(networkName, { dockerCommand, spawnImpl }) {
  const attempt = async remaining => {
    const result = await runDocker(dockerCommand, ["network", "rm", networkName], { spawnImpl, timeoutMs: DOCKER_COMMAND_TIMEOUT_MS }).catch(() => null);
    if (result?.code === 0 || remaining <= 0) return;
    await new Promise(resolve => setTimeout(resolve, 200));
    return attempt(remaining - 1);
  };
  return attempt(4);
}

class PreviewMonitor extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.closeResult = null;
    this.savedError = null;
  }

  once(event, listener) {
    if (event === "close" && this.closeResult) {
      queueMicrotask(() => listener(...this.closeResult));
      return this;
    }
    if (event === "error" && this.savedError) {
      queueMicrotask(() => listener(this.savedError));
      return this;
    }
    return super.once(event, listener);
  }

  reportError(error) {
    this.savedError = error;
    if (this.listenerCount("error")) super.emit("error", error);
  }

  reportClose(code, signal = null) {
    if (this.closeResult) return;
    this.closeResult = [code, signal];
    this.stdout.end();
    this.stderr.end();
    super.emit("close", code, signal);
  }
}

async function cleanupPreviewResources({ appName, proxyName, networkName, proxyNetworkName, snapshot, scratchRoot, dockerCommand, spawnImpl }) {
  await Promise.all([
    runDocker(dockerCommand, ["rm", "--force", appName], { spawnImpl }).catch(() => null),
    runDocker(dockerCommand, ["rm", "--force", proxyName], { spawnImpl }).catch(() => null)
  ]);
  await Promise.all([
    cleanupNetwork(networkName, { dockerCommand, spawnImpl }),
    cleanupNetwork(proxyNetworkName, { dockerCommand, spawnImpl })
  ]);
  await removeWorkspaceSnapshot(snapshot, scratchRoot);
}

// Removes the project's injected credential values (e.g. a Supabase anon key echoed by the app)
// from Preview output before anyone sees it.
function redactValues(text, values) {
  let output = String(text);
  for (const value of values) if (value.length >= 8) output = output.split(value).join("[REDACTED PROJECT CREDENTIAL]");
  return output;
}

function createPreviewMonitor({ appName, proxyName, networkName, proxyNetworkName, snapshot, scratchRoot, dockerCommand, spawnImpl, redact = [] }) {
  const monitor = new PreviewMonitor();
  const logs = spawnImpl(dockerCommand, ["logs", "--follow", "--tail", "200", appName], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const waitProcess = spawnImpl(dockerCommand, ["wait", appName], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let exitOutput = "";
  let waitError = "";
  let cleanupPromise = null;
  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = cleanupPreviewResources({ appName, proxyName, networkName, proxyNetworkName, snapshot, scratchRoot, dockerCommand, spawnImpl });
    }
    return cleanupPromise;
  };
  const shown = chunk => (redact.length ? redactValues(chunk, redact) : chunk);
  logs.stdout?.on("data", chunk => monitor.stdout.write(shown(chunk)));
  logs.stderr?.on("data", chunk => monitor.stderr.write(shown(chunk)));
  logs.once("error", error => {
    monitor.reportError(runnerError(`Preview output could not be read: ${redactSecrets(error.message)}`));
    void cleanup().finally(() => monitor.reportClose(1));
  });
  waitProcess.stdout?.on("data", chunk => { exitOutput = `${exitOutput}${chunk}`.slice(-100); });
  waitProcess.stderr?.on("data", chunk => { waitError = `${waitError}${chunk}`.slice(-4000); });
  waitProcess.once("error", error => {
    monitor.reportError(runnerError(`Preview runtime status could not be read: ${redactSecrets(error.message)}`));
    void cleanup().finally(() => monitor.reportClose(1));
  });
  waitProcess.once("close", code => {
    const parsedExitCode = Number(exitOutput.trim());
    const exitCode = code === 0 && Number.isInteger(parsedExitCode) ? parsedExitCode : 1;
    if (code !== 0 && waitError.trim()) monitor.stderr.write(trimOutput(waitError));
    void cleanup().finally(() => {
      logs.kill?.("SIGTERM");
      monitor.reportClose(exitCode);
    });
  });
  monitor.kill = signal => {
    const force = signal === "SIGKILL";
    const stop = force
      ? runDocker(dockerCommand, ["rm", "--force", appName], { spawnImpl, timeoutMs: 5000 })
      : runDocker(dockerCommand, ["stop", "--time", "2", appName], { spawnImpl, timeoutMs: 5000 });
    void stop.then(result => {
      if (result.code !== 0 || force) return runDocker(dockerCommand, ["rm", "--force", appName], { spawnImpl, timeoutMs: 5000 });
      return null;
    }).catch(() => null).finally(() => {
      if (force) void cleanup();
    });
    return true;
  };
  return monitor;
}

const RUNTIME_ENV_NAMES = new Set(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"]);
const RUNTIME_RELAY_ENV_NAMES = ["FELTUS_RELAY_LISTEN_PORT", "FELTUS_RELAY_UPSTREAM_HOST", "FELTUS_RELAY_UPSTREAM_PORT"];

// Re-checks the project runtime the server resolved: only the public Supabase variables, one
// relay address, and plain values. Anything else refuses the launch.
function validatedProjectRuntime(runtime, previewPort) {
  if (runtime == null) return null;
  const invalid = () => runnerError("This project's registered runtime connection is invalid.", "PREVIEW_RUNTIME_CONFIG_INVALID", 409);
  const envArgs = Array.isArray(runtime.envArgs) ? runtime.envArgs : [];
  if (envArgs.length % 2) throw invalid();
  const seen = new Set();
  for (let index = 0; index < envArgs.length; index += 2) {
    const pair = envArgs[index + 1];
    const name = typeof pair === "string" ? pair.slice(0, pair.indexOf("=")) : "";
    if (envArgs[index] !== "--env" || !RUNTIME_ENV_NAMES.has(name) || seen.has(name) ||
        pair.length > 4200 || /[\u0000-\u001f\u007f]/.test(pair)) throw invalid();
    seen.add(name);
  }
  let relay = null;
  if (runtime.relay) {
    const { hostname, port, env = {} } = runtime.relay;
    if (typeof hostname !== "string" || !/^[a-z0-9.-]{1,253}$/.test(hostname) || hostname.startsWith(".") ||
        !Number.isInteger(port) || port < 1 || port > 65535 || port === previewPort ||
        Object.keys(env).sort().join() !== [...RUNTIME_RELAY_ENV_NAMES].sort().join() ||
        env.FELTUS_RELAY_LISTEN_PORT !== String(port) ||
        !/^[a-z0-9.-]{1,253}$/.test(String(env.FELTUS_RELAY_UPSTREAM_HOST)) ||
        !/^\d{1,5}$/.test(String(env.FELTUS_RELAY_UPSTREAM_PORT))) throw invalid();
    relay = { hostname, port, env };
  }
  const redact = Array.isArray(runtime.redact) ? runtime.redact.filter(value => typeof value === "string") : [];
  return { envArgs, relay, redact };
}

export function createDockerPreviewLauncher({
  workspaceRoot,
  scratchRoot = workspaceRoot ? path.join(path.resolve(workspaceRoot), ".preview-sandboxes") : null,
  appId,
  linkedRoot = null,
  dockerCommand = "docker",
  image = DEFAULT_IMAGE,
  spawnImpl = spawn,
  dependencyVolumes = null,
  // async () => null | { envArgs, relay: { hostname, port, env }, redact }: the project's
  // registered runtime connection (built by the server from its Supabase connection).
  projectRuntime = null
} = {}) {
  if (!workspaceRoot || !appId) throw new TypeError("Docker preview runner requires a workspace root and project ID.");
  if (!IMAGE_PATTERN.test(image)) throw new TypeError("Preview image must be an official Node 22 Alpine image reference.");

  let imageReady = null;
  async function ensureImage() {
    if (!imageReady) {
      imageReady = (async () => {
        const inspect = await runDocker(dockerCommand, ["image", "inspect", image], { spawnImpl });
        if (inspect.code === 0) return;
        const pull = await runDocker(dockerCommand, ["pull", image], { spawnImpl, timeoutMs: IMAGE_PULL_TIMEOUT_MS });
        if (pull.code !== 0) throw runnerError(`The isolated preview image could not be prepared. ${pull.stderr || pull.stdout}`);
      })().catch(error => {
        imageReady = null;
        throw error;
      });
    }
    return imageReady;
  }

  return async function launchIsolatedPreview(request) {
    const repoRoot = await validateWorkspace({ workspaceRoot, appId, repoRoot: request?.repoRoot || request?.cwd, linkedRoot });
    const runSpec = assertAllowedCommand(request || {});
    if (!Number.isInteger(request.port) || request.port < 1024 || request.port > 65535) {
      throw runnerError("Preview port is invalid.", "PREVIEW_PORT_INVALID", 409);
    }
    // Runtime previews resolve packages from node_modules; without them the container would
    // only crash. Refuse before any Docker resource is created.
    if (!runSpec.staticRoot) {
      const dependencies = inspectDependencies(repoRoot, { dependencyVolumes });
      if (dependencies.missing) throw dependenciesNotInstalledError("preview", dependencies);
    }
    const entry = runSpec.command === "node" && !runSpec.staticRoot ? runSpec.args[0] : null;
    if (entry) {
      await assertNoSymlinkTraversal(repoRoot, entry);
      const entryStat = await fs.stat(path.join(repoRoot, entry)).catch(() => null);
      if (!entryStat?.isFile()) throw runnerError("Preview entry file is missing.", "PREVIEW_ENTRY_UNAVAILABLE", 409);
    }
    await ensureImage();
    const token = randomUUID().replaceAll("-", "");
    const containerName = `feltus-preview-app-${token}`;
    const proxyName = `feltus-preview-proxy-${token}`;
    const networkName = `feltus-preview-net-${token}`;
    const proxyNetworkName = `feltus-preview-front-${token}`;
    const snapshot = await createWorkspaceSnapshot({ repoRoot, workspaceRoot, scratchRoot, token });
    let dependencyMountArgs = [];
    let runtime = null;
    try {
      await assertSnapshotScript(snapshot, request, runSpec);
      dependencyMountArgs = await previewDependencyMount({ repoRoot, snapshot, runSpec, dependencyVolumes });
      runtime = runSpec.staticRoot ? null : validatedProjectRuntime(projectRuntime ? await projectRuntime() : null, request.port);
      if (!runSpec.staticRoot && !dependencyMountArgs.length) {
        // The recorded volume is gone (now forgotten) and the project has no node_modules.
        const dependencies = inspectDependencies(repoRoot, { dependencyVolumes });
        if (dependencies.missing) throw dependenciesNotInstalledError("preview", dependencies);
      }
    } catch (error) {
      await removeWorkspaceSnapshot(snapshot, scratchRoot);
      throw error;
    }
    const label = "com.feltus.preview.managed=true";
    // Hosts that frameworks fetch from during development startup (Next.js Google Fonts).
    const PREVIEW_UNREACHABLE_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];
    // Fixed per framework by the allowlist (never taken from the request): Next.js gets 1024m.
    const memory = runSpec.memory || DEFAULT_PREVIEW_MEMORY;
    const env = {
      HOME: "/tmp/feltus-preview-home",
      NODE_ENV: "development",
      CI: "1",
      NO_COLOR: "1",
      HOST: "0.0.0.0",
      PORT: String(request.port),
      BROWSER: "none",
      FELTUS_PREVIEW: "1",
      // The sandbox has no outside network; skip Next.js's phone-home attempts.
      NEXT_TELEMETRY_DISABLED: "1",
      FELTUS_STATIC_ROOT: runSpec.staticRoot || "",
      TMPDIR: "/tmp",
      TEMP: "/tmp",
      NPM_CONFIG_USERCONFIG: SANDBOX_NPM_USERCONFIG,
      NPM_CONFIG_GLOBALCONFIG: SANDBOX_NPM_GLOBALCONFIG,
      NPM_CONFIG_CACHE: "/tmp/npm-cache",
      NPM_CONFIG_AUDIT: "false",
      NPM_CONFIG_FUND: "false"
    };
    try {
      const internalNetwork = await runDocker(dockerCommand, [
        "network", "create", "--internal", "--label", label, "--label", `com.feltus.preview.app-id=${appId}`, networkName
      ], { spawnImpl });
      if (internalNetwork.code !== 0) throw runnerError(`An isolated app network could not be created. ${internalNetwork.stderr || internalNetwork.stdout}`);
      const frontNetwork = await runDocker(dockerCommand, [
        "network", "create", "--driver", "bridge", "--label", label, "--label", `com.feltus.preview.app-id=${appId}`, proxyNetworkName
      ], { spawnImpl });
      if (frontNetwork.code !== 0) throw runnerError(`The local Preview connection could not be created. ${frontNetwork.stderr || frontNetwork.stdout}`);

      // With a registered runtime relay the proxy starts first: the app's /etc/hosts maps the one
      // relayed hostname to the proxy's address on the isolated network.
      const startProxy = async () => {
        const proxyArgs = [
          "run", "--detach", "--init", "--name", proxyName,
          "--label", label,
          "--label", `com.feltus.preview.app-id=${appId}`,
          "--label", "com.feltus.preview.role=connection",
          "--network", proxyNetworkName,
          "--cpus", "0.25",
          "--memory", "128m",
          "--memory-swap", "128m",
          "--pids-limit", "32",
          "--security-opt", "no-new-privileges:true",
          "--cap-drop", "ALL",
          "--read-only",
          "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m",
          "--user", "1000:1000",
          // Lets the relay reach a Supabase on the Docker host (host-gateway works on Linux too).
          ...(runtime?.relay ? ["--add-host", "host.docker.internal:host-gateway"] : []),
          "--publish", `127.0.0.1:${request.port}:${request.port}/tcp`,
          "--env", `PORT=${request.port}`,
          "--env", `FELTUS_UPSTREAM_HOST=${containerName}`,
          "--env", `FELTUS_UPSTREAM_PORT=${request.port}`,
          ...Object.entries(runtime?.relay?.env || {}).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
          image, "node", "-e", PREVIEW_PROXY_SCRIPT
        ];
        const proxyContainer = await runDocker(dockerCommand, proxyArgs, { spawnImpl });
        if (proxyContainer.code !== 0) throw runnerError(`The local Preview connection could not start. ${proxyContainer.stderr || proxyContainer.stdout}`);
        const joined = await runDocker(dockerCommand, ["network", "connect", networkName, proxyName], { spawnImpl });
        if (joined.code !== 0) throw runnerError(`The local Preview connection could not join the isolated app network. ${joined.stderr || joined.stdout}`);
      };
      let relayHostArgs = [];
      if (runtime?.relay) {
        await startProxy();
        const inspected = await runDocker(dockerCommand, ["inspect", "--format", `{{ (index .NetworkSettings.Networks "${networkName}").IPAddress }}`, proxyName], { spawnImpl });
        const relayAddress = inspected.stdout.trim();
        if (inspected.code !== 0 || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(relayAddress)) {
          throw runnerError("The Preview connection relay address could not be read.");
        }
        relayHostArgs = ["--add-host", `${runtime.relay.hostname}:${relayAddress}`];
      }

      const appArgs = [
        "run", "--detach", "--init", "--name", containerName,
        "--label", label,
        "--label", `com.feltus.preview.app-id=${appId}`,
        "--label", "com.feltus.preview.role=app",
        "--network", networkName,
        "--cpus", "1",
        "--memory", memory,
        "--memory-swap", memory,
        "--pids-limit", "128",
        "--security-opt", "no-new-privileges:true",
        "--cap-drop", "ALL",
        "--read-only",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=128m",
        "--user", "1000:1000",
        "--workdir", "/workspace",
        "--mount", `type=bind,source=${snapshot},target=/workspace`,
        ...dependencyMountArgs,
        // The app network has no outside access, so a download such as next/font/google's
        // would hang until it times out (and blow the startup limit). Pointing those hosts at
        // the container's own loopback makes the attempt fail at once, so the framework falls
        // back immediately. This only shortens a failure; it grants no network access.
        ...PREVIEW_UNREACHABLE_HOSTS.flatMap(host => ["--add-host", `${host}:127.0.0.1`]),
        ...relayHostArgs
      ];
      for (const [key, value] of Object.entries(env)) appArgs.push("--env", `${key}=${value}`);
      // The project's public runtime variables (never written to project files).
      appArgs.push(...(runtime?.envArgs || []));
      appArgs.push(image, runSpec.command, ...runSpec.args);
      const appContainer = await runDocker(dockerCommand, appArgs, { spawnImpl });
      if (appContainer.code !== 0) throw runnerError(`The isolated project container could not start. ${redactValues(appContainer.stderr || appContainer.stdout, runtime?.redact || [])}`);
      if (!runtime?.relay) await startProxy();

      const child = createPreviewMonitor({
        appName: containerName,
        proxyName,
        networkName,
        proxyNetworkName,
        snapshot,
        scratchRoot,
        dockerCommand,
        spawnImpl,
        redact: runtime?.redact || []
      });
      return { child, port: request.port, isolated: true, containerName, proxyName, networkName, proxyNetworkName, snapshot };
    } catch (error) {
      await cleanupPreviewResources({ appName: containerName, proxyName, networkName, proxyNetworkName, snapshot, scratchRoot, dockerCommand, spawnImpl });
      throw error?.code ? error : runnerError(`The isolated preview could not start: ${redactSecrets(error.message)}`);
    }
  };
}

export const previewRunnerDefaults = Object.freeze({ image: DEFAULT_IMAGE, memory: "512m", cpu: "1", processLimit: 128 });
