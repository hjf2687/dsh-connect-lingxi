import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";

const pluginRoot = path.resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const libDir = path.join(pluginRoot, "lib");

function makeMockEnv(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, source) => { const file = path.join(dir, name); fs.writeFileSync(file, source, "utf8"); return pathToFileURL(file).href; };
  return {
    schemastery: write("schemastery.mjs", [
      "const field = () => { const f = {}; f.default = () => f; f.description = () => f; return f; };",
      "const z = { boolean: field, number: field, string: field, object: () => ({}) };",
      "export default z;",
    ].join("\n")),
    llmPiAi: write("llm-pi-ai.mjs", "export class PiAiAdapter { constructor(opts) { this.opts = opts; } async listModels() { return [{ id: 'adapter-model' }]; } }\n"),
    llm: write("llm.mjs", "export function resolveRetryPolicy(value) { return value; }\n"),
    piAi: write("pi-ai.mjs", "export function createProvider(input) { return { id: input.id, name: input.name, models: input.models, getModels: input.getModels, stream() {}, streamSimple() {} }; }\n"),
    apiLazy: write("openai-completions.lazy.mjs", "export function openAICompletionsApi() { return { stream() {}, streamSimple() {} }; }\n"),
  };
}

function makeFetch() {
  let plansMode = "ok";
  let plansCalls = 0;
  const claimedSids = new Set();
  const fetchImpl = async (url, init = {}) => {
    const address = String(url);
    const cookie = String(init.headers?.Cookie ?? init.headers?.cookie ?? "");
    const sidMatch = /(?:^|;\s*)wps_sid=([^;]+)/.exec(cookie);
    const sid = sidMatch ? sidMatch[1] : "";
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (address.endsWith("/api/aioffice/v1/sessions/plans")) {
      plansCalls += 1;
      if (plansMode === "net") throw new TypeError("fetch failed");
      if (sid === "SID-BAD") return json({ message: "用户无权限" }, 401);
      if (plansMode === "fail") return json({ message: "服务繁忙" }, 503);
      return json({ result: "ok", data: { models: [
        { key: "m1", name: "Model One", multiplier: "～0.12x", tag: "NEW", support_multimodal: true, max_context_tokens: 1048576, max_new_tokens: 393216, reasoning_efforts: ["low", "high", "max"] },
        { key: "m2", name: "Model Two", multiplier: "0.40x" },
      ] } });
    }
    if (address.endsWith("/api/public/v1/account/profile")) {
      if (sid === "SID-BAD") return json({ result: "UserUnauthorized" }, 401);
      const names = { "SID-ONE": "WPS_ONE", "SID-TWO": "WPS_TWO", "SID-OTHER": "WPS_OTHER", "ENV-SID-XYZ": "WPS_ENV", "SID-LOCAL": "本地号" };
      return json({ result: "ok", data: { id: "u-" + sid.slice(-4), name: names[sid] || `WPS_${sid.slice(-4)}` } });
    }
    if (address.endsWith("/api/public/v1/tasks")) {
      const already = claimedSids.has(sid);
      return json({ result: "ok", data: { total_claimed_credits: claimedSids.size + 10, tasks: [{
        task_key: "daily_check_in", status: already ? "claimed" : "claimable",
        extra: { today_day: "2026-12-18", check_in_days: [{ day: "2026-12-18", status: already ? "claimed" : "claimable" }] },
      }] } });
    }
    if (address.includes("/api/public/v1/tasks/daily_check_in/claim")) {
      claimedSids.add(sid);
      return json({ result: "ok", data: {} });
    }
    throw new Error("unexpected fetch " + address);
  };
  return { fetchImpl, mode: { set plans(v) { plansMode = v; }, set claimed(sid) { claimedSids.add(sid); } }, get claimedSids() { return claimedSids; }, get plansCalls() { return plansCalls; } };
}

function makeCaller(routes) {
  return async function call(pathname, { method = "GET", body, headers = {} } = {}) {
    const handler = routes.get(pathname);
    assert.equal(typeof handler, "function", "route not registered: " + pathname);
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
    req.method = method;
    req.headers = { host: "127.0.0.1:45888", ...headers };
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const res = {
      status: 0, headers: undefined, headersSent: false, writableEnded: false, destroyed: false, chunks: [],
      writeHead(status, responseHeaders) { this.status = status; this.headers = responseHeaders; this.headersSent = true; },
      write(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); return true; },
      end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.writableEnded = true; resolveDone(); },
    };
    await handler(req, res);
    await done;
    const text = Buffer.concat(res.chunks).toString("utf8");
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, headers: res.headers, text, json };
  };
}

