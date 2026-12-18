import test from "node:test";
import assert from "node:assert/strict";
import * as pool from "../lib/pool.js";

const A = { id: "a", name: "A", sid: "sid-a", enabled: true };
const B = { id: "b", name: "B", sid: "sid-b", enabled: true };
const C = { id: "c", name: "C", sid: "sid-c", enabled: true };

test("orderCandidates keeps order, puts soft-cooled after fresh, filters disabled", () => {
  pool.resetPool();
  pool.markFailure("a", "RATE_LIMIT");
  assert.deepEqual(pool.orderCandidates([A, B, { ...C, enabled: false }, { id: "d", sid: "" }]).map((x) => x.id), ["b", "a"]);
});

test("orderCandidates hard-excludes AUTH/FORBIDDEN when fresh candidates exist", () => {
  pool.resetPool();
  pool.markFailure("a", "AUTH");
  pool.markFailure("b", "FORBIDDEN");
  assert.deepEqual(pool.orderCandidates([A, B, C]).map((x) => x.id), ["c"]);
  assert.deepEqual(pool.orderCandidates([A, B]).map((x) => x.id), ["b", "a"], "fail-open when nothing fresh: soft/hard cooling sorted by expiry");
});

test("orderCandidates fail-open when only AUTH-cooled exists", () => {
  pool.resetPool();
  pool.markFailure("a", "AUTH");
  assert.deepEqual(pool.orderCandidates([A]).map((x) => x.id), ["a"]);
});

test("cooldown hits reset after expiry; unknown reasons escalate with hits", () => {
  pool.resetPool();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    pool.markFailure("a", "UPSTREAM_ERROR");
    const first = pool.cooldownOf("a");
    assert.equal(first.hits, 1);
    assert.equal(first.until - now, 90_000);
    now += 30_000;
    pool.markFailure("a", "UPSTREAM_ERROR");
    const second = pool.cooldownOf("a");
    assert.equal(second.hits, 2);
    assert.equal(second.until - now, 180_000);
    now = second.until + 1;
    assert.equal(pool.cooldownOf("a"), undefined);
    pool.markFailure("a", "UPSTREAM_ERROR");
    assert.equal(pool.cooldownOf("a").hits, 1, "expired record must not keep accumulating hits");

    pool.resetPool();
    pool.markFailure("b", "WEIRD_CUSTOM");
    assert.equal(pool.cooldownOf("b").until - now, 90_000);
    pool.markFailure("b", "WEIRD_CUSTOM");
    assert.equal(pool.cooldownOf("b").until - now, 180_000);

    pool.markFailure("c", "ABORTED");
    pool.markFailure("c", "SESSION_EXPIRED");
    assert.equal(pool.cooldownOf("c"), undefined);
    pool.markSuccess("b");
    assert.equal(pool.cooldownOf("b"), undefined);
  } finally {
    Date.now = realNow;
    pool.resetPool();
  }
});

test("quota cooldown is fixed 30 minutes, rate limit 75 seconds", () => {
  pool.resetPool();
  const realNow = Date.now;
  const now = realNow();
  Date.now = () => now;
  try {
    pool.markFailure("a", "QUOTA");
    assert.equal(pool.cooldownOf("a").until - now, 30 * 60_000);
    pool.markFailure("b", "RATE_LIMIT");
    assert.equal(pool.cooldownOf("b").until - now, 75_000);
  } finally { Date.now = realNow; pool.resetPool(); }
});
