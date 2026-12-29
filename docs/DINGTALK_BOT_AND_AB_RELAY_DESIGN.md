# cc-web 钉钉双向 Bot 与 A/B 接力模块设计方案

> 基于当前 `cc-web-my` 源码（`my@9e73405`，Node.js `v24.22.3`，内置 `node:sqlite` + 现有唯一依赖 `ws@8.18.0`）编写。
> 关联背景调研见 [MULTI_AGENT_WORKBENCH_RESEARCH.md](./MULTI_AGENT_WORKBENCH_RESEARCH.md)。

## 一、设计目标与边界

本方案解决两个明确的高频需求，并把它们联成一条可用的工作流：

1. **钉钉双向 Bot**：在手机或电脑钉钉里直接给 `cc-web` 发指令、追问、查进度、停止任务；当后台任务结束或需要人工拍板时，钉钉主动推送摘要，用户直接在钉钉回复即可继续执行。
2. **A/B 接力**：支持两种由简到繁的跨 Agent 协作，复用 `cc-web` 现有的 Claude Code、Codex、Antigravity 运行链路与网关路由：
   - **单次跨 Agent 审查（`review_once`）**：人工点一下，把某个工作区的改动交给另一个 Agent 只读审查并带回带文件行号的意见。
   - **固定流水线接力（`ab_pipeline`）**：`A 设计 → B 实现 → A 审查 → B 返工 → A 复审`，每一步由服务端按明确回执推进，遇到异常、疑问或达到返工/预算上限时暂停，并通过网页和钉钉通知人工处理。

### 首期明确不做（控制复杂度）

- **不做通用自由群聊与任意 DAG 编排器**：首期只支持单次审查和固定 A/B 角色接力。
- **不做自动 `git commit` / `git push` / `git merge`**：代码改动停留在工作目录或用户绑定的 worktree，提交流程保持人工确认。
- **不做自动创建多仓 repo manifest worktree**：首期先绑定已有目录或已有 worktree，提供只读 Git diff 快照；单仓自动建 worktree 放到下一阶段。
- **不引入新 npm 依赖**：持久化使用 Node 24 内置 `node:sqlite`，钉钉 Stream 长连接直接复用现有 `ws@8.18.0` 和 Node 内置 `https`。
- **不把新逻辑继续堆进 `server.js` 和 `public/app.js`**：当前 `server.js` 已 9,495 行、`public/app.js` 已 12,544 行；新能力全部放在独立模块中，只在主文件留极薄的接入点。

---

## 二、总体架构与模块划分

```mermaid
flowchart TD
    DT["钉钉客户端（单聊 / 群聊 @Bot）"]
    WEB["cc-web 浏览器（public/app.js + public/relay-panel.js）"]
    DTS["lib/dingtalk-stream.js（Stream 长连接 + 双通道发消息）"]
    DTB["lib/dingtalk-bot.js（鉴权白名单 + 指令路由 + 线程映射）"]
    SRV["server.js（极薄接入层：handleMessage / onTurnSettled / recoverProcesses）"]
    REL["lib/relay-engine.js（A/B 状态机 + 回执校验 + 预算与防死循环保护）"]
    GIT["lib/worktree-diff.js（只读 Git 检查 + 固定版本 patch 快照）"]
    DB["lib/state-db.js（node:sqlite 持久化：去重 / 绑定 / 任务 / 派发）"]
    CLI["Claude / Codex / Antigravity detached 子进程 + scripts/ccweb-relay.js"]

    DT <-->|"WebSocket Stream + OpenAPI/sessionWebhook"| DTS
    DTS <--> DTB
    DTB <--> SRV
    DTB <--> REL
    WEB <-->|"WebSocket + 只读 diff HTTP"| SRV
    SRV <--> REL
    REL <--> GIT
    DTB <--> DB
    REL <--> DB
    SRV -->|"spawn / resume"| CLI
    CLI -.->|"可写阶段写 receipt.json"| REL
```

### 新增文件与现有文件改动清单

