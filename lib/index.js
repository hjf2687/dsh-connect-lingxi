/**
 * dsh-connect-lingxi · Host 半边。
 *
 * 把 WPS 灵犀（Lingxi）的原生 Agent 通道接进 DeepSeek Harness：
 *
 *   PiAiAdapter(pi-ai) ↔ 本机回环 shim（OpenAI 兼容 + 每进程随机 Bearer）
 *                      ↔ lingxi.wps.cn（cowork 会话 + run + agent-runtime SSE）
 *
 * 原生通道会把 DSH 的完整 messages、tools、tool_choice、max_tokens 等原样送到
 * agent-runtime，并把上游的 tool_calls / reasoning_content / usage 翻译回标准
 * OpenAI SSE，因此灵犀模型可以像其它 provider 一样在专家模式里调用 DSH 工具。
 *
 * 设置页需要的同源路由（GET /key、/status，POST /accounts、/refresh、/claim）
 * 在 apply 的同步阶段注册（ctx.inject 的回调要等 webServer 就绪，晚注册会挂不上）。
 *
 * @module dsh-connect-lingxi
 */

import z from "@deepseek-ai/schemastery";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { randomBytes } from "node:crypto";

import * as api from "./api.js";
import * as pool from "./pool.js";
import * as store from "./store.js";
import { AgentClient, sanitizeSidInput, isFailoverReason, isAbortError, abortError, thinkingLevelMapFor } from "./agent.js";
import { createChatServer, sendJson, isTrustedRequest, safeEqual, readBody } from "./shim.js";
import { discoverLocalSessions } from "./local-auth.js";

export const name = "dsh-connect-lingxi";
export const inject = ["llm"];

export const Config = z.object({
  enabled: z.boolean().default(true).description("接入 WPS 灵犀"),
  autoCheckIn: z.boolean().default(true).description("每天自动签到（当天已成功的账号不会重复领取）"),
  checkInIntervalHours: z.number().default(6).description("自动签到检查间隔（小时）"),
  catalogRefreshSeconds: z.number().default(600).description("模型目录刷新间隔（秒）"),
});

const providerKey = "lingxi";
const displayName = "灵犀（WPS）";
const STREAM_IDLE_TIMEOUT_MS = 300_000;
const BASE = "/plugins/dsh-connect-lingxi";
const KEY_HEADER = "x-lingxi-connect-key";

// 灵犀路由只通过回环 shim 的每进程 Bearer 认证，pi-ai 自身的凭据与宿主环境探测都必须保持惰性；
// 自 DSH 0.4 / pi-ai 1.11 起 PiAiAdapterOptions.auth 要求同时提供 credentials 与 authContext。
const INERT_AUTH = {
  credentials: {
    async read() { return undefined; },
    async list() { return []; },
    async modify() { throw new Error("dsh-connect-lingxi: 灵犀路由的凭据由插件托管，不使用 pi-ai credential lifecycle"); },
    async delete() { return undefined; },
  },
  authContext: {
    async env() { return undefined; },
    async fileExists() { return false; },
  },
};
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20 * 1024 * 1024,
  requestImagePixelBudget: 4 * 1024 * 1024,
  requestImageMaxBytes: 1024 * 1024,
  maxImageBytes: 1024 * 1024,
  requestImageBudgetCount: 8,
  maxRequestImages: 8,
  imageOffloadCountQuantum: 4,
};

