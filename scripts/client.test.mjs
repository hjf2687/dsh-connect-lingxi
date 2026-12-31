import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const clientPath = new URL("../lib/client.js", import.meta.url);
const clientSource = fs.readFileSync(clientPath, "utf8");

function depsEqual(a, b) {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  return a.every((x, i) => Object.is(x, b[i]));
}

/** 极简 hooks 渲染器：只覆盖本组件用到的 createElement/useState/useRef/useEffect/useCallback。 */
function createRuntime() {
  let fibers = new Map();
  let current = null;
  let scheduled = false;
  let tree = null;
  let rootVNode = null;
  let pendingEffects = [];
  let epoch = 0;
  let focusInfo = null;

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      if (!scheduled) return;
      scheduled = false;
      renderNow();
    });
  }

  function renderNode(vnode, path) {
    if (vnode === null || vnode === undefined || typeof vnode === "boolean") return { type: "#empty", props: {}, children: [] };
    if (typeof vnode === "string" || typeof vnode === "number") return { type: "#text", text: String(vnode), props: {}, children: [] };
    if (typeof vnode.type === "function") {
      let fiber = fibers.get(path);
      if (!fiber) { fiber = { hooks: [], cleanups: [], hookIndex: 0, rendered: false }; fibers.set(path, fiber); }
      fiber.rendered = true;
      fiber.renderEpoch = epoch;
      fiber.hookIndex = 0;
      const prev = current;
      current = fiber;
      let out;
      try { out = vnode.type(vnode.props || {}); } finally { current = prev; }
      return renderNode(out, path + "/r");
    }
    const props = { ...(vnode.props || {}) };
    const node = { type: vnode.type, props, children: [] };
    if (props.ref) {
      props.ref.current = {
        // 接近真实浏览器：disabled 的原生控件无法接收 focus()。
        focus() { if (!props.disabled) focusInfo = { label: props["aria-label"] || props.id || props.className || vnode.type }; },
        select() { if (props.disabled) return; },
      };
    }
    node.children = (vnode.children || []).map((child, i) => renderNode(child, `${path}/${i}${child && child.key != null ? ":" + String(child.key) : ""}`));
    return node;
  }

  function renderNow() {
    epoch += 1;
    pendingEffects = [];
    tree = renderNode(rootVNode, "root");
    const effects = pendingEffects;
    pendingEffects = [];
    for (const { fiber, i, fn } of effects) {
      if (fiber.renderEpoch !== epoch) continue;
      try {
        if (typeof fiber.cleanups[i] === "function") fiber.cleanups[i]();
        fiber.cleanups[i] = fn();
      } catch (e) { console.error("effect failed:", e); }
    }
    return tree;
  }

  function createElement(type, props, ...children) {
    const flat = [];
    const push = (list) => {
      for (const c of list) {
        if (Array.isArray(c)) push(c);
        else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
      }
    };
    push(children);
    return { type, props: props || {}, children: flat, key: props && props.key != null ? props.key : undefined };
  }

  const react = {
    createElement,
    useState(initial) {
      const fiber = current;
      const i = fiber.hookIndex++;
      if (!(i in fiber.hooks)) fiber.hooks[i] = typeof initial === "function" ? initial() : initial;
      const setter = (value) => {
        const hooks = fiber.hooks;
        const next = typeof value === "function" ? value(hooks[i]) : value;
        if (!Object.is(hooks[i], next)) { hooks[i] = next; schedule(); }
      };
      return [fiber.hooks[i], setter];
    },
    useRef(initial) {
      const fiber = current;
      const i = fiber.hookIndex++;
      if (!(i in fiber.hooks)) fiber.hooks[i] = { current: initial };
      return fiber.hooks[i];
    },
    useEffect(fn, deps) {
      const fiber = current;
      const i = fiber.hookIndex++;
      const prev = fiber.hooks[i];
      if (!prev || !deps || !depsEqual(prev.deps, deps)) {
        fiber.hooks[i] = { deps: deps ? deps.slice() : undefined };
        pendingEffects.push({ fiber, i, fn });
      }
    },
    useCallback(fn, deps) {
      const fiber = current;
      const i = fiber.hookIndex++;
      const prev = fiber.hooks[i];
      if (!prev || !deps || !depsEqual(prev.deps, deps)) fiber.hooks[i] = { fn, deps: deps ? deps.slice() : undefined };
      return fiber.hooks[i].fn;
    },
  };

  return {
    react,
    mount(vnode) { rootVNode = vnode; fibers = new Map(); scheduled = false; pendingEffects = []; tree = renderNow(); return tree; },
    unmount() {
      scheduled = false; rootVNode = null;
      for (const fiber of fibers.values()) for (const c of fiber.cleanups) if (typeof c === "function") c();
      fibers = new Map();
    },
    get tree() { return tree; },
    getFocus() { return focusInfo; },
  };
}

function loadClient(fetchImpl, lang = "zh-CN") {
  let definition;
  const intervals = [];
  const sandbox = {
    console,
    window: { __ModuleLoader__: { load(def) { definition = def; } } },
    navigator: { language: lang },
    fetch: (...args) => fetchImpl(...args),
    setInterval(fn, ms) { intervals.push({ fn, ms, active: true }); return intervals.length; },
    clearInterval(id) { if (intervals[id - 1]) intervals[id - 1].active = false; },
    setTimeout, clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(clientSource, { filename: "lib/client.js" }).runInContext(sandbox);
  assert.ok(definition, "module should call window.__ModuleLoader__.load");
  const runtime = createRuntime();
  const mod = definition.factory((name) => {
    if (name === "react") return runtime.react;
    throw new Error("unexpected require: " + name);
  });
  return { definition, mod, runtime, intervals, sandbox };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function allNodes(node, out = []) {
  if (!node || node.type === "#empty") return out;
  out.push(node);
  for (const c of node.children || []) allNodes(c, out);
  return out;
}
function hasClass(node, cls) { return String(node.props?.className || "").split(/\s+/).includes(cls); }
function nodesByClass(tree, cls) { return allNodes(tree).filter((n) => hasClass(n, cls)); }
function oneByClass(tree, cls) { const list = nodesByClass(tree, cls); assert.ok(list.length >= 1, "expected ." + cls); return list[0]; }
function visibleText(node) {
  if (!node) return "";
  if (node.type === "#text") return node.text;
  if (node.type === "style") return "";
  return (node.children || []).map(visibleText).join("");
}
function findOne(tree, pred) { return allNodes(tree).find(pred); }
function buttonByAria(tree, prefix) {
  return allNodes(tree).find((n) => n.type === "button" && String(n.props["aria-label"] || "").startsWith(prefix));
}
function addToggle(tree) {
  return findOne(tree, (n) => n.type === "button" && n.props.id === "lx-add-toggle");
}
function switchFor(tree, name) {
  return allNodes(tree).find((n) => n.type === "button" && n.props.role === "switch" && String(n.props["aria-label"] || "").includes(name));
}
async function settle(runtime) {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.resolve();
  }
}
async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 15));
}
async function click(node, runtime) {
  assert.ok(node, "button should exist");
  node.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await settle(runtime);
}
async function change(input, value, runtime) {
  input.props.onChange({ target: { value } });
  await settle(runtime);
}