| 文件 | 角色 | 说明 |
| --- | --- | --- |
| `lib/state-db.js` | 新增 | 基于 `node:sqlite` 管理 `sessions/_state/cc-web-state.sqlite`（WAL 模式，`0o600`），提供事务、去重和查询接口 |
| `lib/dingtalk-stream.js` | 新增 | 零依赖钉钉 Stream 客户端（`/v1.0/gateway/connections/open` + `ws` 长连接 + 心跳/断线重连 + 立即 ACK + `sessionWebhook`/OpenAPI 双通道发送） |
| `lib/dingtalk-bot.js` | 新增 | 钉钉消息鉴权、指令解析、会话/接力绑定、长回复分片与摘要裁剪、主动推送封装 |
| `lib/worktree-diff.js` | 新增 | 只读 Git 工具：识别仓库根/分支/HEAD、校验工作区、生成固定版本的 `changes.patch` 与 `sha256` |
| `lib/relay-engine.js` | 新增 | A/B 接力状态机：支持 `review_once` 与 `ab_pipeline`、双层回执校验、5 道防翻车保护、启动恢复对齐 |
| `scripts/ccweb-relay.js` | 新增 | 给可写阶段 Agent 调用的本地小命令（提交交付回执或请求人工决策，原子写 `receipt.json`） |
| `public/relay-panel.js` | 新增 | 前端独立面板：单次审查弹窗、A/B 接力时间线与 Diff 查看、人工回复入口、钉钉 Bot 设置页 |
| `server.js` | 轻量修改 | 仅增加约 100～150 行接入代码：初始化模块、`onTurnSettled` 回调、`recoverProcesses` 对齐、WS 路由与 `GET /api/relay-diff` |
| `lib/agent-runtime.js` | 轻量修改 | 允许 `sanitizeAgentChildEnv` 透传白名单内的 `CC_WEB_RELAY_*` 环境变量（绝不放命令行参数） |
| `public/index.html` / `public/app.js` | 轻量修改 | 引入 `relay-panel.js`，在会话顶栏加“交给另一 Agent 审查”按钮，在侧栏和设置页挂接面板入口 |

---

## 三、共享持久化层：`lib/state-db.js`

`cc-web` 原有会话仍保留 `sessions/<id>.json` 不变，避免破坏现有兼容性和恢复逻辑。钉钉 Bot 与 A/B 接力需要跨事件幂等、防并发双发和重启可恢复，因此统一放进单文件 SQLite：`sessions/_state/cc-web-state.sqlite`（权限 `0o600`，开启 `PRAGMA journal_mode = WAL` 和 `PRAGMA busy_timeout = 5000`）。

### 核心表结构

| 表名 | 主键 / 唯一约束 | 核心字段 | 用途 |
| --- | --- | --- | --- |
| `dingtalk_inbox` | `msg_id PRIMARY KEY` | `conversation_key`, `sender_staff_id`, `raw_text`, `route_result`, `created_at` | 收到 Stream 回调后先原子插入再 ACK，防止钉钉重推导致同一条消息触发两次 Agent |
| `dingtalk_bindings` | `conversation_key PRIMARY KEY` | `conversation_type` (`1`单聊/`2`群聊), `conversation_id`, `sender_staff_id`, `active_session_id`, `active_relay_id`, `session_webhook`, `webhook_expires_at`, `updated_at` | 记录每个钉钉单聊/群聊当前绑定的 `cc-web` 会话或 A/B 接力，以及最新的临时回复地址 |
| `dingtalk_quota_monthly` | `month_key PRIMARY KEY` (`YYYY-MM`) | `inbound_count`, `outbound_count`, `warned_80pct` | 统计免费组织每月 5,000 次调用余量，到 80% 提醒，避免不知情超限 |
| `relays` | `id PRIMARY KEY` | `title`, `mode` (`review_once`/`ab_pipeline`), `state`, `cwd`, `repo_root`, `base_sha`, `agent_a_session_id`, `agent_b_session_id`, `agent_a_cfg_json`, `agent_b_cfg_json`, `current_stage`, `round_num`, `max_rework_rounds`, `budget_usd`, `budget_tokens`, `spent_usd`, `spent_tokens`, `last_diff_sha256`, `waiting_reason`, `waiting_question`, `dingtalk_conversation_key`, `created_at`, `updated_at` | 保存每条审查/接力任务的完整状态、预算、当前阶段和绑定渠道 |
| `relay_dispatches` | `dispatch_id PRIMARY KEY`；唯一索引 `(relay_id, stage, round_num, attempt)` | `target_role` (`A`/`B`), `session_id`, `run_id`, `status` (`pending`/`running`/`completed`/`failed`/`cancelled`), `receipt_status`, `receipt_json`, `diff_sha256`, `patch_path`, `cost_usd`, `input_tokens`, `created_at`, `finished_at` | 每次拉起 Agent 前先插 `pending`，拿到 `run_id` 更新 `running`；重启恢复和防重复派发的唯一依据 |
| `relay_events` | `id AUTOINCREMENT` | `relay_id`, `dispatch_id`, `actor` (`user`/`A`/`B`/`system`/`dingtalk`), `kind`, `summary`, `artifact_path`, `payload_json`, `created_at` | 时间线记录，网页端和钉钉 `/status` 直接按此展示发生了什么、审的是哪个版本 |

