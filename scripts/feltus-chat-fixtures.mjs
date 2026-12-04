// Shared FELTUS Chat test fixtures: an in-memory PostgREST stand-in that enforces the same
// owner-only rules as the feltus_chat_* RLS policies and column grants, and scripted
// streaming AI providers. Used by feltus-chat-smoke.mjs and feltus-chat-ui-tests.mjs.

import { randomUUID } from "node:crypto";

export function createChatStore() {
  const tables = { feltus_chat_threads: [], feltus_chat_messages: [] };
  let currentUser = null;
  let clock = Date.parse("2026-12-01T09:00:00.000Z");
  const calls = [];
  const nextTimestamp = () => new Date((clock += 1000)).toISOString();
  function parse(query) {
    const params = new URLSearchParams(String(query || "").replace(/^\?/, ""));
    const filters = [];
    let order = null;
    let limit = null;
    let select = null;
    for (const [key, value] of params) {
      if (key === "order") order = value.split(".");
      else if (key === "limit") limit = Number(value);
      else if (key === "select") select = value.split(",");
      else filters.push([key, value]);
    }
    return { filters, order, limit, select };
  }
  const matches = (row, filters) => filters.every(([key, value]) => {
    if (value === "is.null") return row[key] === null;
    const [operator, ...rest] = value.split(".");
    const operand = rest.join(".");
    if (operator === "eq") return String(row[key]) === operand;
    if (operator === "gt") return String(row[key]) > operand;
    if (operator === "gte") return String(row[key]) >= operand;
    throw new Error(`Unsupported filter ${key}=${value}`);
  });
  const project = (row, select) => select ? Object.fromEntries(select.map(key => [key, row[key]])) : { ...row };
  // RLS: owner_id = auth.uid() on every row the caller can see or change.
  const visible = table => tables[table].filter(row => row.owner_id === currentUser);
  return {
    tables,
    calls,
    as(userId) { currentUser = userId || null; },
    async tableRequest(table, method, { body = null, query = "" } = {}) {
      calls.push({ table, method, query, body });
      if (!tables[table]) return { status: 404, data: { message: "unknown table" } };
      if (!currentUser) return { status: 401, data: null };
      const { filters, order, limit, select } = parse(query);
      if (method === "GET") {
        let rows = visible(table).filter(row => matches(row, filters));
        if (order) {
          const [key, direction] = order;
          rows = [...rows].sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (direction === "desc" ? -1 : 1));
        }
        if (limit) rows = rows.slice(0, limit);
        return { status: 200, data: rows.map(row => project(row, select)) };
      }
      if (method === "POST") {
        if (body.owner_id !== currentUser) return { status: 403, data: { message: "new row violates row-level security policy" } };
        if (table === "feltus_chat_messages" && !visible("feltus_chat_threads").some(thread => thread.id === body.thread_id)) {
          return { status: 403, data: { message: "new row violates row-level security policy" } };
        }
        if (table === "feltus_chat_threads" && body.app_id !== null) {
          return { status: 403, data: { message: "new row violates row-level security policy" } };
        }
        const now = nextTimestamp();
        const row = table === "feltus_chat_threads"
          ? { id: randomUUID(), model: null, created_at: now, updated_at: now, ...body }
          : { id: randomUUID(), created_at: now, ...body };
        tables[table].push(row);
        return { status: 201, data: [project(row, select)] };
      }
      if (method === "PATCH") {
        // Column grants: users may update only title, model, and updated_at; messages never.
        if (table === "feltus_chat_messages") return { status: 403, data: { code: "42501", message: "permission denied" } };
        if (Object.keys(body).some(key => !["title", "model", "updated_at"].includes(key))) return { status: 403, data: { code: "42501", message: "permission denied" } };
        const rows = visible(table).filter(row => matches(row, filters));
        for (const row of rows) Object.assign(row, body, body.updated_at ? { updated_at: nextTimestamp() } : {});
        return { status: 200, data: rows.map(row => project(row, select)) };
      }
      if (method === "DELETE") {
        const rows = visible(table).filter(row => matches(row, filters));
        tables[table] = tables[table].filter(row => !rows.includes(row));
        if (table === "feltus_chat_threads") {
          const ids = new Set(rows.map(row => row.id));
          tables.feltus_chat_messages = tables.feltus_chat_messages.filter(message => !ids.has(message.thread_id));
        }
        return { status: 200, data: rows.map(row => project(row, select)) };
      }
      return { status: 405, data: null };
    }
  };
}

// Replies are arrays of token strings, used in order (the last repeats). A reply may also be
// a function (prompt, options) => tokens. delayMs spaces tokens out; the abort signal is honoured.
export function scriptedAI(replies, { models = ["llama3:8b"], delayMs = 0 } = {}) {
  const prompts = [];
  let index = 0;
  return {
    prompts,
    model: models[0],
    async listModels() { return models.map(name => ({ name })); },
    async *generateStream(prompt, options = {}) {
      prompts.push({ prompt, options });
      const next = replies[Math.min(index, replies.length - 1)];
      index += 1;
      // A reply is a token array, or { tokens, done_reason?, finish_reason? } to report why
      // the provider stopped (Ollama's done_reason / OpenAI-compatible finish_reason).
      const value = typeof next === "function" ? next(prompt, options) : next;
      const reply = Array.isArray(value) ? value : value.tokens;
      const stop = Array.isArray(value) ? {} : Object.fromEntries(["done_reason", "finish_reason"].filter(key => value[key]).map(key => [key, value[key]]));
      for (const piece of reply) {
        if (options.signal?.aborted) return;
        await new Promise(resolve => (delayMs ? setTimeout(resolve, delayMs) : setImmediate(resolve)));
        if (options.signal?.aborted) return;
        yield { done: false, response: piece };
      }
      yield { done: true, response: "", prompt_eval_count: 12, eval_count: reply.length, ...stop };
    }
  };
}
