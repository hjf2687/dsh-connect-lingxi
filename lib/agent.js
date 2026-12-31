/**
 * 灵犀原生 Agent 通道（cowork + run + agent-runtime）。
 *
 * 旧链路是「一个上游会话 + WebSocket 纯文本 completions」，只能把最后一条用户消息
 * 当纯文本发出去。这里换成桌面客户端同款的三步握手：
 *
 *   1. POST /api/aioffice/v1/cowork/sessions              建 cowork 会话
 *   2. POST /api/public/v1/credits/runs                  领本轮 run
 *   3. POST /api/public/v1/agent-runtime/chat/completions 发完整 OpenAI messages/tools，收 SSE
 *
 * 上游 SSE 不是标准 OpenAI：正文在 choices[].text，推理在 reasoning_content，
 * 工具调用在 tool_calls，结束看 finish_reason（没有 [DONE]）。本模块把它们翻译成
 * 标准 OpenAI SSE 帧，pi-ai 就能把 tool_calls / reasoning / usage 交给 DSH。
 *
 * 协议依据：社区整理的《WPS 灵犀（Dsh）接入协议规格》及 2026-12-18 本机真实
 * 账号上的只读探测（模型目录、profile、balance、cowork 会话与 run 握手均 200）。
 *
 * @module dsh-connect-lingxi/agent
 */

import { createHash, randomUUID } from "node:crypto";
import os from "node:os";

export const AGENT_HOSTS = ["https://lingxi.wps.cn", "https://lingxi.kdocs.cn"];
const SESSION_ORPHAN_GRACE_MS = 30_000;

const CLIENT_TYPE = "lingxi_claw";
const CLIENT_LANG = "zh-CN";
const CODE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const KSO_VERSION = "1.3.31";
const DEVICE_ID = createHash("sha256").update("dsh-connect-lingxi-device").digest("hex");

export function deviceId() {
  return DEVICE_ID;
}

/** 把用户输入收成裸 wps_sid；兼容 `wps_sid=…`、整段 Cookie、引号与空白。 */
export function sanitizeSidInput(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/^cookie:\s*/i, "");
  const m = s.match(/(?:^|;\s*)wps_sid=([^;]+)/i);
  if (m) s = m[1];
  s = s.replace(/^wps_sid=/i, "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  return s;
}

function ksoCookie(sid) {
  const value = sanitizeSidInput(sid);
  return [
    `wps_sid=${value}`,
    `x-kso-app-name=win-lingxi-desktop`,
    `x-kso-app-version=${KSO_VERSION}`,
    `x-kso-device-id=${DEVICE_ID}`,
  ].join("; ");
}

function safeUserName() {
  try { return os.userInfo().username || "dsh"; } catch { return "dsh"; }
}

function basicHeaders(sid, base) {
  return { Cookie: ksoCookie(sid), "User-Agent": CODE_UA, Referer: `${base}/`, Accept: "application/json" };
}

function agentHeaders(sid, base, sessionId, runId) {
  return {
    ...basicHeaders(sid, base),
    "Content-Type": "application/json",
    "X-Client-Type": CLIENT_TYPE,
    "X-Client-Lang": CLIENT_LANG,
    "X-Cc-Agent-Type": CLIENT_TYPE,
    "X-Request-Id": randomUUID(),
    "X-Cc-Session-ID": sessionId,
    "X-Cc-Run-ID": runId,
  };
}

export function abortError(message = "已取消") {
  const e = new Error(message);
  e.name = "AbortError";
  e.reasonCode = "ABORTED";
  return e;
}

export function isAbortError(e, signal) {
  return !!signal?.aborted || e?.name === "AbortError" || e?.reasonCode === "ABORTED";
}

function makeError(message, reasonCode, status, extra = {}) {
  const err = new Error(message);
  err.reasonCode = reasonCode || "UPSTREAM_ERROR";
  if (status !== undefined) err.status = status;
  Object.assign(err, extra);
  return err;
}

