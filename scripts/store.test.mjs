import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as store from "../lib/store.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-store-test-"));
const home = path.join(root, "home");
const dsh = path.join(root, "dsh");
fs.mkdirSync(path.join(home, ".lingxi"), { recursive: true });
fs.writeFileSync(path.join(home, ".lingxi", "auth.json"), JSON.stringify({ wps_sid: { value: "CLIENT-SID-1234567890" } }));
const savedEnv = {};
for (const key of ["DSH_HOME", "USERPROFILE", "HOME", "LINGXI_WPS_SID"]) savedEnv[key] = process.env[key];
process.env.DSH_HOME = dsh;
process.env.USERPROFILE = home;
process.env.HOME = home;
delete process.env.LINGXI_WPS_SID;
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
});

test("missing accounts.json imports local client credential once", () => {
  const list = store.loadAccounts();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "本机登录");
  assert.equal(list[0].source, "client");
  assert.equal(list[0].sid, "CLIENT-SID-1234567890");
  assert.equal(list[0].id, store.accountIdOf("CLIENT-SID-1234567890"));
  assert.ok(fs.existsSync(path.join(store.pluginDir(), "accounts.json")));
});

test("deleting all accounts persists an intentional empty pool (no resurrection)", () => {
  store.saveAccounts([]);
  assert.deepEqual(store.loadAccounts(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(store.pluginDir(), "accounts.json"), "utf8")), []);
});

test("saveAccounts/loadAccounts roundtrip preserves order, enabled, name and dedupes", () => {
  store.saveAccounts([
    { id: "b1", name: "  主号  ", sid: " sid-b ", enabled: true, source: "file" },
    { name: "次号", sid: "sid-a", enabled: false, source: "client" },
    { id: "b1", name: "duplicate id", sid: "sid-c" },
    { name: "duplicate sid", sid: "sid-a" },
    { name: "", sid: "x".repeat(90) },
  ]);
  const list = store.loadAccounts();
  assert.deepEqual(list.map((a) => a.id), ["b1", store.accountIdOf("sid-a"), store.accountIdOf("x".repeat(90))]);
  assert.equal(list[0].name, "主号");
  assert.equal(list[0].sid, "sid-b");
  assert.equal(list[1].enabled, false);
  assert.equal(list[1].name, "次号");
  assert.equal(list[1].source, "client");
  assert.ok(list[2].name.length <= 48);
});

test("corrupt accounts.json is not overwritten or silently replaced", () => {
  const file = path.join(store.pluginDir(), "accounts.json");
  fs.writeFileSync(file, "{ broken json", "utf8");
  assert.deepEqual(store.loadAccounts(), []);
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken json");
});

test("envAccount is derived from LINGXI_WPS_SID and never stored", () => {
  process.env.LINGXI_WPS_SID = " env-sid-abc ";
  const e = store.envAccount();
  assert.equal(e.source, "env");
  assert.equal(e.sid, "env-sid-abc");
  assert.equal(e.id, store.accountIdOf("env-sid-abc"));
  delete process.env.LINGXI_WPS_SID;
});

test("sessions load legacy strings and flush modern records immediately", () => {
  const file = path.join(store.pluginDir(), "sessions.json");
  fs.writeFileSync(file, JSON.stringify({ legacy: "old-session", bad: { id: "" } }), "utf8");
  const loaded = store.loadSessions();
  assert.deepEqual(loaded.legacy, { id: "old-session", createdAt: 0 });
  assert.equal(loaded.bad, undefined);
  store.saveSessions({ "acc|model|h:1": { id: "s-new", createdAt: 123 } });
  store.flushSessions();
  assert.deepEqual(store.loadSessions()["acc|model|h:1"], { id: "s-new", createdAt: 123 });
});

test("native session store roundtrips base/readiness and deletes only the matching record", () => {
  const sessions = store.createSessionStore();
  sessions.set("acc|m|h:1", { id: "s1", base: "https://lingxi.wps.cn", createdAt: 1, lastUsedAt: 2, ready: true, title: "DSH · hi" });
  assert.equal(sessions.get("acc|m|h:1").ready, true);
  sessions.delete("acc|m|h:1", "different");
  assert.equal(sessions.get("acc|m|h:1").id, "s1");
  sessions.delete("acc|m|h:1", "s1");
  assert.equal(sessions.get("acc|m|h:1"), undefined);
  store.flushSessions();
  assert.equal(store.loadSessions()["acc|m|h:1"], undefined);

  sessions.set("acc|m|h:2", { id: "s2", base: "https://lingxi.kdocs.cn", createdAt: 3, lastUsedAt: 4, ready: true, title: "DSH · persisted" });
  store.flushSessions();
  const reloaded = store.createSessionStore();
  assert.deepEqual(reloaded.get("acc|m|h:2"), { id: "s2", base: "https://lingxi.kdocs.cn", createdAt: 3, lastUsedAt: 4, ready: true, title: "DSH · persisted" });
});

test("state roundtrip keeps lastCheckIn and per-account checkins", () => {
  const state = {
    lastCheckIn: { at: 111, trigger: "manual", date: "2026-12-18", results: [{ id: "a", ok: true, message: "领取 1 项" }] },
    checkins: { a: { date: "2026-12-18", at: 111, ok: true, message: "领取 1 项", claimed: ["daily_check_in"] } },
  };
  store.saveState(state);
  assert.deepEqual(store.loadState(), { version: 1, ...state });
  fs.writeFileSync(path.join(store.pluginDir(), "state.json"), "not-json", "utf8");
  assert.deepEqual(store.loadState(), { version: 1, lastCheckIn: null, checkins: {} });
});

test("check-in preferences roundtrip and corrupt data falls back without rewriting", () => {
  assert.deepEqual(store.loadCheckInPrefs(), {});
  store.saveCheckInPrefs({ autoCheckIn: false, checkInIntervalHours: 3 });
  assert.deepEqual(store.loadCheckInPrefs(), { autoCheckIn: false, checkInIntervalHours: 3 });
  assert.throws(() => store.saveCheckInPrefs({ autoCheckIn: true, checkInIntervalHours: 0 }));
  const file = path.join(store.pluginDir(), "checkin-prefs.json");
  fs.writeFileSync(file, "{broken", "utf8");
  assert.deepEqual(store.loadCheckInPrefs(), {});
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  fs.rmSync(file, { force: true });
});

test("model preferences default to all enabled, dedupe disabled keys, and account wpsName survives roundtrip", () => {
  assert.deepEqual(store.loadModelPrefs(), { version: 1, disabledModels: [] });
  store.saveModelPrefs({ disabledModels: ["m2", "m1", "m2", "", 7, "  m3  "] });
  assert.deepEqual(store.loadModelPrefs(), { version: 1, disabledModels: ["m2", "m1", "m3"] });
  const file = path.join(store.pluginDir(), "model-prefs.json");
  fs.writeFileSync(file, "{broken", "utf8");
  assert.deepEqual(store.loadModelPrefs(), { version: 1, disabledModels: [] });
  fs.rmSync(file, { force: true });

  store.saveAccounts([{ id: "acc-x", name: "我的号", sid: "SID-X-1234567890", enabled: true, source: "local", wpsName: "WPS_X" }]);
  const loaded = store.loadAccounts();
  assert.equal(loaded[0].wpsName, "WPS_X");
  assert.equal(loaded[0].source, "local");
});
