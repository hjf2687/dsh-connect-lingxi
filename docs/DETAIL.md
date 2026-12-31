# 灵犀（WPS）接入说明

## 它做什么

把 WPS 灵犀的原生 Agent 通道接入 DeepSeek Harness 的模型选择器。链路：

```
DSH PiAiAdapter(pi-ai)
  -> 本机回环 shim（OpenAI 兼容 SSE + 每进程随机 Bearer）
  -> lingxi.wps.cn / lingxi.kdocs.cn（wps_sid cookie + 客户端指纹）
       1) POST /api/aioffice/v1/cowork/sessions
       2) POST /api/public/v1/credits/runs        current_mode: "agent"
       3) POST /api/public/v1/agent-runtime/chat/completions
```

不需要启动灵犀客户端，只要本机有有效的 `wps_sid`。插件不会改动 DSH 的模式、预设或默认模型；
灵犀侧固定以 Agent 模式创建 run，而不是纯聊天/对话通道。

## 原生能力

- **工具调用**：`lib/agent.js` 的 `buildUpstreamBody` 把完整 DSH 请求归一成上游可接受的形状
  （纯文本 `content` 归一为字符串、带图消息保留 OpenAI 分段、`developer` → `system`、
  `tool_choice` 对象降级为 `required`、
  `max_tokens`/`temperature`/`reasoning_effort` 映射），并原样保留 `tools`、助手
  `tool_calls`、工具结果 `tool_call_id` 等字段。上游返回的原生 `tool_calls` 由
  `LingxiSseTranslator` 转成标准 OpenAI 增量；工具结果回流后下一轮同样透传。
- **推理**：上游 `reasoning_content` 转成 pi-ai 可读的 `reasoning_content` 增量；
  模型目录的 `reasoning_efforts` 映射成 `thinkingLevelMap`（只开放上游声明档位）。
- **图片**：多模态目录模型声明 `input:["text","image"]`，接入 durable attachment 服务与请求图片
  预算；`image_url` 分段原样进入上游消息。非多模态模型仍只声明文本。
- **流式/非流式**：shim 同时支持 SSE 与返回折叠后的 `chat.completion` JSON；
  `usage.total_tokens` 自行按 prompt+completion 计算（上游该字段是上下文大小而不是本轮用量）。
- **错误语义**：首帧前失败返回真实 HTTP 状态（AUTH/NO_ACCOUNT 401、QUOTA 402、RATE_LIMIT 429、
  FORBIDDEN 403、AUDIT/INVALID_REQUEST 400、TIMEOUT 504、其余 502）及 OpenAI `error` JSON；
  已开始输出后的错误发流内 `data: {"error":...}` 再 `[DONE]`，不拼进正文。
- **取消**：客户端断开时取消下游读取并通过 `AbortSignal` 取消上游，不把取消计入账号冷却。
- **模型筛选与账号识别**：`GET /status` 的 `models[]` 每项带 `enabled`；`modelCount` 是已启用
  数量，`catalogModelCount` 是目录总数。`POST /models` 支持 `{op:"setEnabled",key,enabled}`
  与 `{op:"setAll",enabled}`；Host 只把已启用的目录条目构造成 pi-ai 模型，shim 的
  `/v1/models` 同样只看启用项，并在变更后 emit `llm/adapters-updated` 让 DSH 重新取模型。
  偏好只存 disabled key（`model-prefs.json`），默认全选、新模型默认开启。每条账号快照带
  `wpsName`（profile 接口返回的只读 WPS 账号名，不存完整身份信息）。

## 怎么用

1. 安装后重启 DSH，在模型选择器里选 `灵犀（WPS）` 下的模型（如
   `deepseek-v4.1-flash-1214`、`deepseek-v4-pro-0813`、`qwen3.8_flash`、`qwen4_max`、
   `GLM-5.4`、`kimi-k3`、`minimax_m4` 等，以实时目录为准）。
2. 首次启动若没有 `accounts.json`，会从 `~/.lingxi/auth.json` 导入一条本机凭据；
   也可用环境变量 `LINGXI_WPS_SID`，或在 **设置 → 灵犀（WPS）** 添加/管理账号。
3. 原生通道每轮发送完整 messages/tools 历史；同一账号、模型与 DSH 对话的上游 session
   持久化复用，不再按 1 小时 TTL 或 DSH 重启强制重建。每次 completion 创建独立 run；
   确认尚未创建 run 或上游明确拒绝时删除空 session；网络中断等结果不明的情况保守保留，
   已有成功记录的 session 也不删除。首次成功响应后以 `DSH · …` 标记会话标题。
   并发建 session 共享 Promise，session 失效安全重建一次；
   `409 ResourceConflict` 不通过换 run 或换账号重复提交。
4. 设置页支持：查看概览与状态、启停/重命名/排序/删除账号、添加并验证凭据、**读取本机
   灵犀当前登录**、刷新模型目录、逐模型勾选启用/停用（全选/全不选）、立即签到、查看今日
   逐账号签到详情、即时启停自动签到。环境变量账号为只读。