function textOf(value, max = 400) {
  try {
    if (value === undefined || value === null) return "";
    const s = typeof value === "string" ? value : JSON.stringify(value);
    return String(s).slice(0, max);
  } catch { return ""; }
}

const DIAG_FIELDS = ["code", "message", "msg", "errmsg", "error_msg", "err_msg", "errorMessage", "error", "detail", "reason", "hint", "result"];
const AUDIT_RE = /auditfailed|audit_failed|audit\s*failed|内容被审核|内容审核/i;
const QUOTA_RE = /积分|额度|余额|quota|credits?[_\s-]*(?:exhausted|insufficient)|14018|insufficient[_\s-]*credits/i;
const RATE_RE = /限流|频繁|too many requests|rate[\s_-]*limit/i;
const AUTH_RE = /unauthor|登录|凭据|credential|cookie|sid|expired|用户无权限|未登录/i;

/** 只看诊断字段，不扫描模型正文里的普通单词（避免 “sensitive” 被误判审核）。 */
export function diagnosticText(value) {
  if (typeof value === "string") return value.slice(0, 400);
  if (!value || typeof value !== "object") return "";
  const parts = [];
  for (const key of DIAG_FIELDS) {
    const field = value[key];
    if (field === undefined || field === null || field === "") continue;
    if (typeof field === "object") {
      if (key === "error" && typeof field.message === "string") parts.push(field.message);
      else if (key === "error" && typeof field.code === "string") parts.push(field.code);
      continue;
    }
    parts.push(String(field));
  }
  return parts.join(" | ").slice(0, 400);
}

export function isAuditPayload(value) {
  return AUDIT_RE.test(diagnosticText(value));
}

/** 把任意上游失败归成稳定的 reasonCode；号池只对账号级原因换号/冷却。 */
export function classifyHttpError(status, body, fallback = "灵犀上游请求失败") {
  const diag = diagnosticText(body);
  const message = diag ? `${fallback}（HTTP ${status}）：${diag}` : `${fallback}（HTTP ${status}）`;
  if (isAuditPayload(body)) return makeError(`灵犀内容审核未通过：${diag || "audit blocked"}`, "AUDIT_BLOCKED", 400, { upstreamStatus: status });
  if (AUDIT_RE.test(diag)) return makeError(message, "AUDIT_BLOCKED", 400, { upstreamStatus: status });
  if (QUOTA_RE.test(diag) || status === 402) return makeError(message, "QUOTA", 402, { upstreamStatus: status });
  if (status === 429 || RATE_RE.test(diag)) return makeError(message, "RATE_LIMIT", 429, { upstreamStatus: status });
  if (status === 401) return makeError(message, "AUTH", 401, { upstreamStatus: status });
  if (status === 403) {
    if (AUTH_RE.test(diag)) return makeError(message, "AUTH", 401, { upstreamStatus: status });
    return makeError(message, "FORBIDDEN", 403, { upstreamStatus: status });
  }
  if (status === 400 || status === 404 || status === 422) return makeError(message, "INVALID_REQUEST", status === 422 ? 400 : status, { upstreamStatus: status });
  if (status === 409 && /resourceconflict|资源已存在/i.test(diag)) return makeError(message, "RUN_CONFLICT", 409, { upstreamStatus: status });
  if (status >= 500) return makeError(message, "UPSTREAM_ERROR", 502, { upstreamStatus: status });
  return makeError(message, "UPSTREAM_ERROR", 502, { upstreamStatus: status });
}

/** 流内错误帧（HTTP 已经 200）→ 带 reasonCode 的 Error。 */
function streamError(message, extra = {}) {
  const text = String(message || "灵犀上游返回错误");
  let code = "UPSTREAM_ERROR";
  if (AUDIT_RE.test(text)) code = "AUDIT_BLOCKED";
  else if (QUOTA_RE.test(text)) code = "QUOTA";
  else if (RATE_RE.test(text)) code = "RATE_LIMIT";
  else if (/unauthor|登录|凭据|cookie|sid/i.test(text)) code = "AUTH";
  return makeError(text, code, undefined, extra);
}

