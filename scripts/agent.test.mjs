import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeSidInput, flattenContent, normalizeMessages, normalizeToolChoice, buildUpstreamBody,
  LingxiSseTranslator, foldFrames, classifyHttpError, AgentClient, isFailoverReason, deviceId,
  thinkingLevelMapFor,
} from "../lib/agent.js";

function parseSse(frames) {
  return frames.filter((f) => f !== "data: [DONE]\n\n").map((f) => JSON.parse(f.replace(/^data:\s*/, "").trim()));
}

test("sanitizeSidInput accepts raw, prefixed, quoted and full-cookie input", () => {
  assert.equal(sanitizeSidInput("V02S-raw-value"), "V02S-raw-value");
  assert.equal(sanitizeSidInput("wps_sid=V02S-raw-value"), "V02S-raw-value");
  assert.equal(sanitizeSidInput("  Cookie: foo=1; wps_sid=abc123; other=2 "), "abc123");
  assert.equal(sanitizeSidInput('"quoted-sid"'), "quoted-sid");
  assert.equal(sanitizeSidInput("   "), "");
});

test("normalizeMessages flattens text-only content and preserves OpenAI image parts", () => {
  const { messages, droppedParts } = normalizeMessages([
    { role: "developer", content: "sys" },
    { role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "x" } }, "world"] },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "result" }] },
  ]);
  assert.equal(droppedParts, 0);
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
  assert.deepEqual(messages[1].content, [
    { type: "text", text: "hello" },
    { type: "image_url", image_url: { url: "x" } },
    { type: "text", text: "world" },
  ]);
  assert.equal(messages[2].content, "");
  assert.equal(messages[2].tool_calls[0].id, "c1");
  assert.equal(messages[3].tool_call_id, "c1");
  assert.equal(messages[3].content, "result");
  assert.equal(flattenContent("plain").text, "plain");
  assert.equal(normalizeMessages([{ role: "user", content: [{ type: "text", text: "a" }, { type: "unknown" }] }]).droppedParts, 1);
});

test("normalizeToolChoice downgrades function objects to required", () => {
  assert.equal(normalizeToolChoice(undefined), undefined);
  assert.equal(normalizeToolChoice("auto"), "auto");
  assert.equal(normalizeToolChoice({ type: "function", function: { name: "x" } }), "required");
  assert.equal(normalizeToolChoice({ type: "none" }), "none");
  assert.equal(normalizeToolChoice(42), "auto");
});

test("buildUpstreamBody keeps full tools, flattens messages and maps token/effort fields", () => {
  const tools = [{ type: "function", function: { name: "get_x", parameters: { type: "object", properties: {} } } }];
  const raw = {
    model: "m", stream: false, store: false, prompt_cache_key: "drop-me",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools, tool_choice: { type: "function", function: { name: "get_x" } },
    max_tokens: 321, temperature: 0.2, reasoning_effort: "high",
  };
  const up = buildUpstreamBody(raw, "m2");
  assert.equal(up.model, "m2");
  assert.equal(up.stream, true);
  assert.equal(up.messages[0].content, "hi");
  assert.deepEqual(up.tools, tools);
  assert.equal(up.tool_choice, "required");
  assert.equal(up.base_llm_arguments.max_tokens, 321);
  assert.equal(up.temperature, 0.2);
  assert.equal(up.reasoning_effort, "high");
  assert.equal(up.llm_arguments.reasoning_effort, "high");
  assert.equal("store" in up, false);
  assert.equal("prompt_cache_key" in up, false);
  const noTools = buildUpstreamBody({ messages: [] }, "m");
  assert.equal("tools" in noTools, false);
  assert.equal("tool_choice" in noTools, false);
});

