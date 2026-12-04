// FELTUS Chat Phase A live check against the LOCAL Supabase stack and LOCAL Ollama only.
//
// - Refuses to run unless the Supabase API and the AI endpoint are loopback addresses.
// - Reads local keys from `supabase status -o env`; keys are never printed.
// - Creates two disposable users (@feltus-chat-live.test), runs the real /api/chat handler
//   with PostgREST requests made as those users (so Postgres RLS and grants decide), probes
//   RLS and column grants directly, then deletes the test threads and users.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import { createFeltusChatHandler } from "../src/feltus-chat/server/routes.mjs";

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.error(`FAIL ${name}\n  ${error?.stack || error}`);
  }
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
function localStatus() {
  // A fixed command string (no user input); a shell is needed on Windows to resolve supabase.cmd.
  const status = spawnSync("supabase status -o env", { encoding: "utf8", shell: true, windowsHide: true });
  if (status.status !== 0) throw new Error("Local Supabase is not running (supabase status failed).");
  const values = {};
  for (const line of status.stdout.split(/\r?\n/)) {
    const match = /^([A-Z_]+)="?([^"]*)"?$/.exec(line.trim());
    if (match) values[match[1]] = match[2];
  }
  return values;
}

const status = localStatus();
const apiUrl = new URL(status.API_URL || "");
const publicKey = status.PUBLISHABLE_KEY || status.ANON_KEY;
const serviceKey = status.SECRET_KEY || status.SERVICE_ROLE_KEY;
if (!LOOPBACK.has(apiUrl.hostname)) throw new Error("Refusing to run: Supabase API is not on a loopback address.");
if (!publicKey || !serviceKey) throw new Error("Local Supabase keys are unavailable.");
const aiEndpoint = new URL(process.env.FELTUS_CHAT_LIVE_AI_ENDPOINT || "http://127.0.0.1:11434");
if (!LOOPBACK.has(aiEndpoint.hostname)) throw new Error("Refusing to run: the AI endpoint is not on a loopback address.");
const aiModel = process.env.FELTUS_CHAT_LIVE_AI_MODEL || "llama3:8b";
const api = apiUrl.origin;

async function authAdmin(method, pathname, body) {
  const response = await fetch(`${api}/auth/v1/admin${pathname}`, {
    method,
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Local auth admin ${method} ${pathname} failed with HTTP ${response.status}.`);
  return data;
}

async function createUser() {
  const email = `chat-${randomUUID().slice(0, 8)}@feltus-chat-live.test`;
  const password = randomBytes(18).toString("base64url");
  const user = await authAdmin("POST", "/users", { email, password, email_confirm: true });
  const token = await fetch(`${api}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: publicKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  }).then(response => response.json());
  if (!token.access_token) throw new Error("Test user sign-in failed.");
  return { id: user.id ?? user.user?.id, accessToken: token.access_token };
}

