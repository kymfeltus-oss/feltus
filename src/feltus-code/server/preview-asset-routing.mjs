// Next.js loads client chunks and dev-overlay helpers from root-absolute paths (/_next/...,
// /__nextjs_original-stack-frame, ...) that webpack builds at runtime, so rewriting the HTML
// cannot catch them. Inside the Preview iframe those requests hit the FELTUS origin, not the
// project, and fail with ChunkLoadError. This maps such a request back onto the active
// preview's authenticated proxy route when it plainly comes from a Preview frame:
//   1. a same-origin Referer that is a Preview proxy or frame URL (most specific), or
//   2. the active-preview cookie FELTUS sets on every Preview document.
// The caller then handles the mapped URL exactly like any other proxy request (project
// authorization, rate limit, read-only methods), so nothing is reachable that the proxy route
// does not already allow.

export const PREVIEW_APP_COOKIE = "feltus_preview_app";
const PREVIEW_APP_COOKIE_MAX_AGE_SECONDS = 4 * 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROXY_PATH = /^\/api\/code\/preview\/proxy\/([0-9a-f-]{36})(?:\/|$)/i;

export function isNextDevAssetPath(pathname) {
  const value = String(pathname || "");
  return value.startsWith("/_next/") || value.startsWith("/__nextjs");
}

// The project ID of a Preview document named by a same-host Referer, or null. The host is the
// request's own Host header (the server's internal URL base is not what the browser used).
export function previewAppFromReferer(referer, host) {
  if (!referer || !host) return null;
  let parsed;
  try { parsed = new URL(referer); } catch { return null; }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.host.toLowerCase() !== String(host).toLowerCase()) return null;
  const proxy = PROXY_PATH.exec(parsed.pathname);
  if (proxy) return UUID.test(proxy[1]) ? proxy[1].toLowerCase() : null;
  if (parsed.pathname === "/api/code/preview/frame") {
    const appId = parsed.searchParams.get("app_id");
    return UUID.test(String(appId || "")) ? appId.toLowerCase() : null;
  }
  return null;
}

function cookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === name) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

// The proxy URL to handle a Next.js asset request with, or null to leave the request alone.
export function previewAssetProxyUrl({ method, url, headers = {} }) {
  if (!url || !isNextDevAssetPath(url.pathname)) return null;
  // The proxy route is read-only (GET); anything else is left to the normal 404/405 handling.
  if (String(method || "GET").toUpperCase() !== "GET") return null;
  const fromReferer = previewAppFromReferer(headers.referer || headers.referrer, headers.host);
  const fromCookie = cookieValue(headers.cookie, PREVIEW_APP_COOKIE);
  const appId = fromReferer || (UUID.test(String(fromCookie || "")) ? fromCookie.toLowerCase() : null);
  if (!appId) return null;
  const mapped = new URL(`/api/code/preview/proxy/${appId}${url.pathname}`, url.origin);
  mapped.search = url.search;
  return mapped;
}

// Set on each Preview document: names the project whose preview this browser is showing.
// HttpOnly + SameSite=Strict; it identifies a project only, and every use is re-authorized.
export function previewAppCookie(appId, { secure = true } = {}) {
  if (!UUID.test(String(appId || ""))) throw new TypeError("A preview cookie needs a project ID.");
  return `${PREVIEW_APP_COOKIE}=${String(appId).toLowerCase()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${PREVIEW_APP_COOKIE_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;
}
