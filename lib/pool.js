/**
 * 账号池：排序、冷却、换号。
 *
 * 语义（这是「这个账号的状态」而不是「这个请求的状态」）：
 * - AUTH（登录态失效）→ 长冷却；有其他可用账号时不再把它当备胎；
 * - QUOTA（积分耗尽）→ 中等冷却，换号；
 * - RATE_LIMIT → 短冷却换号；
 * - 其余网络抖动 → 递进冷却（冷却到期后再失败，命中次数从头算）。
 *
 * 冷却不是硬闸：有可用账号时先按原顺序用它们，软冷却账号排在后面兜底；
 * 一个可用账号都没有时按最早到期排序 fail-open，宁可多试一次也不让请求饿死。
 * 只有 AUTH/FORBIDDEN/ENTITLEMENT_MISSING 这类「号本身不能用」的长冷却，
 * 在有其他候选时才不会被放到备胎位置。
 *
 * @module dsh-connect-lingxi/pool
 */

const MINUTE = 60_000;

const COOLDOWN = {
  AUTH: 24 * 60 * MINUTE,
  QUOTA: 30 * MINUTE,
  ENTITLEMENT_MISSING: 90_000,
  FORBIDDEN: 10 * MINUTE,
  RATE_LIMIT: 75_000,
  TIMEOUT: 90_000,
  NETWORK: 90_000,
  UPSTREAM_ERROR: 90_000,
};

/** 这些原因表示账号本身不可用；在有新鲜候选时不把它排进备胎。 */
const HARD_REASONS = new Set(["AUTH", "FORBIDDEN", "ENTITLEMENT_MISSING"]);

/** @type {Map<string, {until:number, hits:number, reason:string}>} */
const cooldowns = new Map();

/** 测试/插件重载时清空进程内冷却表。 */
export function resetPool() {
  cooldowns.clear();
}

export function cooldownOf(id) {
  const rec = cooldowns.get(id);
  if (!rec) return undefined;
  if (rec.until <= Date.now()) { cooldowns.delete(id); return undefined; }
  return rec;
}

export function markSuccess(id) {
  cooldowns.delete(id);
}

export function markFailure(id, reasonCode) {
  const reason = String(reasonCode || "UPSTREAM_ERROR");
  // 用户取消不是账号犯错；会话过期靠重建会话解决，都不进账号冷却。
  if (reason === "ABORTED" || reason === "SESSION_EXPIRED") return;
  const prev = cooldownOf(id);
  const hits = prev ? prev.hits + 1 : 1;
  let ms = COOLDOWN[reason];
  if (ms === undefined) {
    ms = Math.min(90_000 * hits, 15 * MINUTE);
  } else if (reason === "UPSTREAM_ERROR" || reason === "TIMEOUT" || reason === "NETWORK") {
    ms = Math.min(ms * hits, 15 * MINUTE);
  }
  cooldowns.set(id, { until: Date.now() + ms, hits, reason });
}

/**
 * 候选顺序。
 * @param {Array<{id:string, sid:string, enabled?:boolean}>} accounts
 */
export function orderCandidates(accounts) {
  const enabled = (Array.isArray(accounts) ? accounts : []).filter((a) => a && a.enabled !== false && a.sid);
  const now = Date.now();
  const fresh = [];
  const cooled = [];
  for (const a of enabled) {
    const rec = cooldowns.get(a.id);
    if (!rec || rec.until <= now) fresh.push(a);
    else cooled.push({ a, until: rec.until, reason: rec.reason });
  }
  cooled.sort((x, y) => x.until - y.until);
  if (fresh.length > 0) {
    return [...fresh, ...cooled.filter((x) => !HARD_REASONS.has(x.reason)).map((x) => x.a)];
  }
  return cooled.map((x) => x.a);
}

export function isCoolingDown(id) {
  return cooldownOf(id) !== undefined;
}