---

## 四、模块一：钉钉双向 Bot（`lib/dingtalk-stream.js` + `lib/dingtalk-bot.js`）

### 1. 接入方式与前置条件

- **采用企业内部应用机器人 + Stream 模式**：不需要公网 IP、不需要域名和反向代理，由本机 `cc-web` 主动向 `https://api.dingtalk.com/v1.0/gateway/connections/open` 申请连接票据，再建立出方向 WebSocket 长连接（实测当前开发服务器直连 `api.dingtalk.com` 约 40ms）。
- **组织权限现实问题**：如果公司钉钉组织不给个人开放“创建企业内部应用”权限，可以在钉钉里自己建一个**免费个人团队/组织**（本人即管理员，免审批发布并开通 `qyapi_robot_sendmsg` 权限），在同一个钉钉客户端里切换或置顶对话即可。
- **免费额度控制**：个人免费组织的 Webhook + Stream 额度为 **5,000 次/自然月**。因此设计上**严禁把模型流式输出逐段推给钉钉**，只发送以下低频消息：
  1. 收到任务后立即回 1 条简短受理提示（如“已开始执行，会话 `ab12cd34`”）；
  2. 整个回合或接力阶段结束时发 1 条结果摘要（附 `cc-web` 网页链接）；
  3. 遇到 `waiting_human`、报错或被占线拒绝时发 1 条提醒。

### 2. Stream 协议生命周期与可靠回复

1. **建连与重连（`lib/dingtalk-stream.js`）**：
   - 仅当 `config/dingtalk.json` 中 `enabled: true` 且非测试默认关闭状态时启动。
   - 请求 `/v1.0/gateway/connections/open`，订阅 `CALLBACK` topic `/v1.0/im/bot/messages/get`，用返回的 `endpoint?ticket=...` 建立 `ws` 连接。
   - 收到 `SYSTEM` / `ping` 立即原样回 200；收到 `SYSTEM` / `disconnect` 或网络断开后按指数退避（2s → 5s → 15s → 30s + 随机抖动）重新换票建连。
   - **单实例保护**：同一个 `clientId` 在两台机器或两个进程同时连 Stream 会互相抢占回调；启动日志打印 `clientId` 前缀并提示确保只有线上 `cc-web` 实例开启 `enabled: true`，`scripts/regression.js` 默认禁用真实外连，只连本地 mock WebSocket。
2. **先去重 + 秒回 ACK，再异步跑 Agent**：
   - 钉钉 Stream 要求几秒内返回 ACK，否则会重试投递。
   - 收到 `CALLBACK` 后同步执行：① 检查 `senderStaffId` 是否在白名单内；② 向 `dingtalk_inbox` 插入 `msg_id`（主键冲突则直接 ACK 跳过）；③ 立即回 `code: 200` ACK；④ 异步交给 `dingtalk-bot.js` 处理并拉起 `handleMessage`。