test("LingxiSseTranslator converts reasoning, text, tool_calls, usage and finish across arbitrary chunks", () => {
  const rawFrames = [
    'data: {"choices":[{"reasoning_content":"先想"}]}\n',
    'data: {"choices":[{"text":"你好"}]}\n',
    'data: {"choices":[{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_x","arguments":"{\\"a\\":"}}]}]}\n',
    'data: {"choices":[{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}]}\n',
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":999,"prompt_tokens_details":{"cached_tokens":2}}}\n',
    'data: {"choices":[{"finish_reason":"tool_calls"}]}\n',
  ];
  const translator = new LingxiSseTranslator("m");
  const out = [];
  const big = rawFrames.join("");
  for (let i = 0; i < big.length; i += 7) out.push(...translator.push(big.slice(i, i + 7)));
  out.push(...translator.finish());
  assert.equal(out[out.length - 1], "data: [DONE]\n\n");
  const frames = parseSse(out);
  assert.equal(frames[0].choices[0].delta.role, "assistant");
  assert.equal(frames[0].model, "m");
  const folded = foldFrames(out, "m");
  assert.equal(folded.choices[0].message.content, "你好");
  assert.equal(folded.choices[0].message.reasoning_content, "先想");
  assert.equal(folded.choices[0].finish_reason, "tool_calls");
  assert.equal(folded.choices[0].message.tool_calls[0].id, "call_1");
  assert.equal(folded.choices[0].message.tool_calls[0].function.name, "get_x");
  assert.equal(folded.choices[0].message.tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(folded.usage.prompt_tokens, 10);
  assert.equal(folded.usage.completion_tokens, 5);
  assert.equal(folded.usage.total_tokens, 15, "upstream total is context size; we compute prompt+completion");
  assert.equal(folded.usage.prompt_tokens_details.cached_tokens, 2);
});

test("LingxiSseTranslator treats audit words in model prose as text, not audit block", () => {
  const tr = new LingxiSseTranslator("m");
  const out = [...tr.push('data: {"choices":[{"text":"for the sensitive lines"}]}\n'), ...tr.push('data: {"choices":[{"finish_reason":"stop"}]}\n'), ...tr.finish()];
  assert.equal(foldFrames(out, "m").choices[0].message.content, "for the sensitive lines");
});

test("LingxiSseTranslator raises on audit block, non-success code, and truncated stream", () => {
  assert.throws(() => new LingxiSseTranslator("m").push('data: {"code":"AuditFailed","message":"内容被审核"}\n'), (e) => e.reasonCode === "AUDIT_BLOCKED");
  assert.throws(() => new LingxiSseTranslator("m").push('data: {"code":"InternalError","message":"oops"}\n'), (e) => e.reasonCode === "UPSTREAM_ERROR");
  const tr = new LingxiSseTranslator("m");
  tr.push('data: {"choices":[{"text":"partial"}]}\n');
  assert.throws(() => tr.finish(), (e) => e.reasonCode === "UPSTREAM_ERROR");
  assert.throws(() => new LingxiSseTranslator("m").push('data: {"code":"QuotaExceeded","message":"积分额度不足"}\n'), (e) => e.reasonCode === "QUOTA");
});

test("classifyHttpError maps status + business wording to account vs request errors", () => {
  assert.equal(classifyHttpError(401, { message: "用户无权限" }).reasonCode, "AUTH");
  assert.equal(classifyHttpError(401, { message: "用户无权限" }).status, 401);
  assert.equal(classifyHttpError(403, { message: "积分不足" }).reasonCode, "QUOTA");
  assert.equal(classifyHttpError(403, { message: "无权访问该模型" }).reasonCode, "FORBIDDEN");
  assert.equal(classifyHttpError(403, { message: "用户无权限" }).reasonCode, "AUTH");
  assert.equal(classifyHttpError(429, {}).reasonCode, "RATE_LIMIT");
  assert.equal(classifyHttpError(402, {}).reasonCode, "QUOTA");
  assert.equal(classifyHttpError(400, { message: "内容审核未通过 audit failed" }).reasonCode, "AUDIT_BLOCKED");
  assert.equal(classifyHttpError(400, { message: "InvalidArgument 参数错误" }).reasonCode, "INVALID_REQUEST");
  assert.equal(classifyHttpError(502, { message: "bad gateway" }).reasonCode, "UPSTREAM_ERROR");
  assert.equal(isFailoverReason("QUOTA"), true);
  assert.equal(isFailoverReason("AUTH"), true);
  assert.equal(isFailoverReason("ABORTED"), false);
  assert.equal(isFailoverReason("AUDIT_BLOCKED"), false);
  assert.equal(isFailoverReason("INVALID_REQUEST"), false);
  assert.equal(isFailoverReason("RUN_CONFLICT"), false);
});

function sseResponse() {
  return new Response('data: {"choices":[{"text":"ok","finish_reason":"stop"}]}\n', { status: 200, headers: { "content-type": "text/event-stream" } });
}

function memorySessionStore() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => map.set(key, { ...value }),
    delete: (key, id) => { if (!id || map.get(key)?.id === id) map.delete(key); },
    map,
  };
}