test("manifest declares the DSH 0.4.0-rc.1 compatibility floor", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.4.1");
  assert.equal(pkg.engines.node, "^22.19.0 || >=24.0.0");
  assert.equal(pkg.engines.dsh, "^0.4.0-rc.1");
  assert.equal(pkg.peerDependencies["@deepseek-ai/dsh-llm"], "^0.4.0-rc.1");
  assert.equal(pkg.peerDependencies["@deepseek-ai/dsh-llm-pi-ai"], "^0.4.0-rc.1");
});

test("host apply mounts routes, adds/renames/reorders/toggles/removes accounts, refreshes and claims", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-host-test-"));
  const mockDir = path.join(root, "mocks");
  const dshHome = path.join(root, "dsh");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const mocks = makeMockEnv(mockDir);
  const savedEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LINGXI_WPS_SID: process.env.LINGXI_WPS_SID };
  process.env.DSH_HOME = dshHome; process.env.USERPROFILE = home; process.env.HOME = home; delete process.env.LINGXI_WPS_SID;
  const realFetch = globalThis.fetch;
  const fetchState = makeFetch();
  globalThis.fetch = fetchState.fetchImpl;

  // Rewrite only import specifiers to temp peer mocks; local modules still point at the real plugin lib.
  let source = fs.readFileSync(path.join(libDir, "index.js"), "utf8");
  const map = {
    "@deepseek-ai/schemastery": mocks.schemastery,
    "@deepseek-ai/dsh-llm-pi-ai": mocks.llmPiAi,
    "@deepseek-ai/dsh-llm": mocks.llm,
    "@earendil-works/pi-ai": mocks.piAi,
    "@earendil-works/pi-ai/api/openai-completions.lazy": mocks.apiLazy,
    "./api.js": pathToFileURL(path.join(libDir, "api.js")).href,
    "./pool.js": pathToFileURL(path.join(libDir, "pool.js")).href,
    "./store.js": pathToFileURL(path.join(libDir, "store.js")).href,
    "./agent.js": pathToFileURL(path.join(libDir, "agent.js")).href,
    "./shim.js": pathToFileURL(path.join(libDir, "shim.js")).href,
    "./local-auth.js": pathToFileURL(path.join(libDir, "local-auth.js")).href,
  };
  for (const [spec, target] of Object.entries(map)) source = source.replaceAll(`"${spec}"`, JSON.stringify(target));
  const hostPath = path.join(mockDir, "host.mjs");
  fs.writeFileSync(hostPath, source, "utf8");

  const mod = await import(pathToFileURL(hostPath).href);
  const routes = new Map();
  const disposers = [];
  const events = [];
  let registeredAdapter; let adapterKeys; let released = 0;
  const logs = [];
  const ctx = {
    logger: { info: (m) => logs.push(String(m)), warn: (...a) => logs.push(a.map(String).join(" ")), error: (...a) => logs.push(a.map(String).join(" ")) },
    llm: { registerAdapter(keys, adapter) { adapterKeys = keys; registeredAdapter = adapter; return () => { released += 1; }; } },
    webServer: { register({ path: p, handler }) { routes.set(p, handler); return () => routes.delete(p); } },
    inject(deps, cb) { cb(ctx); return () => {}; },
    effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); return () => {}; },
    emit(event) { events.push(event); },
    get() { return undefined; },
  };
  t.after(() => {
    for (const d of disposers.reverse()) { try { d(); } catch {} }
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });

  await mod.apply(ctx, { enabled: true, autoCheckIn: false, catalogRefreshSeconds: 60 });
  assert.deepEqual(adapterKeys, ["lingxi"]);
  assert.ok(registeredAdapter, "adapter registered");
  const base = "/plugins/dsh-connect-lingxi";
  const call = makeCaller(routes);
  for (const suffix of ["/key", "/status", "/accounts", "/refresh", "/claim", "/settings"]) assert.ok(routes.has(base + suffix), "route " + suffix);

  const keyRes = await call(base + "/key");
  assert.equal(keyRes.status, 200);
  const key = keyRes.json.key;
  assert.ok(typeof key === "string" && key.length >= 20);
  assert.equal((await call(base + "/key", { headers: { host: "evil.example" } })).status, 403);
  assert.equal((await call(base + "/key", { method: "POST" })).status, 405);

  const status0 = await call(base + "/status");
  assert.equal(status0.status, 200);
  assert.equal(status0.json.ready, true);
  assert.equal(status0.json.channel, "agent");
  assert.equal(status0.json.providerKey, "lingxi");
  assert.equal(status0.json.accountCount, 0);
  assert.equal(status0.json.enabledAccountCount, 0);
  assert.equal(status0.json.modelCount, 0);
  assert.deepEqual(status0.json.models, []);
  assert.equal(status0.json.catalog.source, "fallback");
  assert.equal(status0.json.catalog.error.code, "NO_ACCOUNT");
  assert.equal(status0.json.config.autoCheckIn, false);
  assert.deepEqual(await registeredAdapter.listModels({}), [], "no accounts → no models exposed");

  const post = async (suffix, payload, opts = {}) => {
    const headers = { "content-type": "application/json", ...(opts.key === null ? {} : { "x-lingxi-connect-key": opts.key ?? key }), ...(opts.headers || {}) };
    return call(base + suffix, { method: "POST", body: payload === undefined ? undefined : JSON.stringify(payload), headers });
  };
  assert.equal((await post("/settings", { autoCheckIn: "yes" })).status, 400);
  const autoOn = await post("/settings", { autoCheckIn: true });
  assert.equal(autoOn.status, 200);
  assert.equal(autoOn.json.config.autoCheckIn, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dshHome, ".lingxi-connect", "checkin-prefs.json"), "utf8")).autoCheckIn, true);
  const autoOff = await post("/settings", { autoCheckIn: false });
  assert.equal(autoOff.json.config.autoCheckIn, false);
  assert.equal((await post("/accounts", { op: "add", sid: "X" }, { key: null })).status, 401);
  const invalidJson = await call(base + "/accounts", { method: "POST", body: "{bad", headers: { "content-type": "application/json", "x-lingxi-connect-key": key } });
  assert.equal(invalidJson.status, 400);
  assert.equal(invalidJson.json.code, "invalid-json");
  const noSid = await post("/accounts", { op: "add", sid: "   " });
  assert.equal(noSid.status, 400);
  assert.equal(noSid.json.ok, false);
  assert.equal(noSid.json.code, "missing-sid");
  assert.equal(noSid.json.accountCount, 0);
  assert.equal((await post("/accounts", { op: "wat" })).json.code, "unknown-op");

  const authFail = await post("/accounts", { op: "add", sid: "SID-BAD", name: "坏号" });
  assert.equal(authFail.status, 400);
  assert.equal(authFail.json.code, "AUTH");
  assert.equal(authFail.json.accountCount, 0);
  fetchState.mode.plans = "net";
  const netFail = await post("/accounts", { op: "add", sid: "SID-NET", name: "断网" });
  assert.equal(netFail.status, 400);
  assert.equal(netFail.json.code, "NETWORK");
  fetchState.mode.plans = "ok";

  const added1 = await post("/accounts", { op: "add", sid: "SID-ONE", name: " 一号 " });
  assert.equal(added1.status, 200);
  assert.equal(added1.json.ok, true);
  assert.equal(added1.json.added, true);
  assert.equal(added1.json.name, "一号");
  assert.equal(added1.json.accountCount, 1);
  assert.equal(added1.json.enabledAccountCount, 1);
  assert.equal(added1.json.modelCount, 2);
  assert.equal(added1.json.catalog.source, "live");
  assert.equal(added1.json.catalog.error, null);
  assert.ok(!added1.text.includes("SID-ONE"), "raw sid must never be returned to the settings page");
  assert.equal(added1.json.accounts[0].sid, "SID***");
  assert.equal(added1.json.accounts[0].managed, true);
  assert.equal(added1.json.accounts[0].source, "file");
  assert.deepEqual(added1.json.models.map((m) => m.key), ["m1", "m2"]);
  assert.equal(added1.json.models[0].multiplier, "~0.12x");
  assert.equal(added1.json.models[0].multimodal, true);
  assert.deepEqual(added1.json.models[0].reasoningEfforts, ["low", "high", "max"]);
  assert.equal((await registeredAdapter.listModels({})).length, 1, "account present → adapter asks super");
  const accountOne = added1.json.accounts[0].id;
  assert.ok(events.includes("llm/adapters-updated"));
  const profile = registeredAdapter.opts.profiles().get("lingxi");
  assert.equal(profile.provider, "lingxi");
  assert.equal(profile.piProvider.getModels().length, 2);
  const piModel = profile.piProvider.getModels()[0];
  assert.equal(piModel.baseUrl.endsWith("/v1") && piModel.baseUrl.startsWith("http://127.0.0.1:"), true);
  assert.equal(piModel.reasoning, true);
  assert.deepEqual(piModel.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
  assert.equal(piModel.compat.supportsReasoningEffort, true);
  assert.equal(piModel.compat.maxTokensField, "max_tokens");
  assert.deepEqual(piModel.input, ["text", "image"]);
  assert.equal(profile.maxRequestImageBytes, 20 * 1024 * 1024);
  assert.equal(profile.maxRequestImages, 8);
  assert.equal(profile.imageOffloadCountQuantum, 4);
  assert.equal(profile.requestImagePixelBudget, 4 * 1024 * 1024);
  assert.equal(profile.requestImageMaxBytes, 1024 * 1024);
  assert.equal(profile.maxImageBytes, 1024 * 1024);
  assert.equal(profile.requestImageBudgetCount, 8);
  assert.equal(typeof registeredAdapter.opts.resolveAttachments, "function");
  const auth = registeredAdapter.opts.auth;
  assert.deepEqual(Object.keys(auth).sort(), ["authContext", "credentials"]);
  assert.equal(await auth.credentials.read("lingxi"), undefined);
  assert.deepEqual(await auth.credentials.list(), []);
  await assert.rejects(() => auth.credentials.modify("lingxi", async () => undefined), /credential lifecycle/);
  assert.equal(await auth.credentials.delete("lingxi"), undefined);
  assert.equal(await auth.authContext.env("PATH"), undefined, "ambient env must stay inert");
  assert.equal(await auth.authContext.fileExists(path.join(pluginRoot, "package.json")), false, "filesystem probes must stay inert");
  const piModel2 = profile.piProvider.getModels()[1];
  assert.equal(piModel2.reasoning, false);
  assert.deepEqual(piModel2.input, ["text"]);
  assert.equal("thinkingLevelMap" in piModel2, false);
  assert.equal(piModel2.compat.supportsReasoningEffort, undefined);

  const added2 = await post("/accounts", { op: "add", sid: "SID-TWO", name: "二号" });
  assert.equal(added2.json.accountCount, 2);
  assert.deepEqual(added2.json.accounts.map((a) => a.name), ["一号", "二号"]);
  const accountTwo = added2.json.accounts[1].id;

  // refresh failure keeps last live catalog and reports the error; success replaces it
  const oldUpdatedAt = added2.json.catalog.updatedAt;
  fetchState.mode.plans = "fail";
  const failedRefresh = await post("/refresh", {});
  assert.equal(failedRefresh.status, 200);
  assert.equal(failedRefresh.json.ok, false);
  assert.equal(failedRefresh.json.errorCode, "UPSTREAM_ERROR");
  assert.equal(failedRefresh.json.catalog.source, "live");
  assert.equal(failedRefresh.json.catalog.error.code, "UPSTREAM_ERROR");
  assert.equal(failedRefresh.json.catalog.updatedAt, oldUpdatedAt);
  assert.equal(failedRefresh.json.models.length, 2, "last good models retained");
  fetchState.mode.plans = "ok";
  const goodRefresh = await post("/refresh", {});
  assert.equal(goodRefresh.json.ok, true);
  assert.equal(goodRefresh.json.count, 2);
  assert.equal(goodRefresh.json.catalog.error, null);
  assert.ok(goodRefresh.json.catalog.updatedAt >= oldUpdatedAt);

  const renamed = await post("/accounts", { op: "rename", accountId: accountOne, name: "  一号改名 " });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.ok, true);
  assert.equal(renamed.json.name, "一号改名");
  assert.deepEqual(renamed.json.accounts.map((a) => a.name), ["一号改名", "二号"]);
  const badRename = await post("/accounts", { op: "rename", accountId: accountOne, name: "   " });
  assert.equal(badRename.status, 400);
  assert.equal(badRename.json.code, "name-required");
  const readded = await post("/accounts", { op: "add", sid: "SID-ONE", name: "" });
  assert.equal(readded.status, 200);
  assert.equal(readded.json.ok, true);
  assert.equal(readded.json.updated, true);
  assert.equal(readded.json.added, false);
  assert.equal(readded.json.name, "一号改名", "re-adding the same credential without a label keeps the custom name");
  assert.equal(readded.json.accountCount, 2);
  assert.equal(readded.json.accounts[0].name, "一号改名");

  const disabled = await post("/accounts", { op: "setEnabled", accountId: accountTwo, enabled: false });
  assert.equal(disabled.json.ok, true);
  assert.equal(disabled.json.enabledAccountCount, 1);
  assert.equal(disabled.json.models.length, 2, "one enabled account left → catalog still available");
  assert.equal(disabled.json.accounts[1].enabled, false);
  const enabled = await post("/accounts", { op: "setEnabled", accountId: accountTwo, enabled: true });
  assert.equal(enabled.json.enabledAccountCount, 2);
  assert.equal(enabled.json.accounts[1].enabled, true);

  const movedUp = await post("/accounts", { op: "move", accountId: accountTwo, direction: "up" });
  assert.equal(movedUp.json.ok, true);
  assert.deepEqual(movedUp.json.accounts.map((a) => a.name), ["二号", "一号改名"]);
  const movedBack = await post("/accounts", { op: "move", accountId: accountOne, direction: "up" });
  assert.deepEqual(movedBack.json.accounts.map((a) => a.name), ["一号改名", "二号"]);
  const cannotMove = await post("/accounts", { op: "move", accountId: accountOne, direction: "up" });
  assert.equal(cannotMove.status, 400);
  assert.equal(cannotMove.json.code, "cannot-move");
  assert.equal((await post("/accounts", { op: "remove", accountId: "missing-id" })).status, 404);

  // manual check-in: first account claims, second already claimed; both persist and show in status
  const claim = await post("/claim", {});
  assert.equal(claim.status, 200);
  assert.equal(claim.json.ok, true);
  assert.equal(claim.json.results.length, 2);
  assert.equal(claim.json.results[0].ok, true);
  assert.deepEqual(claim.json.results[0].claimed, ["daily_check_in"]);
  assert.equal(claim.json.results[0].already, false);
  assert.equal(claim.json.results[1].ok, true);
  assert.deepEqual(claim.json.results[1].claimed, ["daily_check_in"]);
  assert.equal(claim.json.results[1].already, false);
  assert.equal(claim.json.results[1].message, "领取 1 项");
  assert.equal(claim.json.todayCheckIn.done, 2);
  assert.equal(claim.json.todayCheckIn.failed, 0);
  assert.equal(claim.json.todayCheckIn.enabled, 2);
  assert.equal(claim.json.lastCheckIn.trigger, "manual");
  assert.equal(claim.json.lastCheckIn.results.length, 2);
  assert.equal(claim.json.accounts[0].checkinToday.ok, true);
  assert.equal(claim.json.accounts[0].checkinToday.claimed.length, 1);
  assert.equal(claim.json.accounts[1].checkinToday.ok, true);
  assert.equal(claim.json.accounts[1].checkinToday.claimed.length, 1);
  assert.ok(!claim.text.includes("SID-ONE") && !claim.text.includes("SID-TWO"));

  // second manual run sees both as already claimed (idempotent, no spin)
  const claimAgain = await post("/claim", {});
  assert.equal(claimAgain.json.ok, true);
  assert.equal(claimAgain.json.results.length, 2);
  for (const item of claimAgain.json.results) {
    assert.equal(item.ok, true);
    assert.equal(item.already, true);
    assert.deepEqual(item.claimed, []);
    assert.equal(item.message, "今日已签到");
  }
  assert.equal(claimAgain.json.accounts[1].checkinToday.message, "今日已签到");

  const stateFile = path.join(dshHome, ".lingxi-connect", "state.json");
  const savedState = fs.readFileSync(stateFile, "utf8");
  const stateJson = JSON.parse(savedState);
  assert.equal(stateJson.lastCheckIn.trigger, "manual");
  assert.equal(stateJson.checkins[accountOne].ok, true);
  assert.equal(stateJson.checkins[accountTwo].ok, true);
  assert.equal(savedState.includes("SID-ONE"), false);
  const accountsFile = fs.readFileSync(path.join(dshHome, ".lingxi-connect", "accounts.json"), "utf8");
  assert.ok(accountsFile.includes("SID-ONE") && accountsFile.includes("SID-TWO"));

  const removed = await post("/accounts", { op: "remove", accountId: accountTwo });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.ok, true);
  assert.equal(removed.json.name, "二号");
  assert.equal(removed.json.accountCount, 1);
  assert.equal(removed.json.accounts[0].id, accountOne);
  const afterRemoveState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(accountTwo in afterRemoveState.checkins, false);
  assert.equal(accountOne in afterRemoveState.checkins, true);

  // removing last account clears live catalog back to empty visible set
  const removedLast = await post("/accounts", { op: "remove", accountId: accountOne });
  assert.equal(removedLast.json.ok, true);
  assert.equal(removedLast.json.accountCount, 0);
  assert.equal(removedLast.json.modelCount, 0);
  assert.deepEqual(removedLast.json.models, []);
  assert.equal(removedLast.json.catalog.source, "fallback");
  const emptyClaim = await post("/claim", {});
  assert.equal(emptyClaim.json.ok, false);
  assert.equal(emptyClaim.json.code, "no-enabled-accounts");
  assert.deepEqual(emptyClaim.json.results, []);

  // cleanup disposers release adapter and close shim server without errors
  for (const d of disposers.splice(0).reverse()) d();
  assert.equal(released, 1);
});