3. **回复与主动推送双通道**：
   - 每次收到用户消息时，把 `sessionWebhook` 和 `sessionWebhookExpiredTime` 更新到 `dingtalk_bindings`。
   - 发送消息时优先判断：`sessionWebhook` 存在且距离过期还剩超过 60 秒 → 直接 POST `sessionWebhook`（最快、不依赖 `accessToken`）。
   - 如果 `sessionWebhook` 已过期，或消息是后台 A/B 接力主动触发的（用户很久没发话）→ 自动走企业内部应用 OpenAPI（缓存 `POST /v1.0/oauth2/accessToken`，提前 5 分钟刷新）：
     - 单聊（`conversationType === '1'`）：`POST /v1.0/robot/oToMessages/batchSend`（用 `robotCode` + `senderStaffId`）；
     - 群聊（`conversationType === '2'`）：`POST /v1.0/robot/groupMessages/send`（用 `robotCode` + `openConversationId`）。
   - 单条 markdown 超过 3,600 字符时自动截断并在末尾附 `cc-web` 会话直达链接，避免触发钉钉单条消息长度上限或白白消耗多条额度。

### 3. 钉钉侧交互指令设计

日常发普通文本直接续聊当前绑定的会话；如果当前聊天绑定了一个处于 `waiting_human` 的 A/B 接力，普通文本会先提示“当前接力正在等你拍板，请用 `/reply <内容>` 回复接力，或用 `/chat <内容>` 发给普通会话”，避免误把闲聊当成拍板指令。

| 指令 | 作用 |
| --- | --- |
| `<普通文本>` | 发送给当前绑定的 `cc-web` 会话（若尚未绑定，自动按默认配置新建会话） |
| `/new [claude\|codex\|agy] [目录]` | 新建并绑定一个 `cc-web` 会话 |
| `/use <sessionId前缀>` | 切换当前钉钉聊天绑定的已有 `cc-web` 会话 |
| `/sessions` | 列出最近 8 个会话及运行状态 |
| `/status` | 查看当前绑定会话和活跃 A/B 接力的阶段、轮次、耗时与花费 |
| `/stop` | 中止当前绑定会话正在运行的进程（复用 `killProcess` 杀进程组） |
| `/relay start <cwd> <需求>` | 用默认 A/B 预设发起一条 `ab_pipeline` 接力，并自动绑定到当前钉钉聊天 |
| `/review [sessionId前缀] [claude\|codex\|agy]` | 对指定会话的工作区发起一次只读跨 Agent 审查 |
| `/reply [relayId] <决策说明>` | 回复处于 `waiting_human` 的接力并自动续跑 |
| `/pause [relayId]` / `/resume [relayId]` / `/cancel [relayId]` | 暂停、恢复或取消指定接力 |
| `/help` | 查看指令清单 |

### 4. 配置与安全红线

- 配置文件落盘到 `config/dingtalk.json`，使用现有 `atomicWriteJson(..., { mode: 0o600 })`，包含：`enabled`、`clientId`、`clientSecret`、`robotCode`、`allowedStaffIds`（必填白名单，空数组时拒绝一切入站指令，**默认拒绝**）、`allowedConversationIds`（可选群白名单）、`defaultAgent`、`defaultCwd`、`publicBaseUrl`（用于在回复里拼接网页查看链接）。
- 对前端下发配置时，`clientSecret` 复用现有 `maskToken` 脱敏；更新配置时若提交含 `****` 则保留原密钥。
- 与现有 `config/notify.json` 的单向钉钉 Webhook 互不冲突，老通知功能保持原样可用。

---

## 五、模块二：A/B 接力（`lib/worktree-diff.js` + `lib/relay-engine.js` + `scripts/ccweb-relay.js`）

### 1. 两种模式共用一套审查与快照底座