// ── 请求体归一 ──────────────────────────────────────────────────────────────

export function flattenContent(content) {
  if (typeof content === "string") return { text: content, dropped: 0 };
  if (!Array.isArray(content)) return { text: "", dropped: 0 };
  const texts = [];
  let dropped = 0;
  for (const part of content) {
    if (typeof part === "string") { texts.push(part); continue; }
    if (part && typeof part === "object" && typeof part.text === "string") { texts.push(part.text); continue; }
    dropped += 1;
  }
  return { text: texts.join("\n"), dropped };
}

export function normalizeMessages(messages) {
  let droppedParts = 0;
  const normalized = (Array.isArray(messages) ? messages : []).map((message) => {
    const m = message && typeof message === "object" ? message : {};
    const role = m.role === "developer" ? "system" : m.role;
    const content = m.content;
    if (typeof content === "string") return role === m.role ? m : { ...m, role };
    if (Array.isArray(content) && content.some((part) => part && typeof part === "object" && part.type === "image_url" && part.image_url)) {
      const parts = [];
      for (const part of content) {
        if (typeof part === "string") { parts.push({ type: "text", text: part }); continue; }
        if (part && typeof part === "object" && part.type === "image_url" && part.image_url) { parts.push(part); continue; }
        if (part && typeof part === "object" && typeof part.text === "string") { parts.push({ ...part, type: part.type || "text" }); continue; }
        droppedParts += 1;
      }
      return { ...m, role, content: parts };
    }
    const { text, dropped } = flattenContent(content);
    if (Array.isArray(content)) droppedParts += dropped;
    return { ...m, role, content: text };
  });
  return { messages: normalized, droppedParts };
}

export function normalizeToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") return choice;
  if (typeof choice !== "object") return "auto";
  const type = typeof choice.type === "string" ? choice.type : "";
  if (type === "none" || type === "auto" || type === "required") return type;
  if (type === "function") return "required";
  return "auto";
}

/** OpenAI 请求 → agent-runtime 请求（不裁剪历史，只做上游能接受的形状归一）。 */
export function buildUpstreamBody(rawBody, model) {
  const body = rawBody && typeof rawBody === "object" ? rawBody : {};
  const normalized = normalizeMessages(body.messages);
  const upstream = { stream: true, model: String(model || body.model || ""), messages: normalized.messages };
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    upstream.tools = body.tools;
    const choice = normalizeToolChoice(body.tool_choice);
    if (choice !== undefined) upstream.tool_choice = choice;
  }
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) upstream.temperature = body.temperature;
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (Number.isInteger(maxTokens) && maxTokens > 0) upstream.base_llm_arguments = { max_tokens: maxTokens };
  const effort = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim() : "";
  if (effort) {
    upstream.reasoning_effort = effort;
    upstream.llm_arguments = { reasoning_effort: effort };
  }
  return upstream;
}

function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.role !== "user") continue;
    const { text } = flattenContent(m.content);
    if (text.trim() !== "") return text.slice(0, 4000);
  }
  return "";
}

// ── SSE 翻译 ────────────────────────────────────────────────────────────────

function numberField(v) {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const prompt = numberField(raw.prompt_tokens ?? raw.input_tokens);
  const completion = numberField(raw.completion_tokens ?? raw.output_tokens);
  // 上游 total_tokens 是「当前上下文大小」而非本轮用量；自己加起来。
  const total = prompt + completion;
  if (prompt === 0 && completion === 0) return undefined;
  const usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
  const pd = raw.prompt_tokens_details;
  const cached = pd && typeof pd === "object" && pd.cached_tokens !== undefined ? numberField(pd.cached_tokens)
    : raw.cached_tokens !== undefined ? numberField(raw.cached_tokens) : undefined;
  if (cached !== undefined) usage.prompt_tokens_details = { cached_tokens: cached };
  const cd = raw.completion_tokens_details;
  const reasoning = cd && typeof cd === "object" && cd.reasoning_tokens !== undefined ? numberField(cd.reasoning_tokens)
    : raw.reasoning_tokens !== undefined ? numberField(raw.reasoning_tokens) : undefined;
  if (reasoning !== undefined) usage.completion_tokens_details = { reasoning_tokens: reasoning };
  return usage;
}

