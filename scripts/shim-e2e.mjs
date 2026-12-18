/**
 * 真实链路自测：起真实回环 shim，经原生 Agent 通道（cowork + run + agent-runtime）
 * 打真实上游，验证 SSE 翻译、多轮完整 messages、非流式与原生 tool_calls。
 *   node scripts/shim-e2e.mjs            # 目录 + 流式单轮 + 非流式
 *   node scripts/shim-e2e.mjs --tools    # 额外验证原生工具调用 + 工具结果回流（会消耗少量智点）
 */
import * as store from "../lib/store.js";
import * as api from "../lib/api.js";
import { AgentClient } from "../lib/agent.js";
import { createChatServer } from "../lib/shim.js";

const withTools = process.argv.includes("--tools");
const accounts = store.loadAccounts();
if (accounts.length === 0) { console.error("无账号：请先在 DSH 设置页添加或配置 ~/.lingxi/auth.json"); process.exit(1); }
const acct = accounts[0];
const catalog = await api.listCatalog(acct.sid);
const TOKEN = "test-token-" + Date.now();
const agent = new AgentClient();
const server = createChatServer({
  getToken: () => TOKEN,
  getCatalog: () => catalog,
  openChat: (p) => agent.openChat({ account: acct, ...p }),
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const model = catalog.find((m) => m.key === "deepseek-v4.1-flash-1214")?.key || catalog[0].key;
console.log("shim at", base, "model:", model, "catalog:", catalog.length);

async function post(body, headers = {}) {
  return fetch(base + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN, ...headers },
    body: JSON.stringify({ model, ...body }),
  });
}

async function readStream(res) {
  const out = { content: "", reasoning: "", toolCalls: [], finish: "", usage: undefined, error: null };
  if (!res.ok || !String(res.headers.get("content-type") || "").includes("text/event-stream")) {
    const text = await res.text();
    console.log("  http", res.status, text.slice(0, 400));
    out.error = text;
    return out;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const calls = new Map();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const line = block.split("\n").find((l) => l.startsWith("data:"));
      if (!line) continue;
      const raw = line.slice(5).trim();
      if (raw === "[DONE]") continue;
      let j;
      try { j = JSON.parse(raw); } catch { continue; }
      if (j.error) { out.error = j.error; continue; }
      if (j.usage) out.usage = j.usage;
      const c = j.choices?.[0];
      if (!c) continue;
      const d = c.delta || {};
      if (typeof d.content === "string") out.content += d.content;
      if (typeof d.reasoning_content === "string") out.reasoning += d.reasoning_content;
      for (const tc of d.tool_calls || []) {
        const cur = calls.get(tc.index ?? 0) || { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        calls.set(tc.index ?? 0, cur);
      }
      if (c.finish_reason) out.finish = c.finish_reason;
    }
  }
  out.toolCalls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  return out;
}

console.log("\n== stream: 单轮 ==");
const r1 = await post({ stream: true, messages: [{ role: "user", content: "只回复两个字：收到" }] });
const s1 = await readStream(r1);
console.log(JSON.stringify({ status: r1.status, content: s1.content, finish: s1.finish, usage: s1.usage, error: s1.error && s1.error.message }));

console.log("\n== non-stream: 单轮 ==");
const r2 = await post({ stream: false, messages: [{ role: "user", content: "只回复 OK" }] });
console.log("  status", r2.status, (await r2.text()).slice(0, 300));

if (withTools) {
  console.log("\n== tools: 原生 tool_calls ==");
  const tool = {
    type: "function",
    function: {
      name: "get_secret_code",
      description: "读取测试暗号。用户询问暗号或要求调用此工具时必须调用它。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  };
  const messages = [
    { role: "system", content: "你是测试助手。需要暗号时必须调用 get_secret_code，不要编造。" },
    { role: "user", content: "请调用 get_secret_code 工具拿暗号，然后告诉我。只输出工具调用。" },
  ];
  const r3 = await post({ stream: true, messages, tools: [tool], tool_choice: "auto" }, { "x-session-affinity": "conv-tools-" + Date.now() });
  const s3 = await readStream(r3);
  console.log("  status", r3.status, "finish", s3.finish, "contentLen", s3.content.length, "toolCalls", JSON.stringify(s3.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }))), "error", s3.error && s3.error.message);
  if (s3.toolCalls.length > 0) {
    const call = s3.toolCalls[0];
    console.log("\n== tools: 工具结果回流 ==");
    const r4 = await post({
      stream: true,
      tools: [tool],
      tool_choice: "auto",
      messages: [
        ...messages,
        { role: "assistant", content: s3.content || "", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments || "{}" } }] },
        { role: "tool", tool_call_id: call.id, content: "TOOL-OK-7788" },
        { role: "user", content: "暗号是什么？只回答暗号本身。" },
      ],
    }, { "x-session-affinity": "conv-tools-" + Date.now() });
    const s4 = await readStream(r4);
    console.log("  status", r4.status, "finish", s4.finish, "content", JSON.stringify(s4.content), "error", s4.error && s4.error.message);
  }
}

server.close();
agent.clearSessions();
console.log("\nDONE");
process.exit(0);