test("module contract, locale dictionaries, icons, CSS theme tokens, and slot registration", () => {
  const fetchImpl = async () => jsonResponse({});
  const { definition, mod } = loadClient(fetchImpl);
  assert.equal(definition.id, "@hjf2687/dsh-connect-lingxi");
  assert.equal(Object.prototype.toString.call(mod), "[object Module]");
  assert.equal(mod.name, "dsh-connect-lingxi");
  assert.deepEqual([...mod.inject], ["slots", "locale"]);
  assert.equal(typeof mod.apply, "function");
  assert.equal(typeof mod.Card, "function");
  assert.equal(typeof mod.SectionIcon, "function");

  const zh = mod.STRINGS.zh; const en = mod.STRINGS.en;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), "zh/en keys must stay in sync");
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], "string", key);
    assert.equal(typeof en[key], "string", key);
    assert.ok(zh[key].length > 0 && en[key].length > 0, key);
    const ph = (s) => (s.match(/\{\w+\}/g) || []).sort();
    assert.deepEqual(ph(zh[key]), ph(en[key]), `placeholders differ for ${key}`);
  }
  for (const [code, key] of Object.entries(mod.ERR_KEY)) assert.ok(zh[key] && en[key], `ERR_KEY ${code} → ${key}`);
  for (const reason of ["AUTH", "QUOTA", "RATE_LIMIT", "TIMEOUT", "NETWORK", "UPSTREAM_ERROR", "FORBIDDEN", "ENTITLEMENT_MISSING", "unknown"]) {
    assert.ok(zh["reason_" + reason] && en["reason_" + reason], "missing reason_" + reason);
  }
  for (const icon of ["refresh", "plus", "check", "x", "chevronUp", "chevronDown", "pencil", "trash", "eye", "eyeOff", "alertCircle", "checkCircle", "alertTriangle", "info", "lock", "minus", "activity", "archive", "user", "clock"]) {
    assert.ok(Array.isArray(mod.ICONS[icon]) && mod.ICONS[icon].length > 0, "missing icon " + icon);
  }

  const allowedTokens = new Set([
    "--dsw-alias-bg-base", "--dsw-alias-bg-layer-1", "--dsw-alias-bg-layer-2", "--dsw-alias-bg-overlay",
    "--dsw-alias-border-l1", "--dsw-alias-border-l2", "--dsw-alias-brand-primary",
    "--dsw-alias-label-primary", "--dsw-alias-label-secondary",
    "--dsw-alias-state-error-primary", "--dsw-alias-state-idle-primary", "--dsw-alias-state-success-primary", "--dsw-alias-state-warn-primary",
  ]);
  const usedTokens = [...mod.CSS.matchAll(/var\((--dsw-alias-[a-z0-9-]+)\)/g)].map((m) => m[1]);
  assert.ok(usedTokens.length > 20);
  for (const token of usedTokens) assert.ok(allowedTokens.has(token), "non-theme token used: " + token);
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(mod.CSS), false, "CSS must not hard-code hex colors");
  assert.equal(/\brgba?\(/.test(mod.CSS), false, "CSS must not hard-code rgb colors");
  assert.match(mod.CSS, /\.lx-btn\.primary\{[^}]*color:var\(--dsw-alias-brand-primary\);background:color-mix\(in srgb,var\(--dsw-alias-brand-primary\)/);
  assert.equal(/\.lx-btn\.primary\{[^}]*background:var\(--dsw-alias-brand-primary\)/.test(mod.CSS), false, "primary button must not be solid brand");
  assert.match(mod.CSS, /\.lx-switch\[aria-checked="true"\]\{background:var\(--dsw-alias-brand-primary\)/);
  assert.match(mod.CSS, /\.lx-switch\[aria-checked="true"\] i\{background:var\(--dsw-alias-bg-layer-1\)/);
  // 语义状态色只用于图标/圆点/边框/淡色底；承载文字的元素一律用主文字色（浅色主题状态色对比度不足）。
  for (const rule of [
    ".lx-btn.danger{color:var(--dsw-alias-label-primary)",
    ".lx-btn.danger-strong{color:var(--dsw-alias-label-primary)",
    ".lx-notice{", ".lx-status[data-tone=ok]{color:var(--dsw-alias-label-primary)",
    ".lx-status[data-tone=warn]{color:var(--dsw-alias-label-primary)",
    ".lx-status[data-tone=err]{color:var(--dsw-alias-label-primary)",
    ".lx-badge[data-tone=ok]{color:var(--dsw-alias-label-primary)",
    ".lx-badge[data-tone=warn]{color:var(--dsw-alias-label-primary)",
    ".lx-badge[data-tone=err]{color:var(--dsw-alias-label-primary)",
    ".lx-pill[data-tone=ok]{color:var(--dsw-alias-label-primary)",
    ".lx-pill[data-tone=warn]{color:var(--dsw-alias-label-primary)",
    ".lx-field-error{font-size:12px;color:var(--dsw-alias-label-primary)",
    ".lx-row-err{flex-basis:100%;font-size:12px;color:var(--dsw-alias-label-primary)",
    ".lx-models-warning{", ".lx-stale{", ".lx-error-panel{",
  ]) assert.ok(mod.CSS.includes(rule), "accessible text color rule missing: " + rule);
  assert.ok(!mod.CSS.includes(".lx-stat[data-tone=ok] .lx-stat-value{color:var(--dsw-alias-state"));
  assert.ok(!mod.CSS.includes(".lx-stat[data-tone=err] .lx-stat-value{color:var(--dsw-alias-state"));
  assert.ok(!mod.CSS.includes(".lx-check-row[data-state=err] .lx-check-msg{color:var(--dsw-alias-state"));
  assert.ok(mod.CSS.includes(".lx-check-row[data-state=err] .lx-check-msg{color:var(--dsw-alias-label-primary);white-space:normal"));
  assert.ok(mod.CSS.includes("--lx-line:color-mix(in srgb,var(--dsw-alias-label-primary) 13%,transparent)"));
  for (const chunk of mod.CSS.split("}")) {
    const brace = chunk.indexOf("{");
    if (brace < 0) continue;
    const selector = chunk.slice(0, brace);
    const decl = chunk.slice(brace + 1);
    if (/(?:^|[;])color:var\(--dsw-alias-state-/.test(decl)) {
      assert.match(selector, /\.lx-ico|\.lx-check-ico|\.lx-icon-btn/, "state colors may only color icons, never text: " + selector);
    }
  }
  assert.ok(mod.CSS.includes(":focus-visible"));
  assert.ok(mod.CSS.includes("prefers-reduced-motion"));
  assert.ok(mod.CSS.includes("@container"));

  const registrations = [];
  const localeCalls = [];
  let disposed = false;
  const ctx = {
    locale: {
      register(ns, dict) { localeCalls.push({ ns, dict }); return () => { disposed = true; }; },
      bind(ns) { assert.equal(ns, "settings.lingxi"); return (key) => localeCalls[0].dict.zh[key] ?? key; },
    },
    slots: {
      inject(name, cb) { registrations.push({ inject: name }); const d = cb(); return d; },
      register(desc, component) { registrations.push({ desc, component }); return () => {}; },
    },
    effect(fn) { const d = fn(); assert.equal(typeof d, "function"); return () => d(); },
  };
  mod.apply(ctx);
  assert.equal(localeCalls.length, 1);
  assert.equal(localeCalls[0].ns, "settings.lingxi");
  assert.deepEqual(Object.keys(localeCalls[0].dict.zh).sort(), Object.keys(zh).sort());
  const section = registrations.find((r) => r.desc && r.desc.name === "settings.section");
  assert.ok(section, "settings.section registration");
  assert.equal(section.desc.id, "dsh-connect-lingxi");
  assert.equal(section.desc.locale, "settings.lingxi");
  assert.equal(section.desc.label(), "灵犀");
  assert.equal(section.component, mod.Card);
  const icon = registrations.find((r) => r.desc && r.desc.name === "settings.section.icon");
  assert.ok(icon);
  assert.equal(icon.component, mod.SectionIcon);
  const img = mod.SectionIcon({ size: 20 });
  assert.equal(img.type, "img");
  assert.match(img.props.src, /^data:image\/svg\+xml,/);
  assert.equal(img.props["aria-hidden"], "true");
});

test("client manifest injects the installed DSH 0.4 locale package", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(pkg.dsh.client.inject, [
    "@deepseek-ai/dsh-client-ui-slots",
    "@deepseek-ai/dsh-client-locale",
    "@deepseek-ai/dsh-client-ui-settings",
  ]);
  assert.equal(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-locale"), false);
});

const FIXED_NOW = 1797580200000;
function makeDoc(overrides = {}) {
  const accounts = overrides.accounts ?? [
    { id: "acc1", name: "主账号", sid: "wps_…a1b2", wpsName: "WPS_MAIN", enabled: true, source: "file", managed: true, coolingUntil: null, cooldown: null, checkinToday: null },
  ];
  const models = overrides.models ?? [
    { key: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash", multiplier: "~0.12x", tag: "1214", enabled: true, multimodal: true, contextWindow: 1048576, maxTokens: 393216, reasoningEfforts: ["low", "high", "max"] },
    { key: "qwen3.8_flash", name: "Qwen3.8 Flash", multiplier: "~0.08x", tag: "", enabled: true, multimodal: false, contextWindow: 1048576, maxTokens: 131072, reasoningEfforts: [] },
  ];
  return recalc({
    providerKey: "lingxi", displayName: "灵犀（WPS）", ready: true, channel: "agent",
    accounts, models,
    catalog: overrides.catalog ?? { source: "live", updatedAt: FIXED_NOW, attemptedAt: FIXED_NOW, error: null },
    lastCheckIn: null,
    config: { enabled: true, autoCheckIn: true, checkInIntervalHours: 6, catalogRefreshSeconds: 600 },
    updatedAt: FIXED_NOW,
  });
}
function recalc(doc) {
  doc.accountCount = doc.accounts.length;
  doc.enabledAccountCount = doc.accounts.filter((a) => a.enabled).length;
  doc.modelCount = doc.models.filter((m) => m.enabled !== false).length;
  doc.catalogModelCount = doc.models.length;
  const enabled = doc.accounts.filter((a) => a.enabled);
  const done = enabled.filter((a) => a.checkinToday?.ok).length;
  const failed = enabled.filter((a) => a.checkinToday && !a.checkinToday.ok).length;
  doc.todayCheckIn = { date: "2026-12-18", enabled: enabled.length, done, failed, pending: Math.max(0, enabled.length - done - failed) };
  return doc;
}

function createFakeServer(initialDoc) {
  let doc = structuredClone(initialDoc);
  const calls = [];
  const mode = { statusFail: false, refreshFail: false, importFail: false, settingsFail: false, settingsDelayMs: 0 };
  let added = 0;
  async function fetchImpl(url, init = {}) {
    const address = String(url);
    let body;
    try { body = init.body ? JSON.parse(init.body) : undefined; } catch { body = undefined; }
    calls.push({ url: address, method: init.method || "GET", headers: init.headers || {}, credentials: init.credentials, body });
    if (address.endsWith("/key")) return jsonResponse({ key: "test-key" });
    if (address.endsWith("/status")) {
      if (mode.statusFail) throw new TypeError("Failed to fetch");
      return jsonResponse(structuredClone(doc));
    }
    if (address.endsWith("/settings")) {
      if (mode.settingsDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mode.settingsDelayMs));
      if (mode.settingsFail) return jsonResponse({ ok: false, code: "settings-save-failed", message: "disk full", ...structuredClone(doc) }, 500);
      doc.config.autoCheckIn = body.autoCheckIn === true;
      return jsonResponse({ ok: true, ...structuredClone(doc) });
    }
    if (address.endsWith("/accounts")) {
      const op = body.op;
      if (op === "importLocal") {
        if (mode.importFail) return jsonResponse({ ok: false, code: "no-readable-sessions", message: "no local sessions" }, 404);
        const existing = doc.accounts.find((a) => a.id === "local-1");
        if (existing) {
          existing.wpsName = "H";
          recalc(doc);
          return jsonResponse({ ok: true, added: 0, updated: 1, results: [{ id: existing.id, name: existing.name, wpsName: "H", added: false, updated: true }], ...structuredClone(doc) });
        }
        const item = { id: "local-1", name: "H", sid: "V02S***d053", wpsName: "H", enabled: true, source: "local", managed: true, cooldown: null, coolingUntil: null, checkinToday: null };
        doc.accounts.push(item);
        recalc(doc);
        return jsonResponse({ ok: true, added: 1, updated: 0, results: [{ id: item.id, name: "H", wpsName: "H", added: true, updated: false }], ...structuredClone(doc) });
      }
      if (op === "add") {
        added += 1;
        const item = { id: "new" + added, name: body.name || "默认名", sid: "wps_…new" + added, enabled: true, source: "file", managed: true, cooldown: null, coolingUntil: null, checkinToday: null };
        doc.accounts.push(item);
        recalc(doc);
        return jsonResponse({ ok: true, id: item.id, name: item.name, added: true, ...structuredClone(doc) });
      }
      const index = doc.accounts.findIndex((a) => a.id === body.accountId);
      if (index < 0) return jsonResponse({ ok: false, code: "account-not-found", message: "not found" }, 400);
      const target = doc.accounts[index];
      if (op === "setEnabled") {
        target.enabled = body.enabled !== false;
        if (target.enabled) { target.cooldown = null; target.coolingUntil = null; }
        recalc(doc);
        return jsonResponse({ ok: true, id: target.id, enabled: target.enabled, ...structuredClone(doc) });
      }
      if (op === "rename") {
        target.name = String(body.name || "").trim();
        return jsonResponse({ ok: true, id: target.id, name: target.name, ...structuredClone(doc) });
      }
      if (op === "remove") {
        doc.accounts.splice(index, 1);
        recalc(doc);
        return jsonResponse({ ok: true, id: target.id, name: target.name, ...structuredClone(doc) });
      }
      if (op === "move") {
        const to = index + (body.direction === "up" ? -1 : 1);
        if (to < 0 || to >= doc.accounts.length) return jsonResponse({ ok: false, code: "cannot-move", message: "edge" }, 400);
        [doc.accounts[index], doc.accounts[to]] = [doc.accounts[to], doc.accounts[index]];
        return jsonResponse({ ok: true, id: target.id, direction: body.direction, ...structuredClone(doc) });
      }
      return jsonResponse({ ok: false, code: "unknown-op", message: "unknown" }, 400);
    }
    if (address.endsWith("/import-local")) {
      if (mode.importFail) return jsonResponse({ ok: false, code: "no-readable-sessions", message: "no local sessions" }, 404);
      const existing = doc.accounts.find((a) => a.id === "local-1");
      if (existing) {
        existing.wpsName = "H";
        recalc(doc);
        return jsonResponse({ ok: true, added: 0, updated: 1, results: [{ id: existing.id, name: existing.name, wpsName: "H", added: false, updated: true }], ...structuredClone(doc) });
      }
      const item = { id: "local-1", name: "H", sid: "V02S***d053", wpsName: "H", enabled: true, source: "local", managed: true, cooldown: null, coolingUntil: null, checkinToday: null };
      doc.accounts.push(item);
      recalc(doc);
      return jsonResponse({ ok: true, added: 1, updated: 0, results: [{ id: item.id, name: "H", wpsName: "H", added: true, updated: false }], ...structuredClone(doc) });
    }
    if (address.endsWith("/models")) {
      if (body.op === "setEnabled") {
        const model = doc.models.find((m) => m.key === body.key);
        if (!model) return jsonResponse({ ok: false, code: "model-not-found", message: "missing" }, 404);
        model.enabled = body.enabled !== false;
        recalc(doc);
        return jsonResponse({ ok: true, key: model.key, name: model.name, enabled: model.enabled, ...structuredClone(doc) });
      }
      if (body.op === "setAll") {
        for (const m of doc.models) m.enabled = body.enabled !== false;
        recalc(doc);
        return jsonResponse({ ok: true, enabled: body.enabled !== false, ...structuredClone(doc) });
      }
      return jsonResponse({ ok: false, code: "unknown-op", message: "unknown" }, 400);
    }
    if (address.endsWith("/refresh")) {
      if (mode.refreshFail) {
        doc.catalog = { ...doc.catalog, attemptedAt: FIXED_NOW + 1000, error: { code: "NETWORK", message: "fetch failed" } };
        return jsonResponse({ ok: false, error: "fetch failed", errorCode: "NETWORK", count: doc.models.length, source: doc.catalog.source, ...structuredClone(doc) });
      }
      doc.catalog = { source: "live", updatedAt: FIXED_NOW + 2000, attemptedAt: FIXED_NOW + 2000, error: null };
      return jsonResponse({ ok: true, count: doc.models.length, source: "live", ...structuredClone(doc) });
    }
    if (address.endsWith("/claim")) {
      const [a, b] = doc.accounts;
      a.checkinToday = { at: FIXED_NOW + 3000, ok: true, message: "领取 1 项", claimed: ["daily_check_in"] };
      if (b) b.checkinToday = { at: FIXED_NOW + 3000, ok: false, message: "签到失败：活动暂不可用", claimed: [] };
      recalc(doc);
      const results = [
        { id: a.id, account: a.name, ok: true, message: "领取 1 项", claimed: ["daily_check_in"], already: false, at: FIXED_NOW + 3000 },
        ...(b ? [{ id: b.id, account: b.name, ok: false, message: "签到失败：活动暂不可用", claimed: [], already: false, at: FIXED_NOW + 3000 }] : []),
      ];
      return jsonResponse({ ok: !b, partial: !!b, results, ...structuredClone(doc) });
    }
    throw new Error("unexpected fetch " + address);
  }
  return { fetchImpl, calls, mode, get doc() { return doc; } };
}

test("settings page renders snapshot, validates/ adds/ toggles/ renames/ moves/ deletes, refreshes and claims", async () => {
  const server = createFakeServer(makeDoc());
  const { mod, runtime, intervals } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  assert.ok(visibleText(runtime.tree).includes("正在读取插件状态"), "loading state before first response");
  await settle(runtime);

  let tree = runtime.tree;
  let text = visibleText(tree);
  assert.ok(text.includes("灵犀（WPS）"));
  assert.ok(text.includes("服务就绪"));
  assert.ok(text.includes("DeepSeek V4.1 Flash"));
  assert.ok(text.includes("~0.12x"));
  assert.ok(text.includes("1214"));
  assert.ok(text.includes("实时目录"));
  assert.ok(text.includes("1/1 启用"));
  assert.ok(text.includes("自动签到已开启 · 每 6 小时检查一次"));
  assert.ok(text.includes("尚未签到"));
  assert.ok(text.includes("手动添加"));
  assert.ok(text.includes("本机导入") === false);
  assert.equal(nodesByClass(tree, "lx-model").length, 2);
  assert.equal(nodesByClass(tree, "lx-account-wrap").length, 1);
  assert.equal(nodesByClass(tree, "lx-loading").length, 0);
  assert.equal(intervals.filter((x) => x.ms === 15000).length, 1, "visibility-aware 15s poll registered");

  const statusCall = server.calls.find((c) => c.url.endsWith("/status"));
  assert.equal(statusCall.credentials, "same-origin");
  assert.equal(addToggle(tree).props["aria-expanded"], "false");
  assert.equal(oneByClassSafe(tree, "lx-add"), undefined);
  await click(addToggle(tree), runtime);
  tree = runtime.tree;
  const addForm = oneByClass(tree, "lx-add");
  assert.equal(addForm.type, "form");
  const sidInput = findOne(tree, (n) => n.type === "input" && n.props.id === "lx-add-sid");
  assert.equal(sidInput.props.type, "password");
  assert.equal(sidInput.props.autoComplete, "off");
  const eye = buttonByAria(tree, "显示凭据");
  assert.equal(eye.props["aria-pressed"], "false");
  await click(eye, runtime);
  tree = runtime.tree;
  assert.equal(findOne(tree, (n) => n.type === "input" && n.props.id === "lx-add-sid").props.type, "text");
  assert.equal(buttonByAria(tree, "隐藏凭据").props["aria-pressed"], "true");

  // empty submit → field-level alert, no network call
  const addCallsBefore = server.calls.filter((c) => c.url.endsWith("/accounts")).length;
  await oneByClass(tree, "lx-add").props.onSubmit({ preventDefault() {} });
  await settle(runtime);
  tree = runtime.tree;
  assert.ok(visibleText(oneByClass(tree, "lx-field-error")).includes("请填写 wps_sid"));
  assert.equal(findOne(tree, (n) => n.props.id === "lx-add-sid").props["aria-invalid"], "true");
  assert.equal(server.calls.filter((c) => c.url.endsWith("/accounts")).length, addCallsBefore);

  // fill and add
  await change(findOne(runtime.tree, (n) => n.type === "input" && n.props.id === "lx-add-name"), "备用", runtime);
  await change(findOne(runtime.tree, (n) => n.type === "input" && n.props.id === "lx-add-sid"), "V02S-NEW-SECRET", runtime);
  await oneByClass(runtime.tree, "lx-add").props.onSubmit({ preventDefault() {} });
  await settle(runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  assert.ok(text.includes("已添加账号「备用」"));
  assert.deepEqual(nodesByClass(tree, "lx-account-name").map(visibleText), ["主账号", "备用"]);
  assert.equal(oneByClassSafe(tree, "lx-add"), undefined, "successful add collapses the form");
  assert.equal(runtime.getFocus()?.label, "添加账号", "focus returns to the visible Add account toggle");
  await click(addToggle(tree), runtime);
  tree = runtime.tree;
  assert.equal(findOne(tree, (n) => n.props.id === "lx-add-sid").props.value, "");
  assert.equal(findOne(tree, (n) => n.props.id === "lx-add-name").props.value, "");
  assert.ok(!visibleText(tree).includes("V02S-NEW-SECRET"), "secret sid must never be rendered");
  assert.equal(nodesByClass(tree, "lx-account-wrap").length, 2);
  const addCall = server.calls.filter((c) => c.url.endsWith("/accounts")).at(-1);
  assert.equal(addCall.headers["x-lingxi-connect-key"], "test-key");
  assert.equal(addCall.body.op, "add");
  assert.equal(addCall.body.sid, "V02S-NEW-SECRET");
  assert.equal(addCall.credentials, "same-origin");
  assert.equal(server.calls.filter((c) => c.url.endsWith("/key")).length, 1, "key cached");
  // toggle disable / enable
  assert.equal(switchFor(tree, "主账号").props["aria-label"], "启用 主账号", "switch name stays stable while checked state changes");
  assert.equal(switchFor(tree, "主账号").props["aria-checked"], "true");
  await click(switchFor(tree, "主账号"), runtime);
  await tick();
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("已停用账号「主账号」"));
  assert.equal(switchFor(tree, "主账号").props["aria-checked"], "false");
  assert.equal(switchFor(tree, "主账号").props["aria-label"], "启用 主账号");
  assert.equal(findOne(tree, (n) => hasClass(n, "lx-account-wrap") && visibleText(n).includes("主账号")).props["data-disabled"], "true");
  assert.equal(runtime.getFocus()?.label, "启用 主账号", "focus returns to the switch after toggling");
  await click(switchFor(tree, "主账号"), runtime);
  await tick();
  assert.equal(switchFor(runtime.tree, "主账号").props["aria-checked"], "true");
  assert.equal(runtime.getFocus()?.label, "启用 主账号");

  // reorder: "备用" starts second, can move up; first account can't move up
  assert.equal(buttonByAria(runtime.tree, "上移 主账号").props.disabled, true);
  assert.equal(buttonByAria(runtime.tree, "下移 备用").props.disabled, true);
  await click(buttonByAria(runtime.tree, "上移 备用"), runtime);
  await new Promise((resolve) => setTimeout(resolve, 15));
  tree = runtime.tree;
  assert.deepEqual(nodesByClass(tree, "lx-account-name").map(visibleText), ["备用", "主账号"]);
  assert.equal(server.doc.accounts[0].name, "备用");
  assert.equal(server.doc.accounts[1].name, "主账号");
  assert.equal(runtime.getFocus()?.label, "下移 备用", "focus flips to the still-enabled arrow at the boundary");

  // rename: Escape cancels and returns focus to the edit trigger
  await click(buttonByAria(runtime.tree, "重命名 主账号"), runtime);
  tree = runtime.tree;
  assert.equal(runtime.getFocus()?.label, "备注名", "edit input auto-focused");
  oneByClass(tree, "lx-rename").props.onKeyDown({ key: "Escape", preventDefault() {} });
  await settle(runtime);
  await new Promise((resolve) => setTimeout(resolve, 15));
  tree = runtime.tree;
  assert.equal(oneByClassSafe(tree, "lx-rename"), undefined);
  assert.equal(runtime.getFocus()?.label, "重命名 主账号");

  // rename validation and success
  await click(buttonByAria(tree, "重命名 主账号"), runtime);
  tree = runtime.tree;
  assert.equal(runtime.getFocus()?.label, "备注名", "edit input auto-focused again");
  let renameInput = findOne(tree, (n) => n.type === "input" && n.props["aria-label"] === "备注名");
  assert.equal(renameInput.props.value, "主账号");
  await change(renameInput, "   ", runtime);
  const renameForm = oneByClass(runtime.tree, "lx-rename");
  const saveBtn = allNodes(renameForm).find((n) => n.type === "button" && visibleText(n) === "保存");
  assert.equal(saveBtn.props.disabled, false, "Save stays clickable so empty value can be validated inline");
  await renameForm.props.onSubmit({ preventDefault() {} });
  tree = runtime.tree;
  assert.ok(visibleText(oneByClass(tree, "lx-row-err")).includes("备注名不能为空"));
  renameInput = findOne(tree, (n) => n.type === "input" && n.props["aria-label"] === "备注名");
  assert.equal(renameInput.props["aria-invalid"], "true");
  assert.ok(String(renameInput.props["aria-describedby"] || "").startsWith("lx-rename-error-"));
  await change(renameInput, "新主号", runtime);
  await oneByClass(runtime.tree, "lx-rename").props.onSubmit({ preventDefault() {} });
  await settle(runtime);
  await new Promise((resolve) => setTimeout(resolve, 15));
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("已更新账号备注「新主号」"));
  assert.deepEqual(nodesByClass(tree, "lx-account-name").map(visibleText), ["备用", "新主号"]);
  assert.equal(runtime.getFocus()?.label, "重命名 新主号", "focus returns to edit trigger after save");

  // refresh failure → clear error notice + stale warning on live catalog (does not silently claim success)
  server.mode.refreshFail = true;
  await click(findOne(runtime.tree, (n) => n.type === "button" && visibleText(n).includes("刷新模型目录")), runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  assert.ok(text.includes("无法连接灵犀云端，请检查网络后重试。"));
  assert.ok(text.includes("刷新失败，仍显示上次成功目录"));
  assert.ok(text.includes("DeepSeek V4.1 Flash"), "last good models remain visible");
  server.mode.refreshFail = false;
  const refreshCall = server.calls.filter((c) => c.url.endsWith("/refresh")).at(-1);
  assert.equal(refreshCall.headers["x-lingxi-connect-key"], "test-key");
  assert.equal(runtime.getFocus()?.label, "lx-btn sm", "refresh button gets focus back after its request");

  // claim partial outcome: warn summary + per-account details in today list
  await click(findOne(runtime.tree, (n) => n.type === "button" && visibleText(n).includes("立即签到")), runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  assert.ok(text.includes("已完成部分签到，1 个账号失败"));
  assert.ok(text.includes("已领取 1 项"));
  assert.ok(text.includes("签到失败：活动暂不可用"));
  assert.ok(text.includes("上游原因：签到失败：活动暂不可用"));
  assert.ok(text.includes("1 / 2 已完成，1 个失败"));
  const checks = nodesByClass(tree, "lx-check-row");
  assert.deepEqual(checks.map((n) => n.props["data-state"]), ["ok", "err"], "list follows account order (备用 ok, 新主号 failed)");
  const claimCall = server.calls.filter((c) => c.url.endsWith("/claim")).at(-1);
  assert.equal(claimCall.headers["x-lingxi-connect-key"], "test-key");
  assert.equal(runtime.getFocus()?.label, "lx-btn primary", "claim button gets focus back after its request");

  // delete confirmation: cancel keeps account and restores focus to delete button
  await click(buttonByAria(runtime.tree, "删除 备用"), runtime);
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("删除账号「备用」？"));
  assert.ok(visibleText(tree).includes("只移除本机保存的凭据，不影响灵犀账号。"));
  assert.equal(runtime.getFocus()?.label, "lx-btn sm lx-confirm-cancel", "opening confirmation focuses Cancel, not the destructive button");
  let confirmStrip = oneByClass(tree, "lx-confirm");
  const cancelBtn = allNodes(confirmStrip).find((n) => n.type === "button" && visibleText(n) === "取消");
  await click(cancelBtn, runtime);
  await new Promise((resolve) => setTimeout(resolve, 15));
  tree = runtime.tree;
  assert.equal(oneByClassSafe(tree, "lx-confirm"), undefined);
  assert.ok(visibleText(tree).includes("备用"), "cancel keeps the account");
  assert.equal(runtime.getFocus()?.label, "删除 备用", "cancel returns focus to delete button");

  // Escape also cancels the inline confirmation
  await click(buttonByAria(runtime.tree, "删除 备用"), runtime);
  oneByClass(runtime.tree, "lx-confirm").props.onKeyDown({ key: "Escape", preventDefault() {} });
  await settle(runtime);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(oneByClassSafe(runtime.tree, "lx-confirm"), undefined);
  assert.equal(server.doc.accounts.length, 2);

  // confirm deletion
  await click(buttonByAria(runtime.tree, "删除 备用"), runtime);
  confirmStrip = oneByClass(runtime.tree, "lx-confirm");
  const confirmBtn = allNodes(confirmStrip).find((n) => n.type === "button" && visibleText(n) === "确认删除");
  await click(confirmBtn, runtime);
  await new Promise((resolve) => setTimeout(resolve, 15));
  tree = runtime.tree;
  text = visibleText(tree);
  assert.ok(text.includes("已删除账号「备用」"));
  assert.ok(!nodesByClass(tree, "lx-account-name").some((n) => visibleText(n) === "备用"));
  assert.deepEqual(nodesByClass(tree, "lx-account-name").map(visibleText), ["新主号"]);
  assert.equal(server.doc.accounts.length, 1);
  assert.equal(oneByClassSafe(tree, "lx-confirm"), undefined);
  assert.equal(nodesByClass(tree, "lx-check-row").length, 1);
  assert.equal(runtime.getFocus()?.label, "删除 新主号", "after deletion focus moves to the next row's delete button");
  runtime.unmount();
});

function oneByClassSafe(tree, cls) {
  const list = nodesByClass(tree, cls);
  return list.length === 1 ? list[0] : undefined;
}

test("English locale follows host t and avoids mixed Chinese labels", async () => {
  const server = createFakeServer(makeDoc({ accounts: [], models: [] }));
  const { mod, runtime } = loadClient(server.fetchImpl, "en-US");
  runtime.mount(runtime.react.createElement(mod.Card, { t: (key) => mod.STRINGS.en[key] ?? key }));
  await settle(runtime);
  const text = visibleText(runtime.tree);
  assert.ok(text.includes("Lingxi (WPS)"));
  assert.ok(text.includes("Add an account"));
  assert.ok(text.includes("No accounts yet"));
  assert.ok(text.includes("Add account"));
  assert.ok(text.includes("Check in now"));
  assert.ok(text.includes("No enabled accounts"));
  assert.ok(text.includes("Add or enable an account to see the available models."));
  assert.ok(!text.includes("灵犀（WPS）"));
  assert.ok(!text.includes("立即签到"));
  assert.equal(visibleText(runtime.tree).includes("自动签到"), false);
  runtime.unmount();
});

test("initial network failure shows error panel; retry recovers; later poll failure keeps stale data with banner", async () => {
  const server = createFakeServer(makeDoc());
  server.mode.statusFail = true;
  const { mod, runtime, intervals, sandbox } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);
  let tree = runtime.tree;
  assert.ok(visibleText(tree).includes("无法读取插件状态"));
  assert.ok(visibleText(tree).includes("无法连接插件服务，请确认 DSH 正在运行后重试。"));
  assert.equal(nodesByClass(tree, "lx-error-panel").length, 1);
  assert.equal(nodesByClass(tree, "lx-loading").length, 0);

  server.mode.statusFail = false;
  const retry = findOne(tree, (n) => n.type === "button" && visibleText(n) === "重试");
  await click(retry, runtime);
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("DeepSeek V4.1 Flash"));
  assert.equal(nodesByClass(tree, "lx-error-panel").length, 0);

  server.mode.statusFail = true;
  const poll = intervals.find((x) => x.ms === 15000);
  assert.ok(poll && poll.active);
  poll.fn();
  await settle(runtime);
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("状态刷新失败，当前显示的是上次数据"));
  assert.ok(visibleText(tree).includes("DeepSeek V4.1 Flash"), "cached snapshot remains visible after poll failure");
  assert.equal(nodesByClass(tree, "lx-error-panel").length, 0);
  assert.equal(visibleText(tree).includes("状态离线"), true);

  server.mode.statusFail = false;
  const staleRetry = nodesByClass(tree, "lx-stale")[0].children.find((n) => n.type === "button");
  await click(staleRetry, runtime);
  tree = runtime.tree;
  assert.equal(nodesByClass(tree, "lx-stale").length, 0);
  assert.ok(visibleText(tree).includes("服务就绪"));
  // visibility hidden skips polls
  sandbox.document = { visibilityState: "hidden", addEventListener() {}, removeEventListener() {} };
  const before = server.calls.filter((c) => c.url.endsWith("/status")).length;
  poll.fn();
  await settle(runtime);
  assert.equal(server.calls.filter((c) => c.url.endsWith("/status")).length, before);
  delete sandbox.document;
  runtime.unmount();
});