function isSuccessCode(code) {
  if (code === undefined || code === null || code === "") return true;
  return typeof code === "string" && code.toLowerCase() === "success";
}

/** 上游 SSE 字节流 → 标准 OpenAI SSE 帧（含 reasoning_content / tool_calls / usage）。 */
export class LingxiSseTranslator {
  constructor(model) {
    this.model = String(model || "");
    this.created = Math.floor(Date.now() / 1000);
    this.id = `chatcmpl-lingxi-${this.created}`;
    this.buffer = "";
    this.started = false;
    this.sawFinish = false;
    this.finished = false;
    this.finishReason = "";
    this.usage = undefined;
  }

  frame(value) { return `data: ${JSON.stringify(value)}\n\n`; }

  deltaFrame(delta) {
    return this.frame({
      id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model,
      choices: [{ index: 0, delta, finish_reason: null }],
    });
  }

  usageFrame() {
    return this.frame({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [], usage: this.usage });
  }

  startRole(out) {
    if (this.started) return;
    this.started = true;
    out.push(this.deltaFrame({ role: "assistant", content: "" }));
  }

  push(text) {
    const out = [];
    if (this.finished) return out;
    this.buffer += String(text ?? "");
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line, out);
      if (this.finished) break;
      newline = this.buffer.indexOf("\n");
    }
    return out;
  }

  finish() {
    if (this.finished) return [];
    const out = [];
    const rest = this.buffer.replace(/\r$/, "").trim();
    this.buffer = "";
    if (rest !== "") this.consumeLine(rest, out);
    if (this.finished) return out;
    this.finished = true;
    if (!this.sawFinish) throw makeError("灵犀上游流在完成事件之前结束（响应被截断）", "UPSTREAM_ERROR");
    this.startRole(out);
    out.push(this.frame({ id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model, choices: [{ index: 0, delta: {}, finish_reason: this.finishReason || "stop" }] }));
    if (this.usage !== undefined) out.push(this.usageFrame());
    out.push("data: [DONE]\n\n");
    return out;
  }

  consumeLine(raw, out) {
    if (this.finished) return;
    const line = raw.trim();
    if (line === "" || line.startsWith(":") || line.startsWith("event:")) return;
    const payload = line.startsWith("data:") ? line.slice(5).trim() : line;
    if (payload === "") return;
    if (payload === "[DONE]") { this.sawFinish = true; return; }
    let frame;
    try { frame = JSON.parse(payload); } catch { return; }
    this.consumeFrame(frame, out);
  }

  consumeFrame(raw, out) {
    if (!raw || typeof raw !== "object") return;
    if (isAuditPayload(raw)) {
      this.finished = true;
      throw makeError(`灵犀内容审核未通过：${diagnosticText(raw) || "audit blocked"}`, "AUDIT_BLOCKED");
    }
    if (!isSuccessCode(raw.code)) {
      this.finished = true;
      throw streamError(`${String(raw.code ?? "错误")}：${diagnosticText(raw) || "上游错误"}`, { upstreamCode: raw.code });
    }
    // 有些帧把错误放在 error 字段但 code 仍是 Success。
    if (raw.error && typeof raw.error === "object" && (raw.error.message || raw.error.code)) {
      this.finished = true;
      throw streamError(diagnosticText(raw) || "上游错误");
    }
    const usage = normalizeUsage(raw.usage);
    if (usage !== undefined) this.usage = usage;
    const choices = Array.isArray(raw.choices) ? raw.choices : [];
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue;
      const text = typeof choice.text === "string" ? choice.text : "";
      const reasoning = typeof choice.reasoning_content === "string" ? choice.reasoning_content : "";
      const calls = Array.isArray(choice.tool_calls) ? choice.tool_calls : [];
      if (text !== "" || reasoning !== "" || calls.length > 0) {
        this.startRole(out);
        const delta = {};
        if (text !== "") delta.content = text;
        if (reasoning !== "") delta.reasoning_content = reasoning;
        if (calls.length > 0) {
          delta.tool_calls = calls.map((call, index) => {
            const fn = call && typeof call.function === "object" && call.function ? call.function : {};
            const item = { index: Number.isInteger(call?.index) ? call.index : index };
            if (typeof call?.id === "string" && call.id !== "") { item.id = call.id; item.type = "function"; }
            const outFn = {};
            if (typeof fn.name === "string" && fn.name !== "") outFn.name = fn.name;
            if (typeof fn.arguments === "string" && fn.arguments !== "") outFn.arguments = fn.arguments;
            item.function = outFn;
            return item;
          });
        }
        out.push(this.deltaFrame(delta));
      }
      const reason = typeof choice.finish_reason === "string" ? choice.finish_reason.trim() : "";
      if (reason !== "") { this.sawFinish = true; this.finishReason = reason; }
    }
    if (this.sawFinish && !this.finished) {
      this.finished = true;
      this.startRole(out);
      out.push(this.frame({
        id: this.id, object: "chat.completion.chunk", created: this.created, model: this.model,
        choices: [{ index: 0, delta: {}, finish_reason: this.finishReason || "stop" }],
      }));
      if (this.usage !== undefined) out.push(this.usageFrame());
      out.push("data: [DONE]\n\n");
    }
  }
}