- **模式 1：`review_once`（单次跨 Agent 审查）**
  - 用户在网页或钉钉选定某个工作区/源会话（例如 B 刚改完代码），选择审查者 Agent A（如 Claude / Codex / Antigravity）和基线版本（默认 `HEAD` 或创建任务时记录的 `baseSha`）。
  - 服务端先调用 `lib/worktree-diff.js` 生成只读补丁快照 `changes.patch` 和改动统计，再以只读模式（`permissionMode: 'plan'`）拉起 A 审查这份固定快照，把带 `file:line` 的审查意见存进 `relay_events` 并推回网页和钉钉。
  - **是否让 B 返工完全由人点按钮决定**，最安全、最先落地。
- **模式 2：`ab_pipeline`（固定 A/B 自动接力）**
  - 复用 `review_once` 的快照和审查逻辑，按固定流水线串起两个独立 `cc-web` 会话（A 会话和 B 会话各自保留自己的上下文、模型和网关，互不污染）：

```mermaid
stateDiagram-v2
    [*] --> created
    created --> designing : 从设计起步(派给A)
    created --> implementing : 已有方案直接实现(派给B)
    created --> reviewing : 已有改动直接审查(派给A)
    designing --> implementing : A 提交有效方案回执
    implementing --> reviewing : B 提交有效实现回执 + 生成diff快照
    reviewing --> completed : A 审查结论为 approved
    reviewing --> reworking : A 要求修改 且 未超返工/预算上限
    reworking --> reviewing : B 提交回执 且 diff 有实质变化
    designing --> waiting_human : 缺有效回执 / A提问 / 报错 / 人工暂停
    implementing --> waiting_human : 缺有效回执 / B提问 / 报错 / 预算超限
    reviewing --> waiting_human : 缺有效回执 / A需人工拍板 / 超返工上限
    reworking --> waiting_human : diff 无变化 / 缺有效回执 / 报错 / 超限
    waiting_human --> designing : 人工回复继续设计
    waiting_human --> implementing : 人工回复继续实现
    waiting_human --> reviewing : 人工回复继续审查
    waiting_human --> reworking : 人工回复继续返工
    waiting_human --> completed : 人工直接验收结束
    waiting_human --> cancelled : 人工取消
```

### 2. 双层交付回执机制（解决只读沙箱限制）

这是比之前 Codex 方案最关键的改进：在 `cc-web` 里，Codex 的 `plan` 模式使用 `-s read-only`（禁止写文件且阻断网络），Claude 使用 `--permission-mode plan`，Antigravity 使用 `--mode plan`。如果强制要求只读审查阶段的 Agent 调本地接口或写文件，在 Codex 下会直接被沙箱拦死。因此拆成两层：

#### 层 1：可写阶段（`design` / `implement` / `rework`）走本地回执命令 `scripts/ccweb-relay.js`

- `relay-engine.js` 启动子进程前，往该次子进程的 `env` 注入白名单变量（绝不出现在命令行参数里）：
  - `CC_WEB_RELAY_RECEIPT_PATH`：`sessions/_relays/<relayId>/dispatches/<dispatchId>/receipt.json`
  - `CC_WEB_RELAY_DISPATCH_ID`：本次派发唯一 ID
  - `CC_WEB_RELAY_STAGE`：`design` / `implement` / `rework`
- 提示词明确告知 Agent：阶段完成后必须执行一次本地命令（使用脚本绝对路径，兼容所有 shell）：
  - 提交产出：`node <abs>/scripts/ccweb-relay.js submit --status done --summary "..." --artifact <相对或绝对路径> --tests "npm run regression: pass"`
  - 需要人拍板：`node <abs>/scripts/ccweb-relay.js ask-human --question "..." --summary "..."`
- `scripts/ccweb-relay.js` 做本地字段校验并附带当前 `dispatchId` 和时间戳，原子写到 `CC_WEB_RELAY_RECEIPT_PATH`。

#### 层 2：只读审查阶段（`review`）走严格格式代码块 + 服务端校验

- 因为 `review` 强制运行在 `plan`（只读）模式，Agent A 不需要写任何文件，只需在回答末尾输出一个带固定标记的 JSON 块（` ```ccweb-receipt-json ... ``` `），包含固定字段：

