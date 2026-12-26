/**
 * 显式读取本机新版 WPS 灵犀客户端保存的登录态（Windows，Chromium cookie 库）。
 *
 * 仅在用户点击“读取本机灵犀登录”时调用，不常驻、不自动上传：
 *   - 从 %APPDATA% 下 WPS 灵犀 / kdesk 等目录找 Local State + Cookies 快照；
 *   - Local State 的 AES key 由 Windows DPAPI(CurrentUser) 保护，借 PowerShell 解包；
 *   - Cookie 值用 Chromium OSCrypt v10/v11（AES-256-GCM）在本进程解密；
 *   - 立即用免费只读 profile 接口确认 sid 有效并取 WPS 账号名；
 *   - 原始 sid / key 不写日志、不返回给浏览器；由 Host 保存到账号库。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDecipheriv, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { getProfile } from "./api.js";
import { sanitizeSidInput } from "./agent.js";

const DPAPI_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$j=Get-Content -Raw -Encoding UTF8 -LiteralPath $env:LX_LOCAL_STATE | ConvertFrom-Json;",
  "$b=[Convert]::FromBase64String($j.os_crypt.encrypted_key);",
  "if($b.Length -le 5){throw 'encrypted_key too short'};",
  "$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b[5..($b.Length-1)],$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Convert]::ToBase64String($k)",
].join(" ");

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

/** %APPDATA% 下与灵犀客户端相关的数据目录。 */
export function candidateRoots({ appData = process.env.APPDATA, platform = process.platform } = {}) {
  if (platform !== "win32" || !appData) return [];
  let names = [];
  try { names = fs.readdirSync(appData, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  return names.filter((n) => /lingxi|kdesk|wps|灵犀/i.test(n)).sort().map((n) => path.join(appData, n));
}

/** 解包 Local State 中的 DPAPI 包装 AES key（32 字节），失败抛 DPAPI_UNAVAILABLE。 */
export function readOsCryptKey(localStatePath, { runPowerShell = execFileSync } = {}) {
  let encryptedKey;
  try {
    const state = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
    encryptedKey = state?.os_crypt?.encrypted_key;
  } catch { throw coded("NO_LOCAL_STATE", "客户端没有可读的 Local State"); }
  if (typeof encryptedKey !== "string" || !encryptedKey) throw coded("NO_CRYPT_KEY", "客户端 Local State 没有加密密钥");
  let text;
  try {
    text = runPowerShell("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", DPAPI_SCRIPT], {
      env: { ...process.env, LX_LOCAL_STATE: localStatePath }, encoding: "utf8", timeout: 15000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch { throw coded("DPAPI_UNAVAILABLE", "系统无法解开本机客户端的登录密钥"); }
  const key = Buffer.from(String(text || "").trim(), "base64");
  if (key.length !== 32) throw coded("DPAPI_BAD_KEY", "解出的登录密钥长度不正确");
  return key;
}

/** Chromium OSCrypt v10/v11：v10|nonce(12)|ciphertext|tag(16)，明文可能自带 32 字节 host hash。 */
export function decryptCookieValue(encrypted, key, hostKey) {
  const ev = Buffer.from(encrypted || []);
  const version = ev.subarray(0, 3).toString("latin1");
  if (version !== "v10" && version !== "v11") throw coded("COOKIE_UNSUPPORTED", `暂不支持 ${version || "未知"} 格式的 cookie`);
  const payload = ev.subarray(3);
  if (!Buffer.isBuffer(key) || key.length !== 32) throw coded("BAD_KEY", "登录密钥无效");
  if (payload.length < 12 + 16 + 1) throw coded("COOKIE_BAD", "cookie 数据长度异常");
  const nonce = payload.subarray(0, 12);
  const tag = payload.subarray(payload.length - 16);
  const ciphertext = payload.subarray(12, payload.length - 16);
  let plain;
  try {
    const d = createDecipheriv("aes-256-gcm", key, nonce);
    d.setAuthTag(tag);
    plain = Buffer.concat([d.update(ciphertext), d.final()]);
  } catch { throw coded("COOKIE_DECRYPT_FAILED", "cookie 解密失败"); }
  let value = plain;
  if (plain.length > 32) {
    const hostHash = createHash("sha256").update(String(hostKey || "")).digest();
    if (plain.subarray(0, 32).equals(hostHash)) value = plain.subarray(32);
  }
  const token = value.toString("utf8").trim();
  if (!token || /[^\x21-\x7e]/.test(token)) throw coded("COOKIE_BAD", "cookie 内容不是有效凭据");
  return token;
}

function snapshotDatabase(dbPath, tempRoot) {
  const dir = fs.mkdtempSync(path.join(tempRoot, "cookie-"));
  const copy = path.join(dir, "Cookies");
  try {
    fs.copyFileSync(dbPath, copy);
    for (const ext of ["-wal", "-shm"]) {
      if (fs.existsSync(dbPath + ext)) { try { fs.copyFileSync(dbPath + ext, copy + ext); } catch {} }
    }
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    const reason = e?.code === "EBUSY" ? "busy" : String(e?.code || "copy-failed");
    throw coded("DB_COPY_FAILED", reason);
  }
  return { dir, copy };
}

/** 从一份 Cookies 数据库（先复制快照，避免锁住客户端）读取 wps_sid 加密值。 */
export async function readCookieRows(dbPath, { tempRoot = os.tmpdir() } = {}) {
  const { dir, copy } = snapshotDatabase(dbPath, tempRoot);
  try {
    let sqlite;
    try { sqlite = await import("node:sqlite"); } catch { throw coded("SQLITE_UNAVAILABLE", "当前 Node 不支持读取 cookie 数据库"); }
    let db;
    try { db = new sqlite.DatabaseSync(copy, { readOnly: true }); } catch { throw coded("DB_OPEN_FAILED", "无法打开 cookie 快照"); }
    try {
      return db.prepare("SELECT host_key, name, encrypted_value FROM cookies WHERE name = 'wps_sid' AND (host_key LIKE '%wps.cn' OR host_key LIKE '%kdocs.cn')").all();
    } catch { throw coded("DB_QUERY_FAILED", "cookie 数据库结构不符合预期"); }
    finally { try { db.close(); } catch {} }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function findCookieDbs(root) {
  const out = [];
  const skip = new Set(["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "Dictionaries", "logs", "log"]);
  function walk(dir, depth) {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === "Cookies" && path.basename(dir) === "Network") out.push(p);
      else if (e.isDirectory() && !skip.has(e.name)) walk(p, depth + 1);
    }
  }
  walk(root, 0);
  return out;
}

/**
 * 找出本机新版灵犀客户端里所有仍然有效的登录态（按 profile 名称返回，不暴露 sid 给 UI）。
 *
 * 只有上游明确回答「未登录」时才把登录态判成失效；网络错误、超时或上游结构变化只说明
 * 「没能确认身份」，此时返回 `no-confirmed-sessions`，避免把用户误导去重新登录。
 *
 * `readKey` 是 `readOsCryptKey` 的注入点，仅供离线测试替换 DPAPI 解包。
 * @returns {Promise<{ok:boolean, code?:string, message?:string, accounts?:Array<{sid:string,wpsName:string,origin:string}>, skipped?:Array<{origin:string,reason:string}>}>}
 */
export async function discoverLocalSessions({
  appData = process.env.APPDATA, platform = process.platform,
  getIdentity = getProfile, readKey = readOsCryptKey, timeoutMs = 7000,
} = {}) {
  if (platform !== "win32") return { ok: false, code: "unsupported-platform", message: "自动读取本机灵犀登录目前仅支持 Windows" };
  const roots = candidateRoots({ appData, platform });
  const skipped = [];
  const found = new Map(); // sid -> candidate (跨分区去重)
  let readableDbs = 0;
  for (const root of roots) {
    const rootName = path.basename(root);
    const localState = path.join(root, "Local State");
    if (!fs.existsSync(localState)) continue;
    let key;
    try { key = readKey(localState); } catch (e) { skipped.push({ origin: rootName, reason: String(e?.message || e) }); continue; }
    for (const dbPath of findCookieDbs(root)) {
      const rel = path.join(rootName, path.relative(root, dbPath));
      let rows;
      try { rows = await readCookieRows(dbPath); readableDbs += 1; } catch (e) { skipped.push({ origin: rel, reason: String(e?.message || e) }); continue; }
      for (const row of rows) {
        try {
          const sid = sanitizeSidInput(decryptCookieValue(row.encrypted_value, key, row.host_key));
          if (!sid) continue;
          const prev = found.get(sid);
          if (!prev) found.set(sid, { sid, origin: rel, order: found.size });
        } catch (e) { skipped.push({ origin: rel, reason: String(e?.message || e) }); }
      }
    }
  }
  if (readableDbs === 0) {
    return { ok: false, code: "no-readable-sessions", message: "没能读取到本机 WPS 灵犀的登录数据；可能客户端正在占用数据库或版本格式已变化。", skipped };
  }
  const accounts = [];
  const failures = [];
  for (const item of found.values()) {
    try {
      const profile = await getIdentity(item.sid, { timeoutMs });
      if (profile?.name) {
        accounts.push({ sid: item.sid, wpsName: profile.name, origin: item.origin });
      } else {
        failures.push({ code: "UPSTREAM_ERROR" });
        skipped.push({ origin: item.origin, reason: "上游没有返回可用的账号名" });
      }
    } catch (e) {
      const code = String(e?.reasonCode || e?.code || "UNKNOWN");
      failures.push({ code });
      skipped.push({
        origin: item.origin,
        reason: code === "AUTH" ? "该登录态已失效（上游返回未登录）" : `无法确认账号身份：${String(e?.message || e)}`,
      });
    }
  }
  if (accounts.length === 0) {
    const allRejected = failures.length > 0 && failures.every((f) => f.code === "AUTH");
    if (allRejected) return { ok: false, code: "no-valid-sessions", message: "本机灵犀的登录态都已失效，请先在灵犀客户端重新登录。", skipped };
    return {
      ok: false,
      code: "no-confirmed-sessions",
      message: "读到了本机灵犀的登录数据，但没能确认账号身份（网络或上游错误），请稍后重试。",
      skipped,
    };
  }
  return { ok: true, accounts, skipped };
}