/** 把标准 SSE 帧折叠成非流式 chat.completion（tools/reasoning/usage 都保留）。 */
export function foldFrames(frames, model) {
  let content = "";
  let reasoning = "";
  let finishReason = "stop";
  let usage;
  let id = `chatcmpl-lingxi-${Math.floor(Date.now() / 1000)}`;
  const created = Math.floor(Date.now() / 1000);
  const calls = new Map();
  for (const raw of frames) {
    const text = String(raw).replace(/^data:\s*/, "").trim();
    if (text === "" || text === "[DONE]") continue;
    let value;
    try { value = JSON.parse(text); } catch { continue; }
    if (value.error) throw new Error(typeof value.error.message === "string" ? value.error.message : "灵犀上游错误");
    if (typeof value.id === "string" && value.id) id = value.id;
    if (value.usage !== undefined) usage = value.usage;
    for (const choice of Array.isArray(value.choices) ? value.choices : []) {
      const delta = choice && typeof choice.delta === "object" && choice.delta ? choice.delta : {};
      if (typeof delta.content === "string") content += delta.content;
      if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        const index = Number.isInteger(call.index) ? call.index : 0;
        const cur = calls.get(index) || { id: "", name: "", arguments: "" };
        if (typeof call.id === "string" && call.id !== "") cur.id = call.id;
        const fn = call.function || {};
        if (typeof fn.name === "string" && fn.name !== "") cur.name = fn.name;
        if (typeof fn.arguments === "string") cur.arguments += fn.arguments;
        calls.set(index, cur);
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") finishReason = choice.finish_reason;
    }
  }
  const message = { role: "assistant", content };
  if (reasoning !== "") message.reasoning_content = reasoning;
  if (calls.size > 0) {
    message.tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => ({
      id: c.id || `call_lingxi_${Math.random().toString(36).slice(2, 10)}`,
      type: "function",
      function: { name: c.name, arguments: c.arguments },
    }));
  }
  const out = { id, object: "chat.completion", created, model: String(model || ""), choices: [{ index: 0, message, finish_reason: finishReason }] };
  if (usage !== undefined) out.usage = usage;
  return out;
}

// ── HTTP 客户端 ────────────────────────────────────────────────────────────

async function readJsonBody(res) {
  const text = await res.text().catch(() => "");
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}

function networkError(e, signal) {
  if (signal?.aborted) return abortError();
  const message = String(e?.message ?? e);
  return makeError(`无法连接 WPS 灵犀：${message}`, "NETWORK", 502);
}

function looksLikeStaleSession(message) {
  return /run|会话|session|过期|expired|not\s*found|不存在|失效/i.test(String(message));
}