test("AgentClient does the 3-step handshake, reuses session, and creates a fresh run per request", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ url, path: u.pathname, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined, method: init.method || "GET" });
    if (u.pathname.endsWith("/cowork/sessions")) return Response.json({ result: "ok", data: { session_id: `sess-${calls.length}` } });
    if (u.pathname === "/api/public/v1/credits/runs") return Response.json({ result: "ok", data: { run_id: `run-${calls.length}` } });
    if (u.pathname === "/api/public/v1/agent-runtime/chat/completions") return sseResponse();
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, now: () => 1000 });
  const account = { id: "acc1", sid: "SID-RAW" };
  const body = {
    model: "m1",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [{ type: "function", function: { name: "get_x", parameters: { type: "object", properties: {} } } }],
    tool_choice: { type: "function", function: { name: "get_x" } },
    max_tokens: 100,
  };
  const res1 = await client.openChat({ account, model: "m1", convKey: "conv-1", body });
  assert.equal(res1.status, 200);
  assert.equal(calls.length, 4);
  assert.match(calls[0].url, /^https:\/\/lingxi\.wps\.cn\/api\/aioffice\/v1\/cowork\/sessions$/);
  assert.match(calls[0].headers.Cookie, /^wps_sid=SID-RAW; x-kso-app-name=win-lingxi-desktop/);
  assert.match(calls[0].headers.Cookie, new RegExp(`x-kso-device-id=${deviceId()}`));
  assert.equal(calls[0].body.agent_version, 2);
  const renameCall = calls.find((call) => call.url.endsWith("/sessions/sess-1/rename"));
  const runCall = calls.find((call) => call.url.endsWith("/credits/runs"));
  assert.ok(renameCall);
  assert.equal(renameCall.body.title, "DSH · hi");
  assert.equal(runCall.body.model_id, "m1");
  assert.equal(runCall.body.agent_input.current_mode, "agent");
  const chat = calls.find((call) => call.url.endsWith("/agent-runtime/chat/completions"));
  assert.equal(chat.headers["X-Client-Type"], "lingxi_claw");
  assert.equal(chat.headers["X-Cc-Agent-Type"], "lingxi_claw");
  assert.equal(chat.headers["X-Cc-Session-ID"], "sess-1");
  assert.equal(chat.headers["X-Cc-Run-ID"], "run-2");
  assert.ok(chat.headers["X-Request-Id"]);
  assert.equal(chat.body.stream, true);
  assert.equal(chat.body.tool_choice, "required");
  assert.equal(chat.body.tools[0].function.name, "get_x");
  assert.equal(chat.body.base_llm_arguments.max_tokens, 100);
  assert.equal(chat.body.messages[0].content, "hi");

  // Same convKey reuses only the session; every completion gets a new run.
  const before = calls.length;
  await client.openChat({ account, model: "m1", convKey: "conv-1", body });
  assert.equal(calls.length, before + 2);
  assert.equal(calls[before].body.session_id, "sess-1");
  assert.equal(calls[calls.length - 1].headers["X-Cc-Session-ID"], "sess-1");
  assert.notEqual(calls[calls.length - 1].headers["X-Cc-Run-ID"], "run-2");
});