async function importHostForTest(mockDir, { localAuthStub } = {}) {
  const mocks = makeMockEnv(mockDir);
  let localAuthUrl = pathToFileURL(path.join(libDir, "local-auth.js")).href;
  if (localAuthStub) {
    const stubPath = path.join(mockDir, "local-auth-stub.mjs");
    fs.writeFileSync(stubPath, localAuthStub, "utf8");
    localAuthUrl = pathToFileURL(stubPath).href;
  }
  let source = fs.readFileSync(path.join(libDir, "index.js"), "utf8");
  const map = {
    "@deepseek-ai/schemastery": mocks.schemastery,
    "@deepseek-ai/dsh-llm-pi-ai": mocks.llmPiAi,
    "@deepseek-ai/dsh-llm": mocks.llm,
    "@earendil-works/pi-ai": mocks.piAi,
    "@earendil-works/pi-ai/api/openai-completions.lazy": mocks.apiLazy,
    "./api.js": pathToFileURL(path.join(libDir, "api.js")).href,
    "./pool.js": pathToFileURL(path.join(libDir, "pool.js")).href,
    "./store.js": pathToFileURL(path.join(libDir, "store.js")).href,
    "./agent.js": pathToFileURL(path.join(libDir, "agent.js")).href,
    "./shim.js": pathToFileURL(path.join(libDir, "shim.js")).href,
    "./local-auth.js": localAuthUrl,
  };
  for (const [spec, target] of Object.entries(map)) source = source.replaceAll(`"${spec}"`, JSON.stringify(target));
  const hostPath = path.join(mockDir, "host.mjs");
  fs.writeFileSync(hostPath, source, "utf8");
  return import(pathToFileURL(hostPath).href);
}

