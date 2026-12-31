/**
 * 插件自己的持久化：账号库、会话映射、签到状态。
 *
 * 放在 `<DSH_HOME>/.lingxi-connect/`：
 * - accounts.json  账号池（含 wps_sid，文件权限尽量收紧为 0600）
 * - sessions.json  DSH 对话 → 原生 Agent 上游 session（跨重启复用）
 * - state.json     最近签到结果与每个账号当天是否已成功签到
 * - checkin-prefs.json 自动签到开关与检查间隔（不含凭据）
 *
 * 凭据不进 cordis.patch.yml（那个文件最常被整段贴出去排查问题）。
 *
 * @module dsh-connect-lingxi/store
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export function dshHome() {
  const env = process.env.DSH_HOME;
  if (env && env.trim()) return env.trim();
  return path.join(os.homedir(), ".dsh");
}

export function pluginDir() {
  return path.join(dshHome(), ".lingxi-connect");
}

function ensureDir() {
  const dir = pluginDir();
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  return dir;
}

export function accountIdOf(sid) {
  return crypto.createHash("sha256").update(String(sid)).digest("hex").slice(0, 12);
}

function accountsPath() {
  return path.join(pluginDir(), "accounts.json");
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(file, value, mode) {
  ensureDir();
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: mode ?? 0o600 });
  fs.renameSync(tmp, file);
}

/** 从灵犀客户端的登录态导入一条账号。没有就返回 undefined。 */
function importFromClient() {
  const file = path.join(os.homedir(), ".lingxi", "auth.json");
  const json = readJson(file, null);
  const sid = json?.wps_sid?.value;
  if (typeof sid === "string" && sid.trim()) {
    return { sid: sid.trim(), name: "本机登录" };
  }
  return undefined;
}

function normalizeAccounts(list) {
  const seenId = new Set();
  const seenSid = new Set();
  const out = [];
  for (const item of list) {
    const sid = typeof item?.sid === "string" ? item.sid.trim() : "";
    if (!sid) continue;
    const id = typeof item?.id === "string" && item.id ? item.id : accountIdOf(sid);
    if (seenId.has(id) || seenSid.has(sid)) continue;
    seenId.add(id);
    seenSid.add(sid);
    const name = typeof item?.name === "string" && item.name.trim() ? item.name.trim().slice(0, 48) : `账号 ${id.slice(0, 4)}`;
    const wpsName = typeof item?.wpsName === "string" ? item.wpsName.trim().slice(0, 80) : "";
    out.push({
      id,
      name,
      sid,
      enabled: item?.enabled !== false,
      source: typeof item?.source === "string" && item.source ? item.source : "file",
      wpsName,
    });
  }
  return out;
}

/**
 * 读账号库。
 *
 * 只有 accounts.json **不存在** 时才尝试从 `~/.lingxi/auth.json` 导入一条；
 * 文件存在时的 `[]` 是用户主动删空的结果，必须尊重，不能重启后又把账号变回来。
 * 文件损坏时返回空列表且不覆盖原文件，留给用户修复或手动重新添加。
 *
 * @returns {Array<{id:string,name:string,sid:string,enabled:boolean,source:string}>}
 */
export function loadAccounts() {
  const file = accountsPath();
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") return [];
    const imported = importFromClient();
    if (!imported) return [];
    const list = normalizeAccounts([{ id: accountIdOf(imported.sid), name: imported.name, sid: imported.sid, enabled: true, source: "client" }]);
    try { writeJson(file, list); } catch {}
    return list;
  }
  let parsed;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return normalizeAccounts(parsed);
}

export function saveAccounts(list) {
  const clean = normalizeAccounts((Array.isArray(list) ? list : []).filter((a) => a && typeof a.sid === "string"));
  writeJson(accountsPath(), clean.map((a) => ({
    id: a.id,
    name: a.name,
    sid: a.sid,
    enabled: a.enabled !== false,
    source: a.source || "file",
    wpsName: a.wpsName || "",
  })));
}

// ── 模型启用偏好：只记录“被停用”的 key，新目录条目默认启用 ──────────────────

function modelPrefsPath() {
  return path.join(pluginDir(), "model-prefs.json");
}

/** @returns {{version:number,disabledModels:string[]}} */
export function loadModelPrefs() {
  const raw = readJson(modelPrefsPath(), null);
  const list = Array.isArray(raw?.disabledModels) ? raw.disabledModels : [];
  const disabledModels = [...new Set(list.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()))];
  return { version: 1, disabledModels };
}