test("AgentClient persists and reuses a native session across process restarts without TTL rebuilds", async () => {
  let sessionCount = 0;
  let now = 1000;
  const sessionStore = memorySessionStore();
  const fakeFetch = async (url) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/cowork/sessions")) { sessionCount += 1; return Response.json({ data: { session_id: "sess-persistent" } }); }
    if (p.endsWith("/credits/runs")) return Response.json({ data: { run_id: "run-" + now } });
    if (p.endsWith("/rename")) return Response.json({ result: "ok" });
    return sseResponse();
  };
  const request = { account: { id: "acc1", sid: "SID" }, model: "m1", convKey: "conv-1", body: { messages: [{ role: "user", content: "hi" }] } };
  await new AgentClient({ fetchImpl: fakeFetch, now: () => now, sessionStore }).openChat(request);
  now += 7 * 24 * 3600_000;
  await new AgentClient({ fetchImpl: fakeFetch, now: () => now, sessionStore }).openChat(request);
  assert.equal(sessionCount, 1);
  assert.equal(sessionStore.get("acc1|m1|conv-1").ready, true);
});

test("AgentClient deletes a newly created session when its first run fails", async () => {
  const deleted = [];
  const sessionStore = memorySessionStore();
  const fakeFetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/cowork/sessions")) return Response.json({ data: { session_id: "sess-empty" } });
    if (p.endsWith("/credits/runs")) return Response.json({ message: "server error" }, { status: 500 });
    if (init.method === "DELETE") { deleted.push(p); return Response.json({ result: "ok" }); }
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, sessionStore });
  await assert.rejects(() => client.openChat({ account: { id: "a", sid: "s" }, model: "m", convKey: "c", body: { messages: [{ role: "user", content: "hi" }] } }));
  assert.deepEqual(deleted, ["/api/aioffice/v1/sessions/sess-empty"]);
  assert.equal(sessionStore.get("a|m|c"), undefined);
});

test("AgentClient keeps an already successful session when a later request fails", async () => {
  let runCount = 0;
  const deleted = [];
  const sessionStore = memorySessionStore();
  const fakeFetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/cowork/sessions")) return Response.json({ data: { session_id: "sess-used" } });
    if (p.endsWith("/credits/runs")) { runCount += 1; return runCount === 1 ? Response.json({ data: { run_id: "r1" } }) : Response.json({ message: "server error" }, { status: 500 }); }
    if (p.endsWith("/rename")) return Response.json({ result: "ok" });
    if (init.method === "DELETE") { deleted.push(p); return Response.json({ result: "ok" }); }
    return sseResponse();
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, sessionStore });
  const request = { account: { id: "a", sid: "s" }, model: "m", convKey: "c", body: { messages: [{ role: "user", content: "hi" }] } };
  await client.openChat(request);
  await assert.rejects(() => client.openChat(request));
  assert.deepEqual(deleted, []);
  assert.equal(sessionStore.get("a|m|c").id, "sess-used");
});

test("AgentClient preserves a session when the connection drops after run creation", async () => {
  const deleted = [];
  const sessionStore = memorySessionStore();
  const fakeFetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    if (p.endsWith("/cowork/sessions")) return Response.json({ data: { session_id: "sess-unknown" } });
    if (p.endsWith("/credits/runs")) return Response.json({ data: { run_id: "r1" } });
    if (init.method === "DELETE") { deleted.push(p); return Response.json({ result: "ok" }); }
    if (p.endsWith("/agent-runtime/chat/completions")) throw new TypeError("fetch failed");
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, sessionStore });
  await assert.rejects(() => client.openChat({ account: { id: "a", sid: "s" }, model: "m", convKey: "c", body: { messages: [{ role: "user", content: "hi" }] } }));
  assert.deepEqual(deleted, []);
  assert.equal(sessionStore.get("a|m|c").id, "sess-unknown");
});