/** 等待共享建会话过程；取消当前等待不取消其他请求仍在使用的 Promise。 */
async function waitForShared(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) throw abortError();
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * 原生 Agent 客户端：复用对话 session，每次 completion 创建独立 run。
 * 传入 fetchImpl 便于离线测试；默认使用全局 fetch。
 */
export class AgentClient {
  constructor({ fetchImpl, now = Date.now, sessionStore } = {}) {
    this.fetch = fetchImpl || globalThis.fetch;
    this.now = now;
    this.sessionStore = sessionStore;
    this.sessions = new Map();
    this.pendingSessions = new Map();
    this.lastClientRequestId = -1;
  }

  clearSessions() {
    for (const session of this.sessions.values()) {
      if (session.orphanTimer) clearTimeout(session.orphanTimer);
    }
    this.sessions.clear();
  }

  _sessionKey(accountId, model, convKey) { return `${accountId}|${model}|${convKey}`; }

  _invalidateSession(key, session) {
    if (this.sessions.get(key) === session) this.sessions.delete(key);
    this.sessionStore?.delete(key, session.sessionId);
  }

  _saveSession(key, session) {
    try {
      this.sessionStore?.set(key, {
        id: session.sessionId,
        base: session.base,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsedAt,
        ready: session.ready,
        title: session.title,
      });
    } catch {}
  }

  _restoreSession(key, value) {
    if (!value || typeof value.id !== "string" || !AGENT_HOSTS.includes(value.base)) return undefined;
    const session = {
      base: value.base,
      sessionId: value.id,
      createdAt: Number(value.createdAt) || 0,
      lastUsedAt: Number(value.lastUsedAt) || Number(value.createdAt) || 0,
      ready: value.ready === true,
      title: typeof value.title === "string" ? value.title : "",
      active: 0,
      orphanTimer: null,
      runCreated: false,
      rejected: false,
    };
    this.sessions.set(key, session);
    return session;
  }

  _armOrphanCleanup(key, session, sid) {
    if (session.ready || session.orphanTimer) return;
    session.orphanTimer = setTimeout(() => {
      session.orphanTimer = null;
      if (!session.ready && !session.runCreated && session.active === 0 && this.sessions.get(key) === session) {
        this._invalidateSession(key, session);
        void this._deleteSession(sid, session.base, session.sessionId);
      }
    }, SESSION_ORPHAN_GRACE_MS);
    session.orphanTimer.unref?.();
  }

