import test from "node:test";
import assert from "node:assert/strict";
import { createChatServer } from "../lib/shim.js";

const TOKEN = "test-token";
const CATALOG = [{ key: "m1", name: "Model One" }];

async function withServer(openChat, fn) {
  const server = createChatServer({ getToken: () => TOKEN, getCatalog: () => CATALOG, openChat });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); }
  finally {
    await new Promise((resolve) => { server.close(() => resolve()); if (typeof server.closeAllConnections === "function") server.closeAllConnections(); });
  }
}

function sseResponse(chunks) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({ start(controller) { for (const c of chunks) controller.enqueue(enc.encode(c)); controller.close(); } });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function parseSse(text) {
  const frames = [];
  let done = false;
  for (const block of text.split("\n\n")) {
    const line = block.split("\n").find((l) => l.startsWith("data:"));
    if (!line) continue;
    const raw = line.slice(5).trim();
    if (raw === "[DONE]") { done = true; continue; }
    try { frames.push(JSON.parse(raw)); } catch {}
  }
  return { frames, done };
}

async function post(base, body, token = TOKEN, extra = {}) {
  return fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token, ...extra },
    body: JSON.stringify(body),
  });
}

const TOOL_FRAMES = [
  'data: {"choices":[{"reasoning_content":"先想"}]}\n',
  'data: {"choices":[{"text":"查一下"}]}\n',
  'data: {"choices":[{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_x","arguments":"{\\"a\\":"}}]}]}\n',
  'data: {"choices":[{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}]}\n',
  'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":999}}\n',
  'data: {"choices":[{"finish_reason":"tool_calls"}]}\n',
];

test("streaming forwards reasoning, text, native tool_calls, usage and finish as OpenAI SSE", async () => {
  let seen;
  const tools = [{ type: "function", function: { name: "get_x", parameters: { type: "object", properties: {} } } }];
  await withServer(async (p) => { seen = p; return sseResponse([...TOOL_FRAMES.slice(0, 2), TOOL_FRAMES[2] + TOOL_FRAMES[3] + TOOL_FRAMES[4], TOOL_FRAMES[5]]); }, async (base) => {
    const res = await post(base, { model: "m1", stream: true, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools, tool_choice: "auto" }, TOKEN, { "x-session-affinity": "conv-A" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const text = await res.text();
    const { frames, done } = parseSse(text);
    assert.equal(done, true);
    assert.equal(frames[0].choices[0].delta.role, "assistant");
    let content = ""; let reasoning = ""; const calls = new Map(); let finish = ""; let usage;
    for (const f of frames) {
      if (f.usage) usage = f.usage;
      const c = f.choices && f.choices[0];
      if (!c) continue;
      const d = c.delta || {};
      if (typeof d.content === "string") content += d.content;
      if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
      for (const tc of d.tool_calls || []) {
        const cur = calls.get(tc.index) || { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function && tc.function.name) cur.name += tc.function.name;
        if (tc.function && tc.function.arguments) cur.arguments += tc.function.arguments;
        calls.set(tc.index, cur);
      }
      if (c.finish_reason) finish = c.finish_reason;
    }
    assert.equal(reasoning, "先想");
    assert.equal(content, "查一下");
    assert.deepEqual([...calls.values()][0], { id: "call_1", name: "get_x", arguments: '{"a":1}' });
    assert.equal(finish, "tool_calls");
    assert.equal(usage.total_tokens, 15);
    assert.equal(usage.choices, undefined);
    // shim passes the complete native request to the host adapter
    assert.equal(seen.model, "m1");
    assert.equal(seen.body.tools[0].function.name, "get_x");
    assert.equal(seen.convKey.startsWith("h:"), true);
    assert.equal(seen.signal instanceof AbortSignal, true);
  });
});

test("non-stream folds native tool_calls/reasoning/usage into a chat.completion JSON", async () => {
  await withServer(async () => sseResponse(TOOL_FRAMES), async (base) => {
    const res = await post(base, { model: "m1", stream: false, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.object, "chat.completion");
    assert.equal(j.model, "m1");
    assert.equal(j.choices[0].message.content, "查一下");
    assert.equal(j.choices[0].message.reasoning_content, "先想");
    assert.equal(j.choices[0].message.tool_calls[0].function.arguments, '{"a":1}');
    assert.equal(j.choices[0].finish_reason, "tool_calls");
    assert.equal(j.usage.total_tokens, 15);
  });
});

test("pre-commit upstream errors become real HTTP error status + OpenAI error JSON", async () => {
  await withServer(async () => { throw Object.assign(new Error("积分不足"), { reasonCode: "QUOTA" }); }, async (base) => {
    const res = await post(base, { model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 402);
    assert.match(res.headers.get("content-type"), /application\/json/);
    const j = await res.json();
    assert.equal(j.error.code, "QUOTA");
    assert.equal(j.error.type, "QUOTA");
    assert.match(j.error.message, /积分不足/);
  });
  await withServer(async () => { throw Object.assign(new Error("稍后再试"), { reasonCode: "RATE_LIMIT" }); }, async (base) => {
    const res = await post(base, { model: "m1", stream: true, messages: [] });
    assert.equal(res.status, 429);
    const j = await res.json();
    assert.equal(j.error.code, "RATE_LIMIT");
    assert.match(j.error.message, /rate limit/i);
  });
  await withServer(async () => { throw Object.assign(new Error("用户无权限"), { reasonCode: "AUTH", status: 401 }); }, async (base) => {
    const res = await post(base, { model: "m1", stream: false, messages: [] });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "AUTH");
  });
});

test("mid-stream errors emit an in-band OpenAI error frame, never fake assistant text", async () => {
  const chunks = ['data: {"choices":[{"text":"部分答案"}]}\n', 'data: {"code":"AuditFailed","message":"内容被审核"}\n'];
  await withServer(async () => sseResponse(chunks), async (base) => {
    const res = await post(base, { model: "m1", stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("部分答案"));
    assert.ok(text.includes('"code":"AUDIT_BLOCKED"'));
    assert.ok(text.trim().endsWith("data: [DONE]"));
    assert.ok(!text.includes("[上游错误]"));
  });
});

test("client disconnect aborts the upstream signal", async () => {
  let captured;
  let aborted = false;
  await withServer((p) => {
    captured = p.signal;
    return new Promise((resolve, reject) => {
      p.signal.addEventListener("abort", () => { aborted = true; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
    });
  }, async (base) => {
    const ctl = new AbortController();
    const pending = fetch(base + "/v1/chat/completions", {
      method: "POST", signal: ctl.signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN },
      body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "long" }] }),
    }).then((r) => r.text()).catch(() => "aborted");
    for (let i = 0; i < 100 && !captured; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.ok(captured, "upstream should have been started");
    ctl.abort();
    await pending;
    for (let i = 0; i < 100 && !aborted; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(aborted, true);
  });
});

test("token and origin gate; GET /v1/models works", async () => {
  await withServer(async () => sseResponse([]), async (base) => {
    const bad = await post(base, { model: "m1", messages: [] }, "wrong");
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error.code, "invalid_token");
    const evil = await post(base, { model: "m1", messages: [] }, TOKEN, { origin: "https://evil.example" });
    assert.equal(evil.status, 403);
    const models = await fetch(base + "/v1/models", { headers: { authorization: "Bearer " + TOKEN } });
    assert.equal(models.status, 200);
    assert.deepEqual((await models.json()).data.map((m) => m.id), ["m1"]);
    const badJson = await fetch(base + "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN }, body: "{bad" });
    assert.equal(badJson.status, 400);
  });
});
