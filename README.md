# @hjf2687/dsh-connect-lingxi

把 **WPS 灵犀（Lingxi）** 的原生 Agent 通道接进 DeepSeek Harness —— 只用本机登录凭据
（`wps_sid`）直连灵犀云端，**不需要启动灵犀客户端**。

## 能力

- **原生工具调用**：不再走只能发纯文本的旧 WebSocket 通道。DSH 的完整
  `messages`、`tools`、`tool_choice`、`max_tokens`、`temperature` 会经本机回环 shim
  透传到灵犀 `agent-runtime`，并把上游原生 `tool_calls` / `reasoning_content` / `usage`
  翻译回标准 OpenAI SSE。灵犀模型因此可以在专家模式里像其它 provider 一样调用 DSH 工具。
- **只走专家/Agent 模式**：创建 run 时固定 `current_mode: "agent"`，不进入纯聊天/对话模式；
  插件不会改动 DSH 的模式、预设或默认模型选择。
- **推理档位**：按灵犀目录的 `reasoning_efforts` 生成 pi-ai 的 `thinkingLevelMap`
  （例如只暴露 `low` / `high` / `max`），未声明的档位不会出现在 DSH 里。
- **图片输入**：上游目录声明多模态的模型会暴露 `text + image`；DSH durable attachments 的图片
  以标准 OpenAI `image_url` 分段透传，不再被插件静默丢弃。纯文本模型仍只声明 `text`。
- **账号池**：支持多账号、启用/停用、排序、重命名、删除；从上到下优先使用。取消请求不冷却
  账号；登录失效等硬故障在有可用账号时不再充当备胎；软冷却账号自动排到可用账号之后。
- **模型目录**：从上游实时读取 14 个模型的倍率、标签、上下文与最大输出规格；刷新失败时保留
  上次成功目录并明确标记错误，从未成功时才显示内置兜底并标明「兜底」。
- **逐模型勾选启用**：模型目录里每个模型都有复选框，可单独开关或「全选 / 全不选」；启用偏好
  保存在 `model-prefs.json`，重启后仍生效。DSH 的模型选择器、provider 与 `/v1/models` 只暴露
  勾选的模型；默认全部启用，新出现的目录条目也默认启用；全部取消时会明确提示。
- **识别凭据属于哪个 WPS 账号**：账号行通过只读 profile 接口显示 `WPS 账号：<账号名>`，并在
  账号库保存该名称；新增账号默认用 WPS 账号名作备注（也可自己填写）。
- **读取新版灵犀当前登录**：新版灵犀客户端已不再更新旧 `~/.lingxi/auth.json`。设置页新增
  「读取本机灵犀当前登录」按钮，在用户点击时读取本机新版灵犀的 Chromium cookie 分区，
  自动发现有效 `wps_sid`、用 profile 接口确认账号名并按 WPS 名称添加/更新；不会读取密码，
  原始 `sid` 只在 Host 内存与本机账号库中，不返回浏览器。
- **幂等签到**：自动或手动签到都不会在「今日已签到」上循环空转；成功/失败按账号持久化到
  `state.json`，重启后仍知道今天哪些账号已领过；已成功的账号自动检查时跳过。设置页可直接
  启停自动签到，选择保存在 `checkin-prefs.json`，重启后保留。
- **设置页重做**：浅色/深色主题共用官方 `--dsw-alias-*` 令牌，修复深色下主按钮与开关不可见；
  支持加载/失败/离线缓存状态、字段级校验、内联改名与删除确认、键盘焦点、中英文文案和
  清晰的签到详情与目录来源提示；「账号 / 模型」分标签页展示，模型目录支持搜索。

## 链路

```
DSH PiAiAdapter(pi-ai, openai-completions)
  -> 本机回环 shim（127.0.0.1 随机端口，OpenAI 兼容 SSE，每进程随机 Bearer）
  -> lingxi.wps.cn 原生 Agent 通道（失败自动尝试备用域名 lingxi.kdocs.cn）
       1) POST /api/aioffice/v1/cowork/sessions
       2) POST /api/public/v1/credits/runs
       3) POST /api/public/v1/agent-runtime/chat/completions
```

