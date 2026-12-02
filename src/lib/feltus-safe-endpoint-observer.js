import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { normalizeInfrastructureEndpoint } from "./feltus-infrastructure-contract.js";

const DNS_TIMEOUT_MS = 1500;
const REQUEST_TIMEOUT_MS = 3000;
const BLOCKED_NETWORKS = new BlockList();
for (const [subnet, prefix, type] of [
  ["0.0.0.0", 8, "ipv4"], ["10.0.0.0", 8, "ipv4"], ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"], ["169.254.0.0", 16, "ipv4"], ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"], ["192.0.2.0", 24, "ipv4"], ["192.88.99.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"], ["198.18.0.0", 15, "ipv4"], ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"], ["224.0.0.0", 4, "ipv4"], ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"], ["::1", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"], ["64:ff9b:1::", 48, "ipv6"], ["100::", 64, "ipv6"],
  ["2001::", 23, "ipv6"], ["2001:db8::", 32, "ipv6"],
  ["2002::", 16, "ipv6"], ["fc00::", 7, "ipv6"], ["fe80::", 10, "ipv6"], ["ff00::", 8, "ipv6"]
]) BLOCKED_NETWORKS.addSubnet(subnet, prefix, type);
const RESERVED_DOMAIN_SUFFIXES = Object.freeze([
  ".localhost", ".local", ".internal", ".lan", ".test", ".invalid", ".example",
  ".home.arpa", ".onion", ".arpa"
]);

export function isPublicAddress(address, family = isIP(address)) {
  if (family === 6) {
    const mappedAddress = ipv4MappedAddress(address);
    if (mappedAddress) return isPublicAddress(mappedAddress, 4);
  }
  const type = family === 4 ? "ipv4" : family === 6 ? "ipv6" : null;
  return Boolean(type && isIP(address) === family && !BLOCKED_NETWORKS.check(address, type));
}

function ipv4MappedAddress(address) {
  const [leftPart, rightPart = ""] = String(address).toLowerCase().split("::");
  const left = leftPart ? leftPart.split(":") : [];
  let right = rightPart ? rightPart.split(":") : [];
  if (right.some(part => part.includes("."))) {
    const octets = right.pop().split(".").map(Number);
    if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return null;
    right.push(((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16));
  }
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const parts = [...left, ...Array(missing).fill("0"), ...right].map(part => Number.parseInt(part || "0", 16));
  if (parts.length !== 8 || parts.slice(0, 5).some(part => part !== 0) || parts[5] !== 0xffff) return null;
  return `${parts[6] >> 8}.${parts[6] & 255}.${parts[7] >> 8}.${parts[7] & 255}`;
}

export function isPublicIPv4(address) {
  return isPublicAddress(address, 4);
}

function domainError(message, status = 400, code = "DOMAIN_NAME_INVALID") {
  return Object.assign(new Error(message), { status, code });
}

export function normalizePublicFqdn(value) {
  if (typeof value !== "string" || value.length > 253 || /[\u0000-\u0020\u007f/:?#@\\]/.test(value)) {
    throw domainError("Enter a public domain name without a protocol, path, or credentials.");
  }
  const hostname = value.trim().toLowerCase();
  const labels = hostname.split(".");
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname) ||
      labels.at(-1)?.length < 2 || /^\d+$/.test(labels.at(-1) || "") || isIP(hostname)) {
    throw domainError("Enter a valid public fully qualified domain name.");
  }
  if (RESERVED_DOMAIN_SUFFIXES.some(suffix => hostname === suffix.slice(1) || hostname.endsWith(suffix)) ||
      ["example.com", "example.net", "example.org"].some(domain => hostname === domain || hostname.endsWith(`.${domain}`))) {
    throw domainError("Local, private, and reserved domain names cannot be connected.");
  }
  return hostname;
}

export async function validatePublicFqdn(value, { lookup = dns.lookup } = {}) {
  const hostname = normalizePublicFqdn(value);
  let addresses;
  try {
    addresses = await withTimeout(lookup(hostname, { all: true, verbatim: true }), DNS_TIMEOUT_MS);
  } catch (error) {
    if (["ENOTFOUND", "ENODATA"].includes(error?.code)) return hostname;
    throw domainError("The domain DNS could not be checked. Try again shortly.", 503, "DOMAIN_DNS_UNAVAILABLE");
  }
  if (Array.isArray(addresses) && addresses.some(record => !isPublicAddress(record.address, record.family))) {
    throw domainError("Domains resolving to private, loopback, or reserved addresses cannot be connected.");
  }
  return hostname;
}

function result(status, failureCode = null, httpStatus = null) {
  return {
    method: "HTTP_HEAD",
    status,
    checked_at: new Date().toISOString(),
    http_status: httpStatus,
    failure_code: failureCode
  };
}

function withTimeout(promise, milliseconds) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("Timed out."), { code: "TIMEOUT" })), milliseconds);
    })
  ]).finally(() => clearTimeout(timer));
}

