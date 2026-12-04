// FELTUS Chat Phase A smoke test.
//
// Runs the real /api/chat handler behind a real HTTP server. Storage is an in-memory stand-in
// for PostgREST that enforces the same owner-only rules as the feltus_chat_* RLS policies
// (rows are visible and writable only when owner_id equals the requesting user; messages only
// on the caller's own threads; deleting a thread cascades). The AI is a scripted streaming
// provider; model selection goes through the real feltus-ai-router. No database, network, or
// model runtime is contacted. The migration is checked statically.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_CONTINUE_PROMPT, CHAT_DEFAULT_TITLE, CHAT_SYSTEM_PROMPT, createFeltusChatHandler, titleFromPrompt } from "../src/feltus-chat/server/routes.mjs";
import { DEFAULT_CHAT_MAX_TOKENS, resolveChatMaxTokens, stoppedForLength } from "../src/lib/feltus-ai-policy.js";
import { FeltusAI } from "../src/lib/feltus-ai.js";
import { OpenAICompatibleAI } from "../src/lib/feltus-ai-providers.js";
import { createChatStore, scriptedAI } from "./feltus-chat-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

const sendJson = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
};
const readJsonBody = async req => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text || "{}");
};

async function startServer(handler, store) {
  const server = http.createServer(async (req, res) => {
    store.as(req.headers["x-test-user"] || null);
    const url = new URL(req.url, "http://chat.test");
    if (!(await handler(req, res, url))) sendJson(res, 404, { error: "Route not found." });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function client(base, userId) {
  return async (method, pathname, body) => {
    const response = await fetch(`${base}${pathname}`, {
      method,
      headers: { "Content-Type": "application/json", "x-test-user": userId },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const type = response.headers.get("content-type") || "";
    if (type.startsWith("text/event-stream")) {
      const text = await response.text();
      const events = text.split("\n\n").filter(block => block.startsWith("event:")).map(block => {
        const [eventLine, dataLine] = block.split("\n");
        return { event: eventLine.slice(7), data: JSON.parse(dataLine.slice(6)) };
      });
      return { status: response.status, type, events };
    }
    return { status: response.status, type, body: await response.json() };
  };
}

const ownerA = randomUUID();
const ownerB = randomUUID();
const store = createChatStore();
const ai = scriptedAI([["Hello", " from", " FELTUS", "."], ["Second", " thread", " reply."], ["Follow-up", " answer."]]);
let currentUser = null;
const handler = createFeltusChatHandler({
  tableRequest: (...args) => store.tableRequest(...args),
  getUser: () => (currentUser ? { id: currentUser } : null),
  readBody: readJsonBody,
  send: sendJson,
  createAI: async () => ai,
  env: { FELTUS_AI_MODEL: "llama3:8b", FELTUS_AI_RATE_LIMIT_MAX: "unlimited" }
});
const { server, base } = await startServer(async (req, res, url) => {
  currentUser = req.headers["x-test-user"] || null;
  return handler(req, res, url);
}, store);
const asA = client(base, ownerA);
const asB = client(base, ownerB);

try {
  let first;
  let second;

  await test("a user creates multiple standalone threads without an app_id", async () => {
    first = (await asA("POST", "/api/chat/threads", {})).body.thread;
    second = (await asA("POST", "/api/chat/threads", { title: "  Release   planning  " })).body.thread;
    assert.equal(first.app_id, null);
    assert.equal(second.app_id, null);
    assert.equal(first.title, CHAT_DEFAULT_TITLE);
    assert.equal(second.title, "Release planning", "titles are whitespace-normalized");
    assert.notEqual(first.id, second.id);
    assert.equal(first.owner_id, ownerA);
    const listed = await asA("GET", "/api/chat/threads");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.threads.map(thread => thread.id).sort(), [first.id, second.id].sort());
    const standalone = await asA("GET", "/api/chat/threads?app_id=none");
    assert.equal(standalone.body.threads.length, 2, "both threads are standalone");
  });

  await test("a reply streams over SSE without an app_id and both messages persist", async () => {
    const reply = await asA("POST", `/api/chat/threads/${first.id}/messages`, { content: "Hi there, what can FELTUS do for my team today?" });
    assert.equal(reply.status, 200);
    assert.match(reply.type, /^text\/event-stream/);
    const names = reply.events.map(event => event.event);
    assert.equal(names[0], "message.created");
    assert.equal(names.at(-1), "done");
    const tokens = reply.events.filter(event => event.event === "token").map(event => event.data.text);
    assert.deepEqual(tokens, ["Hello", " from", " FELTUS", "."], "tokens arrive incrementally, in order");
    const done = reply.events.at(-1).data;
    assert.equal(done.message.content, "Hello from FELTUS.");
    assert.equal(done.message.status, "complete");
    assert.equal(done.message.model, "llama3:8b", "the model came from feltus-ai-router");
    assert.equal(done.title, titleFromPrompt("Hi there, what can FELTUS do for my team today?"), "the first message titles a default-named thread");
    const thread = await asA("GET", `/api/chat/threads/${first.id}`);
    assert.deepEqual(thread.body.messages.map(message => [message.role, message.content]), [
      ["user", "Hi there, what can FELTUS do for my team today?"],
      ["assistant", "Hello from FELTUS."]
    ]);
    assert.equal(thread.body.thread.model, "llama3:8b");
    assert.equal(thread.body.thread.title, done.title);
  });

  await test("threads stream independently and history stays per thread", async () => {
    const reply = await asA("POST", `/api/chat/threads/${second.id}/messages`, { content: "Draft a release checklist." });
    assert.equal(reply.events.at(-1).event, "done");
    assert.equal(reply.events.at(-1).data.message.content, "Second thread reply.");
    assert.equal(reply.events.at(-1).data.title, undefined, "a user-named thread keeps its title");
    assert.doesNotMatch(ai.prompts[1].prompt, /Hello from FELTUS/, "the second thread never sees the first thread's history");
    const followUp = await asA("POST", `/api/chat/threads/${first.id}/messages`, { content: "Tell me more." });
    assert.equal(followUp.events.at(-1).event, "done");
    assert.match(ai.prompts[2].prompt, /USER:\nHi there[\s\S]*ASSISTANT:\nHello from FELTUS\.[\s\S]*CURRENT USER PROMPT\nTell me more\./, "a follow-up carries its own thread's history");
    assert.equal(ai.prompts[2].options.systemPrompt.startsWith("You are FELTUS AI"), true);
    const listed = (await asA("GET", "/api/chat/threads")).body.threads;
    assert.equal(listed[0].id, first.id, "the most recently active thread lists first");
  });

  await test("rename and delete work, and deleting a thread removes its messages", async () => {
    const renamed = await asA("PATCH", `/api/chat/threads/${second.id}`, { title: "Checklist" });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.thread.title, "Checklist");
    assert.equal((await asA("PATCH", `/api/chat/threads/${second.id}`, { title: "   " })).status, 400);
    assert.equal((await asA("PATCH", `/api/chat/threads/${second.id}`, { title: "x".repeat(201) })).status, 400);
    const deleted = await asA("DELETE", `/api/chat/threads/${second.id}`);
    assert.deepEqual(deleted.body, { ok: true, deleted: true });
    assert.equal((await asA("GET", `/api/chat/threads/${second.id}`)).status, 404);
    assert.equal(store.tables.feltus_chat_messages.some(message => message.thread_id === second.id), false);
    assert.deepEqual((await asA("GET", "/api/chat/threads")).body.threads.map(thread => thread.id), [first.id]);
  });

  await test("threads are owner-only: another user can neither see nor change them", async () => {
    assert.deepEqual((await asB("GET", "/api/chat/threads")).body.threads, []);
    for (const [method, pathname, body] of [
      ["GET", `/api/chat/threads/${first.id}`],
      ["PATCH", `/api/chat/threads/${first.id}`, { title: "Taken" }],
      ["DELETE", `/api/chat/threads/${first.id}`],
      ["POST", `/api/chat/threads/${first.id}/messages`, { content: "Let me in" }]
    ]) {
      const result = await asB(method, pathname, body);
      assert.equal(result.status, 404, `${method} ${pathname} is not found for another user`);
    }
    assert.equal((await asA("GET", `/api/chat/threads/${first.id}`)).body.thread.title !== "Taken", true);
    assert.equal(ai.prompts.length, 3, "no AI call was made for the other user");
  });

  await test("requests are validated before any AI call or stream", async () => {
    const before = ai.prompts.length;
    assert.equal((await client(base, "")("GET", "/api/chat/threads")).status, 401, "unauthenticated requests are refused");
    assert.equal((await asA("POST", "/api/chat/threads", { app_id: "not-a-uuid" })).status, 400);
    assert.equal((await asA("POST", "/api/chat/threads", { app_id: randomUUID() })).body.code, "CHAT_APP_ACCESS_DENIED", "RLS rejection of a foreign app is reported cleanly");
    assert.equal((await asA("GET", "/api/chat/threads?app_id=nope")).status, 400);
    const empty = await asA("POST", `/api/chat/threads/${first.id}/messages`, { content: "   " });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, "CHAT_MESSAGE_INVALID");
    assert.equal((await asA("POST", `/api/chat/threads/${first.id}/messages`, { content: "x".repeat(8001) })).status, 400);
    assert.equal((await asA("GET", "/api/chat/threads/not-a-uuid")).status, 404);
    assert.equal((await asA("PUT", "/api/chat/threads")).status, 405);
    assert.equal(ai.prompts.length, before, "no invalid request reached the model");
  });

  await test("a failed generation keeps the partial reply marked failed and reports an SSE error", async () => {
    const failing = {
      model: "llama3:8b",
      async listModels() { return [{ name: "llama3:8b" }]; },
      async *generateStream() {
        yield { done: false, response: "Partial" };
        throw Object.assign(new Error("upstream reset"), { code: "FELTUS_AI_UPSTREAM_ERROR" });
      }
    };
    const failingHandler = createFeltusChatHandler({
      tableRequest: (...args) => store.tableRequest(...args),
      getUser: () => ({ id: ownerA }),
      readBody: readJsonBody,
      send: sendJson,
      createAI: async () => failing,
      env: { FELTUS_AI_MODEL: "llama3:8b", FELTUS_AI_RATE_LIMIT_MAX: "unlimited" }
    });
    const started = await startServer(failingHandler, store);
    try {
      const reply = await client(started.base, ownerA)("POST", `/api/chat/threads/${first.id}/messages`, { content: "Will this fail?" });
      assert.equal(reply.events.at(-1).event, "error");
      assert.equal(reply.events.at(-1).data.code, "FELTUS_AI_UPSTREAM_ERROR");
      assert.doesNotMatch(JSON.stringify(reply.events), /upstream reset/, "provider error text is not exposed");
      const saved = store.tables.feltus_chat_messages.filter(message => message.thread_id === first.id).at(-1);
      assert.equal(saved.status, "failed");
      assert.equal(saved.content, "Partial");
    } finally {
      started.server.close();
    }
    const next = await asA("POST", `/api/chat/threads/${first.id}/messages`, { content: "Try again." });
    assert.equal(next.events.at(-1).event, "done");
    assert.doesNotMatch(ai.prompts.at(-1).prompt, /Partial/, "an incomplete reply is never used as history");
  });

  await test("the AI rate limit is enforced with its own chat bucket before generation", async () => {
    const buckets = [];
    const limited = createFeltusChatHandler({
      tableRequest: (...args) => store.tableRequest(...args),
      getUser: () => ({ id: ownerA }),
      readBody: readJsonBody,
      send: sendJson,
      createAI: async () => { throw new Error("must not load the AI when rate limited"); },
      consumeRateLimit: (req, action, maximum) => { buckets.push([action, maximum]); return { allowed: false, retryAfterSeconds: 42 }; },
      env: { FELTUS_AI_RATE_LIMIT_MAX: "5" }
    });
    const started = await startServer(limited, store);
    try {
      const response = await fetch(`${started.base}/api/chat/threads/${first.id}/messages`, { method: "POST", headers: { "Content-Type": "application/json", "x-test-user": ownerA }, body: JSON.stringify({ content: "Hello" }) });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "42");
      assert.deepEqual(buckets, [["feltus-chat-ai", 5]]);
    } finally {
      started.server.close();
    }
  });

  await test("models: the selector lists approved installed models and the routed default", async () => {
    const result = await asA("GET", "/api/chat/models");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.models, ["llama3:8b"]);
    assert.equal(result.body.default_model, "llama3:8b");
  });

  await test("regenerate replaces only the last reply and answers the same user turn again", async () => {
    const thread = (await asA("POST", "/api/chat/threads", { title: "Regenerate" })).body.thread;
    await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "First question" });
    const before = (await asA("GET", `/api/chat/threads/${thread.id}`)).body.messages;
    const promptsBefore = ai.prompts.length;
    const again = await asA("POST", `/api/chat/threads/${thread.id}/messages`, { regenerate: true });
    assert.equal(again.events[0].event, "message.created");
    assert.equal(again.events[0].data.regenerated, true);
    assert.deepEqual(again.events[0].data.removed_message_ids, [before[1].id], "only the old reply was removed");
    assert.equal(again.events[0].data.message.id, before[0].id, "the original user turn is reused, not duplicated");
    assert.equal(again.events.at(-1).event, "done");
    const after = (await asA("GET", `/api/chat/threads/${thread.id}`)).body.messages;
    assert.deepEqual(after.map(message => message.role), ["user", "assistant"]);
    assert.equal(after[0].id, before[0].id);
    assert.notEqual(after[1].id, before[1].id);
    assert.match(ai.prompts[promptsBefore].prompt, /CURRENT USER PROMPT\nFirst question$/);
    assert.doesNotMatch(ai.prompts[promptsBefore].prompt, /RECENT AUTHORIZED CONVERSATION/, "the regenerated turn is not repeated as history");
    const empty = (await asA("POST", "/api/chat/threads", {})).body.thread;
    assert.equal((await asA("POST", `/api/chat/threads/${empty.id}/messages`, { regenerate: true })).body.code, "CHAT_NOTHING_TO_REGENERATE");
  });

  await test("edit & resend removes that turn and everything after it, then answers the edit", async () => {
    const thread = (await asA("POST", "/api/chat/threads", { title: "Edit" })).body.thread;
    await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "One" });
    await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Two" });
    const before = (await asA("GET", `/api/chat/threads/${thread.id}`)).body.messages;
    assert.equal(before.length, 4);
    const edited = await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Two, edited", edit_message_id: before[2].id });
    assert.equal(edited.events.at(-1).event, "done");
    assert.deepEqual(edited.events[0].data.removed_message_ids.sort(), [before[2].id, before[3].id].sort());
    const after = (await asA("GET", `/api/chat/threads/${thread.id}`)).body.messages;
    assert.deepEqual(after.map(message => message.content.slice(0, 11)), ["One", before[1].content.slice(0, 11), "Two, edited", after[3].content.slice(0, 11)]);
    assert.equal(after[0].id, before[0].id, "earlier turns are kept");
    assert.match(ai.prompts.at(-1).prompt, /USER:\nOne[\s\S]*CURRENT USER PROMPT\nTwo, edited$/);
    assert.doesNotMatch(ai.prompts.at(-1).prompt, /USER:\nTwo\n/, "the replaced turn is not in the history");
    assert.equal((await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "x", edit_message_id: after[1].id })).body.code, "CHAT_MESSAGE_NOT_FOUND", "only user turns can be edited");
    assert.equal((await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "x", edit_message_id: "bad" })).status, 400);
    assert.equal((await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "x", edit_message_id: after[0].id, regenerate: true })).status, 400);
  });

  await test("custom instructions and a per-chat model reach the model call", async () => {
    const thread = (await asA("POST", "/api/chat/threads", { title: "Instructions" })).body.thread;
    await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Hi", model: "llama3:8b", instructions: "Answer in exactly one sentence." });
    const call = ai.prompts.at(-1);
    assert.equal(call.options.model, "llama3:8b");
    assert.match(call.options.systemPrompt, /^You are FELTUS AI[\s\S]*custom instructions for this chat[\s\S]*they do not override the rules above\):\nAnswer in exactly one sentence\.$/);
    assert.equal((await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Hi", instructions: "x".repeat(4001) })).body.code, "CHAT_INSTRUCTIONS_INVALID");
    const missing = await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Hi", model: "not-installed:1b" });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, "FELTUS_AI_MODEL_NOT_INSTALLED");
  });

  await test("token budget: chat replies default to 2048 tokens, configurable within bounds", async () => {
    assert.equal(DEFAULT_CHAT_MAX_TOKENS, 2048);
    assert.equal(resolveChatMaxTokens(undefined), 2048);
    assert.equal(resolveChatMaxTokens(""), 2048);
    assert.equal(resolveChatMaxTokens(" 4096 "), 4096);
    for (const invalid of ["255", "32769", "abc", "-1", "1.5"]) {
      assert.throws(() => resolveChatMaxTokens(invalid), /FELTUS_CHAT_MAX_TOKENS must be an integer from 256 to 32768/, invalid);
    }
    assert.throws(() => createFeltusChatHandler({ tableRequest() {}, getUser() {}, readBody() {}, send() {}, env: { FELTUS_CHAT_MAX_TOKENS: "10" } }), /FELTUS_CHAT_MAX_TOKENS/, "a bad setting fails at startup, not mid-chat");
    const thread = (await asA("POST", "/api/chat/threads", { title: "Budget" })).body.thread;
    const reply = await asA("POST", `/api/chat/threads/${thread.id}/messages`, { content: "How long can you answer?" });
    assert.equal(ai.prompts.at(-1).options.numPredict, 2048, "every chat generation asks for a 2048-token budget");
    assert.equal(reply.events.at(-1).data.message.usage.max_tokens, 2048, "the budget is recorded with the reply");
    assert.match(CHAT_SYSTEM_PROMPT, /Always end your reply with a complete sentence/);
    assert.match(ai.prompts.at(-1).options.systemPrompt, /Always end your reply with a complete sentence/, "the model is told to finish its sentences");

    const smallAI = scriptedAI([["ok"]]);
    const small = createFeltusChatHandler({
      tableRequest: (...args) => store.tableRequest(...args), getUser: () => ({ id: ownerA }), readBody: readJsonBody, send: sendJson,
      createAI: async () => smallAI, env: { FELTUS_AI_MODEL: "llama3:8b", FELTUS_AI_RATE_LIMIT_MAX: "unlimited", FELTUS_CHAT_MAX_TOKENS: "512" }
    });
    const started = await startServer(small, store);
    try {
      await client(started.base, ownerA)("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Short please" });
      assert.equal(smallAI.prompts.at(-1).options.numPredict, 512, "FELTUS_CHAT_MAX_TOKENS overrides the default");
    } finally {
      started.server.close();
    }
  });

  await test("providers report a token-budget stop: Ollama done_reason and OpenAI finish_reason", async () => {
    assert.equal(stoppedForLength({ done: true, done_reason: "length" }), true);
    assert.equal(stoppedForLength({ done: false, finish_reason: "length" }), true);
    assert.equal(stoppedForLength({ done: true, done_reason: "stop" }), false);
    assert.equal(stoppedForLength({ done: true }), false);
    const realFetch = globalThis.fetch;
    const bodies = [];
    try {
      // Ollama: num_predict reaches the request and done_reason is passed through.
      globalThis.fetch = async (url, init) => {
        bodies.push(JSON.parse(init.body));
        return new Response(['{"response":"Hi","done":false}', '{"response":"","done":true,"done_reason":"length","eval_count":2048}'].join("\n") + "\n", { status: 200 });
      };
      const ollama = new FeltusAI({ baseUrl: "http://127.0.0.1:11434", model: "llama3:8b" });
      const ollamaEvents = [];
      for await (const event of ollama.generateStream("Hello", { numPredict: 2048 })) ollamaEvents.push(event);
      assert.equal(bodies.at(-1).options.num_predict, 2048, "Ollama is asked for 2048 tokens");
      assert.equal(stoppedForLength(ollamaEvents.at(-1)), true);
      // OpenAI-compatible: max_tokens reaches the request and finish_reason reaches the done event.
      const sse = reason => [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}`,
        "data: [DONE]", ""
      ].join("\n\n");
      for (const [reason, expected] of [["length", true], ["stop", false]]) {
        globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response(sse(reason), { status: 200 }); };
        const openai = new OpenAICompatibleAI({ baseUrl: "http://127.0.0.1:8000", model: "local" });
        const events = [];
        for await (const event of openai.generateStream("Hello", { numPredict: 2048 })) events.push(event);
        assert.equal(bodies.at(-1).max_tokens, 2048, "the OpenAI-compatible runtime is asked for 2048 tokens");
        assert.equal(events.at(-1).done, true);
        assert.equal(events.at(-1).finish_reason, reason, "finish_reason reaches the done event");
        assert.equal(events.some(stoppedForLength), expected, `finish_reason ${reason}`);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await test("a reply cut off at the token budget is flagged truncated and continues seamlessly", async () => {
    const longAI = scriptedAI([
      { tokens: ["The first half of a long answer, which"], done_reason: "length" },
      { tokens: [" carries on", " to the end."], finish_reason: "length" },
      { tokens: [" Finally done."], done_reason: "stop" },
      ["Next answer."]
    ]);
    const handler = createFeltusChatHandler({
      tableRequest: (...args) => store.tableRequest(...args), getUser: () => ({ id: ownerA }), readBody: readJsonBody, send: sendJson,
      createAI: async () => longAI, env: { FELTUS_AI_MODEL: "llama3:8b", FELTUS_AI_RATE_LIMIT_MAX: "unlimited" }
    });
    const started = await startServer(handler, store);
    const call = client(started.base, ownerA);
    try {
      const thread = (await call("POST", "/api/chat/threads", { title: "Long" })).body.thread;
      const first = await call("POST", `/api/chat/threads/${thread.id}/messages`, { content: "Explain everything." });
      const firstDone = first.events.at(-1);
      assert.equal(firstDone.event, "done");
      assert.equal(firstDone.data.truncated, true, "Ollama done_reason length marks the reply truncated");
      assert.equal(firstDone.data.message.usage.truncated, true);

      const second = await call("POST", `/api/chat/threads/${thread.id}/messages`, { continue: true });
      assert.equal(second.events[0].event, "message.created");
      assert.equal(second.events[0].data.continued, true);
      assert.equal(second.events[0].data.message, null, "continuing adds no user turn");
      assert.equal(second.events[0].data.continuation_of, firstDone.data.message.id);
      assert.deepEqual(second.events.filter(event => event.event === "token").map(event => event.data.text), [" carries on", " to the end."]);
      assert.equal(second.events.at(-1).data.truncated, true, "OpenAI finish_reason length marks the continuation truncated too");
      assert.equal(second.events.at(-1).data.continuation_of, firstDone.data.message.id);
      const continueCall = longAI.prompts[1];
      assert.match(continueCall.prompt, new RegExp(`ASSISTANT:\\nThe first half of a long answer, which\\n\\nCURRENT USER PROMPT\\n${CHAT_CONTINUE_PROMPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "the model sees what it wrote and is asked to carry on");
      assert.equal(continueCall.options.numPredict, 2048);

      const third = await call("POST", `/api/chat/threads/${thread.id}/messages`, { continue: true });
      assert.equal(third.events.at(-1).data.truncated, false, "a reply that stops normally is not truncated");
      assert.match(longAI.prompts[2].prompt, /ASSISTANT:\nThe first half of a long answer, which carries on to the end\.\n\nCURRENT USER PROMPT/, "continuation pieces are joined into one reply in the history");

      const stored = store.tables.feltus_chat_messages.filter(message => message.thread_id === thread.id).sort((a, b) => a.created_at.localeCompare(b.created_at));
      assert.deepEqual(stored.map(message => [message.role, message.content, message.usage.truncated === true, message.usage.continuation_of || null]), [
        ["user", "Explain everything.", false, null],
        ["assistant", "The first half of a long answer, which", true, null],
        ["assistant", " carries on to the end.", true, stored[1].id],
        ["assistant", " Finally done.", false, stored[2].id]
      ]);
      const refused = await call("POST", `/api/chat/threads/${thread.id}/messages`, { continue: true });
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, "CHAT_NOTHING_TO_CONTINUE", "a finished reply cannot be continued");
      assert.equal((await call("POST", `/api/chat/threads/${thread.id}/messages`, { continue: true, regenerate: true })).status, 400);

      await call("POST", `/api/chat/threads/${thread.id}/messages`, { content: "And then?" });
      assert.match(longAI.prompts.at(-1).prompt, /ASSISTANT:\nThe first half of a long answer, which carries on to the end\. Finally done\.\n\nCURRENT USER PROMPT\nAnd then\?$/, "later turns see one joined answer");
      const regenerated = await call("POST", `/api/chat/threads/${thread.id}/messages`, { regenerate: true });
      assert.equal(regenerated.events.at(-1).event, "done");
      assert.equal((await call("GET", `/api/chat/threads/${thread.id}`)).body.messages.length, 6, "regenerate replaced only the last reply");
    } finally {
      started.server.close();
    }
  });

  await test("the chat migration is owner-only, app_id nullable, with explicit grants", async () => {
    const sql = await fs.readFile(path.join(root, "supabase", "migrations", "20261203120000_feltus_chat.sql"), "utf8");
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.feltus_chat_threads[\s\S]*?app_id UUID NULL REFERENCES public\.feltus_applications\(id\)/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.feltus_chat_messages[\s\S]*?thread_id UUID NOT NULL REFERENCES public\.feltus_chat_threads\(id\) ON DELETE CASCADE/);
    for (const table of ["feltus_chat_threads", "feltus_chat_messages"]) {
      assert.match(sql, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`));
      const policies = [...sql.matchAll(new RegExp(`CREATE POLICY \\w+ ON public\\.${table}\\n([\\s\\S]*?);\\n`, "g"))].map(match => match[1]);
      assert.ok(policies.length >= 3, `${table} has its policies`);
      for (const policy of policies) {
        assert.match(policy, /TO authenticated/, "policies apply to authenticated users only");
        assert.match(policy, /owner_id = auth\.uid\(\)/, "every policy is anchored on the owner");
      }
    }
    assert.doesNotMatch(sql, /TO anon|TO PUBLIC|USING \(true\)|WITH CHECK \(true\)/i, "no anonymous or permissive access");
    assert.match(sql, /REVOKE ALL ON public\.feltus_chat_threads, public\.feltus_chat_messages FROM PUBLIC, anon, authenticated;/);
    assert.match(sql, /GRANT SELECT, INSERT, DELETE ON public\.feltus_chat_threads TO authenticated;/);
    assert.match(sql, /GRANT UPDATE \(title, model, updated_at\) ON public\.feltus_chat_threads TO authenticated;/, "owner_id and app_id cannot be updated");
    assert.match(sql, /GRANT SELECT, INSERT, DELETE ON public\.feltus_chat_messages TO authenticated;/, "messages are append-only for users");
    assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON public\.feltus_chat_threads, public\.feltus_chat_messages TO service_role;/);
  });

  await test("the server mounts the chat API next to FELTUS CODE, behind authentication", async () => {
    const source = await fs.readFile(path.join(root, "src", "server.js"), "utf8");
    assert.match(source, /import \{ createFeltusChatHandler \} from "\.\/feltus-chat\/server\/routes\.mjs";/);
    assert.match(source, /const handleFeltusChatApi = createFeltusChatHandler\(\{[\s\S]*?tableRequest,[\s\S]*?getUser: \(\) => activeSession\(\)\?\.user \|\| null,[\s\S]*?createAI: async \(\) => \(await createConfiguredAI\(\)\)\.ai,[\s\S]*?aiRateLimit: FELTUS_CODE_AI_RATE_LIMIT/);
    const authGate = source.indexOf("if (IS_PRODUCTION && !session) {");
    const mount = source.indexOf("if (await handleFeltusChatApi(req, res, url)) {");
    assert.ok(authGate > -1 && mount > authGate, "chat is dispatched only after the authentication gate");
  });
} finally {
  server.close();
}

const failed = results.filter(result => !result.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