```json
{
  "dispatchId": "dsp_xxxx",
  "verdict": "approved | changes_requested | waiting_human",
  "summary": "一句话审查结论",
  "issues": [
    {
      "severity": "blocker | major | minor",
      "file": "lib/relay-engine.js",
      "line": 128,
      "detail": "具体问题与修改要求"
    }
  ],
  "question": "仅 waiting_human 时填写，需要用户确认的具体问题"
}
```

- **失败即停（fail-closed）规则**：
  - `verdict === 'changes_requested'` 但 `issues` 为空 → 判为无效回执。
  - 若 Agent 正常退出（无报错、未超上下文）但漏写或写坏了回执块 → 最多在同一线程内自动补发 **1 次**仅要求补交格式回执的短追问（类似现有 Codex 空回答追问）。
  - 仍然拿不到有效回执，或者进程出错/中止/触发上下文停机 → **绝不自动推进下一棒**，直接切到 `waiting_human`（`waiting_reason = 'invalid_receipt'` 或 `'runtime_error'`），把最后一段原文推到网页和钉钉让用户决定。

### 3. 五道防翻车硬保险

1. **目录互斥与固定版本快照（`lib/worktree-diff.js`）**
   - 同一个 `cwd` 同时只允许存在 1 条处于活跃态（非 `completed`/`cancelled`/`failed`）的接力，防止两个任务互踩文件。
   - `implement` / `rework` 结束后、唤醒 A 审查前，服务端用 `execFileSync('git', ...)`（`shell: false`，禁止任意拼接参数）独立采集：`HEAD` SHA、`git status --porcelain`、`git diff <baseSha>`，保存成只读快照文件 `sessions/_relays/<relayId>/rounds/<round>/changes.patch` 并计算 `diffSha256`。
   - A 审查时拿到的是这份固定 `changes.patch` 路径 + 改动文件清单，明确告知“以本轮快照为准，不改代码”。
2. **返工“零改动”熔断**
   - 在 `rework` 阶段结束后，对比服务端实测的新 `diffSha256` 和上一轮 `last_diff_sha256`：如果完全一致（B 嘴上说改了，实际代码一字节没动），直接拦截，不唤醒 A 复审，转 `waiting_human (reason: 'no_effective_diff')`。
3. **返工轮次与费用/Token 硬上限**
   - 默认 `max_rework_rounds = 2`（即最多：初审 → 返工 1 → 复审 1 → 返工 2 → 终审）。超过后不再自动返工，暂停等人裁决。
   - 默认预算上限可配置（建议初始默认 `budget_usd = 5.0` 或 `budget_tokens = 2,000,000` 有效输入 token）。每次 `relay_dispatches` 结束后从 `turnResult` 累加 `spent_usd` / `spent_tokens`；每次派发下一棒前先查预算，超标立刻转 `waiting_human (reason: 'budget_exceeded')`。
4. **重启恢复与防重复派发**
   - 每轮派发必须先在 SQLite 事务中写入 `relay_dispatches`（唯一索引 `(relay_id, stage, round_num, attempt)`），状态为 `pending`；拉起 `handleMessage` 拿到 `runId` 后更新为 `running`。
   - `cc-web` 重启时，`recoverProcesses()` 扫描完 `*-run/` 后调用 `relayEngine.reconcileOnStartup(...)`：
     - 子进程还活着 → 保持 `running`，等后续自然完成走正常 `onTurnSettled`；
     - 子进程在服务宕机期间已退出 → 走完输出回放后结算这条 `dispatch`；如果原定下一步已明确且接力未暂停，**默认采取稳妥策略**：先记为 `waiting_human (reason: 'recovered_after_restart')` 并通知用户一键点 `/resume` 继续（用户也可按需打开“重启后自动续跑”开关）；
     - 存在 `pending` 但没有对应存活进程的孤儿派发 → 标为 `failed` 并切 `waiting_human`，绝不盲目重发。
