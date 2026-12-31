/**
 * dsh-connect-lingxi · Web 半边（设置 → 灵犀（WPS）页）。
 *
 * 契约（对当前宿主核对）：`window.__ModuleLoader__.load({ id, factory })`，`id` = 包名；
 * factory 返回带 `Symbol.toStringTag = "Module"` 的 module.exports；`slots.inject` 的回调
 * 在 apply() 返回后才执行，所以每个贡献都两层 guard，避免一处失败把整页变红条。
 *
 * 数据通道（同源 fetch，必须带 credentials: "same-origin"）：
 *   GET  /plugins/dsh-connect-lingxi/status   只读状态（账号、目录、签到、配置）
 *   GET  /plugins/dsh-connect-lingxi/key      进程内 key（写路由用）
 *   POST /plugins/dsh-connect-lingxi/accounts {op:"add"|"remove"|"setEnabled"|"rename"|"move"}
 *   POST /plugins/dsh-connect-lingxi/refresh  重拉模型目录
 *   POST /plugins/dsh-connect-lingxi/claim    立即签到
 *   POST /plugins/dsh-connect-lingxi/settings 自动签到开关（持久化）
 *
 * 界面只用宿主 `--dsw-alias-*` 主题令牌，不写死浅色/深色；按钮用「品牌色描边 + 淡品牌底」
 * 而不是「实心品牌底 + 白字」，因为深色主题下 brand-primary 是浅色，白字会看不见。
 */

