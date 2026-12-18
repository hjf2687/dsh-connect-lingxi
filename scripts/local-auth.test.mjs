import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { candidateRoots, decryptCookieValue, readCookieRows } from "../lib/local-auth.js";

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