  async _deleteSession(sid, base, sessionId) {
    try {
      await this._fetchJson(`${base}/api/aioffice/v1/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE", headers: basicHeaders(sid, base),
      }, { timeoutMs: 5000 });
    } catch {}
  }

  async _renameSession(sid, base, sessionId, title) {
    try {
      await this._fetchJson(`${base}/api/aioffice/v1/sessions/${encodeURIComponent(sessionId)}/rename`, {
        method: "POST",
        headers: { ...basicHeaders(sid, base), "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      }, { timeoutMs: 5000 });
    } catch {}
  }

  _nextClientRequestId() {
    const now = Math.max(0, Math.floor(this.now()));
    this.lastClientRequestId = Math.max(now, this.lastClientRequestId + 1);
    return String(this.lastClientRequestId);
  }

  async _fetchJson(url, init, opts) {
    const ctrl = new AbortController();
    let timedOut = false;
    const timeoutMs = opts?.timeoutMs ?? 20000;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    const signal = opts?.signal;
    const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    try {
      const res = await this.fetch(url, { ...init, signal: combined });
      const body = await readJsonBody(res);
      return { res, body };
    } catch (e) {
      if (signal?.aborted) throw abortError();
      if (timedOut) throw makeError("连接灵犀超时", "TIMEOUT", 504);
      throw networkError(e, signal);
    } finally { clearTimeout(timer); }
  }

  /** 只对握手阶段计时：拿到响应头后立刻清掉定时器，长回答不受影响。 */
  async _fetchTimed(url, init, timeoutMs, signal) {
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    try {
      const res = await this.fetch(url, { ...init, signal: combined });
      clearTimeout(timer);
      return res;
    } catch (e) {
      clearTimeout(timer);
      if (signal?.aborted) throw abortError();
      if (timedOut) throw makeError("连接灵犀超时", "TIMEOUT", 504);
      throw networkError(e, signal);
    }
  }

  async _createSession(sid, base, signal) {
    const body = {
      session_type: "cowork_client",
      agent_version: 2,
      env: { device_id: DEVICE_ID, device_name: safeUserName(), work_space_dir: os.tmpdir() },
    };
    const { res, body: json } = await this._fetchJson(`${base}/api/aioffice/v1/cowork/sessions`, {
      method: "POST", headers: { ...basicHeaders(sid, base), "Content-Type": "application/json" }, body: JSON.stringify(body),
    }, { signal });
    if (!res.ok) throw classifyHttpError(res.status, json, "灵犀建会话失败");
    const id = json?.data?.session_id;
    if (typeof id !== "string" || !id.trim()) throw makeError("灵犀未返回 session_id", "UPSTREAM_ERROR", 502);
    return id.trim();
  }

  sessionTitle(messages) {
    const text = lastUserText(messages).trim().replace(/\s+/g, " ");
    return `DSH · ${text.slice(0, 40) || "新对话"}`;
  }

  async _createRun(sid, base, sessionId, model, title, signal) {
    const body = {
      client_request_id: this._nextClientRequestId(),
      session_id: sessionId,
      model_provider: "lingxi",
      model_id: model,
      agent_input: {
        text: title, files: [], file_ids: [], expect_model: model, refs: [],
        permission_mode: "default", current_mode: "agent", browser_plugin_enabled: false,
      },
    };
    const { res, body: json } = await this._fetchJson(`${base}/api/public/v1/credits/runs`, {
      method: "POST", headers: { ...basicHeaders(sid, base), "Content-Type": "application/json" }, body: JSON.stringify(body),
    }, { signal });
    if (!res.ok) throw classifyHttpError(res.status, json, "灵犀领取 run 失败");
    const runId = json?.data?.run_id;
    if (typeof runId !== "string" || !runId.trim()) throw makeError("灵犀未返回 run_id", "UPSTREAM_ERROR", 502);
    return runId.trim();
  }

  async _ensureSession(account, model, convKey, signal) {
    const key = this._sessionKey(account.id, model, convKey);
    const hit = this.sessions.get(key);
    if (hit) return { key, session: hit };
    const restored = this._restoreSession(key, this.sessionStore?.get(key));
    if (restored) return { key, session: restored };

    let pending = this.pendingSessions.get(key);
    if (!pending) {
      pending = (async () => {
        let lastError;
        for (const base of AGENT_HOSTS) {
          try {
            // 共享创建不绑定首个调用方的 signal；每个调用方独立取消自己的等待。
            const sessionId = await this._createSession(account.sid, base);
            const now = this.now();
            const session = {
              base, sessionId, createdAt: now, lastUsedAt: now, ready: false, active: 0, orphanTimer: null,
              title: "", runCreated: false, rejected: false,
            };
            this.sessions.set(key, session);
            this._saveSession(key, session);
            this._armOrphanCleanup(key, session, account.sid);
            return session;
          } catch (e) {
            lastError = e;
            if (e?.reasonCode === "AUTH" || e?.reasonCode === "QUOTA" || e?.reasonCode === "RATE_LIMIT" || e?.reasonCode === "AUDIT_BLOCKED") break;
          }
        }
        throw lastError || makeError("无法建立灵犀会话", "NETWORK", 502);
      })().finally(() => {
        if (this.pendingSessions.get(key) === pending) this.pendingSessions.delete(key);
      });
      this.pendingSessions.set(key, pending);
    }
    const session = await waitForShared(pending, signal);
    return { key, session };
  }

  /**
   * 发起一轮原生 Agent 对话，返回上游 Response（body 为 SSE 字节流）。
   * @param {{account:{id:string,sid:string}, model:string, convKey:string, body:object, signal?:AbortSignal}} p
   */
  async openChat({ account, model, convKey, body, signal }) {
    if (!account?.sid) throw makeError("缺少灵犀登录凭据", "AUTH", 401);
    const upstreamBody = buildUpstreamBody(body, model || body?.model);
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { key, session } = await this._ensureSession(account, upstreamBody.model, convKey, signal);
      if (session.orphanTimer) { clearTimeout(session.orphanTimer); session.orphanTimer = null; }
      session.active += 1;
      let retrying = false;
      try {
        const title = this.sessionTitle(body?.messages);
        let runId;
        try {
          runId = await this._createRun(account.sid, session.base, session.sessionId, upstreamBody.model, title, signal);
          session.runCreated = true;
        } catch (e) {
          if (attempt === 0 && e?.upstreamStatus === 404 && looksLikeStaleSession(e.message)) {
            this._invalidateSession(key, session);
            retrying = true;
            continue;
          }
          throw e;
        }
        const res = await this._fetchTimed(`${session.base}/api/public/v1/agent-runtime/chat/completions`, {
          method: "POST",
          headers: agentHeaders(account.sid, session.base, session.sessionId, runId),
          body: JSON.stringify(upstreamBody),
        }, 45000, signal);
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          let parsed = text;
          try { parsed = JSON.parse(text); } catch {}
          const diagnostic = diagnosticText(parsed) || text;
          if (attempt === 0 && res.status === 404 && looksLikeStaleSession(diagnostic)) {
            this._invalidateSession(key, session);
            lastError = classifyHttpError(res.status, parsed, "灵犀对话失败");
            retrying = true;
            continue;
          }
          session.rejected = true;
          throw classifyHttpError(res.status, parsed, "灵犀对话失败");
        }
        if (!res.body) throw makeError("灵犀上游没有返回响应体", "UPSTREAM_ERROR", 502);
        session.lastUsedAt = this.now();
        session.ready = true;
        this._saveSession(key, session);
        if (session.title !== title) {
          await this._renameSession(account.sid, session.base, session.sessionId, title);
          session.title = title;
          this._saveSession(key, session);
        }
        return res;
      } finally {
        session.active -= 1;
        if (!retrying && !session.ready && (!session.runCreated || session.rejected) && session.active === 0) {
          this._invalidateSession(key, session);
          await this._deleteSession(account.sid, session.base, session.sessionId);
        } else if (!session.ready) {
          this._armOrphanCleanup(key, session, account.sid);
        }
      }
    }
    throw lastError || makeError("灵犀对话失败", "UPSTREAM_ERROR", 502);
  }
}

/** 失败是否值得换号重试（账号级/网络级）；参数错误、审核拦截直接抛给用户。 */
export function isFailoverReason(code) {
  return !new Set(["ABORTED", "AUDIT_BLOCKED", "INVALID_REQUEST", "RUN_CONFLICT"]).has(String(code || "UPSTREAM_ERROR"));
}

const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const THINKING_ALIASES = {
  off: "off", none: "off", minimal: "minimal", min: "minimal",
  low: "low", medium: "medium", mid: "medium", high: "high", xhigh: "xhigh", max: "max",
  低: "low", 中: "medium", 高: "high", 超高: "max",
};

/**
 * 把灵犀目录的 `reasoning_efforts` 翻成 pi-ai 的 `thinkingLevelMap`。
 * 未声明的档位显式钉成 null，避免 DSH 暴露上游根本不支持的档位；
 * 目录没给任何可用档位时返回 undefined（按非推理模型处理）。
 */
export function thinkingLevelMapFor(model) {
  const efforts = model && Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : [];
  const map = {};
  for (const level of PI_THINKING_LEVELS) map[level] = null;
  for (const raw of efforts) {
    const key = THINKING_ALIASES[String(raw ?? "").trim().toLowerCase()];
    if (key) map[key] = key;
  }
  if (!PI_THINKING_LEVELS.some((level) => level !== "off" && map[level] !== null)) return undefined;
  return map;
}
