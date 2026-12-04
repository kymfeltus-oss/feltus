// Dedicated Preview origin (development).
//
// Each project's preview is served at http://<projectId>.preview.localhost:<port>/. Browsers
// resolve every *.localhost name to this machine, so the FELTUS server receives the request and
// routes it by Host header. The app then sees exactly its own root-relative paths: nothing is
// rewritten, frameworks that manage history (Next.js App Router) stay inside their own origin, and
// the preview's JavaScript no longer runs same-origin with the FELTUS UI.
//
// Hosted deployments keep the same-origin path proxy (/api/code/preview/proxy/<projectId>/) until
// a preview domain is configured.

export const PREVIEW_HOST_SUFFIX = "preview.localhost";
const PREVIEW_HOST = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.preview\.localhost(?::(\d{1,5}))?$/i;
const HOST_PORT = /:(\d{1,5})$/;

// The project ID a request's Host header names, or null.
export function previewAppFromHost(host) {
  const match = PREVIEW_HOST.exec(String(host || "").trim());
  return match ? match[1].toLowerCase() : null;
}

function portOf(host, fallbackPort) {
  const match = HOST_PORT.exec(String(host || ""));
  const port = Number(match ? match[1] : fallbackPort);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

// The iframe URL for a project's preview, on the port the browser is already using for FELTUS.
export function previewOriginUrl(appId, { host, fallbackPort }) {
  const port = portOf(host, fallbackPort);
  if (!/^[0-9a-f-]{36}$/i.test(String(appId || "")) || !port) return null;
  return `http://${String(appId).toLowerCase()}.${PREVIEW_HOST_SUFFIX}:${port}/`;
}

// Only the FELTUS UI (loopback, same port) may frame a preview document.
export function previewFrameAncestors({ host, fallbackPort }) {
  const port = portOf(host, fallbackPort);
  return port ? [`http://localhost:${port}`, `http://127.0.0.1:${port}`] : [];
}

// Response headers for a dedicated-origin preview response. The project's own body and type pass
// through untouched; framing is limited to the FELTUS UI.
export function previewOriginHeaders({ contentType, location, host, fallbackPort }) {
  const ancestors = previewFrameAncestors({ host, fallbackPort });
  return {
    "Content-Type": contentType || "application/octet-stream",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": `frame-ancestors ${ancestors.length ? ancestors.join(" ") : "'none'"}`,
    ...(location ? { Location: location } : {})
  };
}
