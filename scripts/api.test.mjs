import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as api from "../lib/api.js";

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

test("listCatalog maps live metadata, normalizes multipliers, and throws on empty catalog", async () => {
  let seenUrl, seenCookie;
  globalThis.fetch = async (url, init) => {
    seenUrl = url; seenCookie = init.headers.Cookie;
    return jsonResponse({ result: "ok", data: { models: [
      { key: "m1", name: "Model One", multiplier: "～0.12x", tag: "NEW", support_multimodal: true, max_context_tokens: 1048576, max_new_tokens: 131072, reasoning_efforts: ["low", "high", "max"] },
      { key: "m2", name: "Model Two", multiplier: " 0.40x " },
    ] } });
  };
  const list = await api.listCatalog("SID");
  assert.equal(seenUrl, "https://lingxi.wps.cn/api/aioffice/v1/sessions/plans");
  assert.equal(seenCookie, "wps_sid=SID");
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    key: "m1", name: "Model One", desc: "", intro: "", multiplier: "~0.12x", tag: "NEW",
    multimodal: true, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: ["low", "high", "max"],
  });
  assert.equal(list[1].multiplier, "0.40x");
  assert.equal(list[1].multimodal, false);
  assert.equal(list[1].contextWindow, 262144);
  assert.equal(list[1].maxTokens, 32000);
  globalThis.fetch = async () => jsonResponse({ result: "ok", data: { models: [] } });
  await assert.rejects(() => api.listCatalog("SID"), (e) => e.reasonCode === "EMPTY_CATALOG");
});

test("upstreamError prefers quota/rate wording over blanket 403 and maps invalid credentials", async () => {
  globalThis.fetch = async () => jsonResponse({ message: "用户无权限" }, 401);
  await assert.rejects(() => api.listCatalog("BAD"), (e) => e.reasonCode === "AUTH" && e.status === 401);
  globalThis.fetch = async () => jsonResponse({ message: "积分额度不足", v7code: 14018 }, 403);
  await assert.rejects(() => api.listCatalog("SID"), (e) => e.reasonCode === "QUOTA");
  globalThis.fetch = async () => jsonResponse({ message: "操作过于频繁", v7code: 429 }, 403);
  await assert.rejects(() => api.listCatalog("SID"), (e) => e.reasonCode === "RATE_LIMIT");
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(() => api.listCatalog("SID"), (e) => e.reasonCode === "NETWORK");
});

test("checkInAccount stops retrying a task that answers already-claimed (no 12-round spin)", async () => {
  let listCalls = 0; let claimCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/api/public/v1/tasks")) {
      listCalls += 1;
      return jsonResponse({ result: "ok", data: { total_claimed_credits: 10, tasks: [{ task_key: "daily_check_in", status: "claimable" }] } });
    }
    if (String(url).includes("/tasks/daily_check_in/claim")) {
      claimCalls += 1;
      return jsonResponse({ result: "failed", message: "今日已领取，请勿重复领取" });
    }
    throw new Error("unexpected " + url);
  };
  const r = await api.checkInAccount("SID", { date: "2026-12-18", maxRounds: 12 });
  assert.equal(listCalls, 1, "no-progress round breaks immediately instead of spinning 12 times");
  assert.equal(claimCalls, 1);
  assert.equal(r.ok, true);
  assert.equal(r.already, true);
  assert.deepEqual(r.claimed, []);
  assert.match(r.message, /今日已签到/);
});

test("checkInAccount claims all pending tasks, re-reads, reports already checked when done", async () => {
  let claimed = false; let listCalls = 0; const posted = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/api/public/v1/tasks")) {
      listCalls += 1;
      return jsonResponse({ result: "ok", data: { total_claimed_credits: claimed ? 12 : 10, tasks: claimed
        ? [{ task_key: "daily_check_in", status: "claimed" }, { task_key: "one_time", status: "claimed" }]
        : [{ task_key: "daily_check_in", status: "claimable" }, { task_key: "one_time", status: "claimable" }] } });
    }
    if (String(url).includes("/claim")) { posted.push(String(url)); if (posted.length === 2) claimed = true; return jsonResponse({ result: "ok", data: {} }); }
    throw new Error("unexpected " + url);
  };
  const r = await api.checkInAccount("SID", { date: "2026-12-18" });
  assert.equal(listCalls, 2);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].includes("date=2026-12-18"), true);
  assert.equal(r.ok, true);
  assert.deepEqual(r.claimed, ["daily_check_in", "one_time"]);
  assert.equal(r.already, false);
  assert.equal(r.message, "领取 2 项");
  assert.equal(r.totalClaimed, 12);
});

test("checkInAccount reports real failures instead of pretending success", async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/public/v1/tasks")) return jsonResponse({ result: "ok", data: { tasks: [{ task_key: "daily_check_in", status: "claimable" }] } });
    return jsonResponse({ result: "failed", message: "活动已结束" });
  };
  const r = await api.checkInAccount("SID", { date: "2026-12-18" });
  assert.equal(r.ok, false);
  assert.match(r.message, /活动已结束/);
  globalThis.fetch = async () => jsonResponse({ message: "用户无权限" }, 401);
  const r2 = await api.checkInAccount("BAD", { date: "2026-12-18" });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /用户无权限|HTTP 401/);
});