首次失败（尚未开始输出）返回真实 HTTP 状态码与 OpenAI `{error:{message,type,code}}`；
开始输出后的错误发送标准流内 `error` 帧再 `[DONE]`，不会拼进助手正文伪装成功；
客户端断开时通过 `AbortSignal` 取消上游流，避免继续消耗智点。

## 安装

从 npm 安装（包名带 `@hjf2687/` scope）：

```sh
dsh plugin --profile desktop add @hjf2687/dsh-connect-lingxi
```

本地开发目录安装：

```sh
dsh plugin --profile desktop add D:/tools/AI/DSH-plugins/dsh-connect-lingxi
```

装完重启 DSH 桌面版，模型选择器里出现 `灵犀（WPS）` 分组。

## 设置界面

**设置 → 灵犀（WPS）**：页内分为「账号 / 模型」两个标签页，切换时保留未提交的草稿；
标签页支持方向键与 Home / End 键盘导航。

- **账号池**：每行显示顺序、备注名、打码后的 `sid`、来源与启用/冷却状态；支持启用开关、
  内联改名、上移/下移、带二次确认的删除。环境变量提供的账号显示为只读、不可删除或改顺序。
  顶部是自动签到开关；账号列表下方是「立即签到」与「添加账号」按钮。
- **添加账号**：默认折叠，点「添加账号」展开；可选备注名 + `wps_sid`（可粘贴裸值、`wps_sid=...` 或整段 Cookie）；
  先调目录接口验证再落盘；凭据输入默认隐藏，可切换显示；错误在对应字段或面板内提示。同一
  `wps_sid` 再次添加会重新启用并保留原备注名（填写新备注名才会改名）；环境变量已提供的凭据为只读。
  添加成功或点「取消」后折叠并回到「添加账号」按钮；取消时未提交的草稿保留到下次展开。
- **今日签到详情**：收在「今日签到详情」折叠区里，摘要显示今日进度，展开后逐账号展示结果与失败原因。
- **模型目录**：每个模型显示名称、key、倍率、tag 与上下文；顶部有「刷新」、启用计数和搜索框
  （按模型名、key、tag 或倍率过滤）。每个模型前有复选框可单独启用/停用；「全选 / 全不选」
  始终作用于完整目录，不受搜索过滤影响。实时目录与内置兜底目录有明确徽标；刷新失败时显示
  「仍为上次成功目录」及错误。
- 有旧数据时后台轮询失败不会把页面清空，而是保留上次数据并在顶部提示重试。

## 凭据与存储

存储位置：`<DSH_HOME>/.lingxi-connect/`（默认 `~/.dsh/.lingxi-connect/`）。

- `accounts.json`：账号池 `[{id, name, sid, enabled, source}]`，权限尽量收紧；`sid` 只保存在本机，
  不写配置、不进日志，设置页接口只返回打码后的 `sid`。
- `state.json`：每个账号当天签到结果与最近一次签到汇总（不含 `sid`）。
- `checkin-prefs.json`：自动签到开关与检查间隔，不含 `sid`；设置页开关优先于插件 config。
- `model-prefs.json`：仅保存被取消勾选的模型 key 数组 `{version:1,disabledModels:[...]}`；不存在
  或为空表示全部启用。删除该文件可恢复默认全选。
- `sessions.json`：原生 Agent 通道的 DSH 对话 → 上游 session 映射，跨重启复用；只存会话元数据，不存登录凭据。旧 WebSocket 记录因缺少原生通道信息不会复用。

账号来源与恢复：

1. 环境变量 `LINGXI_WPS_SID`：作为只读账号排在候选最前，不落盘。
2. `accounts.json`：设置页管理/手动编辑。
3. 仅当 `accounts.json` **不存在** 时，首次启动尝试从旧 `~/.lingxi/auth.json` 的
   `wps_sid.value` 导入一条「本机登录」。删除所有账号后 `accounts.json` 为 `[]`，重启不会再
   自动导入。
4. 新版 WPS 灵犀不再把切换后的登录态写回 `~/.lingxi/auth.json`，所以切换账号后该旧文件不变。
   请点设置页「读取本机灵犀当前登录」：Host 在 Windows 下读取 `%APPDATA%\WPS 灵犀`（兼容
   `kdesk` 等同族目录）的 `Local State` 与各 `Network/Cookies` 快照，用当前 Windows 用户的
   DPAPI 解包 AES key，再解 OSCrypt v10/v11 的 `wps_sid`；逐个用只读 profile 接口验证并取
   WPS 账号名。已经存在的凭据只更新账号名，新凭据按 WPS 名称加入并启用。