function requestPinnedEndpoint(url, address) {
  const transport = url.protocol === "https:" ? https : http;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise(resolve => {
    let settled = false;
    let timer;
    let request;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      request = transport.request({
        protocol: url.protocol,
        hostname: address,
        family: 4,
        path: url.pathname,
        method: "HEAD",
        headers: {
          Accept: "*/*",
          Host: url.host,
          "User-Agent": "FELTUS-Endpoint-Check/1"
        },
        ...(url.protocol === "https:" && isIP(hostname) === 0 ? { servername: hostname } : {})
      }, response => {
        const status = response.statusCode || null;
        response.destroy();
        finish(status !== null && status >= 200 && status < 300
          ? result("REACHABLE", null, status)
          : result("NEEDS_ATTENTION", "HTTP_RESPONSE_ERROR", status));
      });
      timer = setTimeout(() => {
        request.destroy(Object.assign(new Error("Timed out."), { code: "TIMEOUT" }));
        finish(result("UNAVAILABLE", "TIMEOUT"));
      }, REQUEST_TIMEOUT_MS);
      request.on("error", error => finish(result(
        "UNAVAILABLE",
        error?.code === "TIMEOUT" ? "TIMEOUT" : "CONNECTION_FAILED"
      )));
      request.end();
    } catch {
      finish(result("UNAVAILABLE", "CONNECTION_FAILED"));
    }
  });
}

export async function observePublicHttpEndpoint(value, { lookup = dns.lookup } = {}) {
  let normalized;
  try {
    normalized = normalizeInfrastructureEndpoint(value);
  } catch {
    return result("NOT_CHECKED", "ENDPOINT_NOT_PUBLIC");
  }
  if (!normalized) return result("NOT_CHECKED", "ENDPOINT_NOT_PUBLIC");

  const url = new URL(normalized);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(hostname);
  if (family === 6 || hostname === "localhost" ||
      RESERVED_DOMAIN_SUFFIXES.some(suffix => hostname.endsWith(suffix))) {
    return result("NOT_CHECKED", "ENDPOINT_NOT_PUBLIC");
  }

  let addresses;
  if (family === 4) {
    addresses = [{ address: hostname, family: 4 }];
  } else {
    try {
      addresses = await withTimeout(lookup(hostname, { all: true, verbatim: true, family: 4 }), DNS_TIMEOUT_MS);
    } catch (error) {
      return error?.code === "ENOTFOUND"
        ? result("UNAVAILABLE", "DNS_LOOKUP_FAILED")
        : result("NOT_CHECKED", error?.code === "TIMEOUT" ? "TIMEOUT" : "DNS_LOOKUP_FAILED");
    }
  }
  if (!Array.isArray(addresses) || addresses.length === 0 ||
      addresses.some(entry => !isPublicIPv4(entry.address))) {
    return result("NOT_CHECKED", "ENDPOINT_NOT_PUBLIC");
  }
  return requestPinnedEndpoint(url, addresses[0].address);
}

export async function postPublicHttpsEndpoint(value, body, signature, { lookup = dns.lookup } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw domainError("Webhook URL is invalid.");
  }
  if (url.protocol !== "https:" || url.port && url.port !== "443" ||
      url.username || url.password || url.hash || isIP(url.hostname)) {
    throw domainError("Webhooks require a public HTTPS URL on port 443.");
  }
  const hostname = await validatePublicFqdn(url.hostname, { lookup });
  const content = Buffer.from(String(body || ""), "utf8");
  if (content.length > 64 * 1024) throw domainError("Webhook payload exceeds the 64 KB limit.", 413);
  let addresses;
  try {
    addresses = await withTimeout(lookup(hostname, { all: true, verbatim: true }), DNS_TIMEOUT_MS);
  } catch {
    throw domainError("The webhook host could not be resolved.", 503, "DOMAIN_DNS_UNAVAILABLE");
  }
  if (!Array.isArray(addresses) || addresses.length === 0 ||
      addresses.some(record => !isPublicAddress(record.address, record.family))) {
    throw domainError("Webhook hosts must resolve only to public addresses.");
  }
  const address = addresses[0];
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let request;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    try {
      request = https.request({
        protocol: "https:",
        hostname: address.address,
        family: address.family,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Content-Length": content.length,
          "User-Agent": "FELTUS-Database-Webhook/1",
          "X-Feltus-Signature": signature,
          Host: url.host
        },
        servername: hostname,
        timeout: 5000
      }, response => {
        const status = response.statusCode || 0;
        response.destroy();
        finish(null, { status });
      });
      timer = setTimeout(() => {
        request.destroy();
        finish(domainError("Webhook delivery timed out.", 504, "WEBHOOK_TIMEOUT"));
      }, 5000);
      timer.unref?.();
      request.on("error", () => finish(domainError("Webhook delivery failed.", 502, "WEBHOOK_DELIVERY_FAILED")));
      request.end(content);
    } catch {
      finish(domainError("Webhook delivery failed.", 502, "WEBHOOK_DELIVERY_FAILED"));
    }
  });
}
