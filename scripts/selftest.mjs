/**
 * 真实链路自测（原生 Agent 通道，消耗少量智点）：
 *   node scripts/selftest.mjs          # 目录 + 三轮上下文 + 任务清单
 *   node scripts/selftest.mjs --claim  # 额外真领一次当天签到
 * 工具调用验证见 scripts/shim-e2e.mjs --tools。
 */
import * as store from "../lib/store.js";
import * as api from "../lib/api.js";
import { AgentClient, LingxiSseTranslator, foldFrames } from "../lib/agent.js";

const claim = process.argv.includes("--claim");
const accounts = store.loadAccounts();
if (accounts.length === 0) {
  console.error("没有账号：请确认 ~/.lingxi/auth.json 里有 wps_sid，或先在设置页添加账号");
  process.exit(1);
}
const acct = accounts[0];
const client = new AgentClient();
const convKey = "selftest-" + Date.now();
console.log(`账号 ${acct.name} (${acct.id}) sid=${api.maskSid(acct.sid)}`);

console.log("\n== 模型目录 ==");
const models = await api.listCatalog(acct.sid);
for (const m of models) console.log(` - ${m.key}  ${m.name}  ${m.multiplier || ""}  ${m.tag || ""}`);
const model = models.find((m) => m.key === "deepseek-v4.1-flash-1214")?.key || models[0].key;

async function converse(messages, extra = {}) {
  const res = await client.openChat({ account: acct, model, convKey, body: { messages, ...extra } });
  const tr = new LingxiSseTranslator(model);
  const frames = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  try {
    while (!tr.finished) {
      const { value, done } = await reader.read();
      if (value) frames.push(...tr.push(dec.decode(value, { stream: true })));
      if (done) break;
    }
    frames.push(...tr.push(dec.decode()));
    frames.push(...tr.finish());
  } finally { try { await reader.cancel(); } catch {} }
  return { frames, completion: foldFrames(frames, model) };
}

console.log(`\n== 第 1 轮（model=${model}）==`);
const messages = [{ role: "user", content: "请记住暗号 6688，只回复：收到" }];
const r1 = await converse(messages);
const text1 = r1.completion.choices[0].message.content;
console.log("turn1:", JSON.stringify(text1), "finish:", r1.completion.choices[0].finish_reason, "usage:", JSON.stringify(r1.completion.usage));
messages.push({ role: "assistant", content: text1 }, { role: "user", content: "暗号是多少？只回答数字。" });

console.log("\n== 第 2 轮（完整历史回传）==");
const r2 = await converse(messages);
const text2 = r2.completion.choices[0].message.content;
console.log("turn2:", JSON.stringify(text2), "finish:", r2.completion.choices[0].finish_reason);

console.log("\n== 任务清单 ==");
const tasks = await api.listTasks(acct.sid);
const daily = (tasks.tasks || []).find((t) => t.task_key === "daily_check_in");
console.log("total_claimed_credits:", tasks.total_claimed_credits);
console.log("daily_check_in:", JSON.stringify(daily && {
  status: daily.status, today: daily.extra?.today_day,
  today_status: (daily.extra?.check_in_days || []).find((x) => x.day === daily.extra?.today_day)?.status,
}));
console.log("tasks:", (tasks.tasks || []).map((t) => `${t.task_key}:${t.status}`).join(", "));

if (claim) {
  console.log("\n== 真实签到 ==");
  const res = await api.checkInAccount(acct.sid);
  console.log(JSON.stringify(res, null, 2));
}

console.log("\nOK");
client.clearSessions();
process.exit(0);
