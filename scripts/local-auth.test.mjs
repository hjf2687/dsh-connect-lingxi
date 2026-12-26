import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { candidateRoots, decryptCookieValue, discoverLocalSessions, readCookieRows } from "../lib/local-auth.js";

function encryptV10(sid, key, hostKey, { withHostHash = true } = {}) {
  const value = Buffer.from(sid, "utf8");
  const plain = withHostHash ? Buffer.concat([createHash("sha256").update(hostKey).digest(), value]) : value;
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from("v10", "latin1"), nonce, ciphertext, tag]);
}

test("decryptCookieValue opens Chromium v10 OSCrypt values with or without the 32-byte host hash", () => {
  const key = randomBytes(32);
  const sid = "V02S-SYNTHETIC-SID-1234567890";
  const host = ".wps.cn";
  assert.equal(decryptCookieValue(encryptV10(sid, key, host), key, host), sid);
  assert.equal(decryptCookieValue(encryptV10(sid, key, host, { withHostHash: false }), key, host), sid);
  assert.throws(() => decryptCookieValue(encryptV10(sid, key, host), randomBytes(32), host), /cookie 解密失败/);
  const v20 = Buffer.concat([Buffer.from("v20"), randomBytes(48)]);
  assert.throws(() => decryptCookieValue(v20, key, host), /暂不支持 v20/);
});

test("candidateRoots only scans Lingxi-related directories under Windows AppData", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-roots-test-"));
  try {
    for (const name of ["WPS 灵犀", "kdesk", "kdesk_yyb", "SomeOtherApp"]) fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, "kdesk-file"), "x");
    const roots = candidateRoots({ appData: root, platform: "win32" }).map((p) => path.basename(p)).sort();
    assert.deepEqual(roots, ["WPS 灵犀", "kdesk", "kdesk_yyb"].sort());
    assert.deepEqual(candidateRoots({ appData: root, platform: "linux" }), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("readCookieRows snapshots a SQLite cookie DB and returns only wps_sid rows for WPS hosts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-cookie-db-test-"));
  try {
    const dbPath = path.join(root, "Cookies");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB)");
    const insert = db.prepare("INSERT INTO cookies (host_key, name, encrypted_value) VALUES (?, ?, ?)");
    insert.run(".wps.cn", "wps_sid", Buffer.from("enc-one"));
    insert.run(".kdocs.cn", "wps_sid", Buffer.from("enc-two"));
    insert.run(".wps.cn", "other_cookie", Buffer.from("not-a-sid"));
    insert.run("example.com", "wps_sid", Buffer.from("wrong-host"));
    db.close();
    const rows = await readCookieRows(dbPath);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.host_key).sort(), [".kdocs.cn", ".wps.cn"]);
    assert.ok(rows.every((r) => Buffer.from(r.encrypted_value).toString() === "enc-one" || Buffer.from(r.encrypted_value).toString() === "enc-two"));
    assert.ok(fs.existsSync(dbPath), "original database is untouched");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/** 造一个最小的「新版灵犀」用户数据目录：Local State + Network/Cookies。 */
function makeAppData({ sid, key, root = "WPS 灵犀" }) {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-discover-test-"));
  const dir = path.join(appData, root);
  fs.mkdirSync(path.join(dir, "Network"), { recursive: true });
  // readKey 在测试里被替换，这里只需要文件存在。
  fs.writeFileSync(path.join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: "ZHVtbXk=" } }));
  const db = new DatabaseSync(path.join(dir, "Network", "Cookies"));
  db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB)");
  db.prepare("INSERT INTO cookies (host_key, name, encrypted_value) VALUES (?, ?, ?)")
    .run(".wps.cn", "wps_sid", encryptV10(sid, key, ".wps.cn"));
  db.close();
  return appData;
}

test("discoverLocalSessions reports a confirmed account even when the nickname is blank", async () => {
  const key = randomBytes(32);
  const appData = makeAppData({ sid: "V02S-SYNTHETIC-SID", key });
  try {
    const seen = [];
    const result = await discoverLocalSessions({
      appData, platform: "win32", readKey: () => key,
      // 上游昵称空白时 getProfile 用账号 id 兜底，所以这里返回的 name 就是 id。
      getIdentity: async (sid) => { seen.push(sid); return { name: "1446852722", nickname: "", id: "1446852722" }; },
    });
    assert.deepEqual(seen, ["V02S-SYNTHETIC-SID"]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.accounts, [{ sid: "V02S-SYNTHETIC-SID", wpsName: "1446852722", origin: path.join("WPS 灵犀", "Network", "Cookies") }]);
  } finally { fs.rmSync(appData, { recursive: true, force: true }); }
});

test("discoverLocalSessions only calls a session expired when the upstream rejects it", async () => {
  const key = randomBytes(32);
  const appData = makeAppData({ sid: "V02S-EXPIRED", key });
  try {
    const rejected = await discoverLocalSessions({
      appData, platform: "win32", readKey: () => key,
      getIdentity: async () => { const e = new Error("用户无权限"); e.reasonCode = "AUTH"; e.status = 401; throw e; },
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "no-valid-sessions");
    assert.match(rejected.skipped[0].reason, /已失效/);
  } finally { fs.rmSync(appData, { recursive: true, force: true }); }
});

test("discoverLocalSessions does not blame the credential for a network failure", async () => {
  const key = randomBytes(32);
  const appData = makeAppData({ sid: "V02S-OFFLINE", key });
  try {
    const offline = await discoverLocalSessions({
      appData, platform: "win32", readKey: () => key,
      getIdentity: async () => { const e = new Error("无法连接灵犀：fetch failed"); e.reasonCode = "NETWORK"; throw e; },
    });
    assert.equal(offline.ok, false);
    assert.equal(offline.code, "no-confirmed-sessions");
    assert.doesNotMatch(offline.message, /失效|重新登录/);
    assert.match(offline.skipped[0].reason, /无法确认账号身份：无法连接灵犀/);
  } finally { fs.rmSync(appData, { recursive: true, force: true }); }
});
