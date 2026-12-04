import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { assertNoSymlinkTraversal, normalizeRelativePath, redactSecrets, safeProjectEnvironment } from "./security.mjs";
import { DEPENDENCIES_NOT_INSTALLED, inspectDependencies } from "./task-runner.mjs";
import { STATIC_PREVIEW_CANDIDATES, matchFrameworkPreviewScript, normalizeScriptValue } from "./preview-scripts.mjs";
export { readyTimeoutFromEnvironment } from "./preview-scripts.mjs";

const MAX_OUTPUT = 200000;
const MAX_PROXY_BYTES = 8 * 1024 * 1024;
// Dev servers compile a route or chunk on its first request (Next.js in the sandbox: 27s for
// middleware, 70–117s for a page), so a proxied request may wait that long.
export const PROXY_TIMEOUT_MS = 120000;
const READY_TIMEOUT_MS = 90000;
const DEFAULT_IDLE_TIMEOUT_MS = 120000;

const OUTPUT_TAIL_LINES = 20;
const OUTPUT_TAIL_CHARS = 3000;
// The Docker preview proxy sets this header on its own 502 while the app is not listening yet.
// The proxy forwards only allowlisted upstream headers, so the project cannot send it itself.
export const PREVIEW_PROXY_STATUS_HEADER = "x-feltus-preview-proxy";
export const PREVIEW_PROXY_UPSTREAM_UNAVAILABLE = "upstream-unavailable";