test("failed add shows localized account error from HTTP body and keeps the entered sid for correction", async () => {
  const server = createFakeServer(makeDoc());
  const originalFetch = server.fetchImpl;
  const { mod, runtime } = loadClient(async (url, init) => {
    if (String(url).endsWith("/accounts")) {
      return jsonResponse({ ok: false, code: "AUTH", message: "凭据无效或已过期：用户无权限" }, 400);
    }
    return originalFetch(url, init);
  });
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);
  await click(addToggle(runtime.tree), runtime);
  await change(findOne(runtime.tree, (n) => n.props.id === "lx-add-sid"), "BAD-SID", runtime);
  await oneByClass(runtime.tree, "lx-add").props.onSubmit({ preventDefault() {} });
  await settle(runtime);
  await tick();
  const tree = runtime.tree;
  const fieldError = oneByClass(tree, "lx-field-error");
  assert.ok(visibleText(fieldError).includes("凭据无效或已过期，请更新后重试。"));
  const sidInput = findOne(tree, (n) => n.props.id === "lx-add-sid");
  assert.equal(sidInput.props.value, "BAD-SID");
  assert.equal(sidInput.props["aria-invalid"], "true");
  assert.equal(sidInput.props["aria-describedby"], "lx-sid-error lx-sid-help");
  assert.equal(fieldError.props.role, "alert");
  assert.equal(runtime.getFocus()?.label, "lx-add-sid", "SID input receives focus on server-side add failure");
  assert.equal(nodesByClass(tree, "lx-notice").length, 0, "add failure stays at the field instead of the far-away top notice");
  assert.equal(nodesByClass(tree, "lx-account-wrap").length, 1);
  runtime.unmount();
});