window.__ModuleLoader__.load({
  id: "@hjf2687/dsh-connect-lingxi",
  factory: (require) => {
    var module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const react = require("react");
    const h = react.createElement;

    const BUNDLE_NAME = "dsh-connect-lingxi";
    const NAMESPACE = "settings.lingxi";
    const BASE = `/plugins/${BUNDLE_NAME}`;
    const STATUS_PATH = `${BASE}/status`;
    const KEY_PATH = `${BASE}/key`;
    const ACCOUNTS_PATH = `${BASE}/accounts`;
    const REFRESH_PATH = `${BASE}/refresh`;
    const CLAIM_PATH = `${BASE}/claim`;
    const SETTINGS_PATH = `${BASE}/settings`;
    const MODELS_PATH = `${BASE}/models`;
    const IMPORT_LOCAL_PATH = `${BASE}/import-local`;
    const KEY_HEADER = "x-lingxi-connect-key";
    const SECTION_ID = "dsh-connect-lingxi";
    const POLL_MS = 15000;

    const ICON_SVG =
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 36 36" fill="none">' +
      '<defs>' +
      '<linearGradient id="lx-ring" x1="5" y1="8" x2="30" y2="30" gradientUnits="userSpaceOnUse"><stop stop-color="#3B57E8"/><stop offset="1" stop-color="#0C8FD9"/></linearGradient>' +
      '<linearGradient id="lx-spark" x1="25" y1="4" x2="31" y2="11" gradientUnits="userSpaceOnUse"><stop stop-color="#FFC24D"/><stop offset="1" stop-color="#F79A2B"/></linearGradient>' +
      '<mask id="lx-cut-top" maskUnits="userSpaceOnUse" x="0" y="0" width="36" height="36"><rect width="36" height="36" fill="#fff"/><path d="M14.48 11.54A7.5 7.5 0 0 1 18.91 14.75" fill="none" stroke="#000" stroke-width="5.4"/></mask>' +
      '<mask id="lx-cut-bottom" maskUnits="userSpaceOnUse" x="0" y="0" width="36" height="36"><rect width="36" height="36" fill="#fff"/><path d="M19.52 26.06A7.5 7.5 0 0 1 15.09 22.85" fill="none" stroke="#000" stroke-width="5.4"/></mask>' +
      '</defs>' +
      '<circle cx="21.4" cy="18.8" r="7.5" stroke="url(#lx-ring)" stroke-width="3.1" mask="url(#lx-cut-top)"/>' +
      '<circle cx="12.6" cy="18.8" r="7.5" stroke="url(#lx-ring)" stroke-width="3.1" mask="url(#lx-cut-bottom)"/>' +
      '<path d="M28.3 3.4Q28.3 7 31.6 7Q28.3 7 28.3 10.6Q28.3 7 25 7Q28.3 7 28.3 3.4Z" fill="url(#lx-spark)"/></svg>';
    const ICON_URL = "data:image/svg+xml," + encodeURIComponent(ICON_SVG);

    // ── 文案（注册到宿主 locale 命名空间；组件内用宿主注入的 props.t） ────────
    const zh = {
      navLabel: "灵犀",
      title: "灵犀（WPS）",
      subtitle: "用本机登录凭据直连灵犀云端，无需启动客户端。",
      statusReady: "服务就绪",
      statusNoAccount: "待添加账号",
      statusAllDisabled: "账号已全部停用",
      statusStarting: "正在启动…",
      statusOffline: "状态离线",
      loading: "正在读取插件状态…",
      loadFailedTitle: "无法读取插件状态",
      retry: "重试",
      retrying: "重试中…",
      staleNote: "状态刷新失败，当前显示的是上次数据：{message}",
      errNetwork: "无法连接插件服务，请确认 DSH 正在运行后重试。",
      errUpstream: "灵犀上游服务异常，请稍后重试。",
      errGeneric: "操作失败：{message}",

      statAccounts: "账号",
      statModels: "模型",
      statToday: "今日签到",
      accountsHintEnabled: "已启用 {enabled} / 共 {total}",
      accountsHintNone: "尚未添加账号",
      modelsHintLive: "实时目录 · 已启用 {enabled}/{total}",
      modelsHintFallback: "兜底目录 · 已启用 {enabled}/{total}",
      modelsHintNoAccount: "启用账号后显示",
      todayDone: "已签到",
      todayPending: "待签到",
      todayFailed: "有失败",
      todayNone: "—",
      todayHintAll: "{done} / {total} 个账号已完成",
      todayHintSomeDone: "{done} / {total} 个账号已完成",
      todayHintSomeFailed: "{done} / {total} 已完成，{failed} 个失败",
      todayHintNone: "暂无启用的账号",
      todayHintPendingAuto: "等待自动检查，也可以手动签到",
      todayHintPendingOff: "自动签到已关闭，可手动签到",
      tabAccounts: "账号",
      tabModels: "模型",

      accountsTitle: "账号池",
      accountsPill: "{enabled}/{total} 启用",
      accountsOrderHint: "从上到下按顺序优先使用；冷却中的账号自动靠后。",
      moveUp: "上移 {name}",
      moveDown: "下移 {name}",
      editAccount: "重命名 {name}",
      deleteAccount: "删除 {name}",
      enableAccount: "启用 {name}",
      disableAccount: "停用 {name}",
      switchAria: "启用 {name}",
      sourceClient: "本机导入",
      sourceFile: "手动添加",
      sourceLocal: "本机灵犀",
      sourceEnv: "环境变量 · 只读",
      wpsAccountLabel: "WPS 账号：{name}",
      statusEnabled: "已启用",
      statusDisabled: "已停用",
      coolingBadge: "{reason} · {time}",
      reason_AUTH: "登录态失效",
      reason_QUOTA: "额度不足",
      reason_RATE_LIMIT: "触发限流",
      reason_TIMEOUT: "请求超时",
      reason_NETWORK: "网络异常",
      reason_UPSTREAM_ERROR: "上游异常",
      reason_FORBIDDEN: "无权访问",
      reason_ENTITLEMENT_MISSING: "缺少权益",
      reason_unknown: "冷却中",
      soon: "即将恢复",
      minsLater: "约 {n} 分钟后恢复",
      hoursLater: "约 {n} 小时后恢复",
      daysLater: "约 {n} 天后恢复",
      renameAria: "备注名",
      save: "保存",
      cancel: "取消",
      nameEmpty: "备注名不能为空",
      updatedNameOk: "已更新账号备注「{name}」",
      deleteConfirm: "删除账号「{name}」？",
      deleteHint: "只移除本机保存的凭据，不影响灵犀账号。",
      confirmDelete: "确认删除",
      deletedOk: "已删除账号「{name}」",
      accountEnabledOk: "已启用账号「{name}」",
      accountDisabledOk: "已停用账号「{name}」",

      emptyTitle: "还没有账号",
      emptyText: "首次启动会尝试导入旧版本机登录态；也可以展开下方“添加账号”，读取本机灵犀当前登录或手动添加。",
      addTitle: "添加账号",
      addDesc: "添加前会先验证凭据，只保存在本机；再次添加同一 wps_sid 会启用该账号并保留原备注名。",
      nameLabel: "备注名（可选）",
      namePlaceholder: "例如：主账号 / 备用号",
      sidLabel: "wps_sid（登录凭据）",
      sidPlaceholder: "粘贴 wps_sid",
      sidHelp: "仅保存在本机，不会写入配置文件或日志。",
      localOnly: "仅保存在本机",
      showSid: "显示凭据",
      hideSid: "隐藏凭据",
      sidRequired: "请填写 wps_sid",
      add: "添加账号",
      adding: "验证并添加中…",
      addedOk: "已添加账号「{name}」",
      updatedOk: "已更新账号「{name}」",
      importLocal: "读取本机灵犀当前登录",
      importingLocal: "正在读取本机灵犀…",
      localImportDesc: "从本机新版灵犀客户端的登录数据中识别有效账号和 WPS 账号名；只在本机处理，不读取密码。",
      localImportOk: "已读取本机灵犀登录：新增 {added} 个，更新 {updated} 个（{names}）。",

      actionsTitle: "快捷操作",
      refresh: "刷新模型目录",
      refreshing: "刷新中…",
      claim: "立即签到",
      signing: "签到中…",
      actionsHelp: "签到会领取所有启用账号当天可领的智点；今日明细已收进下方折叠区。",
      refreshedOk: "模型目录已更新，共 {count} 个模型",
      claimDone: "签到完成",
      claimPartial: "已完成部分签到，{n} 个账号失败",
      claimAllFailed: "签到失败，请查看下方原因",
      claimFailureLine: "{account}：{reason}",
      listJoin: "；",
      autoOn: "自动签到已开启 · 每 {hours} 小时检查一次，当天已成功的不重复领取。",
      autoOff: "自动签到已关闭；打开后会在数秒后进行首次检查。",
      autoToggle: "自动签到",
      autoSaving: "保存中…",
      autoEnabledOk: "自动签到已开启",
      autoDisabledOk: "自动签到已关闭",
      errSettingsSave: "自动签到设置未能保存到本机，请检查磁盘权限后重试。",
      imageInput: "支持图片",
      todayListTitle: "今日签到详情",
      noEnabledAccounts: "没有启用的账号",
      todayNotRun: "尚未签到",
      rawReason: "上游原因：{message}",
      claimedItems: "已领取 {n} 项",
      alreadyChecked: "今日已签到",
      nothingToClaim: "暂无可领取项",

      modelsTitle: "模型目录",
      modelsHelp: "勾选后立即生效并同步到 DSH 模型选择器；全选 / 全不选始终作用于完整目录。",
      sourceLive: "实时目录",
      sourceFallback: "兜底目录",
      modelsMeta: "共 {count} 个模型 · 更新于 {time}",
      modelsMetaFallback: "共 {count} 个模型 · 内置兜底数据",
      modelsEnabledSummary: "已启用 {enabled} / 共 {total} 个模型",
      modelsSelectAll: "全选",
      modelsSelectNone: "全不选",
      modelsSearch: "搜索模型名或 ID",
      modelsNoMatch: "没有匹配的模型",
      modelsAllEnabledOk: "已启用全部 {count} 个模型",
      modelsAllDisabledOk: "已取消勾选全部模型",
      modelsNoneEnabled: "当前没有勾选任何模型，DSH 模型选择器里不会出现灵犀模型。请至少勾选一个。",
      modelToggleAria: "启用模型 {name}",
      catalogStaleNote: "刷新失败，仍显示上次成功目录（{time}）：{message}",
      catalogFallbackNote: "当前为内置兜底目录，倍率与规格可能不是最新：{message}",
      noModelsAccount: "添加并启用账号后，这里会列出可用模型。",
      noModels: "暂无可显示的模型。",
      multiplierLabel: "积分倍率",
      contextLabel: "上下文",

      errAccountNotFound: "账号不存在或已被删除。",
      errCannotMove: "已经到边界，无法继续移动。",
      errInvalidJson: "请求格式无效。",
      errInvalidKey: "插件会话密钥已失效，请重试。",
      errAuth: "凭据无效或已过期，请更新后重试。",
      errQuota: "灵犀额度不足或积分已用完。",
      errRateLimit: "请求过于频繁，请稍后再试。",
      errTimeout: "连接灵犀超时，请稍后重试。",
      errNetworkUpstream: "无法连接灵犀云端，请检查网络后重试。",
      errNoAccount: "还没有已启用的账号，请先添加或启用一个账号。",
      errVerify: "凭据验证失败，请检查后重试。",
      errEmptyCatalog: "灵犀返回了空的模型目录，请稍后重试。",
      errForbidden: "该账号无权访问此模型或服务。",
      errAudit: "请求被灵犀内容审核拦截。",
      errInvalidRequest: "请求参数不被上游接受，请更换模型或新开会话重试。",
      errNoEnabled: "没有已启用的账号可签到。",
      errEnvAccountExists: "该凭据已由环境变量提供且为只读，无需重复添加。",
      errModelNotFound: "当前模型目录中没有这个模型，请刷新目录后重试。",
      errModelKeyRequired: "缺少模型 key。",
      errNoReadableSessions: "没能读取到本机灵犀登录数据；请确认已登录新版灵犀，或客户端占用导致读取失败。",
      errNoValidSessions: "本机灵犀的登录态都已失效，请先在灵犀客户端重新登录。",
      errUnsupportedPlatform: "读取本机灵犀登录目前仅支持 Windows。",
    };

    const en = {
      navLabel: "Lingxi",
      title: "Lingxi (WPS)",
      subtitle: "Reach WPS Lingxi cloud directly with your local credential — no desktop app needed.",
      statusReady: "Ready",
      statusNoAccount: "Add an account",
      statusAllDisabled: "All accounts paused",
      statusStarting: "Starting…",
      statusOffline: "Offline",
      loading: "Loading plugin status…",
      loadFailedTitle: "Couldn't load plugin status",
      retry: "Retry",
      retrying: "Retrying…",
      staleNote: "Status refresh failed — showing the last known state: {message}",
      errNetwork: "Can't reach the plugin service. Make sure DSH is running and try again.",
      errUpstream: "The Lingxi service is having trouble. Please try again later.",
      errGeneric: "Something went wrong: {message}",

      statAccounts: "Accounts",
      statModels: "Models",
      statToday: "Check-in today",
      accountsHintEnabled: "{enabled} of {total} enabled",
      accountsHintNone: "No accounts yet",
      modelsHintLive: "Live · {enabled}/{total} enabled",
      modelsHintFallback: "Fallback · {enabled}/{total} enabled",
      modelsHintNoAccount: "Enable an account to load models",
      todayDone: "Checked in",
      todayPending: "Not yet",
      todayFailed: "Failed",
      todayNone: "—",
      todayHintAll: "{done} of {total} accounts done",
      todayHintSomeDone: "{done} of {total} accounts done",
      todayHintSomeFailed: "{done} of {total} done · {failed} failed",
      todayHintNone: "No enabled accounts",
      todayHintPendingAuto: "Waiting for the automatic check — or run it now",
      todayHintPendingOff: "Auto check-in is off — run it manually",
      tabAccounts: "Accounts",
      tabModels: "Models",

      accountsTitle: "Account pool",
      accountsPill: "{enabled}/{total} enabled",
      accountsOrderHint: "Tried from top to bottom; cooling-down accounts move to the back.",
      moveUp: "Move {name} up",
      moveDown: "Move {name} down",
      editAccount: "Rename {name}",
      deleteAccount: "Delete {name}",
      enableAccount: "Enable {name}",
      disableAccount: "Disable {name}",
      switchAria: "Enable {name}",
      sourceClient: "Local import",
      sourceFile: "Added manually",
      sourceLocal: "Local Lingxi",
      sourceEnv: "Environment · read-only",
      wpsAccountLabel: "WPS account: {name}",
      statusEnabled: "Enabled",
      statusDisabled: "Disabled",
      coolingBadge: "{reason} · {time}",
      reason_AUTH: "Sign-in expired",
      reason_QUOTA: "Out of credits",
      reason_RATE_LIMIT: "Rate limited",
      reason_TIMEOUT: "Timed out",
      reason_NETWORK: "Network error",
      reason_UPSTREAM_ERROR: "Upstream error",
      reason_FORBIDDEN: "Access denied",
      reason_ENTITLEMENT_MISSING: "Entitlement missing",
      reason_unknown: "Cooling down",
      soon: "soon",
      minsLater: "~{n} min",
      hoursLater: "~{n} h",
      daysLater: "~{n} d",
      renameAria: "Label",
      save: "Save",
      cancel: "Cancel",
      nameEmpty: "Label cannot be empty",
      updatedNameOk: "Renamed to “{name}”",
      deleteConfirm: "Delete “{name}”?",
      deleteHint: "Removes only the locally stored credential. Your Lingxi account is untouched.",
      confirmDelete: "Delete",
      deletedOk: "Removed “{name}”",
      accountEnabledOk: "Enabled “{name}”",
      accountDisabledOk: "Disabled “{name}”",

      emptyTitle: "No accounts yet",
      emptyText: "On first start we try the legacy local sign-in file. You can also expand “Add account” below to read the current Lingxi login or add one manually.",
      addTitle: "Add account",
      addDesc: "The credential is verified first and stored only on this device. Re-adding the same wps_sid re-enables it and keeps its label.",
      nameLabel: "Label (optional)",
      namePlaceholder: "e.g. Main account / Backup",
      sidLabel: "wps_sid (credential)",
      sidPlaceholder: "Paste your wps_sid",
      sidHelp: "Stored only on this device — never written to config files or logs.",
      localOnly: "Stored on this device only",
      showSid: "Show credential",
      hideSid: "Hide credential",
      sidRequired: "Enter your wps_sid",
      add: "Add account",
      adding: "Verifying & adding…",
      addedOk: "Added “{name}”",
      updatedOk: "Updated “{name}”",
      importLocal: "Read current Lingxi login from this PC",
      importingLocal: "Reading local Lingxi login…",
      localImportDesc: "Reads valid sessions and their WPS account names from the new Lingxi desktop client's local login data. Everything stays on this PC; passwords are never read.",
      localImportOk: "Read local Lingxi logins: {added} added, {updated} updated ({names}).",

      actionsTitle: "Quick actions",
      refresh: "Refresh model catalog",
      refreshing: "Refreshing…",
      claim: "Check in now",
      signing: "Checking in…",
      actionsHelp: "Check in claims today's available credits for every enabled account. Today's details are in the collapsible section below.",
      refreshedOk: "Catalog updated — {count} models",
      claimDone: "Check-in complete",
      claimPartial: "Partially done — {n} account(s) failed",
      claimAllFailed: "Check-in failed — see the details below",
      claimFailureLine: "{account}: {reason}",
      listJoin: "; ",
      autoOn: "Auto check-in is on · checks every {hours}h; accounts that already succeeded today are skipped.",
      autoOff: "Auto check-in is off; turn it on to run the first check in a few seconds.",
      autoToggle: "Automatic check-in",
      autoSaving: "Saving…",
      autoEnabledOk: "Automatic check-in enabled",
      autoDisabledOk: "Automatic check-in disabled",
      errSettingsSave: "The automatic check-in setting could not be saved on this PC. Check disk permissions and try again.",
      imageInput: "Image input",
      todayListTitle: "Today's check-in",
      noEnabledAccounts: "No enabled accounts",
      todayNotRun: "Not checked in yet",
      rawReason: "Upstream reason: {message}",
      claimedItems: "Claimed {n} item(s)",
      alreadyChecked: "Already checked in today",
      nothingToClaim: "Nothing to claim",

      modelsTitle: "Model catalog",
      modelsHelp: "Changes apply immediately and sync with DSH's model picker. Select all / none always applies to the full catalog.",
      sourceLive: "Live",
      sourceFallback: "Fallback",
      modelsMeta: "{count} models · updated {time}",
      modelsMetaFallback: "{count} models · built-in fallback data",
      modelsEnabledSummary: "{enabled} of {total} models enabled",
      modelsSelectAll: "Select all",
      modelsSelectNone: "Select none",
      modelsSearch: "Search model name or ID",
      modelsNoMatch: "No matching models",
      modelsAllEnabledOk: "Enabled all {count} models",
      modelsAllDisabledOk: "Cleared all model checkboxes",
      modelsNoneEnabled: "No models are checked, so no Lingxi models will appear in DSH's model picker. Select at least one.",
      modelToggleAria: "Enable model {name}",
      catalogStaleNote: "Refresh failed — showing the last good catalog ({time}): {message}",
      catalogFallbackNote: "Showing the built-in fallback catalog; multipliers and specs may be out of date: {message}",
      noModelsAccount: "Add or enable an account to see the available models.",
      noModels: "No models available.",
      multiplierLabel: "Credit multiplier",
      contextLabel: "Context window",

      errAccountNotFound: "That account no longer exists.",
      errCannotMove: "Already at the edge — it can't move further.",
      errInvalidJson: "The request was malformed.",
      errInvalidKey: "The plugin session key expired. Please try again.",
      errAuth: "The credential is invalid or expired. Update it and try again.",
      errQuota: "Lingxi credits are exhausted.",
      errRateLimit: "Too many requests — please try again shortly.",
      errTimeout: "Timed out reaching Lingxi. Please try again later.",
      errNetworkUpstream: "Can't reach Lingxi cloud. Check your network and try again.",
      errNoAccount: "No enabled account yet — add or enable one first.",
      errVerify: "Credential verification failed. Check it and try again.",
      errEmptyCatalog: "Lingxi returned an empty model catalog. Please try again later.",
      errForbidden: "This account can't access that model or service.",
      errAudit: "The request was blocked by Lingxi content moderation.",
      errInvalidRequest: "The upstream rejected the request. Try another model or a new chat.",
      errNoEnabled: "There is no enabled account to check in.",
      errEnvAccountExists: "This credential is provided by an environment variable and is read-only — no need to add it.",
      errModelNotFound: "That model isn't in the current catalog. Refresh the catalog and try again.",
      errModelKeyRequired: "Missing model key.",
      errNoReadableSessions: "Couldn't read local Lingxi login data. Make sure the new Lingxi desktop client is signed in; a locked database can also prevent reading.",
      errNoValidSessions: "All local Lingxi sessions have expired. Sign in again in the Lingxi desktop client.",
      errUnsupportedPlatform: "Reading local Lingxi login is currently supported on Windows only.",
    };

    let fallbackDict = zh;
    try {
      const lang = (typeof navigator !== "undefined" && navigator.language) || "zh";
      fallbackDict = String(lang).toLowerCase().startsWith("en") ? en : zh;
    } catch {}

    function interpolate(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (vars && Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match));
    }

    function createT(hostT) {
      return (key, vars) => {
        let text;
        if (typeof hostT === "function") { try { text = hostT(key); } catch {} }
        if (text === undefined || text === null || text === key) text = fallbackDict[key] !== undefined ? fallbackDict[key] : (zh[key] !== undefined ? zh[key] : key);
        return interpolate(text, vars);
      };
    }

    const ERR_KEY = {
      "missing-sid": "sidRequired",
      "account-not-found": "errAccountNotFound",
      "name-required": "nameEmpty",
      "cannot-move": "errCannotMove",
      "invalid-direction": "errInvalidRequest",
      "unknown-op": "errInvalidRequest",
      "invalid-json": "errInvalidJson",
      "invalid-body": "errInvalidJson",
      "accountId-required": "errInvalidRequest",
      "invalid-key": "errInvalidKey",
      "internal": "errUpstream",
      "AUTH": "errAuth",
      "QUOTA": "errQuota",
      "RATE_LIMIT": "errRateLimit",
      "TIMEOUT": "errTimeout",
      "NETWORK": "errNetworkUpstream",
      "UPSTREAM_ERROR": "errUpstream",
      "NO_ACCOUNT": "errNoAccount",
      "VERIFY_FAILED": "errVerify",
      "EMPTY_CATALOG": "errEmptyCatalog",
      "ERROR": "errUpstream",
      "FORBIDDEN": "errForbidden",
      "ENTITLEMENT_MISSING": "errForbidden",
      "AUDIT_BLOCKED": "errAudit",
      "INVALID_REQUEST": "errInvalidRequest",
      "no-enabled-accounts": "errNoEnabled",
      "env-account-exists": "errEnvAccountExists",
      "model-not-found": "errModelNotFound",
      "model-key-required": "errModelKeyRequired",
      "no-readable-sessions": "errNoReadableSessions",
      "no-valid-sessions": "errNoValidSessions",
      "unsupported-platform": "errUnsupportedPlatform",
      "invalid-settings": "errInvalidRequest",
      "settings-save-failed": "errSettingsSave",
    };

    function humanError(message, t) {
      const raw = String(message ?? "");
      if (/failed to fetch|networkerror|fetch failed|load failed|network request failed|err_network/i.test(raw)) return t("errNetwork");
      return raw || t("errUpstream");
    }

    function actionError(t, obj) {
      const code = String(obj?.code || obj?.errorCode || obj?.error || "");
      const key = ERR_KEY[code];
      if (key) return t(key);
      return humanError(obj?.message || obj?.error || obj, t);
    }

    function catalogErrorText(t, error) {
      if (!error) return "";
      const key = ERR_KEY[String(error.code || "")];
      if (key) return t(key);
      return humanError(error.message || error.code, t);
    }

    // ── 图标（全部 currentColor，不依赖外部资源） ─────────────────────────
    const ICONS = {
      refresh: ["M20 11a8.1 8.1 0 0 0-15.5-2", "M4 4v5h5", "M4 13a8.1 8.1 0 0 0 15.5 2", "M20 20v-5h-5"],
      plus: ["M12 5v14", "M5 12h14"],
      check: ["M20 6 9 17l-5-5"],
      x: ["M18 6 6 18", "M6 6l12 12"],
      chevronUp: ["m18 15-6-6-6 6"],
      chevronDown: ["m6 9 6 6 6-6"],
      pencil: ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"],
      trash: ["M3 6h18", "M8 6V4h8v2", "M19 6l-1 14H6L5 6", "M10 11v6", "M14 11v6"],
      eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"],
      eyeOff: ["m3 3 18 18", "M10.6 10.6a2 2 0 0 0 2.8 2.8", "M9.9 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.4", "M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6"],
      alertCircle: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M12 8v4", "M12 16h.01"],
      checkCircle: ["M22 11.1V12a10 10 0 1 1-5.9-9.1", "m9 11 3 3L22 4"],
      alertTriangle: ["m10.3 3.9-8.2 14a2 2 0 0 0 1.7 3h16.4a2 2 0 0 0 1.7-3l-8.2-14a2 2 0 0 0-3.4 0Z", "M12 9v4", "M12 17h.01"],
      info: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M12 16v-4", "M12 8h.01"],
      lock: ["M5 11h14v10H5Z", "M8 11V7a4 4 0 0 1 8 0v4"],
      minus: ["M5 12h14"],
      activity: ["M22 12h-4l-3 9L9 3l-3 9H2"],
      archive: ["M3 4h18v5H3Z", "M5 9v11h14V9", "M10 13h4"],
      clock: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M12 6v6l4 2"],
      user: ["M19 21v-2a5 5 0 0 0-5-5H10a5 5 0 0 0-5 5v2", "M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z"],
    };

    function Icon({ name, size = 16 }) {
      const paths = ICONS[name] || ICONS.info;
      return h("svg", {
        className: "lx-ico", width: size, height: size, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round",
        "aria-hidden": "true", focusable: "false",
      }, paths.map((d, i) => h("path", { key: i, d })));
    }

    // ── 样式 ───────────────────────────────────────────────────────────────
    const CSS = `
.lx-root{--lx-line:color-mix(in srgb,var(--dsw-alias-label-primary) 13%,transparent);--lx-line-strong:color-mix(in srgb,var(--dsw-alias-label-primary) 24%,transparent);--lx-line-hover:color-mix(in srgb,var(--dsw-alias-label-primary) 34%,transparent);display:flex;flex-direction:column;gap:16px;width:100%;padding:2px 0 24px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.55;box-sizing:border-box;min-width:0;max-width:100%;container-type:inline-size}
.lx-root *,.lx-root *::before,.lx-root *::after{box-sizing:border-box}
.lx-root button,.lx-root input{font:inherit}
.lx-root button:focus-visible,.lx-root input:focus-visible,.lx-root summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.lx-ico{display:block;flex:none}
.lx-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.lx-status{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:500;line-height:1.55;white-space:nowrap;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.lx-status-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-secondary);flex:none}
.lx-status[data-tone=ok]{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 28%,transparent)}
.lx-status[data-tone=ok] .lx-status-dot{background:var(--dsw-alias-state-success-primary)}
.lx-status[data-tone=warn]{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 28%,transparent)}
.lx-status[data-tone=warn] .lx-status-dot{background:var(--dsw-alias-state-warn-primary)}
.lx-status[data-tone=err]{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 11%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 28%,transparent)}
.lx-status[data-tone=err] .lx-status-dot{background:var(--dsw-alias-state-error-primary)}

.lx-tabs{display:inline-flex;align-self:flex-start;max-width:100%;gap:3px;padding:3px;border:1px solid var(--lx-line);border-radius:10px;background:var(--dsw-alias-bg-layer-2);overflow:auto}
.lx-tab{display:inline-flex;align-items:center;gap:7px;min-height:30px;padding:5px 13px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.45;cursor:pointer;white-space:nowrap;transition:background-color .16s,color .16s,border-color .16s}
.lx-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
.lx-tab[aria-selected=true]{background:var(--dsw-alias-bg-layer-1);border-color:var(--lx-line);color:var(--dsw-alias-label-primary);font-weight:600}
.lx-tab:disabled{opacity:.6;cursor:not-allowed}
.lx-tab-count{font-size:11px;line-height:16px;padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.lx-tab[aria-selected=true] .lx-tab-count{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);color:var(--dsw-alias-label-primary)}
.lx-panel{border:1px solid var(--lx-line);border-radius:14px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;min-width:0;display:flex;flex-direction:column;gap:10px}
.lx-panel-head{display:flex;align-items:center;justify-content:flex-start;flex-wrap:wrap;gap:8px;min-width:0}
.lx-panel-title{margin:0;font-size:14px;font-weight:600;line-height:1.4}
.lx-panel-sub{margin:-4px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.lx-toolbar-spacer{flex:1 1 auto}
.lx-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.lx-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--lx-line);white-space:nowrap;font-variant-numeric:tabular-nums}
.lx-pill[data-tone=ok]{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 30%,var(--lx-line))}
.lx-pill[data-tone=ok] .lx-ico{color:var(--dsw-alias-state-success-primary)}
.lx-pill[data-tone=warn]{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 30%,var(--lx-line))}
.lx-pill[data-tone=warn] .lx-ico{color:var(--dsw-alias-state-warn-primary)}

.lx-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:6px 12px;border-radius:8px;border:1px solid var(--lx-line-strong);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12.5px;font-weight:500;line-height:1.35;cursor:pointer;transition:background-color .15s,border-color .15s,color .15s;white-space:nowrap}
.lx-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,var(--dsw-alias-bg-layer-2));border-color:var(--dsw-alias-label-secondary)}
.lx-btn:disabled{opacity:.48;cursor:not-allowed}
.lx-btn.primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,transparent);font-weight:600}
.lx-btn.primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 19%,transparent);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.lx-btn.danger{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 52%,var(--dsw-alias-border-l2));background:transparent}
.lx-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary)}
.lx-btn.danger-strong{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);font-weight:600}
.lx-btn.danger-strong:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 22%,transparent);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary)}
.lx-btn.sm{min-height:28px;padding:4px 9px;font-size:12px;border-radius:7px}
.lx-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none;transition:background-color .15s,color .15s}
.lx-icon-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent);color:var(--dsw-alias-label-primary)}
.lx-icon-btn.danger:hover:not(:disabled){color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.lx-icon-btn:disabled{opacity:.3;cursor:not-allowed}

.lx-spinner{width:13px;height:13px;border:1.8px solid currentColor;border-right-color:transparent;border-radius:50%;display:inline-block;flex:none;animation:lx-spin .8s linear infinite}
.lx-spinner.lg{width:20px;height:20px;border-width:2px}
@keyframes lx-spin{to{transform:rotate(360deg)}}

.lx-notice{display:flex;align-items:flex-start;gap:8px;padding:9px 11px;border-radius:9px;border:1px solid var(--lx-line);font-size:12.5px;line-height:1.55;margin:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary)}
.lx-notice .lx-ico{margin-top:2px}
.lx-notice[data-kind=ok]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}
.lx-notice[data-kind=ok] .lx-ico{color:var(--dsw-alias-state-success-primary)}
.lx-notice[data-kind=err]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.lx-notice[data-kind=err] .lx-ico{color:var(--dsw-alias-state-error-primary)}
.lx-notice[data-kind=warn]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent)}
.lx-notice[data-kind=warn] .lx-ico{color:var(--dsw-alias-state-warn-primary)}
.lx-notice[data-kind=info]{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.lx-stale{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:9px 11px;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 38%,var(--lx-line));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.5}
.lx-stale .lx-ico{color:var(--dsw-alias-state-warn-primary)}
.lx-stale-text{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.lx-stale .lx-btn{min-height:28px;padding:3px 9px;font-size:12px;border-color:var(--lx-line-strong);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}
.lx-stale .lx-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,var(--dsw-alias-bg-layer-1));border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-label-primary)}

.lx-loading{display:flex;align-items:center;justify-content:center;gap:10px;min-height:180px;border:1px solid var(--lx-line);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:13px}
.lx-loading .lx-spinner{color:var(--dsw-alias-brand-primary)}
.lx-error-panel{display:flex;align-items:flex-start;gap:12px;padding:18px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,var(--lx-line));border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.lx-error-panel > .lx-ico{color:var(--dsw-alias-state-error-primary);margin-top:2px}
.lx-error-body{display:flex;flex-direction:column;gap:6px;min-width:0;align-items:flex-start}
.lx-error-title{font-size:13.5px;font-weight:600}
.lx-error-text{font-size:12.5px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere;line-height:1.6}
.lx-error-panel .lx-btn{margin-top:4px}

.lx-account-list{display:flex;flex-direction:column;border:1px solid var(--lx-line);border-radius:12px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.lx-account-wrap{border:0;border-bottom:1px solid var(--lx-line);border-radius:0;background:transparent;overflow:hidden;transition:background-color .15s}
.lx-account-wrap:last-child{border-bottom:0}
.lx-account-wrap:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}
.lx-account-wrap[data-disabled="true"] .lx-account-name{color:var(--dsw-alias-label-secondary)}
.lx-account{display:flex;align-items:center;gap:10px;padding:10px 12px;min-width:0}
.lx-account-index{flex:none;width:22px;height:22px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;line-height:1;font-variant-numeric:tabular-nums}
.lx-account-info{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:4px}
.lx-account-name{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.45}
.lx-account-meta{display:flex;align-items:center;flex-wrap:wrap;gap:5px 6px;min-width:0}
.lx-sid{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:12px;color:var(--dsw-alias-label-secondary);letter-spacing:.01em;white-space:nowrap}
.lx-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:11.5px;line-height:1.65;font-weight:500;white-space:nowrap;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary) 10%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-secondary)}
.lx-badge[data-tone=ok]{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 28%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}
.lx-badge[data-tone=ok] .lx-badge-dot{background:var(--dsw-alias-state-success-primary)}
.lx-badge[data-tone=warn]{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent)}
.lx-badge[data-tone=warn] .lx-badge-dot{background:var(--dsw-alias-state-warn-primary)}
.lx-badge[data-tone=err]{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.lx-badge[data-tone=err] .lx-badge-dot{background:var(--dsw-alias-state-error-primary)}
.lx-badge-dot{width:5px;height:5px;border-radius:50%;background:currentColor;flex:none}
.lx-account-actions{display:flex;align-items:center;gap:1px;flex:none}
.lx-switch{position:relative;flex:none;width:40px;height:24px;padding:0;margin:0 2px;border:1px solid var(--dsw-alias-label-secondary);border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,var(--dsw-alias-bg-layer-1));cursor:pointer;transition:background-color .16s,border-color .16s,opacity .16s}
.lx-switch i{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary);transition:transform .16s,background-color .16s;pointer-events:none}
.lx-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.lx-switch[aria-checked="true"] i{background:var(--dsw-alias-bg-layer-1);transform:translateX(16px)}
.lx-switch:hover:not(:disabled){border-color:var(--dsw-alias-label-primary)}
.lx-switch[aria-checked="true"]:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary)}
.lx-switch:disabled{opacity:.45;cursor:not-allowed}
.lx-rename{display:flex;flex-wrap:wrap;gap:6px;align-items:center;width:100%}
.lx-rename-input{height:30px;padding:4px 8px;font-size:12.5px;flex:1 1 110px;min-width:90px}
.lx-row-err{flex-basis:100%;font-size:12px;color:var(--dsw-alias-label-primary);line-height:1.45;padding:3px 7px;border-left:2px solid var(--dsw-alias-state-error-primary);border-radius:4px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.lx-confirm{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:9px 11px;border-top:1px dashed var(--lx-line-strong);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,var(--dsw-alias-bg-layer-2))}
.lx-confirm-text{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);min-width:0;overflow-wrap:anywhere}
.lx-confirm-hint{flex:1 1 130px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.45}
.lx-confirm-actions{display:flex;gap:6px;margin-left:auto}

.lx-empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:22px 14px;border:1px dashed var(--lx-line-strong);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 2%,transparent)}
.lx-empty-icon{width:34px;height:34px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);margin-bottom:2px}
.lx-empty-title{font-size:13px;font-weight:600;margin:0;line-height:1.45}
.lx-empty-text{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.65;margin:0;max-width:32em}
.lx-empty-small{padding:14px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6}
.lx-divider{height:1px;border:0;background:var(--lx-line);margin:4px 0;flex:none}
.lx-subhead-row{display:flex;align-items:center;gap:6px;margin:0 0 2px}
.lx-subhead{margin:0;font-size:13px;font-weight:600;line-height:1.45;color:var(--dsw-alias-label-primary)}
.lx-help{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);margin:0}
.lx-field{display:flex;flex-direction:column;gap:5px;min-width:0;margin-bottom:10px}
.lx-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);line-height:1.5}
.lx-field-error{font-size:12px;color:var(--dsw-alias-label-primary);line-height:1.45;padding:3px 7px;border-left:2px solid var(--dsw-alias-state-error-primary);border-radius:4px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.lx-input{width:100%;height:34px;padding:6px 10px;border:1px solid var(--lx-line-strong);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12.5px;line-height:1.4;transition:border-color .15s,box-shadow .15s}
.lx-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.7}
.lx-input:hover:not(:disabled){border-color:var(--dsw-alias-label-secondary)}
.lx-input:focus{border-color:var(--dsw-alias-brand-primary);outline:none;box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 20%,transparent)}
.lx-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.lx-input:disabled{opacity:.58;cursor:not-allowed}
.lx-input.has-error{border-color:var(--dsw-alias-state-error-primary)}
.lx-input-wrap{position:relative;display:flex;width:100%}
.lx-input-wrap .lx-input{padding-right:40px}
.lx-sid-input::-ms-reveal,.lx-sid-input::-ms-clear{display:none}
.lx-eye{position:absolute;right:3px;top:50%;transform:translateY(-50%);width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0}
.lx-eye:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 8%,transparent)}
.lx-eye:disabled{opacity:.45;cursor:not-allowed}
.lx-add{display:flex;flex-direction:column;gap:10px;padding:12px;border:1px dashed var(--lx-line-strong);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.lx-add .lx-subhead-row{margin-bottom:0}
.lx-add .lx-field{margin-bottom:0}
.lx-add-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px;margin-top:2px}
.lx-add-note{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.lx-local-import{display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin-top:2px;padding-top:10px;border-top:1px dashed var(--lx-line)}
.lx-details{border-top:1px solid var(--lx-line);padding-top:2px}
.lx-details summary{cursor:pointer;list-style:none;display:flex;align-items:center;flex-wrap:wrap;gap:4px 6px;max-width:100%;min-height:30px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.lx-details summary::-webkit-details-marker{display:none}
.lx-details summary::before{content:"›";display:inline-block;font-size:14px;line-height:1;transition:transform .16s}
.lx-details[open] summary::before{transform:rotate(90deg)}
.lx-details summary:hover{color:var(--dsw-alias-label-primary)}
.lx-details-note{font-weight:400;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.lx-details-body{padding:2px 0 4px}
.lx-wps-badge{max-width:100%}
.lx-wps-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

.lx-actions-help{margin-top:-4px}
.lx-check-list{display:flex;flex-direction:column;margin:0;border-top:1px solid var(--lx-line)}
.lx-check-row{display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--lx-line);min-width:0;font-size:12px;line-height:1.5}
.lx-check-row:last-child{border-bottom:none;padding-bottom:0}
.lx-check-ico{flex:none;display:inline-flex;color:var(--dsw-alias-label-secondary)}
.lx-check-row[data-state=ok] .lx-check-ico{color:var(--dsw-alias-state-success-primary)}
.lx-check-row[data-state=err] .lx-check-ico{color:var(--dsw-alias-state-error-primary)}
.lx-check-name{flex:0 1 auto;max-width:38%;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lx-check-msg{flex:1 1 auto;min-width:0;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lx-check-row[data-state=err]{align-items:flex-start}
.lx-check-row[data-state=err] .lx-check-ico,.lx-check-row[data-state=err] .lx-check-name,.lx-check-row[data-state=err] .lx-check-time{margin-top:1px}
.lx-check-row[data-state=err] .lx-check-msg{color:var(--dsw-alias-label-primary);white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}
.lx-check-time{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.lx-auto-hint{margin-top:8px}
.lx-setting{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid var(--lx-line);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}
.lx-setting-body{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto}
.lx-auto-setting{display:flex;align-items:flex-start;gap:10px;margin:0}
.lx-auto-setting .lx-switch{margin-top:1px}
.lx-auto-label{display:block;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);line-height:1.4}
.lx-auto-setting .lx-auto-hint{margin-top:3px}

.lx-models-meta{font-size:12px;color:var(--dsw-alias-label-secondary);margin:-4px 0 0;display:flex;align-items:center;gap:6px;flex-wrap:wrap;line-height:1.55}
.lx-models-toolbar{display:flex;align-items:center;justify-content:flex-start;gap:8px;flex-wrap:wrap;margin:0}
.lx-models-bulk{display:flex;gap:6px}
.lx-search{position:relative;display:flex;flex:1 1 220px;min-width:160px}
.lx-search .lx-input{width:100%}
.lx-models-warning{display:flex;align-items:flex-start;gap:6px;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary);margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 32%,var(--lx-line));overflow-wrap:anywhere}
.lx-models-warning .lx-ico{margin-top:2px;color:var(--dsw-alias-state-warn-primary)}
.lx-model-grid{display:flex;flex-direction:column;border:1px solid var(--lx-line);border-radius:10px;background:var(--dsw-alias-bg-layer-2);max-height:440px;overflow-y:auto}
.lx-model{display:flex;align-items:center;gap:10px;min-width:0;padding:9px 12px;border:0;border-bottom:1px solid var(--lx-line);border-radius:0;background:transparent;transition:background-color .15s}
.lx-model:last-child{border-bottom:0}
.lx-model:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent)}
.lx-model[data-enabled=false]{background:color-mix(in srgb,var(--dsw-alias-label-primary) 2%,transparent)}
.lx-model-check{flex:none;width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.lx-model-check:disabled{cursor:not-allowed}
.lx-model-body{display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 auto}
.lx-model[data-enabled=false] .lx-model-name,.lx-model[data-enabled=false] .lx-model-key,.lx-model[data-enabled=false] .lx-model-mult{color:var(--dsw-alias-label-secondary)}
.lx-model[data-enabled=false] .lx-model-name{font-weight:500}
.lx-model-top{display:flex;align-items:center;justify-content:flex-start;gap:10px;min-width:0;flex:1 1 auto}
.lx-model-name{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:46%}
.lx-model-mult{flex:none;font-size:11.5px;font-weight:500;line-height:1.65;padding:0 6px;border-radius:999px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);font-variant-numeric:tabular-nums;white-space:nowrap}
.lx-model-bottom{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;margin-left:auto;flex:none}
.lx-model-key{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}
.lx-model-tag{flex:none;font-size:11px;font-weight:600;line-height:1.65;padding:0 5px;border-radius:4px;color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);letter-spacing:.02em;white-space:nowrap}
.lx-model-context{flex:none;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}

@media (prefers-reduced-motion:reduce){.lx-root *,.lx-root *::before,.lx-root *::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important;scroll-behavior:auto!important}}
@container (max-width:720px){.lx-model{align-items:flex-start}.lx-model-body{flex-direction:column;align-items:stretch;gap:4px}.lx-model-top{width:100%}.lx-model-bottom{margin-left:0;flex-wrap:wrap;justify-content:flex-start}.lx-model-name{max-width:100%}}
@container (max-width:430px){.lx-account{flex-wrap:wrap}.lx-account-actions{margin-left:auto}}
@media (max-width:520px){.lx-account{flex-wrap:wrap}.lx-account-actions{margin-left:auto}.lx-search{flex-basis:100%;min-width:0}.lx-panel{padding:12px}.lx-panel-head .lx-toolbar-spacer{display:none}}
`;

    // ── 网络与格式化 ────────────────────────────────────────────────────────
    function requestJson(path, init) {
      return fetch(path, { credentials: "same-origin", ...(init || {}) }).then(async (res) => {
        const text = await res.text();
        let parsed;
        try { parsed = text.length === 0 ? undefined : JSON.parse(text); } catch { parsed = undefined; }
        if (!res.ok) {
          const message = String(parsed?.message ?? parsed?.error ?? parsed?.message ?? `HTTP ${res.status}`);
          throw Object.assign(new Error(message), { status: res.status, body: parsed });
        }
        return parsed;
      });
    }

    let keyCache;
    async function withKey(fn) {
      if (!keyCache) keyCache = (await requestJson(KEY_PATH)).key;
      try { return await fn(keyCache); }
      catch (e) {
        if (e && e.status === 401) { keyCache = (await requestJson(KEY_PATH)).key; return await fn(keyCache); }
        throw e;
      }
    }
    function postJson(path, body) {
      return withKey((key) => requestJson(path, {
        method: "POST",
        headers: { "content-type": "application/json", [KEY_HEADER]: key },
        body: JSON.stringify(body || {}),
      }));
    }

    function formatTime(ts) {
      if (!ts) return "";
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return "";
      const now = new Date();
      const hm = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      if (d.toDateString() === now.toDateString()) return hm;
      return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
    }

    function formatRemaining(ms, t) {
      if (!Number.isFinite(ms) || ms <= 60000) return t("soon");
      const mins = Math.ceil(ms / 60000);
      if (mins < 60) return t("minsLater", { n: mins });
      const hours = Math.ceil(mins / 60);
      if (hours < 24) return t("hoursLater", { n: hours });
      return t("daysLater", { n: Math.ceil(hours / 24) });
    }

    function reasonLabel(t, reason) {
      const key = "reason_" + String(reason || "");
      const value = t(key);
      return value === key ? t("reason_unknown") : value;
    }

    function checkinResultText(t, c) {
      if (!c || c.ok !== true) return t("rawReason", { message: c?.message || t("errUpstream") });
      const claimed = Array.isArray(c.claimed) ? c.claimed.length : 0;
      if (claimed > 0) return t("claimedItems", { n: claimed });
      if (/已签|已领|already|claimed/i.test(c.message || "")) return t("alreadyChecked");
      if (/暂无|没有可领|nothing/i.test(c.message || "")) return t("nothingToClaim");
      return c.message || t("todayDone");
    }
    function checkinSummary(t, c) {
      return c ? checkinResultText(t, c) : t("todayNotRun");
    }

    function todaySummaryText(t, doc) {
      const today = doc?.todayCheckIn || { enabled: 0, done: 0, failed: 0 };
      if (today.enabled <= 0) return t("todayHintNone");
      if (today.failed > 0) return t("todayHintSomeFailed", { done: today.done, total: today.enabled, failed: today.failed });
      if (today.done >= today.enabled) return t("todayHintAll", { done: today.done, total: today.enabled });
      if (today.done > 0) return t("todayHintSomeDone", { done: today.done, total: today.enabled });
      return t(doc?.config?.autoCheckIn !== false ? "todayHintPendingAuto" : "todayHintPendingOff");
    }

    // ── 图标注册（导航） ────────────────────────────────────────────────────
    function SectionIcon(props) {
      const edge = typeof props?.size === "number" && props.size > 0 ? props.size : 18;
      return h("img", {
        src: ICON_URL, alt: "", width: edge, height: edge, "aria-hidden": "true",
        style: { width: `${edge}px`, height: `${edge}px`, display: "block", borderRadius: "4px", objectFit: "contain", opacity: props?.active === false ? 0.75 : 1 },
      });
    }

    // ── 状态订阅 ────────────────────────────────────────────────────────────
    function useStatus() {
      const [state, setState] = react.useState({ doc: undefined, error: undefined, updatedAt: 0, loading: true });
      const seqRef = react.useRef(0);
      const apply = react.useCallback((doc) => {
        seqRef.current += 1;
        setState({ doc, error: undefined, updatedAt: Date.now(), loading: false });
      }, []);
      const load = react.useCallback(async (opts) => {
        const silent = !!(opts && opts.silent);
        const id = ++seqRef.current;
        if (!silent) setState((prev) => ({ ...prev, loading: true, error: prev.doc ? prev.error : undefined }));
        try {
          const d = await requestJson(STATUS_PATH);
          if (id !== seqRef.current) return;
          setState({ doc: d, error: undefined, updatedAt: Date.now(), loading: false });
        } catch (e) {
          if (id !== seqRef.current) return;
          setState((prev) => ({ ...prev, error: String(e?.message ?? e), loading: false }));
        }
      }, []);
      react.useEffect(() => {
        let alive = true;
        void load({ silent: true });
        const timer = setInterval(() => {
          if (!alive) return;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          void load({ silent: true });
        }, POLL_MS);
        const onVisible = () => { if (alive && typeof document !== "undefined" && document.visibilityState === "visible") void load({ silent: true }); };
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", onVisible);
        return () => {
          alive = false;
          seqRef.current += 1;
          clearInterval(timer);
          if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", onVisible);
        };
      }, [load]);
      const reload = react.useCallback(() => load({ silent: false }), [load]);
      return { ...state, reload, apply };
    }

    // ── 小组件 ──────────────────────────────────────────────────────────────
    function Notice({ kind, text }) {
      const role = kind === "err" ? "alert" : "status";
      const icon = kind === "ok" ? "checkCircle" : kind === "warn" ? "alertTriangle" : kind === "err" ? "alertCircle" : "info";
      return h("div", { className: "lx-notice", "data-kind": kind, role },
        h(Icon, { name: icon, size: 16 }),
        h("span", { className: "lx-notice-text" }, text),
      );
    }

    function Header({ t }) {
      // 设置页外壳已经显示插件名；只保留无障碍标题，避免重复的大标题与副标题。
      return h("h2", { id: "lx-title", className: "lx-sr-only" }, t("title"));
    }

    function StatusBadge({ status, t }) {
      const labelKey = { ready: "statusReady", noAccount: "statusNoAccount", allDisabled: "statusAllDisabled", starting: "statusStarting", loading: "loading", offline: "statusOffline" }[status] || "statusOffline";
      const tone = status === "ready" ? "ok" : (status === "noAccount" || status === "allDisabled") ? "warn" : status === "offline" ? "err" : "idle";
      if (status === "loading") return null;
      return h("span", { className: "lx-status", "data-tone": tone }, h("i", { className: "lx-status-dot", "aria-hidden": "true" }), t(labelKey));
    }

    function AccountRow({ acct, ordinal, managedIndex, managedTotal, busy, t, onToggle, onRemove, onRename, onMove, registerFocus }) {
      const [editing, setEditing] = react.useState(false);
      const [draft, setDraft] = react.useState(acct.name);
      const [confirming, setConfirming] = react.useState(false);
      const [rowError, setRowError] = react.useState("");
      const editInputRef = react.useRef(null);
      const cancelConfirmRef = react.useRef(null);
      const deleteRef = react.useRef(null);
      const editBtnRef = react.useRef(null);
      const upBtnRef = react.useRef(null);
      const downBtnRef = react.useRef(null);
      const switchRef = react.useRef(null);
      const confirmDeleteRef = react.useRef(null);
      const disabled = !!busy;
      const deleting = String(busy) === "remove:" + acct.id;
      const errorId = "lx-rename-error-" + acct.id;

      react.useEffect(() => {
        if (editing && editInputRef.current) {
          editInputRef.current.focus();
          if (typeof editInputRef.current.select === "function") editInputRef.current.select();
        }
      }, [editing]);
      react.useEffect(() => {
        if (confirming && cancelConfirmRef.current) cancelConfirmRef.current.focus();
      }, [confirming]);
      react.useEffect(() => {
        if (!acct.managed || typeof registerFocus !== "function") return undefined;
        registerFocus(acct.id, {
          focusEdit: () => { if (editBtnRef.current && typeof editBtnRef.current.focus === "function") editBtnRef.current.focus(); },
          focusDelete: () => { if (deleteRef.current && typeof deleteRef.current.focus === "function") deleteRef.current.focus(); },
          focusUp: () => { if (upBtnRef.current && typeof upBtnRef.current.focus === "function") upBtnRef.current.focus(); },
          focusDown: () => { if (downBtnRef.current && typeof downBtnRef.current.focus === "function") downBtnRef.current.focus(); },
          focusSwitch: () => { if (switchRef.current && typeof switchRef.current.focus === "function") switchRef.current.focus(); },
        });
        return () => registerFocus(acct.id, null);
      }, [acct.id, acct.managed, registerFocus]);

      function focusEditButton() {
        setTimeout(() => { if (editBtnRef.current && typeof editBtnRef.current.focus === "function") editBtnRef.current.focus(); }, 0);
      }
      function startEdit() { setDraft(acct.name); setRowError(""); setConfirming(false); setEditing(true); }
      function cancelEdit() { setEditing(false); setRowError(""); focusEditButton(); }
      async function saveEdit(ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        const next = draft.trim();
        if (!next) { setRowError(t("nameEmpty")); if (editInputRef.current) editInputRef.current.focus(); return; }
        const ok = await onRename(acct, next);
        if (ok) { setEditing(false); setRowError(""); focusEditButton(); }
        else setTimeout(() => { if (editInputRef.current && typeof editInputRef.current.focus === "function") editInputRef.current.focus(); }, 0);
      }
      function askDelete() { setEditing(false); setRowError(""); setConfirming(true); }
      function cancelDelete() {
        setConfirming(false);
        setTimeout(() => { try { if (deleteRef.current && typeof deleteRef.current.focus === "function") deleteRef.current.focus(); } catch {} }, 0);
      }
      async function confirmDelete() {
        const ok = await onRemove(acct);
        if (ok) setConfirming(false);
        else setTimeout(() => { if (confirmDeleteRef.current && typeof confirmDeleteRef.current.focus === "function") confirmDeleteRef.current.focus(); }, 0);
      }
      function onConfirmKeyDown(ev) { if (ev && ev.key === "Escape") { ev.preventDefault(); cancelDelete(); } }

      const statusBadge = acct.enabled
        ? h("span", { className: "lx-badge", "data-tone": "ok" }, h("i", { className: "lx-badge-dot", "aria-hidden": "true" }), t("statusEnabled"))
        : h("span", { className: "lx-badge", "data-tone": "idle" }, h("i", { className: "lx-badge-dot", "aria-hidden": "true" }), t("statusDisabled"));
      let cooldownBadge = null;
      if (acct.enabled && acct.cooldown) {
        const reason = String(acct.cooldown.reason || "");
        const hard = reason === "AUTH" || reason === "FORBIDDEN" || reason === "ENTITLEMENT_MISSING";
        cooldownBadge = h("span", { className: "lx-badge", "data-tone": hard ? "err" : "warn" },
          h(Icon, { name: "clock", size: 11 }),
          t("coolingBadge", { reason: reasonLabel(t, reason), time: formatRemaining(Number(acct.cooldown.remainingMs), t) }),
        );
      }
      const sourceLabel = acct.managed
        ? t(acct.source === "client" ? "sourceClient" : acct.source === "local" ? "sourceLocal" : "sourceFile")
        : t("sourceEnv");
      const wpsBadge = acct.wpsName
        ? h("span", { className: "lx-badge lx-wps-badge", "data-tone": "idle", title: t("wpsAccountLabel", { name: acct.wpsName }) },
            h(Icon, { name: "user", size: 11 }),
            h("span", { className: "lx-wps-name" }, t("wpsAccountLabel", { name: acct.wpsName })),
          )
        : null;

      const actions = [];
      if (acct.managed) {
        const atTop = managedIndex <= 0;
        const atBottom = managedIndex >= managedTotal - 1;
        actions.push(h("button", { key: "up", type: "button", ref: upBtnRef, className: "lx-icon-btn", disabled: disabled || atTop, "aria-label": t("moveUp", { name: acct.name }), title: t("moveUp", { name: acct.name }), onClick: () => { void onMove(acct, "up"); } }, h(Icon, { name: "chevronUp", size: 15 })));
        actions.push(h("button", { key: "down", type: "button", ref: downBtnRef, className: "lx-icon-btn", disabled: disabled || atBottom, "aria-label": t("moveDown", { name: acct.name }), title: t("moveDown", { name: acct.name }), onClick: () => { void onMove(acct, "down"); } }, h(Icon, { name: "chevronDown", size: 15 })));
        actions.push(h("button", { key: "edit", type: "button", ref: editBtnRef, className: "lx-icon-btn", disabled, "aria-label": t("editAccount", { name: acct.name }), title: t("editAccount", { name: acct.name }), onClick: startEdit }, h(Icon, { name: "pencil", size: 15 })));
        actions.push(h("button", {
          key: "switch", type: "button", role: "switch", ref: switchRef, className: "lx-switch", "aria-checked": acct.enabled ? "true" : "false",
          "aria-label": t("switchAria", { name: acct.name }),
          title: t(acct.enabled ? "disableAccount" : "enableAccount", { name: acct.name }),
          disabled, onClick: () => { void onToggle(acct); },
        }, h("i", { "aria-hidden": "true" })));
        actions.push(h("button", { key: "delete", type: "button", className: "lx-icon-btn danger", disabled, ref: deleteRef, "aria-label": t("deleteAccount", { name: acct.name }), title: t("deleteAccount", { name: acct.name }), onClick: askDelete }, h(Icon, { name: "trash", size: 15 })));
      }

      const info = editing
        ? h("form", { className: "lx-rename", onSubmit: saveEdit, noValidate: true, onKeyDown: (ev) => { if (ev && ev.key === "Escape") { ev.preventDefault(); cancelEdit(); } } },
            h("input", {
              ref: editInputRef, className: "lx-input lx-rename-input", "aria-label": t("renameAria"), value: draft, maxLength: 48, disabled,
              "aria-invalid": rowError ? "true" : undefined, "aria-describedby": rowError ? errorId : undefined,
              onChange: (ev) => { setDraft(ev.target.value); if (rowError) setRowError(""); },
            }),
            h("button", { type: "submit", className: "lx-btn primary sm", disabled }, t("save")),
            h("button", { type: "button", className: "lx-btn sm", disabled, onClick: cancelEdit }, t("cancel")),
            rowError ? h("div", { id: errorId, className: "lx-row-err", role: "alert" }, rowError) : null,
          )
        : h("div", { className: "lx-account-name", title: acct.name }, acct.name);

      return h("div", { className: "lx-account-wrap", "data-disabled": acct.enabled ? "false" : "true" },
        h("div", { className: "lx-account", "aria-busy": busy && String(busy).indexOf(acct.id) >= 0 ? "true" : undefined },
          h("span", { className: "lx-account-index", "aria-hidden": "true" }, String(ordinal)),
          h("div", { className: "lx-account-info" },
            info,
            editing ? null : h("div", { className: "lx-account-meta" },
              wpsBadge,
              h("code", { className: "lx-sid", title: t("sidLabel") }, acct.sid),
              statusBadge,
              cooldownBadge,
              h("span", { className: "lx-badge", "data-tone": "idle" }, sourceLabel),
            ),
          ),
          confirming ? null : (actions.length > 0 ? h("div", { className: "lx-account-actions" }, actions) : null),
        ),
        confirming ? h("div", { className: "lx-confirm", role: "group", "aria-label": t("deleteConfirm", { name: acct.name }), onKeyDown: onConfirmKeyDown },
          h("span", { className: "lx-confirm-text" }, t("deleteConfirm", { name: acct.name })),
          h("span", { className: "lx-confirm-hint" }, t("deleteHint")),
          h("div", { className: "lx-confirm-actions" },
            h("button", { type: "button", ref: cancelConfirmRef, className: "lx-btn sm lx-confirm-cancel", disabled: deleting, onClick: cancelDelete }, t("cancel")),
            h("button", { type: "button", ref: confirmDeleteRef, className: "lx-btn sm danger-strong", disabled, onClick: () => { void confirmDelete(); } }, t("confirmDelete")),
          ),
        ) : null,
      );
    }

    function ModelTile({ model, t, busy, onToggle, inputRef }) {
      const showKey = !!model.key && model.key !== model.name;
      const enabled = model.enabled !== false;
      const titleParts = [model.name || model.key, model.key, model.multiplier ? `${t("multiplierLabel")}: ${model.multiplier}` : "", model.contextWindow ? `${t("contextLabel")}: ${model.contextWindow}` : "", model.multimodal ? t("imageInput") : ""].filter(Boolean);
      return h("label", { className: "lx-model", "data-enabled": enabled ? "true" : "false", title: titleParts.join("\n") },
        h("input", {
          ref: inputRef, type: "checkbox", className: "lx-model-check", checked: enabled, disabled: !!busy,
          "aria-label": t("modelToggleAria", { name: model.name || model.key }),
          onChange: () => { onToggle(model); },
        }),
        h("span", { className: "lx-model-body" },
          h("span", { className: "lx-model-top" },
            h("span", { className: "lx-model-name" }, model.name || model.key),
            showKey ? h("code", { className: "lx-model-key" }, model.key) : null,
          ),
          h("span", { className: "lx-model-bottom" },
            model.multimodal ? h("span", { className: "lx-model-tag", "data-kind": "image" }, t("imageInput")) : null,
            model.tag ? h("span", { className: "lx-model-tag" }, model.tag) : null,
            model.multiplier ? h("span", { className: "lx-model-mult" }, model.multiplier) : null,
            model.contextWindow ? h("span", { className: "lx-model-context" }, `${t("contextLabel")} ${Number(model.contextWindow).toLocaleString()}`) : null,
          ),
        ),
      );
    }

    function Card(props) {
      const t = createT(props?.t);
      const { doc, error, loading, reload, apply } = useStatus();
      const [busy, setBusy] = react.useState("");
      const busyRef = react.useRef(false);
      const [notice, setNotice] = react.useState(null);
      const [name, setName] = react.useState("");
      const [sid, setSid] = react.useState("");
      const [showSid, setShowSid] = react.useState(false);
      const [sidError, setSidError] = react.useState("");
      const [tab, setTab] = react.useState("accounts");
      const [modelQuery, setModelQuery] = react.useState("");
      const [addOpen, setAddOpen] = react.useState(false);
      const sidRef = react.useRef(null);
      const addToggleRef = react.useRef(null);
      const rowFocusRef = react.useRef(new Map());
      const registerFocus = react.useCallback((id, api) => {
        if (api) rowFocusRef.current.set(id, api);
        else rowFocusRef.current.delete(id);
      }, []);
      const refreshRef = react.useRef(null);
      const claimRef = react.useRef(null);
      const accountsTabRef = react.useRef(null);
      const modelsTabRef = react.useRef(null);
      const autoCheckInRef = react.useRef(null);
      const importLocalRef = react.useRef(null);
      const modelAllOnRef = react.useRef(null);
      const modelAllOffRef = react.useRef(null);
      const modelFocusRef = react.useRef(new Map());
      const modelInputRef = (key) => {
        let ref = modelFocusRef.current.get(key);
        if (!ref) { ref = { current: null }; modelFocusRef.current.set(key, ref); }
        return ref;
      };
      const focusModelLater = (key) => {
        setTimeout(() => {
          const ref = modelFocusRef.current.get(key);
          const el = ref && ref.current;
          if (el && typeof el.focus === "function") el.focus();
        }, 0);
      };
      const focusLater = (ref) => {
        setTimeout(() => {
          const el = ref && ref.current;
          if (el && typeof el.focus === "function") el.focus();
        }, 0);
      };
      const focusRowLater = (id, method) => {
        setTimeout(() => {
          const api = rowFocusRef.current.get(id);
          if (api && typeof api[method] === "function") api[method]();
        }, 0);
      };
      const tRef = react.useRef(t);
      tRef.current = t;

      const applyServerDoc = apply;
      const invoke = async (area, label, fn) => {
        if (busyRef.current) return undefined;
        busyRef.current = true;
        setBusy(label);
        setNotice(null);
        try {
          const result = await fn();
          if (result && result.accounts) applyServerDoc(result);
          return result;
        } catch (e) {
          if (e && e.body && e.body.accounts) applyServerDoc(e.body);
          setNotice({ area, kind: "err", text: actionError(tRef.current, (e && e.body) || { message: String(e?.message ?? e) }) });
          return undefined;
        } finally {
          busyRef.current = false;
          setBusy("");
        }
      };

      const accounts = Array.isArray(doc?.accounts) ? doc.accounts : [];
      const managedRows = accounts.filter((a) => a.managed);
      const enabledAccounts = accounts.filter((a) => a.enabled);
      const models = Array.isArray(doc?.models) ? doc.models : [];
      const catalog = doc?.catalog || {};

      async function onToggle(acct) {
        if (!acct.managed) return;
        const r = await invoke("accounts", "toggle:" + acct.id, () => postJson(ACCOUNTS_PATH, { op: "setEnabled", accountId: acct.id, enabled: !acct.enabled }));
        focusRowLater(acct.id, "focusSwitch");
        if (!r) return;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "accounts", kind: "err", text: actionError(tt, r) }); return; }
        setNotice({ area: "accounts", kind: "ok", text: tt(acct.enabled ? "accountDisabledOk" : "accountEnabledOk", { name: acct.name }) });
      }
      async function onRemove(acct) {
        const index = accounts.findIndex((a) => a.id === acct.id);
        const r = await invoke("accounts", "remove:" + acct.id, () => postJson(ACCOUNTS_PATH, { op: "remove", accountId: acct.id }));
        if (!r) return false;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "accounts", kind: "err", text: actionError(tt, r) }); return false; }
        setNotice({ area: "accounts", kind: "ok", text: tt("deletedOk", { name: acct.name }) });
        const remaining = Array.isArray(r.accounts) ? r.accounts : [];
        const next = remaining[index] || remaining[remaining.length - 1];
        setTimeout(() => {
          const api = next ? rowFocusRef.current.get(next.id) : undefined;
          if (api && typeof api.focusDelete === "function") api.focusDelete();
          else if (addOpen && sidRef.current && typeof sidRef.current.focus === "function") sidRef.current.focus();
          else if (addToggleRef.current && typeof addToggleRef.current.focus === "function") addToggleRef.current.focus();
        }, 0);
        return true;
      }
      async function onRename(acct, nextName) {
        const r = await invoke("accounts", "rename:" + acct.id, () => postJson(ACCOUNTS_PATH, { op: "rename", accountId: acct.id, name: nextName }));
        if (!r) return false;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "accounts", kind: "err", text: actionError(tt, r) }); return false; }
        setNotice({ area: "accounts", kind: "ok", text: tt("updatedNameOk", { name: r.name || nextName }) });
        return true;
      }
      async function onMove(acct, direction) {
        const r = await invoke("accounts", "move:" + acct.id, () => postJson(ACCOUNTS_PATH, { op: "move", accountId: acct.id, direction }));
        if (!r) { focusRowLater(acct.id, direction === "up" ? "focusUp" : "focusDown"); return; }
        if (r.ok === false) { setNotice({ area: "accounts", kind: "err", text: actionError(tRef.current, r) }); focusRowLater(acct.id, direction === "up" ? "focusUp" : "focusDown"); return; }
        const remaining = Array.isArray(r.accounts) ? r.accounts : accounts;
        const managed = remaining.filter((a) => a.managed);
        const index = managed.findIndex((a) => a.id === acct.id);
        const shouldFlip = (direction === "up" && index === 0) || (direction === "down" && index === managed.length - 1);
        const method = direction === "up" ? (shouldFlip ? "focusDown" : "focusUp") : (shouldFlip ? "focusUp" : "focusDown");
        focusRowLater(acct.id, method);
      }
      async function onRefresh() {
        const r = await invoke("models", "refresh", () => postJson(REFRESH_PATH, {}));
        focusLater(refreshRef);
        if (!r) return;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "models", kind: "err", text: actionError(tt, r) }); return; }
        setNotice({ area: "models", kind: "ok", text: tt("refreshedOk", { count: r.count ?? r.modelCount ?? 0 }) });
      }
      async function onClaim() {
        const r = await invoke("accounts", "claim", () => postJson(CLAIM_PATH, {}));
        focusLater(claimRef);
        if (!r) return;
        const tt = tRef.current;
        const results = Array.isArray(r.results) ? r.results : [];
        if (results.length === 0) { setNotice({ area: "accounts", kind: "err", text: actionError(tt, r) }); return; }
        const failed = results.filter((x) => !x.ok);
        if (failed.length === 0) { setNotice({ area: "accounts", kind: "ok", text: tt("claimDone") }); return; }
        if (failed.length === results.length) {
          const details = failed.map((x) => tt("claimFailureLine", { account: x.account || "—", reason: checkinResultText(tt, x) })).join(tt("listJoin"));
          setNotice({ area: "accounts", kind: "err", text: tt("claimAllFailed") + " " + details });
          return;
        }
        setNotice({ area: "accounts", kind: "warn", text: tt("claimPartial", { n: failed.length }) });
      }
      async function onToggleAutoCheckIn() {
        const next = !autoOn;
        const r = await invoke("accounts", "autoCheckIn", () => postJson(SETTINGS_PATH, { autoCheckIn: next }));
        focusLater(autoCheckInRef);
        if (!r) return;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "accounts", kind: "err", text: actionError(tt, r) }); return; }
        setNotice({ area: "accounts", kind: "ok", text: tt(next ? "autoEnabledOk" : "autoDisabledOk") });
      }
      async function onToggleModel(model) {
        if (busyRef.current) return;
        const r = await invoke("models", "model:" + model.key, () => postJson(MODELS_PATH, { op: "setEnabled", key: model.key, enabled: model.enabled === false }));
        focusModelLater(model.key);
        if (!r) return;
        const tt = tRef.current;
        if (r.ok === false) setNotice({ area: "models", kind: "err", text: actionError(tt, r) });
      }
      async function onSetAllModels(enabled) {
        if (busyRef.current) return;
        const ref = enabled ? modelAllOnRef : modelAllOffRef;
        const r = await invoke("models", enabled ? "models:all-on" : "models:all-off", () => postJson(MODELS_PATH, { op: "setAll", enabled }));
        focusLater(ref);
        if (!r) return;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "models", kind: "err", text: actionError(tt, r) }); return; }
        setNotice({ area: "models", kind: "ok", text: tt(enabled ? "modelsAllEnabledOk" : "modelsAllDisabledOk", { count: Number(r.modelCount) || 0 }) });
      }
      async function onImportLocal() {
        if (busyRef.current) return;
        const r = await invoke("accounts", "importLocal", () => postJson(IMPORT_LOCAL_PATH, {}));
        focusLater(importLocalRef);
        if (!r) return;
        const tt = tRef.current;
        if (r.ok === false) { setNotice({ area: "accounts", kind: "err", text: actionError(tt, r) }); return; }
        const results = Array.isArray(r.results) ? r.results : [];
        const names = results.map((x) => x.name || x.wpsName).filter(Boolean).join(tt("listJoin")) || "—";
        setNotice({ area: "accounts", kind: "ok", text: tt("localImportOk", { added: Number(r.added) || 0, updated: Number(r.updated) || 0, names }) });
      }
      async function onAdd(ev) {
        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
        if (busyRef.current) return;
        const value = sid.trim();
        if (!value) {
          setSidError(tRef.current("sidRequired"));
          if (sidRef.current && typeof sidRef.current.focus === "function") sidRef.current.focus();
          return;
        }
        busyRef.current = true;
        setBusy("add");
        setSidError("");
        setNotice(null);
        const tt = tRef.current;
        try {
          const r = await postJson(ACCOUNTS_PATH, { op: "add", sid: value, name: name.trim() });
          if (r && r.accounts) applyServerDoc(r);
          if (r.ok === false) {
            setSidError(actionError(tt, r));
            focusLater(sidRef);
            return;
          }
          setSid(""); setName(""); setShowSid(false);
          setAddOpen(false);
          setNotice({ area: "accounts", kind: "ok", text: tt(r.updated ? "updatedOk" : "addedOk", { name: r.name || name.trim() || "—" }) });
          focusLater(addToggleRef);
        } catch (e) {
          if (e && e.body && e.body.accounts) applyServerDoc(e.body);
          setSidError(actionError(tt, (e && e.body) || { message: String(e?.message ?? e) }));
          focusLater(sidRef);
        } finally {
          busyRef.current = false;
          setBusy("");
        }
      }

      function closeAdd() {
        setAddOpen(false);
        setSidError("");
        setShowSid(false);
        focusLater(addToggleRef);
      }

      if (!doc) {
        const offline = !!error && !loading;
        const header = h(Header, { status: loading ? "loading" : "offline", t });
        return h("section", { className: "lx-root", "aria-labelledby": "lx-title", "aria-busy": loading ? "true" : undefined },
          h("style", null, CSS),
          header,
          loading
            ? h("div", { className: "lx-loading", role: "status", "aria-live": "polite" }, h("span", { className: "lx-spinner lg", "aria-hidden": "true" }), h("span", null, t("loading")))
            : h("div", { className: "lx-error-panel", role: "alert" },
                h(Icon, { name: "alertCircle", size: 20 }),
                h("div", { className: "lx-error-body" },
                  h("div", { className: "lx-error-title" }, t("loadFailedTitle")),
                  h("div", { className: "lx-error-text" }, humanError(error, t)),
                  h("button", { type: "button", className: "lx-btn", disabled: loading, onClick: () => { void reload(); } }, loading ? t("retrying") : t("retry")),
                ),
              ),
        );
      }

      const enabledCount = Number(doc.enabledAccountCount) || 0;
      const totalCount = Number(doc.accountCount) || 0;
      const status = error ? "offline" : (doc.pending || !doc.ready) ? "starting" : enabledCount > 0 ? "ready" : totalCount > 0 ? "allDisabled" : "noAccount";
      const autoHours = doc.config?.checkInIntervalHours ?? 6;
      const autoOn = doc.config?.autoCheckIn !== false;
      const modelCount = Number(doc.modelCount) || 0;
      const totalModelCount = Math.max(modelCount, Number(doc.catalogModelCount) || models.length);
      const catErrorText = catalog.error ? catalogErrorText(t, catalog.error) : "";
      let modelsMeta;
      if (enabledCount === 0) modelsMeta = "";
      else if (catalog.source === "live") modelsMeta = catalog.updatedAt ? t("modelsMeta", { count: totalModelCount, time: formatTime(catalog.updatedAt) }) : t("modelsMetaFallback", { count: totalModelCount });
      else modelsMeta = t("modelsMetaFallback", { count: totalModelCount });
      let modelsWarning = null;
      if (enabledCount > 0 && catalog.error) {
        if (catalog.source === "live") {
          modelsWarning = t("catalogStaleNote", { time: formatTime(catalog.updatedAt), message: catErrorText });
        } else {
          modelsWarning = t("catalogFallbackNote", { message: catErrorText });
        }
      }
      const modelKeyword = modelQuery.trim().toLowerCase();
      // 搜索只收窄视图；全选/全不选仍作用于完整目录，保持既有操作语义。
      const shownModels = modelKeyword === ""
        ? models
        : models.filter((model) => [model.name, model.key, model.tag, model.multiplier]
          .some((value) => String(value || "").toLowerCase().includes(modelKeyword)));
      const tabs = [
        { id: "accounts", label: t("tabAccounts"), count: totalCount, ref: accountsTabRef },
        { id: "models", label: t("tabModels"), count: totalModelCount, ref: modelsTabRef },
      ];
      function onTabKeyDown(ev) {
        if (busy) return;
        const index = tabs.findIndex((item) => item.id === tab);
        let nextIndex = -1;
        if (ev.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
        else if (ev.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (ev.key === "Home") nextIndex = 0;
        else if (ev.key === "End") nextIndex = tabs.length - 1;
        if (nextIndex < 0) return;
        ev.preventDefault();
        const next = tabs[nextIndex];
        setTab(next.id);
        focusLater(next.ref);
      }

      const accountsPanel = h("section", { className: "lx-panel", "aria-labelledby": "lx-accounts-title" },
        h("div", { className: "lx-panel-head" },
          h("h3", { id: "lx-accounts-title", className: "lx-panel-title" }, t("accountsTitle")),
          h("span", { className: "lx-pill" }, t("accountsPill", { enabled: enabledCount, total: totalCount })),
          h("span", { className: "lx-toolbar-spacer" }),
          h(StatusBadge, { status, t }),
        ),
        h("p", { className: "lx-panel-sub" }, t("accountsOrderHint")),
        h("div", { className: "lx-setting lx-auto-setting" },
          h("button", {
            type: "button", role: "switch", ref: autoCheckInRef, className: "lx-switch",
            "aria-checked": autoOn ? "true" : "false", "aria-label": t("autoToggle"),
            "aria-busy": busy === "autoCheckIn" ? "true" : undefined,
            disabled: !!busy, onClick: () => { void onToggleAutoCheckIn(); },
          }, h("i", { "aria-hidden": "true" })),
          h("div", { className: "lx-setting-body" },
            h("span", { className: "lx-auto-label" }, t(busy === "autoCheckIn" ? "autoSaving" : "autoToggle")),
            h("p", { className: "lx-help lx-auto-hint" }, autoOn ? t("autoOn", { hours: autoHours }) : t("autoOff")),
          ),
        ),
        notice && notice.area === "accounts" ? h(Notice, { kind: notice.kind, text: notice.text }) : null,
        accounts.length === 0
          ? h("div", { className: "lx-empty" },
              h("span", { className: "lx-empty-icon", "aria-hidden": "true" }, h(Icon, { name: "user", size: 18 })),
              h("p", { className: "lx-empty-title" }, t("emptyTitle")),
              h("p", { className: "lx-empty-text" }, t("emptyText")),
            )
          : h("div", { className: "lx-account-list" },
              accounts.map((acct, index) => h(AccountRow, {
                key: acct.id, acct, ordinal: index + 1,
                managedIndex: acct.managed ? managedRows.findIndex((a) => a.id === acct.id) : -1,
                managedTotal: managedRows.length, busy, t,
                onToggle, onRemove, onRename, onMove, registerFocus,
              })),
            ),
        h("div", { className: "lx-toolbar" },
          h("button", { type: "button", ref: claimRef, className: enabledAccounts.length > 0 ? "lx-btn primary" : "lx-btn", disabled: !!busy || enabledAccounts.length === 0, "aria-busy": busy === "claim" ? "true" : undefined, onClick: () => { void onClaim(); } },
            busy === "claim" ? h("span", { className: "lx-spinner", "aria-hidden": "true" }) : h(Icon, { name: "checkCircle", size: 15 }),
            h("span", null, busy === "claim" ? t("signing") : t("claim")),
          ),
          h("span", { className: "lx-toolbar-spacer" }),
          h("button", {
            type: "button", ref: addToggleRef, className: accounts.length === 0 && !addOpen ? "lx-btn primary" : "lx-btn",
            id: "lx-add-toggle", "aria-label": t("addTitle"), "aria-expanded": addOpen ? "true" : "false", "aria-controls": addOpen ? "lx-add-form" : undefined,
            disabled: !!busy, onClick: () => { if (addOpen) closeAdd(); else { setSidError(""); setAddOpen(true); } },
          },
            h(Icon, { name: addOpen ? "chevronUp" : "plus", size: 15 }),
            h("span", null, t("addTitle")),
          ),
        ),
        h("p", { className: "lx-help lx-actions-help" }, t("actionsHelp")),
        addOpen ? h("hr", { className: "lx-divider" }) : null,
        addOpen ? h("form", { id: "lx-add-form", className: "lx-add", onSubmit: onAdd, noValidate: true },
          h("div", { className: "lx-subhead-row" }, h("h4", { className: "lx-subhead" }, t("addTitle"))),
          h("p", { className: "lx-help" }, t("addDesc")),
          h("div", { className: "lx-field" },
            h("label", { className: "lx-label", htmlFor: "lx-add-name" }, t("nameLabel")),
            h("input", { id: "lx-add-name", className: "lx-input", type: "text", value: name, onChange: (ev) => setName(ev.target.value), placeholder: t("namePlaceholder"), maxLength: 48, autoComplete: "off", disabled: !!busy }),
          ),
          h("div", { className: "lx-field" },
            h("label", { className: "lx-label", htmlFor: "lx-add-sid" }, t("sidLabel")),
            h("div", { className: "lx-input-wrap" },
              h("input", {
                ref: sidRef, id: "lx-add-sid", className: "lx-input lx-sid-input" + (sidError ? " has-error" : ""),
                type: showSid ? "text" : "password", value: sid,
                onChange: (ev) => { setSid(ev.target.value); if (sidError) setSidError(""); },
                placeholder: t("sidPlaceholder"), autoComplete: "off", autoCapitalize: "off", autoCorrect: "off", spellCheck: false, disabled: !!busy,
                "aria-invalid": sidError ? "true" : undefined, "aria-describedby": sidError ? "lx-sid-error lx-sid-help" : "lx-sid-help",
              }),
              h("button", { type: "button", className: "lx-eye", disabled: !!busy, "aria-label": showSid ? t("hideSid") : t("showSid"), "aria-pressed": showSid ? "true" : "false", title: showSid ? t("hideSid") : t("showSid"), onClick: () => setShowSid(!showSid) }, h(Icon, { name: showSid ? "eyeOff" : "eye", size: 16 })),
            ),
            sidError ? h("div", { id: "lx-sid-error", className: "lx-field-error", role: "alert" }, sidError) : null,
            h("div", { id: "lx-sid-help", className: "lx-help" }, t("sidHelp")),
          ),
          h("div", { className: "lx-add-actions" },
            h("button", { type: "submit", className: accounts.length === 0 ? "lx-btn primary" : "lx-btn", disabled: !!busy, "aria-busy": busy === "add" ? "true" : undefined },
              busy === "add" ? h("span", { className: "lx-spinner", "aria-hidden": "true" }) : h(Icon, { name: "plus", size: 15 }),
              h("span", null, busy === "add" ? t("adding") : t("add")),
            ),
            h("button", { type: "button", className: "lx-btn", disabled: !!busy, onClick: closeAdd }, t("cancel")),
            h("span", { className: "lx-add-note" }, h(Icon, { name: "lock", size: 13 }), t("localOnly")),
          ),
          h("div", { className: "lx-local-import" },
            h("button", { type: "button", ref: importLocalRef, className: "lx-btn sm", disabled: !!busy, "aria-busy": busy === "importLocal" ? "true" : undefined, onClick: () => { void onImportLocal(); } },
              busy === "importLocal" ? h("span", { className: "lx-spinner", "aria-hidden": "true" }) : h(Icon, { name: "refresh", size: 14 }),
              h("span", null, busy === "importLocal" ? t("importingLocal") : t("importLocal")),
            ),
            h("p", { className: "lx-help" }, t("localImportDesc")),
          ),
        ) : null,
        h("details", { className: "lx-details" },
          h("summary", null,
            h("span", null, t("todayListTitle")),
            h("span", { className: "lx-details-note" }, todaySummaryText(t, doc)),
          ),
          h("div", { className: "lx-details-body" },
            enabledAccounts.length === 0
              ? h("p", { className: "lx-help" }, t("noEnabledAccounts"))
              : h("div", { className: "lx-check-list" },
                  enabledAccounts.map((acct) => {
                    const c = acct.checkinToday;
                    return h("div", { key: acct.id, className: "lx-check-row", "data-state": c ? (c.ok ? "ok" : "err") : "idle" },
                      h("span", { className: "lx-check-ico", "aria-hidden": "true" }, h(Icon, { name: c ? (c.ok ? "check" : "x") : "minus", size: 14 })),
                      h("span", { className: "lx-check-name", title: acct.name }, acct.name),
                      h("span", { className: "lx-check-msg", title: checkinSummary(t, c) }, checkinSummary(t, c)),
                      c && c.at ? h("span", { className: "lx-check-time" }, formatTime(c.at)) : null,
                    );
                  }),
                ),
          ),
        ),
      );

      const modelsPanel = h("section", { className: "lx-panel", "aria-labelledby": "lx-models-title" },
        h("div", { className: "lx-panel-head" },
          h("h3", { id: "lx-models-title", className: "lx-panel-title" }, t("modelsTitle")),
          h("span", { className: "lx-pill" }, t("modelsEnabledSummary", { enabled: modelCount, total: totalModelCount })),
          h("span", { className: "lx-toolbar-spacer" }),
          h("button", { type: "button", ref: refreshRef, className: "lx-btn sm", disabled: !!busy, "aria-busy": busy === "refresh" ? "true" : undefined, onClick: () => { void onRefresh(); } },
            busy === "refresh" ? h("span", { className: "lx-spinner", "aria-hidden": "true" }) : h(Icon, { name: "refresh", size: 14 }),
            h("span", null, busy === "refresh" ? t("refreshing") : t("refresh")),
          ),
        ),
        h("p", { className: "lx-panel-sub" }, t("modelsHelp")),
        modelsMeta ? h("div", { className: "lx-models-meta" },
          h("span", { className: "lx-pill", "data-tone": catalog.source === "live" ? "ok" : "warn" }, h(Icon, { name: catalog.source === "live" ? "activity" : "archive", size: 12 }), t(catalog.source === "live" ? "sourceLive" : "sourceFallback")),
          h("span", null, modelsMeta),
        ) : null,
        modelsWarning ? h("div", { className: "lx-models-warning", role: "status" }, h(Icon, { name: "alertTriangle", size: 14 }), h("span", null, modelsWarning)) : null,
        models.length > 0 ? h("div", { className: "lx-models-toolbar" },
          h("span", { className: "lx-search" },
            h("input", { className: "lx-input", type: "search", value: modelQuery, placeholder: t("modelsSearch"), "aria-label": t("modelsSearch"), onChange: (ev) => setModelQuery(ev.target.value) }),
          ),
          h("div", { className: "lx-models-bulk" },
            h("button", { type: "button", ref: modelAllOnRef, className: "lx-btn sm", disabled: !!busy, onClick: () => { void onSetAllModels(true); } }, t("modelsSelectAll")),
            h("button", { type: "button", ref: modelAllOffRef, className: "lx-btn sm", disabled: !!busy, onClick: () => { void onSetAllModels(false); } }, t("modelsSelectNone")),
          ),
        ) : null,
        (models.length > 0 && modelCount === 0) ? h("div", { className: "lx-models-warning", role: "status" }, h(Icon, { name: "alertTriangle", size: 14 }), h("span", null, t("modelsNoneEnabled"))) : null,
        notice && notice.area === "models" ? h(Notice, { kind: notice.kind, text: notice.text }) : null,
        models.length === 0
          ? h("div", { className: "lx-empty lx-empty-small" }, enabledCount === 0 ? t("noModelsAccount") : t("noModels"))
          : shownModels.length === 0
            ? h("div", { className: "lx-empty lx-empty-small" }, t("modelsNoMatch"))
            : h("div", { className: "lx-model-grid" }, shownModels.map((model) => h(ModelTile, { key: model.key, model, t, busy, onToggle: onToggleModel, inputRef: modelInputRef(model.key) }))),
      );

      return h("section", { className: "lx-root", "aria-labelledby": "lx-title", "aria-busy": loading ? "true" : undefined },
        h("style", null, CSS),
        h(Header, { status, t }),
        error ? h("div", { className: "lx-stale" },
          h(Icon, { name: "alertTriangle", size: 15 }),
          h("span", { className: "lx-stale-text" }, t("staleNote", { message: humanError(error, t) })),
          h("button", { type: "button", className: "lx-btn sm", disabled: loading, onClick: () => { void reload(); } }, loading ? t("retrying") : t("retry")),
        ) : null,
        h("div", { className: "lx-tabs", role: "tablist", "aria-label": t("title"), onKeyDown: onTabKeyDown },
          tabs.map((item) => h("button", {
            key: item.id, ref: item.ref, type: "button", role: "tab", id: `lx-tab-${item.id}`,
            className: "lx-tab", "aria-selected": tab === item.id ? "true" : "false", "aria-controls": `lx-panel-${item.id}`,
            tabIndex: tab === item.id ? 0 : -1, disabled: !!busy, onClick: () => setTab(item.id),
          },
            h("span", null, item.label),
            item.count > 0 ? h("span", { className: "lx-tab-count" }, String(item.count)) : null,
          )),
        ),
        h("div", { id: "lx-panel-accounts", role: "tabpanel", "aria-labelledby": "lx-tab-accounts", hidden: tab !== "accounts" }, accountsPanel),
        h("div", { id: "lx-panel-models", role: "tabpanel", "aria-labelledby": "lx-tab-models", hidden: tab !== "models" }, modelsPanel),
      );
    }

    const NOOP = () => undefined;
    function guard(label, fn) {
      try { return fn(); } catch (e) { console.error(`[${BUNDLE_NAME}] ${label} failed:`, e); return undefined; }
    }

    const inject = ["slots", "locale"];
    function apply(ctx) {
      guard("locale register", () => {
        if (ctx.locale && typeof ctx.locale.register === "function") {
          const dispose = ctx.locale.register(NAMESPACE, { zh, en });
          try { ctx.effect(() => dispose, "dsh-connect-lingxi: settings copy"); } catch { if (typeof dispose === "function") dispose(); }
        }
      });
      const boundT = guard("locale bind", () => (ctx.locale && typeof ctx.locale.bind === "function" ? ctx.locale.bind(NAMESPACE) : undefined));
      const labelT = (key) => {
        let text;
        if (typeof boundT === "function") { try { text = boundT(key); } catch {} }
        if (text === undefined || text === null || text === key) text = fallbackDict[key] !== undefined ? fallbackDict[key] : zh[key];
        return text !== undefined ? text : key;
      };

      guard("settings.section", () => {
        ctx.slots.inject("settings.section", () => guard("settings.section page", () => {
          const disposers = [];
          disposers.push(ctx.slots.register(
            { name: "settings.section", id: SECTION_ID, order: 41, label: () => labelT("navLabel"), locale: NAMESPACE },
            Card,
          ));
          try {
            const iconInject = ctx.slots.inject("settings.section.icon", () => {
              const d = ctx.slots.register({ name: "settings.section.icon", id: SECTION_ID, locale: NAMESPACE }, SectionIcon);
              disposers.push(d);
              return d;
            });
            if (typeof iconInject === "function") disposers.push(iconInject);
          } catch (e) { console.error(`[${BUNDLE_NAME}] settings nav icon failed:`, e); }
          return () => { for (const d of disposers) { try { if (typeof d === "function") d(); } catch {} } };
        }) ?? NOOP);
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = BUNDLE_NAME;
    exports.BUNDLE_NAME = BUNDLE_NAME;
    exports.Card = Card;
    exports.SectionIcon = SectionIcon;
    exports.SETTINGS_SECTION_ID = SECTION_ID;
    exports.STRINGS = { zh, en };
    exports.CSS = CSS;
    exports.ERR_KEY = ERR_KEY;
    exports.ICONS = ICONS;
    return module.exports;
  },
});