5. **三家 CLI 上下文异常统一兜底**
   - Claude 的自动 `/compact` 与运行中熔断续跑仍由 `server.js` 内部走完（`willContinue === true` 时**不**触发 `onTurnSettled`），只有整轮彻底结束（`!willContinue`）才交给 `relay-engine.js`。
   - 如果 Codex 撞上 800k 安全阈值暂停，或任一 Agent 报上下文超限/鉴权错误，`onTurnSettled` 会收到 `error` / `midRunPaused` 标记，接力立即暂停为 `waiting_human`，不把半成品往下游送。

### 4. 上下文传递策略（不爆窗口、不丢前提）

- A 和 B 各自维护一条独立的 `cc-web` 会话（各自用原生 resume），不把两个 Agent 的工具日志互塞。
- 每次阶段交接只给目标 Agent 发送一份**精简交接包**：
  - 原始用户需求（固定不变，放最前防跑偏）；
  - 上一步提交的简短摘要与结论；
  - 本轮固定产物文件路径（`sessions/_relays/<relayId>/artifacts/design-v1.md`、`rounds/1/changes.patch`、`rounds/1/review.json`），让 Agent 按需用读文件工具查看细节；
  - 若刚经历 `waiting_human`，把用户的最新拍板回复显式置顶标注。

---

## 六、与现有 `server.js` 和前端的最小接入点

### 1. `server.js` 只改 5 处

1. **启动装配**：初始化 `stateDb`、`worktreeDiff`、`relayEngine`、`dingtalkBot`；服务退出信号（`SIGINT`/`SIGTERM`）时优雅关闭钉钉 Stream WebSocket 与 SQLite 连接。
2. **`handleMessage` 支持可选 `extraEnv` 与 `runId` 回传**：让 `relayEngine` 能在不依赖浏览器 `ws` 的情况下拉起指定 `sessionId`（复用现有无 `ws` 路径，见 `server.js:3604-3627` `/loop` 与 `server.js:7609-7720` `handleMessageRun`），并拿到本次生成的 `runId` 写进 `relay_dispatches`。
3. **单一结算钩子 `onTurnSettled(sessionId, turnResult)`**：只在 `handleProcessComplete`（`server.js:4684-5220`）确认 `!willContinue` 且会话完成落盘后调用一次，统一驱动：
   - 若该会话属于活跃 `relay_dispatch` → 交 `relayEngine.handleDispatchComplete(...)`；
   - 若该会话直接绑定了钉钉聊天（非接力内部轮次）→ 交 `dingtalkBot.handleSessionTurnSettled(...)` 推送结果。
4. **重启恢复挂钩**：在 `recoverProcesses()`（`server.js:5299-5460`）末尾补充 `relayEngine.reconcileOnStartup(...)`。
5. **协议入口**：
   - HTTP 新增 1 个只读接口 `GET /api/relay-diff?relayId=...&round=...`（走与 `/api/file-preview` 相同的鉴权和 IP 封禁检查，只读取 `sessions/_relays/` 下的合法快照）；
   - WebSocket `switch` 新增少量消息类型：`relay_list`、`relay_get`、`relay_create`、`review_once_start`、`relay_action`（pause/resume/cancel/manual_advance）、`relay_reply_human`、`dingtalk_config_get`、`dingtalk_config_save`、`dingtalk_status`、`dingtalk_test_send`。

### 2. `lib/agent-runtime.js` 只改 1 处

- `sanitizeAgentChildEnv`（`lib/agent-runtime.js:211-219`）支持接收 `options.extraEnv`，仅放行 `CC_WEB_RELAY_*` 前缀的键，继续保持 `CC_WEB_PASSWORD`、`CLAUDECODE` 等环境变量的隔离清理。

### 3. 前端最小改动（新增 `public/relay-panel.js`）

- 所有新界面逻辑写在 `public/relay-panel.js`，复用现有 `diff-view.js` 渲染只读补丁、复用现有 `DOMPurify` 安全渲染管线。
- `public/app.js` 只做事件转发（把 `relay_*` / `dingtalk_*` 服务端 WS 消息交给 `RelayPanel`）和 3 个按钮挂载：
  1. 会话顶栏：“交给另一 Agent 审查”；
  2. 侧栏顶部 Tab/按钮：“A/B 接力”列表（红点提示 `waiting_human`）；
  3. 设置面板新增“钉钉双向 Bot”页签（显示 Stream 连接态、本月已用次数、白名单配置）。