test("a pool with accounts but none enabled is shown as all-paused, not as no accounts", async () => {
  const paused = { id: "acc1", name: "主账号", sid: "wps_…a1b2", enabled: false, source: "file", managed: true, coolingUntil: null, cooldown: null, checkinToday: null };
  const server = createFakeServer(makeDoc({ accounts: [paused], models: [] }));
  const { mod, runtime } = loadClient(server.fetchImpl, "en-US");
  runtime.mount(runtime.react.createElement(mod.Card, { t: (key) => mod.STRINGS.en[key] ?? key }));
  await settle(runtime);
  const text = visibleText(runtime.tree);
  assert.ok(text.includes("All accounts paused"));
  assert.ok(!text.includes("Add an account"));
  assert.ok(text.includes("0/1 enabled"));
  assert.ok(text.includes("No enabled accounts"));
  runtime.unmount();
});

test("automatic check-in switch persists without optimistic toggling and keeps keyboard focus", async () => {
  const server = createFakeServer(makeDoc());
  const { mod, runtime } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);
  const autoSwitch = () => findOne(runtime.tree, (n) => n.type === "button" && n.props.role === "switch" && n.props["aria-label"] === "自动签到");
  assert.equal(autoSwitch().props["aria-checked"], "true");

  await click(autoSwitch(), runtime);
  await tick();
  assert.equal(server.doc.config.autoCheckIn, false);
  assert.equal(autoSwitch().props["aria-checked"], "false");
  assert.ok(visibleText(runtime.tree).includes("自动签到已关闭"));
  assert.deepEqual(server.calls.filter((c) => c.url.endsWith("/settings")).at(-1).body, { autoCheckIn: false });
  assert.equal(runtime.getFocus()?.label, "自动签到");

  await click(autoSwitch(), runtime);
  await tick();
  assert.equal(server.doc.config.autoCheckIn, true);
  assert.equal(autoSwitch().props["aria-checked"], "true");
  assert.deepEqual(server.calls.filter((c) => c.url.endsWith("/settings")).map((c) => c.body), [{ autoCheckIn: false }, { autoCheckIn: true }]);
  runtime.unmount();
});