test("AgentClient surfaces HTTP 409 ResourceConflict without reusing or retrying a run", async () => {
  let sessionCount = 0;
  let runCount = 0;
  const chatRunIds = [];
  const fakeFetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/cowork/sessions")) {
      sessionCount += 1;
      return Response.json({ result: "ok", data: { session_id: `sess-${sessionCount}` } });
    }
    if (u.pathname === "/api/public/v1/credits/runs") {
      runCount += 1;
      return Response.json({ result: "ok", data: { run_id: `run-${runCount}` } });
    }
    if (u.pathname === "/api/public/v1/agent-runtime/chat/completions") {
      chatRunIds.push(init.headers["X-Cc-Run-ID"]);
      if (chatRunIds.length === 2) {
        return Response.json({ message: "ResourceConflict | 资源已存在" }, { status: 409 });
      }
      return sseResponse();
    }
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, now: () => 1000 });
  const request = { account: { id: "acc1", sid: "SID-RAW" }, model: "m1", convKey: "conv-1", body: { messages: [{ role: "user", content: "hi" }] } };

  await client.openChat(request);
  await assert.rejects(() => client.openChat(request), (e) => e.reasonCode === "RUN_CONFLICT" && e.upstreamStatus === 409);

  assert.deepEqual(chatRunIds, ["run-1", "run-2"]);
  assert.equal(sessionCount, 1);
  assert.equal(runCount, 2);
});

test("AgentClient shares concurrent session creation but issues unique runs", async () => {
  let sessionCount = 0;
  let runCount = 0;
  const runRequestIds = [];
  const chatRunIds = [];
  const chatSessionIds = [];
  const fakeFetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/cowork/sessions")) {
      sessionCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json({ result: "ok", data: { session_id: "sess-shared" } });
    }
    if (u.pathname === "/api/public/v1/credits/runs") {
      runCount += 1;
      runRequestIds.push(JSON.parse(init.body).client_request_id);
      return Response.json({ result: "ok", data: { run_id: `run-${runCount}` } });
    }
    if (u.pathname === "/api/public/v1/agent-runtime/chat/completions") {
      chatRunIds.push(init.headers["X-Cc-Run-ID"]);
      chatSessionIds.push(init.headers["X-Cc-Session-ID"]);
      return sseResponse();
    }
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, now: () => 1000 });
  const request = { account: { id: "acc1", sid: "SID-RAW" }, model: "m1", convKey: "conv-1", body: { messages: [{ role: "user", content: "hi" }] } };

  const results = await Promise.all([client.openChat(request), client.openChat(request)]);

  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(sessionCount, 1);
  assert.equal(runCount, 2);
  assert.equal(new Set(runRequestIds).size, 2);
  assert.deepEqual(chatRunIds.sort(), ["run-1", "run-2"]);
  assert.deepEqual(chatSessionIds, ["sess-shared", "sess-shared"]);
});

test("AgentClient cancellation only cancels one waiter of a shared session creation", async () => {
  let sessionCount = 0;
  let runCount = 0;
  const fakeFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/cowork/sessions")) {
      sessionCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return Response.json({ result: "ok", data: { session_id: "sess-shared" } });
    }
    if (u.pathname === "/api/public/v1/credits/runs") {
      runCount += 1;
      return Response.json({ result: "ok", data: { run_id: `run-${runCount}` } });
    }
    if (u.pathname === "/api/public/v1/agent-runtime/chat/completions") return sseResponse();
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch });
  const request = { account: { id: "acc1", sid: "SID-RAW" }, model: "m1", convKey: "conv-1", body: { messages: [{ role: "user", content: "hi" }] } };
  const ctrl = new AbortController();

  const cancelled = client.openChat({ ...request, signal: ctrl.signal });
  const surviving = client.openChat(request);
  ctrl.abort();

  await assert.rejects(cancelled, (e) => e.name === "AbortError");
  assert.equal((await surviving).status, 200);
  assert.equal(sessionCount, 1);
  assert.equal(runCount, 1);
});