// The same request shape the FELTUS server's tableRequest sends: the user's JWT, so RLS applies.
function restAs(accessToken) {
  return async (table, method, { body = null, query = "", prefer = "return=representation" } = {}) => {
    const headers = { apikey: publicKey, Authorization: `Bearer ${accessToken}` };
    if (["POST", "PATCH", "DELETE"].includes(method)) { headers["Content-Type"] = "application/json"; headers.Prefer = prefer; }
    const response = await fetch(`${api}/rest/v1/${table}${query}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: response.status, data };
  };
}
const restAnon = async (table, query = "") => {
  const response = await fetch(`${api}/rest/v1/${table}${query}`, { headers: { apikey: publicKey } });
  return { status: response.status, data: await response.json().catch(() => null) };
};

const readJsonBody = async req => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text || "{}");
};
const sendJson = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
};

const users = [];
let server = null;
try {
  const ownerA = await createUser();
  const ownerB = await createUser();
  users.push(ownerA, ownerB);
  const byToken = new Map(users.map(user => [user.id, user]));

  // The real handler, with the real AI policy/provider/router path pointed at local Ollama.
  let currentUser = null;
  const handler = createFeltusChatHandler({
    tableRequest: (...args) => restAs(currentUser.accessToken)(...args),
    getUser: () => (currentUser ? { id: currentUser.id } : null),
    readBody: readJsonBody,
    send: sendJson,
    env: {
      FELTUS_AI_PROVIDER: "ollama",
      FELTUS_AI_ENDPOINT: aiEndpoint.origin,
      FELTUS_AI_ENDPOINT_TRUST: "local_private",
      FELTUS_AI_MODEL: aiModel,
      FELTUS_AI_RATE_LIMIT_MAX: "unlimited",
      FELTUS_AI_TIMEOUT_MS: "300000"
    }
  });
  server = http.createServer(async (req, res) => {
    currentUser = byToken.get(req.headers["x-live-user"]) || null;
    const url = new URL(req.url, "http://chat.local");
    if (!(await handler(req, res, url))) sendJson(res, 404, { error: "Route not found." });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = user => async (method, pathname, body) => {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: { "Content-Type": "application/json", "x-live-user": user.id },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if ((response.headers.get("content-type") || "").startsWith("text/event-stream")) {
      const events = [];
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let firstTokenAt = null;
      const started = Date.now();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!block.startsWith("event:")) continue;
          const [eventLine, dataLine] = block.split("\n");
          const event = { event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)), at: Date.now() - started };
          if (event.event === "token" && firstTokenAt === null) firstTokenAt = event.at;
          events.push(event);
        }
      }
      return { status: response.status, events, firstTokenAt, totalMs: Date.now() - started };
    }
    return { status: response.status, body: await response.json() };
  };
  const asA = call(ownerA);
  const asB = call(ownerB);
  const restA = restAs(ownerA.accessToken);
  const restB = restAs(ownerB.accessToken);
  let first;
  let second;

  await test("live: multiple standalone threads are created in Postgres without an app_id", async () => {
    first = (await asA("POST", "/api/chat/threads", {})).body.thread;
    second = (await asA("POST", "/api/chat/threads", { title: "Second live thread" })).body.thread;
    assert.ok(first?.id && second?.id && first.id !== second.id);
    assert.equal(first.app_id, null);
    assert.equal(second.app_id, null);
    assert.equal(first.owner_id, ownerA.id);
    const listed = await asA("GET", "/api/chat/threads?app_id=none");
    assert.deepEqual(listed.body.threads.map(thread => thread.id).sort(), [first.id, second.id].sort());
  });

  await test(`live: a reply streams token by token from local Ollama (${aiModel}) and is persisted`, async () => {
    const reply = await asA("POST", `/api/chat/threads/${first.id}/messages`, { content: "Reply with one short sentence that includes the word FELTUS." });
    assert.equal(reply.status, 200);
    const tokens = reply.events.filter(event => event.event === "token");
    const last = reply.events.at(-1);
    assert.equal(reply.events[0].event, "message.created");
    assert.equal(last.event, "done", `stream ended with ${last?.event}: ${JSON.stringify(last?.data)}`);
    assert.ok(tokens.length > 1, "the reply arrived as several token events");
    assert.ok(reply.firstTokenAt < last.at, "tokens arrived before the stream finished");
    assert.equal(last.data.message.model, aiModel);
    assert.equal(last.data.message.content, tokens.map(event => event.data.text).join(""), "the saved reply equals the streamed tokens");
    const stored = await asA("GET", `/api/chat/threads/${first.id}`);
    assert.deepEqual(stored.body.messages.map(message => [message.role, message.status]), [["user", "complete"], ["assistant", "complete"]]);
    assert.notEqual(stored.body.thread.title, "New chat", "the first message titled the thread");
    console.log(`     ${tokens.length} tokens, first token after ${reply.firstTokenAt} ms, total ${reply.totalMs} ms`);
  });

  await test("live: a second thread streams independently", async () => {
    const reply = await asA("POST", `/api/chat/threads/${second.id}/messages`, { content: "Say hello in five words or fewer." });
    assert.equal(reply.events.at(-1).event, "done");
    const messages = (await asA("GET", `/api/chat/threads/${second.id}`)).body.messages;
    assert.equal(messages.length, 2);
    assert.equal((await asA("GET", `/api/chat/threads/${first.id}`)).body.messages.length, 2, "the first thread is unchanged");
  });

  await test("live RLS: another user cannot see, rename, delete, or post into the owner's threads", async () => {
    assert.deepEqual((await asB("GET", "/api/chat/threads")).body.threads, []);
    for (const [method, pathname, body] of [
      ["GET", `/api/chat/threads/${first.id}`],
      ["PATCH", `/api/chat/threads/${first.id}`, { title: "Taken" }],
      ["DELETE", `/api/chat/threads/${first.id}`],
      ["POST", `/api/chat/threads/${first.id}/messages`, { content: "Let me in" }]
    ]) {
      assert.equal((await asB(method, pathname, body)).status, 404, `${method} via the API`);
    }
    // Directly against PostgREST, bypassing the API's own owner filters.
    assert.deepEqual((await restB("feltus_chat_threads", "GET", { query: `?id=eq.${first.id}` })).data, [], "SELECT is filtered by RLS");
    assert.deepEqual((await restB("feltus_chat_messages", "GET", { query: `?thread_id=eq.${first.id}` })).data, []);
    assert.deepEqual((await restB("feltus_chat_threads", "PATCH", { query: `?id=eq.${first.id}`, body: { title: "Taken" } })).data, [], "UPDATE matches no rows");
    assert.deepEqual((await restB("feltus_chat_threads", "DELETE", { query: `?id=eq.${first.id}` })).data, [], "DELETE matches no rows");
    const forgedThread = await restB("feltus_chat_threads", "POST", { body: { owner_id: ownerA.id, title: "Forged" } });
    assert.equal(forgedThread.status, 403, "a thread cannot be created for another owner");
    const intruding = await restB("feltus_chat_messages", "POST", { body: { thread_id: first.id, owner_id: ownerB.id, role: "user", content: "intrusion" } });
    assert.equal(intruding.status, 403, "messages cannot be added to another user's thread");
    assert.equal((await asA("GET", `/api/chat/threads/${first.id}`)).body.messages.length, 2, "the owner's thread is untouched");
  });

  await test("live grants: owner_id/app_id are immutable, messages are append-only, anon has no access", async () => {
    const moveOwner = await restA("feltus_chat_threads", "PATCH", { query: `?id=eq.${first.id}`, body: { owner_id: ownerB.id } });
    assert.ok([401, 403].includes(moveOwner.status), `owner_id update is refused (HTTP ${moveOwner.status})`);
    assert.equal(moveOwner.data?.code, "42501");
    const linkApp = await restA("feltus_chat_threads", "PATCH", { query: `?id=eq.${first.id}`, body: { app_id: randomUUID() } });
    assert.equal(linkApp.data?.code, "42501", "app_id update is refused");
    const rename = await restA("feltus_chat_threads", "PATCH", { query: `?id=eq.${first.id}`, body: { title: "Renamed directly" } });
    assert.equal(rename.status, 200, "title is updatable by the owner");
    const [message] = (await restA("feltus_chat_messages", "GET", { query: `?thread_id=eq.${first.id}&limit=1` })).data;
    const editMessage = await restA("feltus_chat_messages", "PATCH", { query: `?id=eq.${message.id}`, body: { content: "rewritten" } });
    assert.equal(editMessage.data?.code, "42501", "messages cannot be edited");
    const anonThreads = await restAnon("feltus_chat_threads");
    assert.ok([401, 403].includes(anonThreads.status) && anonThreads.data?.code === "42501", `anon is refused (HTTP ${anonThreads.status})`);
    const foreignApp = await restA("feltus_chat_threads", "POST", { body: { owner_id: ownerA.id, app_id: randomUUID(), title: "Foreign app" } });
    assert.equal(foreignApp.status, 403, "a thread cannot be linked to an app the owner cannot read");
  });

  await test("live: rename and delete through the API; deleting cascades to messages", async () => {
    const renamed = await asA("PATCH", `/api/chat/threads/${second.id}`, { title: "Renamed live thread" });
    assert.equal(renamed.body.thread.title, "Renamed live thread");
    assert.equal((await asA("DELETE", `/api/chat/threads/${second.id}`)).status, 200);
    assert.equal((await asA("GET", `/api/chat/threads/${second.id}`)).status, 404);
    const orphaned = await fetch(`${api}/rest/v1/feltus_chat_messages?thread_id=eq.${second.id}&select=id`, { headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } }).then(response => response.json());
    assert.deepEqual(orphaned, [], "no messages remain for the deleted thread (checked with service_role)");
  });
} finally {
  server?.close();
  // Clean up: remove the test users' threads (messages cascade), then the users.
  for (const user of users) {
    await restAs(user.accessToken)("feltus_chat_threads", "DELETE", { query: `?owner_id=eq.${user.id}`, prefer: "return=minimal" }).catch(() => {});
    await authAdmin("DELETE", `/users/${user.id}`).catch(error => console.error(`cleanup: ${error.message}`));
  }
}

const failed = results.filter(result => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed (local Supabase ${api}, local AI ${aiEndpoint.origin})`);
process.exitCode = failed ? 1 : 0;