## 账号池与签到

- 候选顺序：环境变量账号最前，其余按设置页顺序；停用账号跳过。
- 冷却：只有可归因账号/网络的上游失败会冷却；`AUTH`/`FORBIDDEN` 等硬故障在有新鲜账号时不参与
  备胎；软冷却账号排在新鲜账号之后，全部冷却时按最早恢复排序 fail-open。取消与参数/审核错误
  不冷却。
- 刷新模型目录会尝试所有可用候选直到成功；失败保留上次成功目录并记录错误，从未成功时才显示
  内置兜底目录且来源标记 `fallback`。成功目录的 14 个模型含倍率（全角 `～` 归一为 `~`）、
  tag、多模态标记、上下文/最大输出与推理档位。
- 签到：自动任务只处理当天尚未成功的启用账号；手动任务检查全部启用账号；同一任务在一次
  运行中尝试过就记录，不再原地空转 12 轮；部分失败会如实返回并保留其他任务结果。
  当天结果写入 `state.json`，重启后不丢；删除账号同时清理其当天签到记录。
  自动签到开关保存在 `checkin-prefs.json`，优先于 config，切换后立即重建定时器。
- 设置页增改：同一 `wps_sid` 再次添加会重新启用（未填备注则保留原名）；环境变量已提供的
  同一凭据直接返回 `env-account-exists`，不访问上游、不落盘；Host 运行时启动失败时
  `/status` 返回 500 `startup-failed`，不再永久显示启动中。

## 存储与配置

- `<DSH_HOME>/.lingxi-connect/accounts.json`：账号库（含原始 `wps_sid`，仅本机、尽量 `0600`）；
  `accounts.json` 不存在才自动导入，显式空数组 `[]` 不会被重新填充。
- `<DSH_HOME>/.lingxi-connect/state.json`：`lastCheckIn` 与按账号的 `checkins`，不含 `sid`。
- `<DSH_HOME>/.lingxi-connect/checkin-prefs.json`：自动签到开关与检查间隔，不含 `sid`。
- `sessions.json` 保存原生 Agent 会话映射与元数据，供 DSH 重启后继续复用；不保存登录凭据。
- `model-prefs.json` 保存 `{version:1,disabledModels:string[]}`。
- config：`enabled`(true)、`autoCheckIn`(true)、`checkInIntervalHours`(6，1–24)、
  `catalogRefreshSeconds`(600，≥60)。

## 已知限制

- 仅多模态目录模型接收图片；非图片附件不转发。真实图片上传与识图效果仍需实机验证。
- 上游为 WPS 私有接口，字段可能随客户端更新变化，届时需同步调整协议层。
- 凭据是登录态，会过期；过期后账号进入 AUTH 冷却，需重新获取 `wps_sid` 并在设置页更新。
- 旧 `~/.lingxi/auth.json` 只属于旧版客户端，不再随新版灵犀切换账号更新；插件只在账号库
  不存在时尝试它。新版登录态由显式按钮读取 `%APPDATA%\WPS 灵犀\Partitions\*\Network\Cookies`
  等快照：DPAPI(CurrentUser) 只用于解包本机 Chromium OSCrypt key，cookie 解密在本进程
  完成，不记录原始 sid。只支持 Windows/OSCrypt v10/v11；客户端占用导致 EBUSY 的分区跳过。

## 验证状态（2026-12-18）

- **真实链路已实测**：真实账号模型目录（14 个模型）；`scripts/shim-e2e.mjs --tools`：
  流式单轮返回「收到」、非流式返回「OK」、带 `tools` 的请求返回
  `finish_reason=tool_calls` 与原生的 `call_... get_secret_code({})`，回传工具结果
  `TOOL-OK-7788` 后模型原样回答 `TOOL-OK-7788`。测试消耗少量智点。
- **本机登录发现实测（2026-12-18）**：在运行中的新版 WPS 灵犀上读取到两个有效登录态
  （账号名已隐去）；旧 `~/.lingxi/auth.json` 停留在 2026-11-26，而新版
  `%APPDATA%\WPS 灵犀\auth-snapshot.json` 为加密数据且 cookie 分区在切换账号后更新。
  根 `Network\Cookies` 等分区因客户端占用被跳过，但不影响从账号可读分区导入。profile
  只返回 `id/name/corp_id`，插件只展示 `name`。
- **离线自动化**：`npm test` 全部通过，覆盖 pool/store/api/agent/shim、Host 路由
  （增删改排序、刷新失败保留、签到幂等与状态落盘）以及设置页渲染交互、主题令牌与中英文文案。
- **待实机复核**：新源码需重启 DSH 桌面版后在运行中的宿主里加载；浅色/深色设置页实际效果、
  DSH 专家模式里真实工具执行闭环与模型选择器行为需用户重启后确认；图片输入尚未实现。