test("automatic check-in switch exposes pending, blocks duplicate submits, and reports save failure", async () => {
  const server = createFakeServer(makeDoc());
  server.mode.settingsDelayMs = 25;
  const { mod, runtime } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);
  const autoSwitch = () => findOne(runtime.tree, (n) => n.type === "button" && n.props.role === "switch" && n.props["aria-label"] === "自动签到");

  const pendingClick = click(autoSwitch(), runtime);
  await pendingClick;
  assert.equal(autoSwitch().props.disabled, true);
  assert.equal(autoSwitch().props["aria-busy"], "true");
  assert.ok(visibleText(runtime.tree).includes("保存中…"));
  autoSwitch().props.onClick();
  autoSwitch().props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await settle(runtime);
  assert.equal(server.calls.filter((c) => c.url.endsWith("/settings")).length, 1);
  assert.equal(autoSwitch().props["aria-checked"], "false");

  server.mode.settingsDelayMs = 0;
  server.mode.settingsFail = true;
  await click(autoSwitch(), runtime);
  await tick();
  assert.equal(server.doc.config.autoCheckIn, false);
  assert.equal(autoSwitch().props["aria-checked"], "false");
  assert.ok(visibleText(runtime.tree).includes("自动签到设置未能保存到本机"));
  assert.ok(!visibleText(runtime.tree).includes("灵犀上游服务异常"));
  runtime.unmount();
});