## 配置项（插件 config）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用灵犀 provider |
| `autoCheckIn` | `true` | 自动签到开关；启动约 8 秒后首次检查，之后按间隔检查 |
| `checkInIntervalHours` | `6` | 自动签到检查间隔（小时，1–24）；仅处理今天尚未成功的启用账号 |
| `catalogRefreshSeconds` | `600` | 后台模型目录刷新间隔（秒，最小 60） |

手动「立即签到」始终检查所有启用账号；并发的手动/自动签到共享同一轮，不会重复领取。
设置页「自动签到」开关会立即启停定时器并持久化；未操作过开关时沿用上面的 config 默认值。

## 限制

- **仅图片、仅多模态模型**：非图片附件仍不转发；只有上游目录声明 `support_multimodal` 的模型
  接收 `image_url`。图片格式已接通离线链路，实际上游识图效果仍需真实模型复核。
- **会话复用与清理**：原生通道每轮发送完整对话与工具历史；同一账号、模型与 DSH 对话的上游
  session 会持久化复用，不再因满 1 小时或 DSH 重启而强制新建。每次 completion 仍创建独立 run；
  确认尚未创建 run，或上游明确拒绝请求时，会删除这次新建的空 session；网络中断等结果不明的情况
  保守保留，已有成功记录的 session 也不清理。首次成功响应后把会话标记为 `DSH · …`，session
  失效时才重建一次；`409 ResourceConflict` 不换 run 或换账号重复提交。
- 上游是 WPS 灵犀的非公开接口，路径或字段可能随客户端版本变化；协议参考社区协议文档，
  本插件为独立实现。若上游调整，可能需要更新 `lib/agent.js` 与 `lib/api.js`。
- 上游写操作包括签到、创建/重命名/删除 session 和创建 run；本机还会写账号库、会话映射、签到状态与模型启用偏好。「已签到」由上游返回与本地状态共同判断。
- **读取本机灵犀登录的限制**：仅 Windows、仅新版 Chromium OSCrypt v10/v11；客户端运行中会
  锁定部分 cookie 数据库，这些分区会被跳过并在结果中记录原因（实测本机仍能从可读分区找到
  当前两个有效登录态）。若以后客户端改变存储/加密格式，需要更新 `lib/local-auth.js`。

## 测试与自测

离线自动化测试（不联网、不消耗智点）：

```sh
npm test
```

覆盖账号池冷却、持久化、原生 SSE 翻译、图片分段透传、原生 `tool_calls` 回环转发、错误状态码、
取消传播、Host 设置页路由完整 CRUD/刷新/签到/自动签到设置流程，以及前端渲染与交互、中英文文案、
主题令牌静态检查。

真实链路自测（会消耗少量智点）：

```sh
node scripts/shim-e2e.mjs --tools   # 真实 shim：流式/非流式/原生工具调用 + 工具结果回流
node scripts/selftest.mjs          # 真实目录 + 多轮上下文 + 任务清单
node scripts/selftest.mjs --claim  # 额外真实领取当天签到
```
`npm test` 的离线用例覆盖：模型勾选路由/持久化/provider 实际模型列表过滤、全选与清空、
WPS 账号名显示与本地登录导入路由（stub）、OSCrypt 解密、SQLite cookie 快照读取等。

## 参考与验证

- WPS 灵犀原生 Agent 协议参考社区文档：<https://github.com/xinstart-1/dsh-connect-lingxi/blob/main/docs/PROTOCOL.md>
  （仅作为协议资料；本插件代码独立实现，不照搬其实现或额外依赖）。
- 2026-12-18 实测（真实账号）：模型目录 14 个模型；流式回复、非流式回复、
  `finish_reason=tool_calls` 的原生 `get_secret_code` 调用，以及把 `TOOL-OK-7788` 作为工具结果
  回流后模型正确回答 `TOOL-OK-7788` 均通过。真实请求消耗了少量智点。
- 尚未由自动化覆盖：DSH 桌面进程重启后灵犀 provider 在专家模式里的实际 UI 工具执行闭环与
  真实图片上传/识图效果；这些需实机复核。