export function saveModelPrefs(prefs) {
  const disabledModels = [...new Set((Array.isArray(prefs?.disabledModels) ? prefs.disabledModels : []).filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()))];
  writeJson(modelPrefsPath(), { version: 1, disabledModels });
}

function checkInPrefsPath() {
  return path.join(pluginDir(), "checkin-prefs.json");
}

export function loadCheckInPrefs() {
  const raw = readJson(checkInPrefsPath(), null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  if (typeof raw.autoCheckIn === "boolean") out.autoCheckIn = raw.autoCheckIn;
  const hours = Number(raw.checkInIntervalHours);
  if (Number.isInteger(hours) && hours >= 1 && hours <= 24) out.checkInIntervalHours = hours;
  return out;
}

export function saveCheckInPrefs(prefs) {
  const hours = Number(prefs?.checkInIntervalHours);
  if (typeof prefs?.autoCheckIn !== "boolean" || !Number.isInteger(hours) || hours < 1 || hours > 24) {
    throw new Error("invalid check-in preferences");
  }
  writeJson(checkInPrefsPath(), { version: 1, autoCheckIn: prefs.autoCheckIn, checkInIntervalHours: hours });
}

/** 环境变量里的临时账号（不进库、不落盘）。 */
export function envAccount() {
  const sid = process.env.LINGXI_WPS_SID;
  if (typeof sid === "string" && sid.trim()) {
    return { id: accountIdOf(sid.trim()), name: "环境变量", sid: sid.trim(), enabled: true, source: "env" };
  }
  return undefined;
}

// ── 会话映射：DSH 对话 (+ 模型) → 上游 session_id ──────────────────────────

function sessionsPath() {
  return path.join(pluginDir(), "sessions.json");
}

export function loadSessions() {
  const json = readJson(sessionsPath(), null);
  if (!json || typeof json !== "object" || Array.isArray(json)) return {};
  const out = {};
  for (const [key, value] of Object.entries(json)) {
    // 旧版是 { "accountId::affinity": "sessionId" }；新版值带模型与时间。
    if (typeof value === "string" && value) out[key] = { id: value, createdAt: 0 };
    else if (value && typeof value === "object" && typeof value.id === "string" && value.id) {
      out[key] = { ...value, id: value.id, createdAt: Number(value.createdAt) || 0 };
    }
  }
  return out;
}

/** 原生 Agent 通道的会话缓存适配器；旧 WebSocket 记录因缺少 base 不会被复用。 */
export function createSessionStore() {
  const map = loadSessions();
  return {
    get(key) {
      const value = map[key];
      return value && typeof value === "object" ? value : undefined;
    },
    set(key, value) {
      if (!value || typeof value.id !== "string" || !value.id) return;
      map[key] = { ...value };
      saveSessions(map);
    },
    delete(key, id) {
      const current = map[key];
      if (!current || (id && current.id !== id)) return;
      delete map[key];
      saveSessions(map);
    },
  };
}

let pendingSessions = null;
let saveSessionsTimer = null;

/** 合并写：连续多轮只落一次盘；flushSessions 可在插件卸载时立即落盘。 */
export function saveSessions(map) {
  pendingSessions = map;
  if (saveSessionsTimer) return;
  saveSessionsTimer = setTimeout(() => {
    saveSessionsTimer = null;
    flushSessions();
  }, 200);
  saveSessionsTimer.unref?.();
}

export function flushSessions() {
  if (saveSessionsTimer) { clearTimeout(saveSessionsTimer); saveSessionsTimer = null; }
  if (!pendingSessions) return;
  const map = pendingSessions;
  pendingSessions = null;
  try { writeJson(sessionsPath(), map); } catch {}
}

// ── 签到状态 ──────────────────────────────────────────────────────────────

function statePath() {
  return path.join(pluginDir(), "state.json");
}

/**
 * @returns {{version:number,lastCheckIn:null|{at:number,trigger:string,date:string,results:any[]},checkins:Record<string,{date:string,at:number,ok:boolean,message:string,claimed:string[]}>}}
 */
export function loadState() {
  const raw = readJson(statePath(), null);
  const last = raw && typeof raw.lastCheckIn === "object" && raw.lastCheckIn ? raw.lastCheckIn : null;
  const checkins = raw && raw.checkins && typeof raw.checkins === "object" && !Array.isArray(raw.checkins) ? raw.checkins : {};
  return { version: 1, lastCheckIn: last, checkins };
}

export function saveState(state) {
  try {
    writeJson(statePath(), {
      version: 1,
      lastCheckIn: state?.lastCheckIn ?? null,
      checkins: state?.checkins ?? {},
    });
  } catch {}
}