function createHostCtx({ failRegister = false } = {}) {
  const routes = new Map();
  const disposers = [];
  let released = 0;
  let adapter;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(keys, a) {
        if (failRegister) throw new Error("register boom");
        adapter = a;
        return () => { released += 1; };
      },
    },
    webServer: { register({ path: p, handler }) { routes.set(p, handler); return () => routes.delete(p); } },
    inject(deps, cb) { cb(ctx); return () => {}; },
    effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); return () => {}; },
    emit() {},
    get() { return undefined; },
  };
  return { ctx, routes, disposers, get released() { return released; }, get adapter() { return adapter; } };
}

test("env-provided credential is read-only and duplicate add is rejected without network or disk write", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-host-env-test-"));
  const mockDir = path.join(root, "mocks");
  const dshHome = path.join(root, "dsh");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const savedEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LINGXI_WPS_SID: process.env.LINGXI_WPS_SID };
  process.env.DSH_HOME = dshHome; process.env.USERPROFILE = home; process.env.HOME = home; process.env.LINGXI_WPS_SID = "ENV-SID-XYZ";
  const realFetch = globalThis.fetch;
  const fetchState = makeFetch();
  globalThis.fetch = fetchState.fetchImpl;
  const harness = createHostCtx();
  t.after(() => {
    for (const d of harness.disposers.reverse()) { try { d(); } catch {} }
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
  const mod = await importHostForTest(mockDir);
  await mod.apply(harness.ctx, { enabled: true, autoCheckIn: false, catalogRefreshSeconds: 60 });
  const base = "/plugins/dsh-connect-lingxi";
  const call = makeCaller(harness.routes);
  const key = (await call(base + "/key")).json.key;
  const post = (suffix, payload) => call(base + suffix, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json", "x-lingxi-connect-key": key } });
  const status = await call(base + "/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.envAccountPresent, true);
  assert.equal(status.json.accountCount, 1);
  assert.equal(status.json.accounts[0].source, "env");
  assert.equal(status.json.accounts[0].managed, false);
  assert.equal(status.json.accounts[0].enabled, true);
  assert.ok(!status.json.accounts[0].sid.includes("ENV-SID-XYZ"));
  assert.equal(status.json.modelCount, 2);
  const envId = status.json.accounts[0].id;
  const plansBefore = fetchState.plansCalls;
  const dup = await post("/accounts", { op: "add", sid: "ENV-SID-XYZ", name: "重复" });
  assert.equal(dup.status, 400);
  assert.equal(dup.json.ok, false);
  assert.equal(dup.json.code, "env-account-exists");
  assert.equal(dup.json.accountCount, 1);
  assert.equal(fetchState.plansCalls, plansBefore, "duplicate env credential must not even hit catalog");
  assert.equal(fs.existsSync(path.join(dshHome, ".lingxi-connect", "accounts.json")), false, "duplicate env add must not create accounts.json");
  assert.equal((await post("/accounts", { op: "remove", accountId: envId })).status, 404);
  assert.equal((await post("/accounts", { op: "setEnabled", accountId: envId, enabled: false })).status, 404);
  const other = await post("/accounts", { op: "add", sid: "SID-OTHER", name: "备用" });
  assert.equal(other.status, 200);
  assert.equal(other.json.accountCount, 2);
  assert.deepEqual(other.json.accounts.map((a) => [a.source, a.managed, a.name]), [["env", false, "环境变量"], ["file", true, "备用"]]);
  for (const d of harness.disposers.splice(0).reverse()) d();
  assert.equal(harness.released, 1);
});

test("runtime startup failure is reported as an error instead of pending forever", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-host-fail-test-"));
  const mockDir = path.join(root, "mocks");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const savedEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LINGXI_WPS_SID: process.env.LINGXI_WPS_SID };
  process.env.DSH_HOME = path.join(root, "dsh"); process.env.USERPROFILE = home; process.env.HOME = home; delete process.env.LINGXI_WPS_SID;
  const harness = createHostCtx({ failRegister: true });
  t.after(() => {
    for (const d of harness.disposers.reverse()) { try { d(); } catch {} }
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
  const mod = await importHostForTest(mockDir);
  await mod.apply(harness.ctx, { enabled: true, autoCheckIn: false, catalogRefreshSeconds: 60 });
  const call = makeCaller(harness.routes);
  const res = await call("/plugins/dsh-connect-lingxi/status");
  assert.equal(res.status, 500);
  assert.equal(res.json.error, "startup-failed");
  assert.equal(res.json.message, "register boom");
  assert.equal(res.json.ready, false);
});

test("model enable preferences filter the provider model list and persist across a plugin reload", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-host-models-test-"));
  const mockDir = path.join(root, "mocks");
  const mockDir2 = path.join(root, "mocks2");
  const dshHome = path.join(root, "dsh");
  const home = path.join(root, "home");
  const appData = path.join(root, "appdata");
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(appData, { recursive: true });
  const savedEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LINGXI_WPS_SID: process.env.LINGXI_WPS_SID, APPDATA: process.env.APPDATA };
  process.env.DSH_HOME = dshHome; process.env.USERPROFILE = home; process.env.HOME = home; process.env.APPDATA = appData; process.env.LINGXI_WPS_SID = "ENV-SID-XYZ";
  const realFetch = globalThis.fetch;
  globalThis.fetch = makeFetch().fetchImpl;
  const h1 = createHostCtx();
  const h2 = createHostCtx();
  t.after(() => {
    for (const h of [h2, h1]) for (const d of h.disposers.reverse()) { try { d(); } catch {} }
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
  const base = "/plugins/dsh-connect-lingxi";
  const prefsFile = path.join(dshHome, ".lingxi-connect", "model-prefs.json");
  const mod1 = await importHostForTest(mockDir);
  await mod1.apply(h1.ctx, { enabled: true, autoCheckIn: false, catalogRefreshSeconds: 60 });
  const call1 = makeCaller(h1.routes);
  const key1 = (await call1(base + "/key")).json.key;
  const post1 = (suffix, payload) => call1(base + suffix, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json", "x-lingxi-connect-key": key1 } });
  const providerModels = () => h1.adapter.opts.profiles().get("lingxi").piProvider.getModels().map((m) => m.id);
  let status = await call1(base + "/status");
  assert.equal(status.status, 200);
  assert.deepEqual(status.json.models.map((m) => [m.key, m.enabled]), [["m1", true], ["m2", true]]);
  assert.equal(status.json.modelCount, 2);
  assert.equal(status.json.catalogModelCount, 2);
  assert.deepEqual(providerModels(), ["m1", "m2"]);
  assert.equal(fs.existsSync(prefsFile), false, "no preferences file means all models enabled by default");

  const off = await post1("/models", { op: "setEnabled", key: "m2", enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.ok, true);
  assert.equal(off.json.key, "m2");
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.modelCount, 1);
  assert.equal(off.json.catalogModelCount, 2);
  assert.deepEqual(off.json.models.map((m) => [m.key, m.enabled]), [["m1", true], ["m2", false]]);
  assert.deepEqual(providerModels(), ["m1"], "pi provider must expose only checked models");
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsFile, "utf8")), { version: 1, disabledModels: ["m2"] });
  assert.equal(off.text.includes("SID-"), false);

  const missing = await post1("/models", { op: "setEnabled", key: "no-such-model", enabled: false });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, "model-not-found");
  assert.equal(missing.json.modelCount, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsFile, "utf8")).disabledModels, ["m2"]);
  const badOp = await post1("/models", { op: "nope" });
  assert.equal(badOp.status, 400);
  assert.equal(badOp.json.code, "unknown-op");

  const none = await post1("/models", { op: "setAll", enabled: false });
  assert.equal(none.status, 200);
  assert.equal(none.json.ok, true);
  assert.equal(none.json.modelCount, 0);
  assert.equal(none.json.catalogModelCount, 2);
  assert.deepEqual(none.json.models.map((m) => m.enabled), [false, false]);
  assert.deepEqual(providerModels(), []);
  const allOn = await post1("/models", { op: "setAll", enabled: true });
  assert.equal(allOn.status, 200);
  assert.equal(allOn.json.modelCount, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(prefsFile, "utf8")).disabledModels, []);
  assert.deepEqual(providerModels(), ["m1", "m2"]);

  // Disable m1, then simulate DSH/plugin restart: preferences must be loaded before provider models are built.
  assert.equal((await post1("/models", { op: "setEnabled", key: "m1", enabled: false })).json.modelCount, 1);
  for (const d of h1.disposers.splice(0).reverse()) d();
  assert.equal(h1.released, 1);
  const mod2 = await importHostForTest(mockDir2);
  await mod2.apply(h2.ctx, { enabled: true, autoCheckIn: false, catalogRefreshSeconds: 60 });
  const call2 = makeCaller(h2.routes);
  status = await call2(base + "/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.modelCount, 1);
  assert.equal(status.json.catalogModelCount, 2);
  assert.deepEqual(status.json.models.map((m) => [m.key, m.enabled]), [["m1", false], ["m2", true]]);
  assert.deepEqual(h2.adapter.opts.profiles().get("lingxi").piProvider.getModels().map((m) => m.id), ["m2"]);
});

