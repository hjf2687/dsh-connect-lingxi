/**
 * 灵犀云端 HTTP + WebSocket 客户端。
 *
 * 只用登录凭据（wps_sid cookie）直连 https://lingxi.wps.cn，不依赖灵犀客户端进程。
 * 已验证的接口（2026-12 实测）：
 *
 *   GET  /api/aioffice/v1/cowork/profile                     模型目录（models[]）
 *   POST /api/aioffice/v1/sessions                           建会话（body:{model}）→ session_id
 *   WS   /api/aioffice/v1/sessions/{id}/completions/ws       发一条 user.input，收 component.content 增量
 *   GET  /api/public/v1/tasks                                任务/签到清单（tasks[]）
 *   POST /api/public/v1/tasks/{task_key}/claim               领取（可选 ?date=YYYY-MM-DD）
 *
 * @module dsh-connect-lingxi/api
 */

import { connectWs } from "./ws.js";

export const HOST = "https://lingxi.wps.cn";

/**
 * 兜底模型目录：目录接口拉不到时用，避免整个分组消失。
 * 字段抄自 2026-12-18 本机真实 plans 响应；真实目录恢复后仍以实时数据为准。
 */
export const FALLBACK_CATALOG = [
  { key: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash", desc: "", multiplier: "~0.12x", tag: "1214", multimodal: true, contextWindow: 1048576, maxTokens: 393216, reasoningEfforts: ["low", "high", "max"] },
  { key: "deepseek-v4-pro-0813", name: "DeepSeek V4 Pro", desc: "", multiplier: "0.40x", tag: "", multimodal: false, contextWindow: 1048576, maxTokens: 393216, reasoningEfforts: ["low", "high", "max"] },
  { key: "qwen3.8_flash", name: "Qwen3.8-Flash", desc: "", multiplier: "~0.08x", tag: "", multimodal: true, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: ["low", "high", "max"] },
  { key: "qwen4_max", name: "Qwen4-Max", desc: "", multiplier: "0.65x", tag: "NEW", multimodal: true, contextWindow: 1000000, maxTokens: 262144, reasoningEfforts: ["low", "high", "max"] },
  { key: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6 Pro", desc: "", multiplier: "0.10x", tag: "", multimodal: true, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: [] },
  { key: "GLM-5.4", name: "GLM-5.4", desc: "", multiplier: "~0.75x", tag: "NEW", multimodal: true, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: ["low", "high", "max"] },
  { key: "GLM-5.3-Flash", name: "GLM-5.3-Flash", desc: "", multiplier: "~0.11x", tag: "", multimodal: true, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: ["low", "high", "max"] },
  { key: "GLM-5.3", name: "GLM-5.3", desc: "", multiplier: "~0.75x", tag: "", multimodal: false, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: ["low", "high", "max"] },
  { key: "minimax_m4", name: "MiniMax-M4", desc: "", multiplier: "~0.32x", tag: "NEW", multimodal: true, contextWindow: 1000000, maxTokens: 262144, reasoningEfforts: ["low", "high", "max"] },
  { key: "doubao_seed_2_1_pro_260628", name: "Doubao-Seed-2.1 Pro", desc: "", multiplier: "~0.50x", tag: "", multimodal: true, contextWindow: 262144, maxTokens: 262144, reasoningEfforts: ["low", "high", "max"] },
  { key: "kimi-k3", name: "Kimi-K3", desc: "", multiplier: "1.60x", tag: "", multimodal: true, contextWindow: 1048576, maxTokens: 1048576, reasoningEfforts: ["low", "high", "max"] },
  { key: "kimi-k3.1-pro", name: "Kimi-K3.1 Pro", desc: "", multiplier: "~1.10x", tag: "", multimodal: true, contextWindow: 1048576, maxTokens: 1048576, reasoningEfforts: ["low", "high", "max"] },
  { key: "hy4", name: "Hy4", desc: "", multiplier: "0.40x", tag: "NEW", multimodal: true, contextWindow: 1048576, maxTokens: 65536, reasoningEfforts: [] },
  { key: "hy4-flash", name: "Hy4-Flash", desc: "", multiplier: "0.04x", tag: "NEW", multimodal: true, contextWindow: 1048576, maxTokens: 65536, reasoningEfforts: [] },
];

function normalizeMultiplier(v) {
  return typeof v === "string" ? v.trim().replace(/^[～〜]/u, "~").replace(/\s+/g, "") : "";
}

function positiveInt(v, fallback) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WPS-Lingxi/1.0 Chrome/120 Safari/537.36";

export function maskSid(sid) {
  const s = String(sid || "");
  if (s.length <= 10) return s ? s.slice(0, 3) + "***" : "";
  return s.slice(0, 4) + "***" + s.slice(-4);
}

function headersFor(sid) {
  return {
    Cookie: `wps_sid=${sid}`,
    "User-Agent": UA,
    "Content-Type": "application/json",
    "X-Cc-Version": "1",
    Origin: HOST,
    Referer: HOST + "/",
  };
}

/** 归一化上游错误，附带 reasonCode 便于号池判断换号。 */
function upstreamError(status, body, fallback) {
  let message = fallback || `HTTP ${status}`;
  let reasonCode = "UPSTREAM_ERROR";
  try {
    const j = typeof body === "string" ? JSON.parse(body) : body;
    if (j && typeof j === "object") {
      message = j.hint || j.msg || j.message || j.result || message;
      const code = String(j.v7code ?? j.code ?? "");
      // 先按业务文案判断额度/限流，再看 HTTP 状态：上游有时用 403 表达额度耗尽。
      if (/积分|额度|quota|insufficient[_\s-]*credits|14018/i.test(message) || code === "TM.00001050") reasonCode = "QUOTA";
      else if (/限流|频繁|too many requests|rate[\s_-]*limit/i.test(message)) reasonCode = "RATE_LIMIT";
      else if (status === 401 || /401|未登录|登录|用户无权限/i.test(message)) reasonCode = "AUTH";
      else if (/无权|权益|entitlement/i.test(message)) reasonCode = "ENTITLEMENT_MISSING";
      else if (status === 403) reasonCode = "FORBIDDEN";
    }
  } catch {}
  if (reasonCode === "UPSTREAM_ERROR") {
    if (status === 401) reasonCode = "AUTH";
    else if (status === 429) reasonCode = "RATE_LIMIT";
    else if (status === 402) reasonCode = "QUOTA";
  }
  const err = new Error(String(message));
  err.status = status;
  err.reasonCode = reasonCode;
  return err;
}

async function httpJson(sid, method, path, { body, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(HOST + path, {
      method,
      headers: headersFor(sid),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw upstreamError(res.status, text, `HTTP ${res.status} ${path}`);
    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    if (json && json.result && json.result !== "ok") {
      throw upstreamError(res.status, json, `上游返回 ${json.result}`);
    }
    return json;
  } catch (e) {
    if (e && e.reasonCode) throw e;
    if (e.name === "AbortError") {
      const err = new Error("请求超时");
      err.reasonCode = "TIMEOUT";
      err.status = 504;
      throw err;
    }
    if (e instanceof Error) {
      const err = new Error(`无法连接灵犀：${String(e.message || e)}`);
      err.reasonCode = "NETWORK";
      err.status = 502;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 拉模型目录。
 *
 * 用 `/api/aioffice/v1/sessions/plans` 而不是 `/cowork/profile`：后者是旧目录
 * （只有 auto/deepseek-v4-pro/... 六个，且无倍率），前者才是客户端模型选择器
 * 真正用的那份（14 个模型 + 倍率 + tag）。实测 2026-12 与截图一致。
 *
 * 返回 [{key,name,desc,multiplier,tag}]。
 */
export async function listCatalog(sid) {
  const json = await httpJson(sid, "GET", "/api/aioffice/v1/sessions/plans");
  const models = Array.isArray(json?.data?.models) ? json.data.models : [];
  if (models.length === 0) {
    const err = new Error("灵犀返回了空的模型目录");
    err.reasonCode = "EMPTY_CATALOG";
    throw err;
  }
  return models.map((m) => ({
    key: String(m.key ?? m.id ?? ""),
    name: String(m.name ?? m.key ?? ""),
    desc: String(m.desc ?? m.description ?? ""),
    intro: typeof m.intro === "string" ? m.intro : "",
    multiplier: normalizeMultiplier(m.multiplier),
    tag: typeof m.tag === "string" ? m.tag.trim() : "",
    multimodal: m.support_multimodal === true,
    contextWindow: positiveInt(m.max_context_tokens, 262144),
    maxTokens: positiveInt(m.max_new_tokens, 32000),
    reasoningEfforts: Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts.filter((x) => typeof x === "string") : [],
  })).filter((m) => m.key);
}

/**
 * 只读身份：返回该 wps_sid 对应的 WPS 账号名，用于区分不同登录凭据。
 *
 * 上游允许账号没有昵称：实测 `name` 可能是空白（单个空格）。昵称缺失只说明用户没设
 * 显示名，不代表凭据失效，所以这里用账号 id 兜底，绝不能因为昵称空白把有效登录态
 * 判成过期（那会让「读取本机灵犀当前登录」报「登录态都已失效」）。
 *
 * @returns `{ name, nickname, id }`，`name` 总是可显示的标签（昵称优先，其次账号 id）。
 */
export async function getProfile(sid, { timeoutMs = 20000 } = {}) {
  const json = await httpJson(sid, "GET", "/api/public/v1/account/profile", { timeoutMs });
  const data = json?.data;
  if (!data || typeof data !== "object") {
    const err = new Error("上游未返回账号身份");
    err.reasonCode = "UPSTREAM_ERROR";
    throw err;
  }
  const nickname = typeof data.name === "string" ? data.name.trim().slice(0, 80) : "";
  const id = data.id === undefined || data.id === null ? "" : String(data.id).trim().slice(0, 80);
  const name = nickname || id;
  if (!name) {
    const err = new Error("上游账号既没有昵称也没有账号 id");
    err.reasonCode = "UPSTREAM_ERROR";
    throw err;
  }
  return { name, nickname, id };
}

/** 建上游会话。model 是目录里的 key。 */
export async function createSession(sid, model) {
  const json = await httpJson(sid, "POST", "/api/aioffice/v1/sessions", {
    body: model ? { model } : {},
  });
  const id = json?.data?.session_id ?? json?.data?.id;
  if (!id) throw new Error("建会话失败：上游未返回 session_id");
  return String(id);
}

/**
 * 在一个会话里发一条用户消息，流式回调增量文本。
 *
 * 每次请求新开一条 WS，发一条 user.input，收到 run.end 结束。上游按会话存历史，
 * 所以只要 session_id 不变，跨连接也能接上下文（实测：断开重连后仍能回忆起上一轮内容）。
 *
 * @param {{sid:string, sessionId:string, text:string, onDelta?:(t:string)=>void, signal?:AbortSignal, idleTimeoutMs?:number, maxMs?:number}} p
 * @returns {Promise<{text:string, credit:number|null}>}
 */
export function chatStream({ sid, sessionId, text, onDelta, signal, idleTimeoutMs = 90000, maxMs = 300000 }) {
  return new Promise((resolve, reject) => {
    const url = `wss://lingxi.wps.cn/api/aioffice/v1/sessions/${encodeURIComponent(sessionId)}/completions/ws`;
    let ws;
    try {
      ws = connectWs(url, {
        headers: { Cookie: `wps_sid=${sid}`, Origin: HOST, "User-Agent": UA },
        timeoutMs: 25000,
      });
    } catch (e) { return reject(e); }

    let out = "";
    let settled = false;
    let idleTimer = null;
    const hardTimer = setTimeout(() => finish(new Error("上游响应超时")), maxMs);

    function clearIdle() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
    function bumpIdle() {
      clearIdle();
      idleTimer = setTimeout(() => finish(new Error("上游流式响应中断（空闲超时）")), idleTimeoutMs);
    }
    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearIdle();
      clearTimeout(hardTimer);
      try { ws.close(); } catch {}
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) reject(err); else resolve(value);
    }
    function onAbort() { const e = new Error("已取消"); e.name = "AbortError"; finish(e); }
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    ws.on("open", () => {
      bumpIdle();
      ws.send(JSON.stringify({ event: "user.input", data: { agent_input: { text: String(text ?? "") } } }));
    });
    ws.on("message", (raw) => {
      bumpIdle();
      let ev;
      try { ev = JSON.parse(raw); } catch { return; }
      const t = ev.event || ev.type;
      if (t === "component.content" && ev.data && ev.data.type === "c_text" && typeof ev.data.delta === "string") {
        out += ev.data.delta;
        try { onDelta?.(ev.data.delta); } catch {}
        return;
      }
      if (t === "component.end" && ev.data && ev.data.type === "c_text" && typeof ev.data.full_content === "string") {
        // 有的情况下只有 full_content，缺 delta：用完整内容补齐差额。
        if (ev.data.full_content.startsWith(out) && ev.data.full_content.length > out.length) {
          const rest = ev.data.full_content.slice(out.length);
          out = ev.data.full_content;
          try { onDelta?.(rest); } catch {}
        }
        return;
      }
      if (t === "run.end") {
        const credit = ev.data && typeof ev.data.credit_consumed === "number" ? ev.data.credit_consumed : null;
        return finish(null, { text: out, credit });
      }
      if (t === "error") {
        const data = ev.data || {};
        const err = new Error(data.hint || data.msg || data.result || "上游返回错误");
        err.reasonCode = /积分|额度/.test(String(err.message)) ? "QUOTA" : "UPSTREAM_ERROR";
        return finish(err);
      }
    });
    ws.on("error", (e) => finish(e instanceof Error ? e : new Error(String(e))));
    ws.on("close", () => {
      // 正常路径已由 run.end 收尾；走到这里说明没收到 run.end。
      if (!settled) finish(new Error("上游连接在完成前关闭"));
    });
  });
}

/** 任务/签到清单。 */
export async function listTasks(sid) {
  const json = await httpJson(sid, "GET", "/api/public/v1/tasks");
  return json?.data ?? { tasks: [], total_claimed_credits: 0 };
}

/** 领取某个任务（签到 task_key = daily_check_in）。 */
export async function claimTask(sid, taskKey, date) {
  const q = date ? `?date=${encodeURIComponent(date)}` : "";
  const json = await httpJson(sid, "POST", `/api/public/v1/tasks/${encodeURIComponent(taskKey)}/claim${q}`);
  return json?.data ?? {};
}

export function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 判断一个任务此刻是否可领。 */
export function isClaimable(task) {
  if (!task) return false;
  if (task.status === "claimable") return true;
  if (task.task_key === "daily_check_in") {
    const extra = task.extra || {};
    const days = Array.isArray(extra.check_in_days) ? extra.check_in_days : [];
    const today = days.find((x) => x && x.day === extra.today_day);
    if (today && today.status === "available") return true;
  }
  return false;
}

/**
 * 循环领完一个账号当天所有可领项（签到 + 一次性任务）。
 * 与客户端同口径：每领一项重新读一次清单，直到没有可领项或达到轮数上限。
 *
 * @returns {Promise<{ok:boolean, claimed:string[], already:boolean, totalClaimed?:number, message?:string}>}
 */
export async function checkInAccount(sid, { date = todayLocal(), maxRounds = 12 } = {}) {
  const claimed = [];
  const attempted = new Set();
  const errors = [];
  let sawAlready = false;
  let totalClaimed;
  for (let round = 0; round < maxRounds; round++) {
    let data;
    try {
      data = await listTasks(sid);
    } catch (e) {
      errors.push(String(e.message || e));
      break;
    }
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    if (typeof data.total_claimed_credits === "number") totalClaimed = data.total_claimed_credits;
    // 同一轮里已经尝试过的任务不再重试：领到「已领过」后如果还把它当可领，会原地空转 12 轮。
    const pending = tasks.filter((t) => t && t.task_key && isClaimable(t) && !attempted.has(t.task_key));
    if (pending.length === 0) {
      // 今日签到已经是 claimed 也算「今天已领」
      const daily = tasks.find((t) => t.task_key === "daily_check_in");
      const extra = daily?.extra || {};
      const today = (extra.check_in_days || []).find((x) => x && x.day === extra.today_day);
      if ((today && today.status === "claimed") || daily?.status === "claimed") sawAlready = true;
      break;
    }
    let progressed = false;
    for (const task of pending) {
      attempted.add(task.task_key);
      try {
        await claimTask(sid, task.task_key, task.task_key === "daily_check_in" ? date : undefined);
        claimed.push(task.task_key);
        progressed = true;
      } catch (e) {
        const msg = String(e.message || e);
        if (/已领|重复|claimed|领过|already/i.test(msg)) { sawAlready = true; continue; }
        errors.push(msg);
      }
    }
    if (!progressed) break;
  }
  const ok = errors.length === 0;
  let message;
  if (ok) message = claimed.length > 0 ? `领取 ${claimed.length} 项` : sawAlready ? "今日已签到" : "暂无可领取项";
  else if (claimed.length > 0) message = `已领取 ${claimed.length} 项，另有 ${errors.length} 项失败：${errors[0]}`;
  else message = errors[0] || "签到失败";
  return {
    ok,
    claimed,
    already: sawAlready && claimed.length === 0,
    totalClaimed,
    message,
    ...(errors.length > 0 ? { errors } : {}),
  };
}