test("model checkboxes toggle/all-select/clear with focus recovery, and local Lingxi import shows WPS names", async () => {
  const server = createFakeServer(makeDoc());
  const { mod, runtime } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);
  let tree = runtime.tree;
  let text = visibleText(tree);
  assert.ok(text.includes("WPS 账号：WPS_MAIN"), "account row should identify which WPS account the sid belongs to");
  let checks = allNodes(tree).filter((n) => n.type === "input" && n.props.type === "checkbox");
  assert.equal(checks.length, 2);
  assert.deepEqual(checks.map((c) => c.props.checked), [true, true]);
  assert.deepEqual(checks.map((c) => c.props["aria-label"]), ["启用模型 DeepSeek V4.1 Flash", "启用模型 Qwen3.8 Flash"]);
  assert.ok(text.includes("已启用 2 / 共 2 个模型"));
  assert.ok(text.includes("实时目录"));
  assert.equal(allNodes(tree).filter((n) => n.props?.["data-kind"] === "image").length, 1);
  assert.ok(text.includes("支持图片"));

  // uncheck the second model: persisted via POST /models, row stays visible but unchecked/off-styled
  checks[1].props.onChange({ target: { checked: false } });
  await settle(runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  checks = allNodes(tree).filter((n) => n.type === "input" && n.props.type === "checkbox");
  assert.deepEqual(checks.map((c) => c.props.checked), [true, false]);
  assert.equal(server.doc.models[1].enabled, false);
  assert.ok(text.includes("已启用 1 / 共 2 个模型"));
  assert.ok(text.includes("实时目录"));
  const offCard = findOne(tree, (n) => hasClass(n, "lx-model") && visibleText(n).includes("Qwen3.8 Flash"));
  assert.equal(offCard.props["data-enabled"], "false");
  assert.equal(offCard.type, "label");
  assert.equal(runtime.getFocus()?.label, "启用模型 Qwen3.8 Flash", "focus stays on the checkbox after it is re-enabled");
  const modelCall = server.calls.filter((c) => c.url.endsWith("/models")).at(-1);
  assert.equal(modelCall.method, "POST");
  assert.equal(modelCall.headers["x-lingxi-connect-key"], "test-key");
  assert.deepEqual(modelCall.body, { op: "setEnabled", key: "qwen3.8_flash", enabled: false });

  // clear all: warning shown, notice shown, all checkboxes unchecked
  await click(findOne(runtime.tree, (n) => n.type === "button" && visibleText(n) === "全不选"), runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  checks = allNodes(tree).filter((n) => n.type === "input" && n.props.type === "checkbox");
  assert.deepEqual(checks.map((c) => c.props.checked), [false, false]);
  assert.ok(text.includes("已取消勾选全部模型"));
  assert.ok(text.includes("当前没有勾选任何模型"));
  assert.ok(text.includes("已启用 0 / 共 2 个模型"));
  assert.equal(runtime.getFocus()?.label, "lx-btn sm");
  assert.deepEqual(server.calls.filter((c) => c.url.endsWith("/models")).at(-1).body, { op: "setAll", enabled: false });

  // select all again
  await click(findOne(runtime.tree, (n) => n.type === "button" && visibleText(n) === "全选"), runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  checks = allNodes(tree).filter((n) => n.type === "input" && n.props.type === "checkbox");
  assert.deepEqual(checks.map((c) => c.props.checked), [true, true]);
  assert.ok(text.includes("已启用全部 2 个模型"));
  assert.ok(!text.includes("当前没有勾选任何模型"));
  assert.deepEqual(server.calls.filter((c) => c.url.endsWith("/models")).at(-1).body, { op: "setAll", enabled: true });

  // local import identifies a session by WPS profile name, not raw sid
  await click(addToggle(runtime.tree), runtime);
  const importBtn = () => findOne(runtime.tree, (n) => n.type === "button" && visibleText(n).includes("读取本机灵犀当前登录"));
  assert.ok(importBtn(), "local Lingxi import button should exist");
  await click(importBtn(), runtime);
  await tick();
  tree = runtime.tree;
  text = visibleText(tree);
  assert.ok(text.includes("已读取本机灵犀登录：新增 1 个，更新 0 个（H）"));
  assert.deepEqual(nodesByClass(tree, "lx-account-name").map(visibleText), ["主账号", "H"]);
  assert.ok(text.includes("WPS 账号：H"));
  assert.ok(text.includes("本机灵犀"));
  assert.ok(!text.includes("wps_sid=V02S"));
  const importCall = server.calls.filter((c) => c.url.endsWith("/import-local")).at(-1);
  assert.equal(importCall.headers["x-lingxi-connect-key"], "test-key");
  assert.equal(runtime.getFocus()?.label, "lx-btn sm");
  await click(importBtn(), runtime);
  await tick();
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("已读取本机灵犀登录：新增 0 个，更新 1 个（H）"));
  assert.equal(server.doc.accounts.length, 2);

  // failure message is localized at the account panel while form stays usable
  server.mode.importFail = true;
  await click(importBtn(), runtime);
  await tick();
  tree = runtime.tree;
  assert.ok(visibleText(tree).includes("没能读取到本机灵犀登录数据；请确认已登录新版灵犀，或客户端占用导致读取失败。"));
  assert.equal(server.doc.accounts.length, 2);
  runtime.unmount();
});

test("account/model tabs keep local state, support keyboard navigation, and search filters only the model view", async () => {
  const server = createFakeServer(makeDoc());
  const { mod, runtime } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);

  const tab = (id) => findOne(runtime.tree, (n) => n.type === "button" && n.props.id === `lx-tab-${id}`);
  const panel = (id) => findOne(runtime.tree, (n) => n.props?.id === `lx-panel-${id}`);
  assert.equal(tab("accounts").props["aria-selected"], "true");
  assert.equal(tab("accounts").props.tabIndex, 0);
  assert.equal(tab("models").props.tabIndex, -1);
  assert.equal(panel("accounts").props.hidden, false);
  assert.equal(panel("models").props.hidden, true);

  // 非活动面板仅 hidden，不卸载：账号重命名草稿切栏后仍在。
  await click(buttonByAria(runtime.tree, "重命名 主账号"), runtime);
  await change(findOne(runtime.tree, (n) => n.type === "input" && n.props["aria-label"] === "备注名"), "未提交草稿", runtime);
  await click(tab("models"), runtime);
  assert.equal(panel("accounts").props.hidden, true);
  assert.equal(panel("models").props.hidden, false);
  await click(tab("accounts"), runtime);
  assert.equal(findOne(runtime.tree, (n) => n.type === "input" && n.props["aria-label"] === "备注名").props.value, "未提交草稿");

  // 方向键移动并选中，Home 回到第一项。
  oneByClass(runtime.tree, "lx-tabs").props.onKeyDown({ key: "ArrowRight", preventDefault() {} });
  await settle(runtime);
  assert.equal(tab("models").props["aria-selected"], "true");
  assert.equal(tab("models").props.tabIndex, 0);
  assert.equal(panel("models").props.hidden, false);

  const search = () => findOne(runtime.tree, (n) => n.type === "input" && n.props.type === "search");
  await change(search(), "qwen", runtime);
  assert.equal(nodesByClass(runtime.tree, "lx-model").length, 1);
  assert.ok(visibleText(oneByClass(runtime.tree, "lx-model")).includes("Qwen3.8 Flash"));
  await change(search(), "no-such-model", runtime);
  assert.equal(nodesByClass(runtime.tree, "lx-model").length, 0);
  assert.ok(visibleText(runtime.tree).includes("没有匹配的模型"));

  // 即使搜索无结果，全不选仍作用于完整目录，而非空的筛选结果。
  await click(findOne(runtime.tree, (n) => n.type === "button" && visibleText(n) === "全不选"), runtime);
  assert.deepEqual(server.doc.models.map((model) => model.enabled), [false, false]);
  await change(search(), "", runtime);
  assert.equal(nodesByClass(runtime.tree, "lx-model").length, 2);

  oneByClass(runtime.tree, "lx-tabs").props.onKeyDown({ key: "Home", preventDefault() {} });
  await settle(runtime);
  assert.equal(tab("accounts").props["aria-selected"], "true");
  assert.equal(panel("accounts").props.hidden, false);
  runtime.unmount();
});

