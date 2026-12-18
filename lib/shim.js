/**
 * 回环 OpenAI 兼容 shim（与宿主无关，便于独立自测）。
 *
 * pi-ai 只会发标准 OpenAI `/v1/chat/completions`；灵犀原生 Agent 通道是
 * 「cowork 会话 + run + agent-runtime SSE」，且上游帧形状与 OpenAI 不同。
 * 这里把差异收敛：请求解析、安全闸、原生工具/推理流式转发、错误语义。
 * 真正的上游调用通过注入的 `openChat` 回调完成。
 *
 * 关键行为：
 * - 上游在首个增量之前失败 → 返回真实 HTTP 错误码 + OpenAI error JSON（可被 DSH 归类）；
 * - 上游在已经开始输出之后失败 → 发标准 OpenAI 流内 error 帧再 [DONE]，不把报错伪装成正文；
 * - 客户端断开 → 通过 AbortSignal 取消上游流，停止继续消耗智点。
 *
 * @module dsh-connect-lingxi/shim
 */

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { LingxiSseTranslator, foldFrames, isAbortError } from "./agent.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function hostnameOf(hostHeader) {
  const raw = String(hostHeader ?? "").trim().toLowerCase();
  if (raw.startsWith("[")) { const end = raw.indexOf("]"); return end === -1 ? raw : raw.slice(0, end + 1); }
  const colon = raw.lastIndexOf(":");
  return colon === -1 ? raw : raw.slice(0, colon);
}
function isLoopbackOrigin(originHeader) {
  const raw = String(originHeader ?? "").trim();
  if (!raw) return true;
  try { const u = new URL(raw); return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname.toLowerCase()); } catch { return false; }
}
export function isTrustedRequest(req) {
  return LOOPBACK_HOSTS.has(hostnameOf(req.headers?.host)) && isLoopbackOrigin(req.headers?.origin);
}
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}
export function readBody(req, limit = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0; let done = false;
    req.on("data", (c) => {
      if (done) return;
      total += c.length;
      if (total > limit) { done = true; chunks.length = 0; req.pause(); reject(new Error("body too large")); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (done) return; done = true; resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", (e) => { if (done) return; done = true; reject(e); });
  });
}
export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
}

/** 把插件内部 reasonCode 映射成下游好归类、也好展示的 HTTP 状态。 */
export function statusForError(err) {
  switch (err?.reasonCode) {
    case "AUTH": case "NO_ACCOUNT": return 401;
    case "QUOTA": return 402;
    case "RATE_LIMIT": return 429;
    case "FORBIDDEN": case "ENTITLEMENT_MISSING": return 403;
    case "AUDIT_BLOCKED": case "INVALID_REQUEST": return 400;
    case "TIMEOUT": return 504;
    case "ABORTED": return 499;
    default: return 502;
  }
}

/** 让 DSH 的 LlmError 分类能读懂关键词（例如中文「额度」对 quota）。 */
export function friendlyErrorMessage(err) {
  let message = String(err?.message ?? err ?? "灵犀上游错误");
  const code = err?.reasonCode || "UPSTREAM_ERROR";
  if (code === "QUOTA" && !/积分|额度|余额|quota|insufficient[_\s-]*credits/i.test(message)) message = `额度不足：${message}`;
  if (code === "RATE_LIMIT" && !/rate[\s_-]*limit|429|限流|频繁/i.test(message)) message = `rate limit：${message}`;
  if (code === "NO_ACCOUNT" && !message.includes("凭据")) message = `没有可用的灵犀登录凭据：${message}`;
  return message;
}

export function sendOpenAIError(res, err) {
  const status = statusForError(err);
  const code = err?.reasonCode || "UPSTREAM_ERROR";
  const message = friendlyErrorMessage(err);
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  sendJson(res, status, { error: { message, type: code, code } });
}

export function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p.text === "string" ? p.text : "")).join("");
  return "";
}

export function extractPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let system = ""; let firstUser = ""; let lastUser = "";
  for (const m of list) {
    if (!m) continue;
    if (m.role === "system" || m.role === "developer") { system += textOfContent(m.content) + "\n"; continue; }
    if (m.role === "user") { const t = textOfContent(m.content); if (!firstUser) firstUser = t; lastUser = t; }
  }
  return { system: system.trim(), firstUser, lastUser };
}

/** 亲和键：宿主 stamp 的 x-session-affinity 优先，否则用 system+首条用户消息的稳定摘要。 */
export function conversationKeyOf(req, messages) {
  const header = req.headers["x-session-affinity"];
  if (typeof header === "string" && header.trim()) {
    return "h:" + createHash("sha256").update(header.trim()).digest("hex").slice(0, 24);
  }
  const { system, firstUser } = extractPrompt(messages);
  return "p:" + createHash("sha256").update(system + "\u0000" + firstUser).digest("hex").slice(0, 24);
}