function previewError(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

// The last meaningful lines of the container's output, which is where a dev server reports why
// it failed. (The first line is often unrelated noise, such as an offline version check.)
export function outputTail(value, maxLines = OUTPUT_TAIL_LINES) {
  const lines = String(value || "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n/)
    .map(line => line.replace(/\s+$/, ""))
    .filter(line => line.trim());
  return lines.slice(-maxLines).join("\n").slice(-OUTPUT_TAIL_CHARS);
}

// The startup limit for a resolved preview script: an explicit override wins, then the
// framework's own default (next dev: 300s), then the general default.
export function startupLimitFor(script, override = null) {
  return override ?? script?.readyTimeoutMs ?? READY_TIMEOUT_MS;
}

export async function resolvePreviewScript(repoRoot, port) {
  return readPreviewScript(repoRoot, port);
}

function withOutput(message, output) {
  const tail = outputTail(output);
  return tail ? `${message}\n\nLast output from the project:\n${tail}` : message;
}

function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

function previewCommand(scriptName, scriptValue, port) {
  const command = normalizeScriptValue(scriptValue);
  const framework = matchFrameworkPreviewScript(scriptName, command);
  if (framework) {
    return {
      command: "npm",
      args: ["run", scriptName, "--ignore-scripts", "--", ...framework.previewArgs(port)],
      readyTimeoutMs: framework.readyTimeoutMs
    };
  }
  if (scriptName === "dev") {
    const match = command.match(/^node\s+((?:\.\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:js|mjs|cjs))$/i);
    if (match) {
      try {
        return { command: "node", args: [normalizeRelativePath(match[1])] };
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function readPreviewScript(repoRoot, port) {
  let manifest = null;

  await assertNoSymlinkTraversal(repoRoot, "package.json");
  try {
    manifest = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"));
  } catch {}

  if (manifest) {
    for (const script of ["dev", "preview", "start"]) {
      const scriptValue = manifest?.scripts?.[script];
      if (typeof scriptValue !== "string" || !scriptValue.trim()) continue;
      const runnable = previewCommand(script, scriptValue, port);
      if (runnable) return { name: script, ...runnable };
    }
  }

  for (const candidate of STATIC_PREVIEW_CANDIDATES) {
    await assertNoSymlinkTraversal(repoRoot, candidate);
    const stat = await fs.stat(path.join(repoRoot, candidate)).catch(() => null);
    if (!stat?.isFile()) continue;

    return {
      name: "static",
      command: "feltus-static",
      args: [],
      staticRoot: path.dirname(candidate) === "." ? "." : path.dirname(candidate)
    };
  }

  if (!manifest) {
    throw previewError(
      "Preview needs either a supported application runtime or a static index.html.",
      "PREVIEW_RUNTIME_UNAVAILABLE",
      409
    );
  }

  throw previewError(
    "Preview supports Vite, Next.js, a project JavaScript server, or a static index.html.",
    "PREVIEW_COMMAND_UNSUPPORTED",
    409
  );
}

function sanitizeErrorText(value, limit) {
  return redactSecrets(String(value || ""))
    .replace(/\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n;,]+/gi, "$1=[REDACTED]")
    .replace(/\b(?:bearer|basic)\s+[^\s]+/gi, "[REDACTED AUTH]")
    .replace(/(https?:\/\/[^\s?#]+)(?:\?[^\s#]*)?(?:#[^\s]*)?/gi, "$1")
    .slice(0, limit);
}

function appendOutput(current, chunk) {
  return sanitizeErrorText(`${current}${chunk}`, MAX_OUTPUT).slice(-MAX_OUTPUT);
}

function sanitizeSource(value) {
  const safe = sanitizeErrorText(value, 1000);
  try {
    return new URL(safe, "http://preview.local").pathname.slice(0, 1000);
  } catch {
    return safe.split(/[?#]/, 1)[0].slice(0, 1000);
  }
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function bridgeScript(appId) {
  const endpoint = `/api/code/preview/errors?app_id=${encodeURIComponent(appId)}`;
  return `<script>(function(){
    const endpoint=${JSON.stringify(endpoint)};
    const safeText=value=>String(value||"").replace(/\\b(?:authorization|cookie|set-cookie|password|token|secret|api[_-]?key)\\s*[:=]\\s*[^\\s,;]+/gi,"[REDACTED]").slice(0,2000);
    const safeSource=value=>{try{return new URL(String(value||""),location.href).pathname.slice(0,1000);}catch{return "";}};
    const send=(type,message,source)=>{try{fetch(endpoint,{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({type,message:safeText(message),source:safeSource(source)})}).catch(()=>{});}catch{}};
    addEventListener("error",event=>send("uncaught",event.message,event.filename));
    addEventListener("unhandledrejection",event=>send("promise",event.reason?.message||"Unhandled promise rejection",location.href));
    const originalError=console.error.bind(console); console.error=(...args)=>{const safe=args.map(value=>typeof value==="string"?value:(value instanceof Error?value.name+": "+value.message:"[non-text console error]")).join(" "); send("console",safe,location.href); originalError(...args);};
    const originalFetch=window.fetch.bind(window); window.fetch=async(...args)=>{try{const response=await originalFetch(...args); if(!response.ok) send("network","Request failed ("+response.status+")",safeSource(args[0])); return response;}catch(error){send("network","Request failed",safeSource(args[0])); throw error;}};
    parent.postMessage({type:"feltus-preview-ready"},location.origin);
  })();</script>`;
}

// The clean root-relative path the project's server sees. FELTUS's own proxy prefix
// (/api/code/preview/proxy/<projectId>, from an old rewritten link or a doubled prefix) is never
// passed through, repeated leading slashes are collapsed (so "//host" cannot read as a
// protocol-relative URL), and backslashes are treated as path separators.
const PREVIEW_PROXY_PREFIX = /^\/api\/code\/preview\/proxy\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/i;
export function cleanPreviewPath(resourcePath) {
  let value = String(resourcePath || "/").replaceAll("\\", "/");
  if (!value.startsWith("/")) value = `/${value}`;
  value = value.replace(/^\/{2,}/, "/");
  while (PREVIEW_PROXY_PREFIX.test(value)) value = value.replace(PREVIEW_PROXY_PREFIX, "") || "/";
  value = value.replace(/^\/{2,}/, "/");
  return value.startsWith("/") ? value : `/${value}`;
}

// A redirect from the project, as the browser should follow it. Absolute URLs that point back at
// the preview container become root-relative; with rewriting (the same-origin path proxy) a
// root-relative target is kept inside the proxy prefix.
export function previewLocation(location, { appId, port, rewrite }) {
  if (!location) return null;
  let target = String(location);
  try {
    const parsed = new URL(target, "http://preview.local");
    const local = ["127.0.0.1", "0.0.0.0", "localhost", "preview.local"].includes(parsed.hostname) &&
      (parsed.hostname === "preview.local" || !parsed.port || Number(parsed.port) === Number(port));
    if (!local) return target;
    target = `${cleanPreviewPath(parsed.pathname)}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
  return rewrite ? `${proxyBase(appId)}${target}` : target;
}

function proxyBase(appId) {
  return `/api/code/preview/proxy/${encodeURIComponent(appId)}`;
}

function proxiedUrl(appId, value, resourcePath = "/") {
  if (!value || /^(?:[a-z]+:|#|data:|blob:|\/\/)/i.test(value)) return value;
  const resolved = new URL(value, `http://preview.local${resourcePath}`).pathname;
  return `${proxyBase(appId)}${resolved}`;
}

function rewritePreviewBody(buffer, contentType, appId, resourcePath) {
  if (!/text\/html|text\/css|javascript|ecmascript/i.test(contentType)) return buffer;
  let text = buffer.toString("utf8");
  if (/text\/html/i.test(contentType)) {
    text = text.replace(/\b(src|href|action)=(['"])([^'"]+)\2/gi, (_match, name, quote, value) =>
      `${name}=${quote}${proxiedUrl(appId, value, resourcePath)}${quote}`);
    const bridge = bridgeScript(appId);
    text = /<head[\s>]/i.test(text) ? text.replace(/<head([^>]*)>/i, `<head$1>${bridge}`) : `${bridge}${text}`;
  } else if (/text\/css/i.test(contentType)) {
    text = text.replace(/url\((['"]?)(\/[^)'"\s]+)\1\)/gi, (_match, quote, value) => `url(${quote}${proxyBase(appId)}${value}${quote})`);
  } else {
    text = text.replace(/(\bfrom\s*|\bimport\s*\()(['"])(\/[^'"]+)\2/g, (_match, lead, quote, value) =>
      `${lead}${quote}${proxyBase(appId)}${value}${quote}`);
  }
  return Buffer.from(text, "utf8");
}

export function createPreviewManager({
  repoRoot,
  launchIsolatedPreview = null,
  fetchImpl = globalThis.fetch,
  allocate = allocatePort,
  // null: each script's own default (see preview-scripts.mjs), else READY_TIMEOUT_MS.
  readyTimeoutMs = null,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  proxyTimeoutMs = PROXY_TIMEOUT_MS,
  // The project's dependency volumes (dependency-volumes.mjs): an install there counts.
  dependencyVolumes = null
} = {}) {
  if (!repoRoot) throw new TypeError("Preview manager requires repoRoot.");
  let processState = null;
  let idleTimer = null;
  // Set when the last start found package.json dependencies without node_modules. A clean,
  // non-failed state: nothing was launched, and installing dependencies resolves it.
  let dependencyBlock = null;
  const errors = [];

  function dependencyState() {
    return {
      status: "dependencies_not_installed",
      code: DEPENDENCIES_NOT_INSTALLED,
      available: true,
      reason: `Install this project's dependencies to start Preview: package.json declares ${dependencyBlock.dependencies.declared} package(s) and node_modules is missing.`,
      dependencies: dependencyBlock.dependencies,
      script: dependencyBlock.script,
      port: null,
      url: null,
      stdout: "",
      stderr: "",
      errors: [...errors]
    };
  }

  function publicState() {
    if (!processState && dependencyBlock) return dependencyState();
    if (!processState) return {
      status: typeof launchIsolatedPreview === "function" ? "stopped" : "unavailable",
      available: typeof launchIsolatedPreview === "function",
      reason: typeof launchIsolatedPreview === "function" ? null : "Secure preview is not available in this workspace yet.",
      script: null,
      port: null,
      url: null,
      stdout: "",
      stderr: "",
      errors: [...errors]
    };
    return {
      status: processState.status,
      available: true,
      reason: processState.failureReason || null,
      script: processState.script,
      port: processState.port,
      url: processState.port ? `http://127.0.0.1:${processState.port}` : null,
      started_at: processState.startedAt,
      exit_code: processState.exitCode,
      stdout: processState.stdout,
      stderr: processState.stderr,
      errors: [...errors]
    };
  }

  function clearIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function scheduleIdleCleanup() {
    clearIdleTimer();
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || processState?.status !== "running") return;
    idleTimer = setTimeout(() => {
      if (processState?.status === "running") {
        processState.failureReason = "Preview stopped after the Studio session became inactive.";
        void stop();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function waitForChildClose(child, timeoutMs) {
    if (processState?.child !== child || processState.childClosed) return true;
    let listener;
    const closed = new Promise(resolve => {
      listener = () => resolve(true);
      child.once("close", listener);
    });
    const completed = await Promise.race([closed, wait(timeoutMs).then(() => false)]);
    if (!completed) child.removeListener?.("close", listener);
    return completed;
  }

  // One probe at a time, allowed to wait until the startup deadline: a dev server that compiles
  // the page on first request (next dev: 80s+ in the sandbox) would otherwise be flooded with
  // abandoned probes that each queue another render.
  async function reachable(timeoutMs) {
    if (!processState?.port) return false;
    try {
      const response = await fetchImpl(`http://127.0.0.1:${processState.port}/`, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1000, timeoutMs)) });
      // Any response from the project's own server means it is up, including a 500: the app's
      // error then shows in Preview instead of being hidden behind a startup timeout. Only the
      // proxy's own "nothing is listening yet" answer means not ready.
      return response?.headers?.get?.(PREVIEW_PROXY_STATUS_HEADER) !== PREVIEW_PROXY_UPSTREAM_UNAVAILABLE;
    } catch {
      return false;
    }
  }

  async function start() {
    if (processState && ["starting", "running"].includes(processState.status)) return publicState();
    if (processState?.child && !processState.childClosed && processState.status !== "stopped") await stop();
    if (typeof launchIsolatedPreview !== "function") {
      throw previewError("Secure preview is not available in this workspace yet.", "PREVIEW_ISOLATION_UNAVAILABLE", 503);
    }
    dependencyBlock = null;
    const port = await allocate();
    const script = await readPreviewScript(repoRoot, port);
    if (script.name !== "static") {
      const dependencies = inspectDependencies(repoRoot, { dependencyVolumes });
      if (dependencies.missing) {
        dependencyBlock = { script: script.name, dependencies };
        return dependencyState();
      }
    }
    let launch;
    try {
      launch = await launchIsolatedPreview({
      cwd: repoRoot,
      repoRoot,
      command: script.command,
      args: script.args,
      port,
      script: script.name,
      staticRoot: script.staticRoot || null,
      env: safeProjectEnvironment({ extra: {
        HOST: "0.0.0.0",
        PORT: String(port),
        BROWSER: "none",
        FELTUS_PREVIEW: "1"
      } })
      });
    } catch (error) {
      if (error?.code !== DEPENDENCIES_NOT_INSTALLED) throw error;
      dependencyBlock = { script: script.name, dependencies: error.dependencies || inspectDependencies(repoRoot, { dependencyVolumes }) };
      return dependencyState();
    }
    if (!launch || launch.isolated !== true || launch.port !== port || !launch.child || typeof launch.child.kill !== "function") {
      launch?.child?.kill?.("SIGTERM");
      throw previewError("The configured preview runner did not confirm an isolated project container.", "PREVIEW_ISOLATION_UNAVAILABLE", 503);
    }
    const child = launch.child;
    processState = {
      child,
      port,
      script: script.name,
      status: "starting",
      startedAt: new Date().toISOString(),
      exitCode: null,
      stdout: "",
      stderr: "",
      // stdout and stderr interleaved in arrival order, for failure messages.
      output: "",
      failureReason: null,
      childClosed: false
    };
    const record = (stream, chunk) => {
      if (processState?.child !== child) return;
      processState[stream] = appendOutput(processState[stream], chunk);
      processState.output = appendOutput(processState.output, chunk);
    };
    child.stdout?.on("data", chunk => record("stdout", chunk));
    child.stderr?.on("data", chunk => record("stderr", chunk));
    child.once("error", error => {
      if (processState?.child === child) {
        processState.status = "failed";
        processState.failureReason = sanitizeErrorText(error.message, 2000);
        processState.stderr = appendOutput(processState.stderr, error.message);
        processState.output = appendOutput(processState.output, error.message);
      }
    });
    child.once("close", code => {
      if (processState?.child === child) {
        processState.childClosed = true;
        processState.exitCode = code;
        if (processState.status === "starting" && !processState.failureReason) {
          processState.failureReason = withOutput(`Preview stopped during startup (exit code ${code ?? "unknown"}).`, processState.output);
        }
        processState.status = processState.status === "stopping" ? "stopped" : code === 0 ? "stopped" : "failed";
        clearIdleTimer();
      }
    });
    const startupLimitMs = startupLimitFor(script, readyTimeoutMs);
    const deadline = Date.now() + startupLimitMs;
    while (Date.now() < deadline && processState?.child === child && processState.status === "starting") {
      if (await reachable(deadline - Date.now())) {
        processState.status = "running";
        scheduleIdleCleanup();
        return publicState();
      }
      await wait(250);
    }
    if (processState?.status === "starting") {
      processState.status = "stopping";
      const seconds = Math.max(1, Math.round(startupLimitMs / 1000));
      processState.failureReason = withOutput(`Preview did not answer within the ${seconds}s startup limit.`, processState.output);
      child.kill("SIGTERM");
      const stopDeadline = Date.now() + 3000;
      while (Date.now() < stopDeadline && processState?.status === "stopping") await wait(50);
      if (processState?.status === "stopping") child.kill("SIGKILL");
      processState.status = "failed";
      // A slow or broken project is not a FELTUS outage: 409 keeps the message (5xx text is
      // replaced with a generic one) so the project's own output reaches the person.
      throw previewError(processState.failureReason, "PREVIEW_START_TIMEOUT", 409);
    }
    throw previewError(
      processState?.failureReason || withOutput("Preview stopped during startup.", processState?.output),
      "PREVIEW_START_FAILED",
      409
    );
  }

  async function stop() {
    clearIdleTimer();
    dependencyBlock = null;
    const child = processState?.child;
    if (!child || processState.childClosed) return publicState();
    if (!["starting", "running", "stopping", "failed"].includes(processState.status)) return publicState();
    processState.status = "stopping";
    child.kill("SIGTERM");
    if (!await waitForChildClose(child, 3500)) {
      child.kill("SIGKILL");
      if (!await waitForChildClose(child, 15000)) {
        throw previewError("Preview cleanup did not finish before the stop limit.", "PREVIEW_STOP_TIMEOUT", 504);
      }
    }
    return publicState();
  }

  async function restart() {
    await stop();
    errors.splice(0, errors.length);
    return start();
  }

  function heartbeat() {
    if (processState?.status === "running") scheduleIdleCleanup();
    return publicState();
  }

  function recordError(error) {
    const knownTypes = new Set(["runtime", "compiler", "browser", "network", "uncaught", "promise", "console"]);
    const receivedType = String(error?.type || "runtime").slice(0, 40).toLowerCase();
    const entry = {
      type: knownTypes.has(receivedType) ? receivedType : "runtime",
      message: sanitizeErrorText(error?.message || "Unknown preview error", 2000),
      source: sanitizeSource(error?.source || ""),
      at: new Date().toISOString()
    };
    errors.push(entry);
    if (errors.length > 50) errors.splice(0, errors.length - 50);
    return entry;
  }

  // rewrite: false serves the project's bytes unchanged (the dedicated preview origin, where
  // every path is already the project's own); true keeps the same-origin path proxy behavior.
  async function proxy(appId, resourcePath = "/", search = "", { rewrite = true } = {}) {
    if (!processState || processState.status !== "running") {
      throw previewError("Start Preview before opening the app.", "PREVIEW_NOT_RUNNING", 409);
    }
    scheduleIdleCleanup();
    const normalizedPath = cleanPreviewPath(resourcePath);
    const timeoutError = () => previewError(
      `Preview did not answer ${normalizedPath} within ${Math.round(proxyTimeoutMs / 1000)}s.`,
      "PREVIEW_PROXY_TIMEOUT",
      409
    );
    let response;
    let raw;
    try {
      response = await fetchImpl(`http://127.0.0.1:${processState.port}${normalizedPath}${search}`, {
        redirect: "manual",
        headers: { Accept: "*/*" },
        signal: AbortSignal.timeout(proxyTimeoutMs)
      });
      const length = Number(response.headers.get("content-length") || 0);
      if (length > MAX_PROXY_BYTES) throw previewError("Preview response is too large to display safely.", "PREVIEW_RESPONSE_TOO_LARGE", 413);
      raw = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") throw timeoutError();
      throw error;
    }
    if (raw.length > MAX_PROXY_BYTES) throw previewError("Preview response is too large to display safely.", "PREVIEW_RESPONSE_TOO_LARGE", 413);
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    return {
      status: response.status,
      contentType,
      body: rewrite ? rewritePreviewBody(raw, contentType, appId, normalizedPath) : raw,
      location: previewLocation(response.headers.get("location"), { appId, port: processState.port, rewrite })
    };
  }

  return { start, stop, restart, status: publicState, heartbeat, recordError, proxy, dispose: stop };
}