test("AgentClient rebuilds an expired session and retries a rejected completion once", async () => {
  let sessionCount = 0;
  let runCount = 0;
  let chatCount = 0;
  const chatSessionIds = [];
  const fakeFetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/cowork/sessions")) {
      sessionCount += 1;
      return Response.json({ result: "ok", data: { session_id: `sess-${sessionCount}` } });
    }
    if (u.pathname === "/api/public/v1/credits/runs") {
      runCount += 1;
      return Response.json({ result: "ok", data: { run_id: `run-${runCount}` } });
    }
    if (u.pathname === "/api/public/v1/agent-runtime/chat/completions") {
      chatCount += 1;
      chatSessionIds.push(init.headers["X-Cc-Session-ID"]);
      if (chatCount === 2) return Response.json({ message: "session not found" }, { status: 404 });
      return sseResponse();
    }
    return Response.json({}, { status: 404 });
  };
  const client = new AgentClient({ fetchImpl: fakeFetch, now: () => 1000 });
  const request = { account: { id: "acc1", sid: "SID-RAW" }, model: "m1", convKey: "conv-1", body: { messages: [{ role: "user", content: "hi" }] } };

  await client.openChat(request);
  const res = await client.openChat(request);

  assert.equal(res.status, 200);
  assert.deepEqual(chatSessionIds, ["sess-1", "sess-1", "sess-2"]);
  assert.equal(sessionCount, 2);
  assert.equal(runCount, 3);
});

test("AgentClient falls back to lingxi.kdocs.cn when first host is unreachable", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push(url);
    if (url.startsWith("https://lingxi.wps.cn")) throw new TypeError("fetch failed");
    if (url.includes("/cowork/sessions")) return Response.json({ data: { session_id: "ks1" } });
    if (url.includes("/credits/runs")) return Response.json({ data: { run_id: "kr1" } });
    return sseResponse();
  };
  const client = new AgentClient({ fetchImpl: fakeFetch });
  const res = await client.openChat({ account: { id: "a", sid: "s" }, model: "m", convKey: "c", body: { messages: [{ role: "user", content: "hi" }] } });
  assert.equal(res.status, 200);
  assert.ok(calls.some((u) => u.startsWith("https://lingxi.kdocs.cn/api/aioffice/v1/cowork/sessions")));
  assert.ok(calls.some((u) => u.startsWith("https://lingxi.kdocs.cn/api/public/v1/agent-runtime/chat/completions")));
});

test("AgentClient surfaces auth failures without trying another host", async () => {
  let count = 0;
  const client = new AgentClient({ fetchImpl: async () => { count += 1; return Response.json({ message: "用户无权限" }, { status: 401 }); } });
  await assert.rejects(() => client.openChat({ account: { id: "a", sid: "s" }, model: "m", convKey: "c", body: { messages: [] } }), (e) => e.reasonCode === "AUTH" && e.status === 401);
  assert.equal(count, 1);
});

test("thinkingLevelMapFor exposes only upstream-declared reasoning levels", () => {
  assert.deepEqual(thinkingLevelMapFor({ reasoningEfforts: ["low", "high", "max"] }), {
    off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max",
  });
  assert.equal(thinkingLevelMapFor({ reasoningEfforts: [] }), undefined);
  assert.equal(thinkingLevelMapFor({}), undefined);
  assert.equal(thinkingLevelMapFor({ reasoningEfforts: ["unknown"] }), undefined);
});