async function collectFrames(upstream, translator, signal) {
  const frames = [];
  if (!upstream?.body) throw new Error("上游没有返回响应体");
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (!translator.finished) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) {
        const tail = decoder.decode();
        if (tail) frames.push(...translator.push(tail));
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      if (chunk) frames.push(...translator.push(chunk));
    }
    if (!translator.finished) frames.push(...translator.finish());
  } finally {
    try { await reader.cancel(); } catch {}
  }
  return frames;
}

/**
 * 建 shim。
 * @param {{ getToken:()=>string, getCatalog:()=>Array<{key:string,name:string}>, openChat:(p:{model:string,convKey:string,body:object,signal:AbortSignal})=>Promise<Response> }} deps
 */
export function createChatServer({ getToken, getCatalog, openChat }) {
  return createServer(async (req, res) => {
    const ctrl = new AbortController();
    const onClose = () => { if (!res.writableEnded) ctrl.abort(); };
    res.on("close", onClose);
    try {
      if (!isTrustedRequest(req)) { sendJson(res, 403, { error: { message: "request-not-trusted", type: "request_not_trusted", code: "request_not_trusted" } }); return; }
      const auth = String(req.headers["authorization"] || "");
      const provided = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!safeEqual(getToken(), provided)) { sendJson(res, 401, { error: { message: "invalid-token", type: "invalid_token", code: "invalid_token" } }); return; }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      const catalog = getCatalog();
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return sendJson(res, 200, { object: "list", data: catalog.map((m) => ({ id: m.key, object: "model", owned_by: "lingxi" })) });
      }
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return sendJson(res, 404, { error: { message: "not-found", type: "not_found", code: "not_found" } });
      }
      if (typeof openChat !== "function") {
        return sendJson(res, 500, { error: { message: "灵犀原生通道尚未就绪", type: "not_ready", code: "not_ready" } });
      }

      let body;
      try {
        const raw = await readBody(req);
        body = raw.trim() === "" ? {} : JSON.parse(raw);
      } catch (e) {
        const tooLarge = /too large/i.test(String(e?.message));
        return sendJson(res, tooLarge ? 413 : 400, { error: { message: tooLarge ? "请求体过大" : "invalid-json", type: "invalid_request", code: "invalid_request" } });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendJson(res, 400, { error: { message: "invalid-body", type: "invalid_request", code: "invalid_request" } });
      }
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const model = typeof body.model === "string" && body.model ? body.model : (catalog[0]?.key ?? "auto");
      const stream = body.stream !== false;
      const convKey = conversationKeyOf(req, messages);

      if (!stream) {
        try {
          const upstream = await openChat({ model, convKey, body, signal: ctrl.signal });
          const translator = new LingxiSseTranslator(model);
          const frames = await collectFrames(upstream, translator, ctrl.signal);
          if (res.destroyed) return;
          return sendJson(res, 200, foldFrames(frames, model));
        } catch (e) {
          if (res.destroyed || isAbortError(e, ctrl.signal)) return;
          return sendOpenAIError(res, e);
        }
      }

      let started = false;
      const write = (frame) => {
        if (res.destroyed || res.writableEnded) return;
        if (!started) {
          started = true;
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-store",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
        }
        try { res.write(frame); } catch {}
      };
      let translator;
      let reader;
      try {
        const upstream = await openChat({ model, convKey, body, signal: ctrl.signal });
        translator = new LingxiSseTranslator(model);
        reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        while (!translator.finished) {
          if (ctrl.signal.aborted || res.destroyed) break;
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) for (const frame of translator.push(tail)) write(frame);
            break;
          }
          const chunk = decoder.decode(value, { stream: true });
          if (chunk) for (const frame of translator.push(chunk)) write(frame);
        }
        if (!translator.finished && !ctrl.signal.aborted) {
          for (const frame of translator.finish()) write(frame);
        }
        if (started && !res.destroyed) res.end();
      } catch (e) {
        if (res.destroyed || res.writableEnded) return;
        if (!started) {
          // 还没吐过任何帧：直接让下游看到真实状态码，pi-ai 才能正确分类错误。
          sendOpenAIError(res, e);
        } else if (!isAbortError(e, ctrl.signal)) {
          const code = e?.reasonCode || "UPSTREAM_ERROR";
          const errorFrame = { error: { message: friendlyErrorMessage(e), type: code, code } };
          try { res.write(`data: ${JSON.stringify(errorFrame)}\n\n`); res.write("data: [DONE]\n\n"); res.end(); } catch {}
        } else {
          try { res.end(); } catch {}
        }
      } finally {
        try { await reader?.cancel(); } catch {}
      }
    } catch (e) {
      try {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) sendOpenAIError(res, e);
        else if (!res.writableEnded) res.end();
      } catch {}
    } finally {
      res.off("close", onClose);
    }
  });
}