test("import-local route adds discovered sessions by WPS name, updates existing ones, and never returns raw sid", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lingxi-host-local-test-"));
  const mockDir = path.join(root, "mocks");
  const dshHome = path.join(root, "dsh");
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const savedEnv = { DSH_HOME: process.env.DSH_HOME, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, LINGXI_WPS_SID: process.env.LINGXI_WPS_SID };
  process.env.DSH_HOME = dshHome; process.env.USERPROFILE = home; process.env.HOME = home; delete process.env.LINGXI_WPS_SID;
  const realFetch = globalThis.fetch;
  globalThis.fetch = makeFetch().fetchImpl;
  const harness = createHostCtx();
  t.after(() => {
    for (const d of harness.disposers.reverse()) { try { d(); } catch {} }
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
  const stub = "export async function discoverLocalSessions(){ return { ok:true, skipped:[], accounts:[{ sid:\"SID-LOCAL\", wpsName:\"本地号\", origin:\"stub\" }] }; }\n";
  const mod = await importHostForTest(mockDir, { localAuthStub: stub });
  await mod.apply(harness.ctx, { enabled: true, autoCheckIn: false, catalogRefreshSeconds: 60 });
  const base = "/plugins/dsh-connect-lingxi";
  const call = makeCaller(harness.routes);
  const key = (await call(base + "/key")).json.key;
  const post = (suffix, payload) => call(base + suffix, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json", "x-lingxi-connect-key": key } });
  let res = await post("/import-local", {});
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.added, 1);
  assert.equal(res.json.updated, 0);
  assert.deepEqual(res.json.results, [{ id: res.json.results[0].id, name: "本地号", wpsName: "本地号", added: true, updated: false }]);
  assert.equal(res.json.accountCount, 1);
  assert.equal(res.json.accounts[0].name, "本地号");
  assert.equal(res.json.accounts[0].wpsName, "本地号");
  assert.equal(res.json.accounts[0].source, "local");
  assert.equal(res.json.accounts[0].managed, true);
  assert.equal(res.json.modelCount, 2);
  assert.equal(res.text.includes("SID-LOCAL"), false, "raw sid must never reach the browser; only masked sid allowed");
  const accountsFile = fs.readFileSync(path.join(dshHome, ".lingxi-connect", "accounts.json"), "utf8");
  assert.ok(accountsFile.includes("SID-LOCAL"), "host saves the discovered sid locally");
  assert.ok(accountsFile.includes("\"wpsName\": \"本地号\""));
  res = await post("/import-local", {});
  assert.equal(res.status, 200);
  assert.equal(res.json.added, 0);
  assert.equal(res.json.updated, 1);
  assert.equal(res.json.accountCount, 1);
  assert.equal(res.json.results[0].name, "本地号");
  assert.equal(res.json.results[0].updated, true);
});