test("add account panel collapses without losing drafts and restores focus to its toggle", async () => {
  const server = createFakeServer(makeDoc());
  const { mod, runtime } = loadClient(server.fetchImpl);
  runtime.mount(runtime.react.createElement(mod.Card, {}));
  await settle(runtime);

  assert.equal(addToggle(runtime.tree).props["aria-expanded"], "false");
  assert.equal(addToggle(runtime.tree).props["aria-controls"], undefined);
  assert.equal(oneByClassSafe(runtime.tree, "lx-add"), undefined);
  await click(addToggle(runtime.tree), runtime);
  assert.equal(addToggle(runtime.tree).props["aria-expanded"], "true");
  assert.equal(addToggle(runtime.tree).props["aria-controls"], "lx-add-form");
  assert.equal(oneByClass(runtime.tree, "lx-add").props.id, "lx-add-form");
  await change(findOne(runtime.tree, (n) => n.props.id === "lx-add-name"), "稍后继续", runtime);

  const form = oneByClass(runtime.tree, "lx-add");
  const cancel = allNodes(form).find((n) => n.type === "button" && visibleText(n) === "取消");
  await click(cancel, runtime);
  await tick();
  assert.equal(addToggle(runtime.tree).props["aria-expanded"], "false");
  assert.equal(oneByClassSafe(runtime.tree, "lx-add"), undefined);
  assert.equal(runtime.getFocus()?.label, "添加账号");

  await click(addToggle(runtime.tree), runtime);
  assert.equal(findOne(runtime.tree, (n) => n.props.id === "lx-add-name").props.value, "稍后继续");
  runtime.unmount();
});