/** 目录模型 → pi-ai 模型。上游给的 context/maxTokens 各模型不同，照抄而不是写死。 */
export function toPiModel(model, baseUrl) {
  const label = model.multiplier ? `${model.name} ${model.multiplier}` : model.name;
  const contextWindow = Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 262144;
  const maxTokens = Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 32000;
  const thinkingLevelMap = thinkingLevelMapFor(model);
  const compat = { maxTokensField: "max_tokens", sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai" };
  if (thinkingLevelMap) compat.supportsReasoningEffort = true;
  return {
    id: model.key,
    name: label || model.key,
    api: "openai-completions",
    provider: providerKey,
    baseUrl,
    input: model.multimodal === true ? ["text", "image"] : ["text"],
    // 档位映射跟随目录：官网给几档就只暴露几档，未声明档位显式置 null。
    reasoning: !!thinkingLevelMap,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    cost: NO_COST,
    contextWindow,
    maxTokens,
    compat,
  };
}

function boundedInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function apply(ctx, config) {
  if (config?.enabled === false) {
    ctx.logger?.info?.("dsh-connect-lingxi: 已在配置中禁用");
    return;
  }

  pool.resetPool();
  const CARD_KEY = randomBytes(24).toString("base64url");
  let accounts = store.loadAccounts();
  const env = store.envAccount();
  const state = store.loadState();
  const checkInPrefs = store.loadCheckInPrefs();
  let lastCheckIn = state.lastCheckIn || null;
  let catalog = api.FALLBACK_CATALOG.map((m) => ({ ...m }));
  let catalogInfo = { source: "fallback", updatedAt: null, attemptedAt: null, error: null };
  const disabledModels = new Set(store.loadModelPrefs().disabledModels);
  const identityMap = new Map();
  let identitiesInFlight = null;
  const shimToken = randomBytes(24).toString("base64url");
  let shimBase = "";
  let profiles = new Map();
  let runtime;
  let runtimeReady;
  let ready = false;
  let runtimeError = null;
  let shimServer = null;
  let refreshInFlight = null;
  let checkInInFlight = null;
  let autoCheckInKick = null;
  let autoCheckInTimer = null;
  const agentClient = new AgentClient({ sessionStore: store.createSessionStore() });

  let autoCheckIn = typeof checkInPrefs.autoCheckIn === "boolean" ? checkInPrefs.autoCheckIn : config?.autoCheckIn !== false;
  const checkInHours = boundedInt(checkInPrefs.checkInIntervalHours ?? config?.checkInIntervalHours, 6, 1, 24);
  const refreshSeconds = boundedInt(config?.catalogRefreshSeconds, 600, 60, 86400);

  /** 环境变量账号永远排在前面；同 sid 已由环境变量提供时不在池里重复出现。 */
  const allAccounts = () => (env ? [env, ...accounts.filter((a) => a.id !== env.id)] : accounts);
  const orderAccounts = () => pool.orderCandidates(allAccounts());
  const hasAccounts = () => orderAccounts().length > 0;
  const enabledCatalog = () => catalog.filter((m) => !disabledModels.has(m.key));

  const invalidate = () => {
    const current = profiles.get(providerKey);
    profiles = current ? new Map([[providerKey, current]]) : new Map();
    ctx.emit("llm/adapters-updated");
  };

  function setLiveCatalog(list, account) {
    const now = Date.now();
    catalog = list;
    catalogInfo = { source: "live", updatedAt: now, attemptedAt: now, error: null, account: account?.name || "" };
    invalidate();
  }

  /** 只读账号身份：把 sid 对应到 WPS 账号名，便于用户区分凭据；失败不阻断主流程。 */
  function refreshIdentities() {
    if (identitiesInFlight) return identitiesInFlight;
    identitiesInFlight = (async () => {
      const targets = allAccounts();
      await Promise.all(targets.map(async (a) => {
        try {
          const profile = await api.getProfile(a.sid, { timeoutMs: 5000 });
          if (!profile?.name) return;
          identityMap.set(a.id, profile.name);
          if (accounts.some((x) => x.id === a.id && (x.wpsName || "") !== profile.name)) {
            accounts = accounts.map((x) => (x.id === a.id ? { ...x, wpsName: profile.name } : x));
            store.saveAccounts(accounts);
          }
        } catch {}
      }));
    })().finally(() => { identitiesInFlight = null; });
    return identitiesInFlight;
  }

  function wpsNameOf(account) {
    return identityMap.get(account.id) || account.wpsName || "";
  }

  /**
   * 刷新目录：按候选顺序逐个账号尝试，直到有一个成功；不再只看第一个账号。
   * 失败时保留上次成功的实时目录（若有），并记录错误给设置页展示。
   */
  function refreshCatalog() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const cands = orderAccounts();
      let lastErr = null;
      let progress = null;
      for (const account of cands) {
        try {
          const list = await api.listCatalog(account.sid);
          if (Array.isArray(list) && list.length > 0) {
            progress = { list, account, at: Date.now() };
            break;
          }
          lastErr = Object.assign(new Error("上游返回了空的模型目录"), { reasonCode: "EMPTY_CATALOG" });
        } catch (e) { lastErr = e; }
      }
      if (progress) {
        setLiveCatalog(progress.list, progress.account);
        return { ok: true, count: catalog.length, source: "live" };
      }
      if (cands.length === 0) lastErr = Object.assign(new Error("没有可用的灵犀账号"), { reasonCode: "NO_ACCOUNT" });
      const now = Date.now();
      const error = { code: String(lastErr?.reasonCode || "ERROR"), message: String(lastErr?.message ?? lastErr ?? "目录刷新失败") };
      if (catalogInfo.source !== "live") {
        catalog = api.FALLBACK_CATALOG.map((m) => ({ ...m }));
        catalogInfo = { source: "fallback", updatedAt: null, attemptedAt: now, error };
      } else {
        catalogInfo = { ...catalogInfo, attemptedAt: now, error };
      }
      invalidate();
      ctx.logger?.warn?.(`dsh-connect-lingxi: 模型目录拉取失败（${error.code}）`, error.message);
      return { ok: false, error: error.message, errorCode: error.code, count: catalog.length, source: catalogInfo.source };
    })().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }

  async function addAccount({ sid, name }) {
    const s = sanitizeSidInput(sid);
    if (!s) return { ok: false, code: "missing-sid", message: "请填写 wps_sid" };
    const id = store.accountIdOf(s);
    if (env && env.id === id) {
      return { ok: false, code: "env-account-exists", message: "该凭据已由环境变量提供且为只读，无需重复添加。" };
    }
    const suppliedName = String(name ?? "").trim().slice(0, 48);
    let list;
    try { list = await api.listCatalog(s); }
    catch (e) {
      const code = String(e?.reasonCode || "VERIFY_FAILED");
      const prefix = code === "AUTH" ? "凭据无效或已过期" : code === "TIMEOUT" ? "验证超时，请检查网络后重试" : "验证失败";
      return { ok: false, code, message: `${prefix}：${String(e?.message ?? e)}` };
    }
    let wpsName = "";
    try { wpsName = (await api.getProfile(s, { timeoutMs: 6000 })).name || ""; } catch {}
    if (wpsName) identityMap.set(id, wpsName);
    const existing = accounts.find((a) => a.id === id);
    if (existing) {
      const nextName = suppliedName || existing.name;
      accounts = accounts.map((a) => (a.id === id ? { ...a, name: nextName, sid: s, enabled: true, wpsName: wpsName || a.wpsName || "" } : a));
      pool.markSuccess(id);
      store.saveAccounts(accounts);
      setLiveCatalog(list, accounts.find((a) => a.id === id));
      return { ok: true, id, name: nextName, wpsName: wpsName || existing.wpsName || "", added: false, updated: true };
    }
    const label = suppliedName || wpsName || `账号 ${id.slice(0, 4)}`;
    accounts = [...accounts, { id, name: label, sid: s, enabled: true, source: "file", wpsName }];
    store.saveAccounts(accounts);
    setLiveCatalog(list, accounts.find((a) => a.id === id));
    return { ok: true, id, name: label, wpsName, added: true, updated: false };
  }

  async function removeAccount(id) {
    const target = accounts.find((a) => a.id === id);
    if (!target) return { ok: false, code: "account-not-found", message: "未找到该账号（环境变量账号为只读，不能在页面删除）" };
    accounts = accounts.filter((a) => a.id !== id);
    store.saveAccounts(accounts);
    if (state.checkins && state.checkins[id]) {
      delete state.checkins[id];
      store.saveState(state);
    }
    pool.markSuccess(id);
    if (!hasAccounts()) {
      catalog = api.FALLBACK_CATALOG.map((m) => ({ ...m }));
      catalogInfo = { source: "fallback", updatedAt: null, attemptedAt: Date.now(), error: null };
    }
    invalidate();
    return { ok: true, id, name: target.name };
  }

  async function setEnabled(id, enabled) {
    const target = accounts.find((a) => a.id === id);
    if (!target) return { ok: false, code: "account-not-found", message: "未找到该账号（环境变量账号为只读）" };
    const next = enabled !== false;
    accounts = accounts.map((a) => (a.id === id ? { ...a, enabled: next } : a));
    store.saveAccounts(accounts);
    // 重新启用相当于「再给一次机会」：清掉旧冷却，让它回到原顺序参与候选。
    if (next) pool.markSuccess(id);
    invalidate();
    return { ok: true, id, name: target.name, enabled: next };
  }

  async function renameAccount(id, name) {
    const label = String(name ?? "").trim().slice(0, 48);
    if (!label) return { ok: false, code: "name-required", message: "备注名不能为空" };
    const target = accounts.find((a) => a.id === id);
    if (!target) return { ok: false, code: "account-not-found", message: "未找到该账号（环境变量账号为只读）" };
    accounts = accounts.map((a) => (a.id === id ? { ...a, name: label } : a));
    store.saveAccounts(accounts);
    return { ok: true, id, name: label };
  }

  async function moveAccount(id, direction) {
    if (direction !== "up" && direction !== "down") return { ok: false, code: "invalid-direction", message: "无效的排序方向" };
    const index = accounts.findIndex((a) => a.id === id);
    if (index < 0) return { ok: false, code: "account-not-found", message: "未找到该账号" };
    const target = index + (direction === "up" ? -1 : 1);
    if (target < 0 || target >= accounts.length) return { ok: false, code: "cannot-move", message: "已经到边界，无法继续移动" };
    const next = accounts.slice();
    [next[index], next[target]] = [next[target], next[index]];
    accounts = next;
    store.saveAccounts(accounts);
    return { ok: true, id, direction };
  }

  /** 保存模型启用偏好；只有落盘成功才替换内存，随后通知 DSH 刷新 provider 模型列表。 */
  function applyDisabledModels(next) {
    try { store.saveModelPrefs({ disabledModels: [...next] }); }
    catch (e) { return { ok: false, code: "prefs-save-failed", message: `保存模型偏好失败：${String(e?.message ?? e)}` }; }
    disabledModels.clear();
    for (const key of next) disabledModels.add(key);
    invalidate();
    return { ok: true };
  }

  function setModelEnabled(key, enabled) {
    const k = typeof key === "string" ? key.trim() : "";
    const model = catalog.find((m) => m.key === k);
    if (!k) return { ok: false, code: "model-key-required", message: "缺少模型 key" };
    if (!model) return { ok: false, code: "model-not-found", message: "当前模型目录中没有这个模型" };
    const next = new Set(disabledModels);
    if (enabled === false) next.add(k);
    else next.delete(k);
    const saved = applyDisabledModels(next);
    if (!saved.ok) return saved;
    return { ok: true, key: k, name: model.name || k, enabled: !disabledModels.has(k) };
  }

  function setAllModels(enabled) {
    // 「全选」清除全部禁用项；「全不选」禁用当前目录全部 key，新目录条目仍默认启用。
    const next = enabled === false ? new Set([...disabledModels, ...catalog.map((m) => m.key)]) : new Set();
    const saved = applyDisabledModels(next);
    if (!saved.ok) return saved;
    return { ok: true, enabled: enabled !== false };
  }

  /**
   * 签到：自动模式只处理今天还没成功签到的启用账号；手动模式强制检查全部启用账号。
   * 并发调用共享同一轮进行中的 Promise，避免自动与手动同时领取造成重复请求。
   */
  function checkInAll({ trigger = "manual" } = {}) {
    if (checkInInFlight) return checkInInFlight;
    checkInInFlight = (async () => {
      const today = api.todayLocal();
      const enabled = allAccounts().filter((a) => a.enabled !== false);
      const targets = trigger === "auto"
        ? enabled.filter((a) => state.checkins[a.id]?.date !== today || state.checkins[a.id]?.ok !== true)
        : enabled;
      if (targets.length === 0) return { trigger, date: today, skipped: true, results: [] };
      const results = [];
      for (const a of targets) {
        let r;
        try { r = await api.checkInAccount(a.sid, { date: today }); }
        catch (e) { r = { ok: false, claimed: [], already: false, message: String(e?.message ?? e) }; }
        const at = Date.now();
        const entry = {
          id: a.id, account: a.name, ok: r.ok === true,
          message: String(r.message ?? (r.ok ? "完成" : "失败")),
          claimed: Array.isArray(r.claimed) ? r.claimed : [], already: r.already === true, at,
        };
        results.push(entry);
        state.checkins[a.id] = { date: today, at, ok: entry.ok, message: entry.message, claimed: entry.claimed };
        if (entry.ok) pool.markSuccess(a.id);
        ctx.logger?.info?.(`dsh-connect-lingxi: 签到 ${a.name} → ${entry.message}`);
      }
      lastCheckIn = { at: Date.now(), trigger, date: today, results };
      state.lastCheckIn = lastCheckIn;
      store.saveState(state);
      return { trigger, date: today, skipped: false, results };
    })().finally(() => { checkInInFlight = null; });
    return checkInInFlight;
  }

  function clearAutoCheckInSchedule() {
    if (autoCheckInKick) clearTimeout(autoCheckInKick);
    if (autoCheckInTimer) clearInterval(autoCheckInTimer);
    autoCheckInKick = null;
    autoCheckInTimer = null;
  }

  function scheduleAutoCheckIn() {
    clearAutoCheckInSchedule();
    if (!autoCheckIn) return;
    autoCheckInKick = setTimeout(() => { void checkInAll({ trigger: "auto" }).catch(() => {}); }, 8000);
    autoCheckInKick.unref?.();
    autoCheckInTimer = setInterval(() => { void checkInAll({ trigger: "auto" }).catch(() => {}); }, checkInHours * 3600_000);
    autoCheckInTimer.unref?.();
  }

  function setAutoCheckIn(enabled) {
    // 先落盘再改运行态；写失败时界面不得假装已经保存。
    store.saveCheckInPrefs({ autoCheckIn: enabled, checkInIntervalHours: checkInHours });
    autoCheckIn = enabled;
    if (ready) scheduleAutoCheckIn();
    return { ok: true, autoCheckIn };
  }

  /** 选择账号并打开原生 Agent 流；只有账号级/网络级失败才换号，取消和审核拦截不冷却账号。 */
  async function openUpstream({ model, convKey, body, signal }) {
    const cands = orderAccounts();
    if (cands.length === 0) {
      const e = new Error("没有可用的灵犀登录凭据：请在设置页添加账号，或把 wps_sid 写进 ~/.lingxi/auth.json。");
      e.reasonCode = "NO_ACCOUNT"; e.status = 401; throw e;
    }
    let lastErr;
    for (const account of cands) {
      if (signal?.aborted) throw abortError();
      try {
        const response = await agentClient.openChat({ account, model, convKey, body, signal });
        pool.markSuccess(account.id);
        return response;
      } catch (e) {
        if (isAbortError(e, signal)) throw abortError();
        lastErr = e;
        if (!isFailoverReason(e?.reasonCode)) throw e;
        pool.markFailure(account.id, e?.reasonCode);
        ctx.logger?.warn?.(`dsh-connect-lingxi: 账号 ${account.name} 失败（${e?.reasonCode || "UPSTREAM_ERROR"}），尝试下一个`);
      }
    }
    throw lastErr ?? new Error("所有灵犀账号均不可用");
  }

  function snapshot() {
    const all = allAccounts();
    const now = Date.now();
    const today = api.todayLocal();
    const available = orderAccounts().length > 0;
    const enabled = all.filter((a) => a.enabled !== false);
    const rows = all.map((a) => {
      const cd = pool.cooldownOf(a.id);
      const c = state.checkins[a.id];
      const check = c && c.date === today ? { at: c.at, ok: c.ok === true, message: c.message || "", claimed: Array.isArray(c.claimed) ? c.claimed : [] } : null;
      return {
        id: a.id, name: a.name, sid: api.maskSid(a.sid), wpsName: wpsNameOf(a), enabled: a.enabled !== false, source: a.source || "file",
        managed: a.source !== "env",
        coolingUntil: cd?.until ?? null,
        cooldown: cd ? { reason: cd.reason || "UPSTREAM_ERROR", until: cd.until, remainingMs: Math.max(0, cd.until - now) } : null,
        checkinToday: check,
      };
    });
    const visibleModels = available ? catalog : [];
    const checks = enabled.map((a) => state.checkins[a.id]).filter((c) => c && c.date === today);
    const done = checks.filter((c) => c.ok === true).length;
    const failed = checks.filter((c) => c.ok !== true).length;
    return {
      providerKey, displayName,
      ready,
      channel: "agent",
      accounts: rows,
      models: visibleModels.map((m) => ({
        key: m.key, name: m.name, multiplier: m.multiplier || "", tag: m.tag || "",
        enabled: !disabledModels.has(m.key),
        multimodal: m.multimodal === true, contextWindow: m.contextWindow || null, maxTokens: m.maxTokens || null,
        reasoningEfforts: Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : [],
      })),
      accountCount: all.length,
      enabledAccountCount: enabled.length,
      modelCount: visibleModels.filter((m) => !disabledModels.has(m.key)).length,
      catalogModelCount: visibleModels.length,
      envAccountPresent: !!env,
      catalog: {
        source: catalogInfo.source,
        updatedAt: catalogInfo.updatedAt || null,
        attemptedAt: catalogInfo.attemptedAt || null,
        error: catalogInfo.error ? { code: catalogInfo.error.code, message: catalogInfo.error.message } : null,
      },
      lastCheckIn,
      todayCheckIn: { date: today, enabled: enabled.length, done, failed, pending: Math.max(0, enabled.length - done - failed) },
      config: { enabled: true, autoCheckIn, checkInIntervalHours: checkInHours, catalogRefreshSeconds: refreshSeconds },
      updatedAt: now,
    };
  }

  // ── 设置页同源路由：必须在同步阶段注册 ─────────────────────────────────
  ctx.inject(["webServer"], (webCtx) => {
    const register = (path, handler) => {
      try { return webCtx.webServer.register({ kind: "exact", path, handler }); }
      catch (e) { webCtx.logger?.error?.(`dsh-connect-lingxi: 路由 ${path} 挂载失败`, e); return undefined; }
    };
    const awaitRuntime = async () => runtime ?? (await runtimeReady);
    const keyOk = (req) => safeEqual(CARD_KEY, String(req.headers[KEY_HEADER] ?? ""));
    const parseBody = async (req) => {
      const text = await readBody(req, 256 * 1024);
      return text.trim() === "" ? {} : JSON.parse(text);
    };
    const guardRead = (req, res) => req.method === "GET" && isTrustedRequest(req);
    const guardWrite = (req, res) => req.method === "POST" && isTrustedRequest(req) && keyOk(req);
    const fail = (res, status, result, extra = {}) => sendJson(res, status, { ok: false, ...result, ...extra });

    register(`${BASE}/key`, async (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      sendJson(res, 200, { key: CARD_KEY });
    });

    register(`${BASE}/status`, async (req, res) => {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      try {
        const live = await awaitRuntime();
        if (live === undefined && runtimeError) return sendJson(res, 500, { error: "startup-failed", message: runtimeError, ...snapshot() });
        if (live === undefined) return sendJson(res, 200, { pending: true, ...snapshot() });
        sendJson(res, 200, { ...snapshot() });
      } catch (e) { sendJson(res, 500, { error: String(e?.message ?? e) }); }
    });

    register(`${BASE}/accounts`, async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      if (!keyOk(req)) return sendJson(res, 401, { error: "invalid-key" });
      let payload;
      try { payload = await parseBody(req); } catch { return fail(res, 400, { code: "invalid-json", message: "请求格式无效" }); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail(res, 400, { code: "invalid-body", message: "请求格式无效" });
      const op = payload.op;
      try {
        let result;
        if (op === "remove" || op === "setEnabled" || op === "rename" || op === "move") {
          if (typeof payload.accountId !== "string" || !payload.accountId) return fail(res, 400, { code: "accountId-required", message: "缺少账号 id" });
          if (op === "remove") result = await removeAccount(payload.accountId);
          else if (op === "setEnabled") result = await setEnabled(payload.accountId, payload.enabled !== false);
          else if (op === "rename") result = await renameAccount(payload.accountId, payload.name);
          else result = await moveAccount(payload.accountId, payload.direction);
        } else if (op === "add") {
          result = await addAccount({ sid: payload.sid, name: payload.name });
        } else {
          return fail(res, 400, { code: "unknown-op", message: "未知操作" });
        }
        if (!result.ok) {
          const status = result.code === "account-not-found" ? 404 : 400;
          return fail(res, status, result, snapshot());
        }
        sendJson(res, 200, { ...result, ...snapshot() });
      } catch (e) { fail(res, 500, { code: "internal", message: String(e?.message ?? e) }); }
    });

    register(`${BASE}/refresh`, async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      if (!keyOk(req)) return sendJson(res, 401, { error: "invalid-key" });
      try {
        const [r] = await Promise.all([refreshCatalog(), refreshIdentities()]);
        sendJson(res, 200, { ...r, ...snapshot() });
      } catch (e) { fail(res, 500, { code: "internal", message: String(e?.message ?? e) }, snapshot()); }
    });

    register(`${BASE}/models`, async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      if (!keyOk(req)) return sendJson(res, 401, { error: "invalid-key" });
      let payload;
      try { payload = await parseBody(req); } catch { return fail(res, 400, { code: "invalid-json", message: "请求格式无效" }); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail(res, 400, { code: "invalid-body", message: "请求格式无效" });
      try {
        let result;
        if (payload.op === "setEnabled") {
          if (typeof payload.key !== "string" || !payload.key) return fail(res, 400, { code: "model-key-required", message: "缺少模型 key" });
          result = setModelEnabled(payload.key, payload.enabled !== false);
        } else if (payload.op === "setAll") {
          result = setAllModels(payload.enabled !== false);
        } else {
          return fail(res, 400, { code: "unknown-op", message: "未知操作" });
        }
        if (!result.ok) return fail(res, result.code === "model-not-found" ? 404 : 400, result, snapshot());
        sendJson(res, 200, { ...result, ...snapshot() });
      } catch (e) { fail(res, 500, { code: "internal", message: String(e?.message ?? e) }, snapshot()); }
    });

    register(`${BASE}/import-local`, async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      if (!keyOk(req)) return sendJson(res, 401, { error: "invalid-key" });
      try {
        const found = await discoverLocalSessions();
        if (!found.ok) {
          const status = found.code === "unsupported-platform" ? 400 : found.code === "no-valid-sessions" ? 422 : 404;
          return fail(res, status, { code: found.code, message: found.message, skipped: found.skipped || [] }, snapshot());
        }
        const results = [];
        let added = 0;
        let updated = 0;
        for (const item of found.accounts) {
          const sid = sanitizeSidInput(item.sid);
          if (!sid || !item.wpsName) continue;
          const id = store.accountIdOf(sid);
          if (env && env.id === id) { identityMap.set(id, item.wpsName); results.push({ id, name: env.name, wpsName: item.wpsName, added: false, updated: false, readonly: true }); continue; }
          const existing = accounts.find((a) => a.id === id);
          if (existing) {
            accounts = accounts.map((a) => (a.id === id ? { ...a, sid, wpsName: item.wpsName } : a));
            identityMap.set(id, item.wpsName);
            pool.markSuccess(id);
            updated += 1;
            results.push({ id, name: existing.name, wpsName: item.wpsName, added: false, updated: true });
          } else {
            const label = item.wpsName || `账号 ${id.slice(0, 4)}`;
            accounts = [...accounts, { id, name: label, sid, enabled: true, source: "local", wpsName: item.wpsName }];
            identityMap.set(id, item.wpsName);
            added += 1;
            results.push({ id, name: label, wpsName: item.wpsName, added: true, updated: false });
          }
        }
        store.saveAccounts(accounts);
        invalidate();
        if (added > 0) await refreshCatalog().catch(() => {});
        sendJson(res, 200, { ok: true, added, updated, results, skipped: found.skipped || [], ...snapshot() });
      } catch (e) { fail(res, 500, { code: "internal", message: String(e?.message ?? e) }, snapshot()); }
    });

    register(`${BASE}/claim`, async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      if (!keyOk(req)) return sendJson(res, 401, { error: "invalid-key" });
      try {
        const r = await checkInAll({ trigger: "manual" });
        const results = r.results || [];
        if (results.length === 0) return sendJson(res, 200, { ok: false, code: "no-enabled-accounts", message: "没有已启用的账号可签到", results, ...snapshot() });
        const allOk = results.every((x) => x.ok);
        const someOk = results.some((x) => x.ok);
        sendJson(res, 200, { ok: allOk, partial: !allOk && someOk, results, ...snapshot() });
      } catch (e) { fail(res, 500, { code: "internal", message: String(e?.message ?? e) }, snapshot()); }
    });

    register(`${BASE}/settings`, async (req, res) => {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
      if (!isTrustedRequest(req)) return sendJson(res, 403, { error: "request-not-trusted" });
      if (!keyOk(req)) return sendJson(res, 401, { error: "invalid-key" });
      let payload;
      try { payload = await parseBody(req); } catch { return fail(res, 400, { code: "invalid-json", message: "请求格式无效" }, snapshot()); }
      if (!payload || typeof payload.autoCheckIn !== "boolean") {
        return fail(res, 400, { code: "invalid-settings", message: "autoCheckIn 必须是布尔值" }, snapshot());
      }
      try {
        const result = setAutoCheckIn(payload.autoCheckIn);
        sendJson(res, 200, { ...result, ...snapshot() });
      } catch (e) { fail(res, 500, { code: "settings-save-failed", message: "自动签到设置未能保存到本机", detail: String(e?.message ?? e) }, snapshot()); }
    });

    ctx.logger?.info?.("dsh-connect-lingxi: 设置页路由已挂载");
  });

  // ── 运行时启动 ─────────────────────────────────────────────────────────
  runtimeReady = (async () => {
    try {
      const server = shimServer = createChatServer({
        getToken: () => shimToken,
        getCatalog: () => enabledCatalog(),
        openChat: openUpstream,
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => { shimBase = `http://127.0.0.1:${server.address().port}`; resolve(); });
      });

      const buildModels = () => enabledCatalog().map((m) => toPiModel(m, `${shimBase}/v1`));
      const piProvider = {
        ...createProvider({
          id: providerKey,
          name: displayName,
          auth: { apiKey: { name: "灵犀登录凭据（由插件托管，无需填写）", async resolve({ credential: stored }) { const key = stored?.key; return typeof key === "string" && key.length > 0 ? { auth: { apiKey: key }, source: displayName } : undefined; } } },
          models: buildModels(),
          api: openAICompletionsApi(),
        }),
        getModels: () => buildModels(),
      };
      const profile = {
        provider: providerKey, displayName, streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
        retryPolicy: resolveRetryPolicy({ mode: "normal", maxRetries: 0, retryableCodes: ["RATE_LIMIT"] }, "dsh-connect-lingxi retryPolicy"),
        ...REQUEST_IMAGE_BUDGETS,
        configuredMaxTokens: new Map(), modelErrors: new Map(), piProvider,
      };
      profiles = new Map([[providerKey, profile]]);

      class LingxiAdapter extends PiAiAdapter {
        async listModels(p) { if (!hasAccounts()) return []; return super.listModels(p); }
      }
      const adapter = new LingxiAdapter({
        profiles: () => profiles, auth: INERT_AUTH,
        resolveApiKey: async () => shimToken,
        resolveAttachments: () => ctx.get("attachments"),
      });
      const release = ctx.llm.registerAdapter([providerKey], adapter);
      ctx.effect(() => () => {
        try { release(); } finally {
          try { server.close(); } catch {}
          try { agentClient.clearSessions(); } catch {}
          try { store.flushSessions(); } catch {}
        }
      });

      await Promise.all([refreshCatalog(), refreshIdentities()]);
      ready = true;
      runtime = { snapshot, addAccount, removeAccount, setEnabled, renameAccount, moveAccount, refresh: refreshCatalog, claimAll: checkInAll, setModelEnabled, setAllModels };
      ctx.logger?.info?.(`dsh-connect-lingxi: provider 已注册 (${providerKey})，启用模型 ${enabledCatalog().length}/${catalog.length} 个，账号 ${allAccounts().length} 个，通道 agent`);

      // 启动后先检查一次；定时器只补今天还没成功签到的账号，已成功的不会重复领取。
      scheduleAutoCheckIn();
      ctx.effect(() => clearAutoCheckInSchedule);
      const rt = setInterval(() => { void Promise.all([refreshCatalog(), refreshIdentities()]).catch(() => {}); }, refreshSeconds * 1000);
      rt.unref?.();
      ctx.effect(() => () => clearInterval(rt));

      return runtime;
    } catch (e) {
      runtimeError = String(e?.message ?? e);
      try { shimServer?.close(); } catch {}
      ctx.logger?.error?.("dsh-connect-lingxi: provider 注册失败", e);
      return undefined;
    }
  })();

  await runtimeReady;
}