---

## 七、分阶段实施与回归验证计划

每一步都独立可验收，并把自动化用例补进 `scripts/regression.js`（沿用现有隔离实例 + mock CLI + 临时目录机制，不碰线上 `cc-web-jp2.service`）：

| 阶段 | 交付内容 | 自动化回归验收（`npm run regression`） | 真实环境验收 |
| --- | --- | --- | --- |
| **Phase 1：持久化底座 + 钉钉双向 Bot** | `lib/state-db.js`、`lib/dingtalk-stream.js`、`lib/dingtalk-bot.js` + 设置面板 | 1. 本地 mock 钉钉 Stream WS 服务器验证：建连、ping/pong、断线重连、秒回 ACK；<br>2. 同一 `msg_id` 重推只执行 1 次；<br>3. 非白名单 `senderStaffId` 被拒；<br>4. `sessionWebhook` 过期后自动切 OpenAPI 发送；<br>5. `config/dingtalk.json` 权限为 `0o600` 且密钥脱敏 | 用钉钉企业内部应用（或个人免费组织应用）单聊发一条任务，关闭浏览器等待完成，验证钉钉收到回复、再发追问命中同一 `cc-web` 会话 |
| **Phase 2：只读 Diff + 单次跨 Agent 审查** | `lib/worktree-diff.js`、`lib/relay-engine.js`（`review_once`）、`public/relay-panel.js` 审查弹窗 | 1. 临时 Git 仓改 2 个文件，生成 `changes.patch` 与 `sha256`，确认原仓库 working tree / index 未被改写；<br>2. mock Agent A 返回合法 `ccweb-receipt-json` → 写入审查意见；<br>3. mock Agent A 漏写或写错回执 → 最多追问 1 次，失败转 `waiting_human` | 在网页选一个有改动的目录，点“交给另一 Agent 审查”（例如 Codex 改的交给 Claude `plan` 模式审），验证能看到带行号意见且未改任何代码 |
| **Phase 3：固定 A/B 自动接力 + 钉钉联动** | `scripts/ccweb-relay.js`、`ab_pipeline` 状态机、5 道硬保险、接力面板、钉钉 `/relay` & `/reply` | 1. 完整跑通 mock `A 设计 → B 实现 → A 要求修改 → B 返工 → A 通过`（无浏览器连接）；<br>2. mock B 返工未改文件 → 命中 `no_effective_diff` 暂停；<br>3. mock A 连续 3 次要求修改 → 达 `max_rework_rounds=2` 暂停；<br>4. 预算超限拦截；<br>5. 模拟服务重启，确认不重复派发且状态可恢复；<br>6. 钉钉 `/reply` 唤醒 `waiting_human` 接力继续跑完 | 关掉浏览器，在真实小改动上跑通一轮“A 出方案 → B 改代码 → A 审查 → B 返工 → A 通过”，并验证中途人工在钉钉回复拍板能恢复执行 |

---

## 八、开工前建议先确认的 3 件事

1. **钉钉应用归属**：你计划用公司钉钉组织（如果有权建内部应用），还是自己建一个免费个人团队来放这个 Bot？这两种方案在代码上完全一致，区别只在免费个人团队有 5,000 次/月上限（方案里已默认按低频摘要 + 月度计数保护）。
2. **A/B 接力的默认预设**：你平时最常用哪组搭配作为默认 A（设计与审查）和 B（实现与返工），例如 `A = Claude (或 Antigravity)`、`B = Codex`？是否需要首期就支持“从已有方案直接进 B 实现”或“从已有代码直接进 A 审查”？
3. **当前工作区未提交改动**：目前 `/home/huxiaojie/Tools/cc-web-my` 仓库里还有未提交的本地修改（`server.js`、`lib/agent-runtime.js`、`public/app.js` 等）；开始写代码前，是先基于当前工作区提交一个基线，还是开独立 `git worktree` 开发以免混在一起？
