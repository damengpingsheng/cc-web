# 前后端契约

> WebSocket 消息契约、HTTP 路由、Session JSON 结构、附件流程、斜杠命令。契约**无 schema 驱动**，前后端耦合隐式 — 改动需双向检查。

## WebSocket 协议

### 客户端 → 服务端

`server.js` 客户端消息入口：`auth` 单独分支 + switch 共 43 个 case = **44 个 type**（按符号名 `ws.on('message')` 与 switch 定位最稳）。

| 类型 | 用途 |
|---|---|
| `auth` | 鉴权握手（独立分支，在 WS `message` 事件回调顶部，switch 之前）。负载可选 `password` 或 `token`，两者其一即可 |
| `message` | 用户消息（含文本/图片/斜杠命令）。可选 `requestId`（前端生成的请求 id）：新会话首条消息用它绑定欢迎页队列与 `/goal` 的归属；已有会话的普通发送、队列派发和历史重发也会带它，服务端忙时原样回传，前端据此只撤销这次没启动的请求 |
| `claude_recovery_choice { recoveryToken, sessionId, action }` | Claude transcript 缺失后的恢复选择。`action=restore_snapshot` 校验并恢复本地快照；`action=new_context` 清除失效 `claudeSessionId`。两者都会重放同一条原消息；`action=cancel` 放弃本次恢复，不启动 CLI、不写历史，并通知其他页面关闭同一弹窗 |
| `abort` | 中断当前生成。已拉起的进程由服务端 kill 整个进程组；请求还在等待模型目录/网关校验、尚未拉起 CLI 时，取消这次待启动请求，由服务端在下一个检查点回 `done`（`willContinue: false`），并同步给当前挂载该会话的全部页面。停止只作用于页面当前挂载的会话：同一连接上属于其他会话（或欢迎页尚未确定会话）的待启动 token 不会被取消。详见 [RUNTIME.md](./RUNTIME.md) |
| `interactive_response { sessionId, requestId, behavior, answers?, message? }` | 回答 Claude 回合内交互请求。`behavior: 'allow'` 时权限类请求放行；AskUserQuestion 用 `answers`（`{ 问题文本: 答案 }`）填充并用 `updatedInput.answers` 写回，没有有效答案则按拒绝处理。`behavior: 'deny'`（可带 `message`）表示拒绝或跳过。服务端写回 CLI stdin 后广播 `interactive_resolved`；请求已失效时只回 `interactive_resolved { ok: false, reason: 'stale' }` |
| `new_session` | 新建会话（local/remote）。可选 `requestId`：服务端在对应 `session_info` 中原样回传，前端据此只让发起请求的那次创建接收队列/Goal |
| `load_session` | 加载会话 |
| `delete_session` | 删除会话 |
| `rename_session` | 重命名会话 |
| `audit_session_titles` | 扫描由首条用户消息派生的会话标题，并按可用模型配置生成内容型标题建议 |
| `apply_session_titles { changes }` | 备份后批量更新标题。每项含 `id` / `oldTitle` / `newTitle`；任一会话正在运行或标题已变化时整批拒绝 |
| `set_mode` | 切换 permissionMode |
| `set_session_gateway { sessionId, gateway }` | 切换会话级网关；`gateway` 为 `proxy-apirouter` / `proxy-llmproxy` / `direct-apirouter` / `direct-llmproxy` / `direct-mm_magpie`，下一轮生效。Antigravity 会话额外接受 `cli-default`（CLI / 默认配置，落盘为 `''`），且只支持 `direct-*`；其他 agent 传 `cli-default` 会收到 `error` |
| `list_sessions` | 拉取会话列表 |
| `search_session_bodies { requestId, query, regex }` | 按需扫描会话 JSON 中 user / assistant 的正文。`regex=false` 为 Unicode 不区分大小写子串，`regex=true` 为 Unicode 不区分大小写正则；返回会话 id、命中数和首个命中片段。工具调用、工具输出、system、压缩摘要和本地命令不参与匹配 |
| `detach_view` | 关闭查看模式 |
| `get_notify_config` / `save_notify_config` / `test_notify` | 通知配置 |
| `change_password` | 改密 |
| `get_model_config` / `save_model_config` | Claude 模型模板 |
| `get_codex_config` / `save_codex_config` | Codex profile |
| `get_llmproxy_usage { force? }` | 查询当前登录用户配置的 llmproxy 个人用量；默认命中 3 分钟缓存，`force=true` 强制刷新 |
| `get_apirouter_usage { force? }` | 使用模型 `sk-` key 查询 APIRouter 的 key 累计用量、钱包额度和最近一次订阅计费；默认命中 3 分钟缓存，`force=true` 强制刷新 |
| `fetch_models` | 拉取可用模型列表 |
| `check_update` | 检查版本更新 |
| `read_claude_local_config` / `read_codex_local_config` | 读本地 CLI 配置 |
| `save_local_snapshot` / `restore_claude_local_snapshot` | 本地配置快照 |
| `get_dev_config` / `save_dev_config` | Dev 配置（GitHub/SSH） |
| `list_native_sessions` / `import_native_session` | Claude 原生会话 |
| `list_codex_sessions` / `import_codex_session` | Codex 原生会话 |
| `list_cwd_suggestions` | cwd 建议列表 |
| `group_create { name }` | 新建分组（trim 非空、重名拒绝） |
| `group_rename { groupId, name }` | 重命名分组（同名校验排除自身） |
| `group_delete { groupId }` | 删除分组（**连带删除组内全部会话**，复用单删清理逻辑） |
| `session_move { sessionId, groupId }` | 会话归组/移出分组（`groupId` 为 `''`/null = 移出；**不改 `session.updated`**） |

### 服务端 → 客户端

`public/app.js` 中 `handleServerMessage` 函数，共 **48 个 case**：

| 类型 | 用途 |
|---|---|
| `auth_result` | 鉴权结果。失败时含 `reason`（`invalid_password` / `session_expired` / `auth_failed`，3 类收敛值）+ 可选 `banned: true` |
| `error` | 错误。启动前失败（模型校验不通过、代理未就绪、spawn 参数错误）时消息尚未落盘，带 `resetHistory: true`，前端应使该会话缓存失效并按磁盘重载，撤掉临时用户气泡；同会话的所有挂载页都会收到。`reason: 'busy'` 表示会话已有另一轮在运行（或仍在等待启动），回执带 `sessionId` 与 `requestId`，前端只撤销对应请求的生成态，不影响正在运行的那一轮和消息队列 |
| `system_message` | 系统消息（含 `kind: 'goal_feedback'` / `'compact'` 等，未知 kind 走默认渲染，见下方示例） |
| `session_list` | 会话列表。每个会话对象含 `group` 字段（所属分组 id，`''`=未分组） |
| `group_list` | 分组列表 `[{ id, name }]`。①每个客户端 auth 成功后推一次 ②任何分组增删改名/归组后向**所有已认证连接**广播（随发 `group_list` + `session_list`，多设备同步） |
| `session_info` | 会话元信息。运行中会话额外附带 `activeOutput`（string，内存实时全量输出，用于断线补齐，见 [RUNTIME.md](./RUNTIME.md#ws-心跳与断线内容补齐)）；任务结束后该键省略。由 `message` / `new_session` 创建会话时原样回传该请求的 `requestId`。会话存在进行中的轮次（含尚未拉起 CLI 的待启动轮次）时附带 `turnRequestId`：这是该轮次自己的 `requestId`，供刚重连或切页的观察者区分「当前这一轮」与迟到的旧终态；没有进行中轮次时省略 |
| Session `assistant` message | 正常回复含 `content` / `toolCalls`；`kind: 'codex-empty-final'` 表示 Codex 工具已完成但两次都没有最终文本，前端保留工具记录并显示不完整提示 |
| `session_history_chunk` | 历史分块（懒加载，详见 [RUNTIME.md](./RUNTIME.md#懒加载历史)） |
| `resume_generating` | 恢复生成态 |
| `claude_recovery_required` | 检测到 Claude `claudeSessionId` 对应的原生 transcript 已不存在。含 `sessionId`、短时 `recoveryToken`、`snapshotAvailable` 和可选 `snapshotPath`；此时本轮消息未写入历史，也未启动 CLI。同一会话只生成一份 token，并广播给当前挂载该会话的全部页面 |
| `claude_recovery_settled` | 恢复 token 已在服务端消费。含 `sessionId`、`recoveryToken`、`action`（`recovered` 表示已按原消息重放，`cancelled` 表示放弃恢复）。广播给当前挂载该会话的全部页面，其他页面据此关闭同一弹窗；对已消费的 token 再次选择会返回「恢复选项已过期」错误 |
| `session_renamed` | 重命名通知。`source: 'manual'` 表示用户命名，`source: 'auto'` 表示每轮完成后的自动整理 |
| `session_title_audit` | 标题体检结果。含 `candidates`、`aiStatus`（`ready` / `partial` / `unavailable` / `failed` / `empty` / `error`）和 `aiMessage`；候选附带历史用户意图、助手结论与可选 `suggestion`。标题建议按每批最多 8 个候选请求模型；批次截断或漏项时，对缺失候选按 4 / 2 / 1 逐级拆分重试，仍缺项时保留成功结果并标记 `partial` |
| `session_titles_applied` | 标题批量更新回执。成功时含 `count` 与备份目录 `backupDir`；失败时不写入 |
| `session_body_search_result` | 正文搜索结果。原样返回 `requestId`、`query`、`regex`，并含 `ok`、`error` 与 `results`；每项结果含 `sessionId`、`matchCount`、`matchCountCapped`、`snippet`、`snippetStart`、`snippetEnd` |
| `mode_changed` / `model_changed` / `effort_changed` | 模式/模型/effort 切换通知。`model_changed` 含 `model`、可选 `effort`，`effort_changed` 含 `effort`；两者都带 `sessionId` 与 `agent`。前端按 `sessionId` 只更新该会话的缓存与徽标；`sessionId` 为空表示命令是在欢迎页执行的（还没有会话），只更新同一 `agent` 且仍停在欢迎页的视图，迟到的回包不会改到已切走的页面。`/model` 等待网关目录期间会话被切到另一个网关时，按新网关重新校验；目标会话被删除时不回 `model_changed`，改回 `system_message` 说明模型未切换 |
| `session_gateway` | 会话级网关回执 `{ sessionId, codexGateway }`，前端同步徽标和本地快照；Antigravity 的 CLI / 默认配置回执为 `codexGateway: ''` |
| `text_delta` | 文本流增量（**经 DOMPurify sanitize 后注入 DOM**，详见 [ARCHITECTURE.md](./ARCHITECTURE.md)） |
| `tool_start` / `tool_end` | 工具调用起止 |
| `interactive_request` | Claude 回合内交互请求。含 `sessionId`、`requestId`、`kind`（`ask_user_question` / `permission`）、`toolName`、`toolUseId`、`input`、`description`。`ask_user_question` 的 `input.questions` 是问题与选项列表；权限类请求的 `input` 已截断到 2000 字符。同一会话可能有多个待处理请求；挂在同一会话的所有页面都会收到，加载或重连会话时服务端会重发未处理请求 |
| `interactive_resolved` | 交互请求处理结果。含 `sessionId`、`requestId`、`ok`；`ok=false` 时 `reason` 为 `stale`（已被处理或请求已结束）或 `write_failed`（写 CLI stdin 失败） |
| `interactive_clear` | 清空会话待处理交互。含 `sessionId`、`reason`（`aborted` / `finished`）；用户中断或进程结束时广播，前端收起对话框 |
| `cost` / `usage` | 成本/用量更新 |
| `turn_stats` | 最近一轮的缓存命中率与输出速度。含 `sessionId`、`stats`：`usage`（本轮 `inputTokens` / `cachedInputTokens` / `cacheCreationInputTokens` / `outputTokens`）、`cacheHitRate`、`outputTokensPerSecond`、`durationMs`、`durationSource`、`durationIncludesToolWait`、`usageSource`。Claude 的 `duration_api_ms` 是会话累计 API 耗时，本轮速度用相邻两次累计值之差；拿不到基线（旧会话、`/clear`、换上下文）时回退到本轮进程墙钟。Antigravity 的 `result.duration_seconds` 和 `result.usage` 同样是会话累计值，不使用；本轮速度按进程墙钟，本轮用量由 `step_update.usage` 按步累加（`usageSource=agy_step_usage`）。Codex 优先取 rollout 的 `token_usage_record.payload.turn_token_usage`，速度取 `turn.started` 至 `turn.completed`。上游未提供缓存字段时 `cacheHitRate=null`，UI 显示 `--` |
| `done` | 一轮进程结束。正常轮次的 `done` 发给**当前挂载该会话的连接**（运行期间可能已重连或换标签页，不一定是发起请求的那条连接）；视图已 `detach_view` 或连接已断开时不发。待启动请求在拉起 CLI 前被 `abort` 时也会回 `done`（`willContinue: false`），这类 `done` 发给**当前挂载该会话的全部连接**（多标签页都会收到）；若会话由这条消息新建、`session_info` 尚未发出，则回退到发起请求的页面并令 `sessionId` 为 `''`，同时带 `agent` 供前端匹配对应 Agent 的欢迎页。终态字段分两类：普通结束的 `done` 不带 `cancelled`；待启动轮次在拉起 CLI 前被 `abort` 时带 `cancelled: true`，表示本轮未启动、未写入历史，前端应撤掉临时用户气泡并暂停该会话队列。`requestId` 只在能归属到具体轮次或创建请求时回传：待启动取消的 `done` 带该轮请求 ID；普通完成 `done` **不带** `requestId`；启动前失败走 `error`，已知请求 ID 时回传。`session_info` 仅对发起创建请求的那次回传 `requestId`；`session_info.turnRequestId` 则告诉刚重连或切页的观察者当前应跟踪哪一轮，仅在会话有待启动或运行中轮次时出现。前端按「回传 ID 与 `turnRequestId` 一致」判断终态归属，据此忽略已过期的终态（例如取消 A 后已经开始 B），不结束新请求的生成态，也不触发队列派发。启动前的真实失败（模型校验、代理未就绪、spawn 参数错误、CLI 不存在）走 `error`（含 `sessionId`、已知时带 `requestId`、`resetHistory: true`），不用 `done` 表达；CLI 不存在时服务端会撤回 spawn 前落盘的用户消息，重载后历史与未启动结果一致。`willContinue: true` 表示服务端还会自动重试或续跑（含 Codex 空最终回答的一次恢复），前端不应在该事件后立即发送排队消息 |
| `background_done` | 后台完成（推送通知触发） |
| `notify_config` / `notify_test_result` | 通知配置回执 |
| `password_changed` | 改密通知。成功时返回新 `token`，前端必须用新 token 替换旧 token；改密副作用：**踢掉所有其他已认证 WS 连接**（详见 [CONFIG.md](./CONFIG.md#鉴权与安全)） |
| `model_config` / `codex_config` / `dev_config` | 配置回执 |
| `llmproxy_usage` | llmproxy 个人用量。成功时含 `endUser`、`monthlyQuotaUsd`、`monthlyStart`、`today`、`monthToDate`、`history`、`remainingUsd`、`usedPercent`、`updatedAt`；`monthlyStart` 是本月实际生效的起算规则（`[{ match, start }]`，为空表示按自然月）。每个范围含 `spend`、`totalTokens`、`promptTokens`、`completionTokens`、`cacheReadTokens`，以及按消费降序排列的 `models`（每项含 `model`、`calls`、`spend` 和各类 Token）。`cacheReadTokens` 依次兼容 `usage_object.prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens`、旧版 `cache_read_input_tokens` 和 `cached_tokens`；这里的 `promptTokens` 是 CLI/网关的总输入，已包含缓存命中部分。失败时 `ok=false` 并含 `message` |
| `apirouter_usage` | APIRouter 模型 key 用量。成功时含 `key`（名称、无限额度标志、可用/授予/累计用量、到期时间）、可选 `wallet`（用户额度可用/累计）、可选 `subscription`（最新一条带订阅计费日志的计划名、总额/已用/剩余、使用比例、观测时间），以及 `currency`、`currencySymbol`、`timezone`、`updatedAt`。日志接口失败时仍返回 key/wallet；失败时 `ok=false` 并含 `message`。不包含 API key 或 access token |
| `claude_local_config` / `codex_local_config` | 本地配置回执 |
| `fetch_models_result` | 模型列表回执 |
| `update_info` | 版本更新信息 |
| `native_sessions` / `codex_sessions` | 原生会话列表 |
| `cwd_suggestions` | cwd 建议回执 |

### 鉴权握手细节

`auth` 消息支持两种凭据：

| 凭据 | 行为 |
|---|---|
| `password` 明文 | 服务端 `verifyPassword`（scrypt + 常量时间比较）验证；失败触发 IP 暴力破解计数（5min/3次 → 封禁 7d） |
| `token` 持久 token | 内存命中优先（digest 比对 + 24h 滑动续期 + 7d 绝对过期）；磁盘兜底（服务重启后内存空，token 在有效期内仍可用） |

失败 `reason` 收敛为 3 类，前端按文案显示：

| reason | 触发条件 | 是否触发封禁计数 |
|---|---|---|
| `invalid_password` | 密码登录失败 | 是 |
| `session_expired` | token 失效（过期 / 改密 / 服务重启清空） | 否 |
| `auth_failed` | 兜底（兼容旧版前端） | 否 |

成功时 `auth_result` 含 `token` + `mustChangePassword`（强制改密标志）。

### 关键事件流（流式生成）

```
client: message
   ↓
server: text_delta × N         (流式)
server: tool_start × N
server: tool_end × N
server: cost / usage / turn_stats
server: done | background_done
```

事件归一化在 `lib/agent-runtime.js`（`processClaudeEvent` / `processCodexEvent`），统一为上表 6 类；Claude 的 `control_request` 另经 `onClaudeControlRequest` 回调交给 `server.js` 转成 `interactive_request`。

### 回合内交互（仅 Claude）

```
server: interactive_request { sessionId, requestId, kind, toolName, input, ... }
client: interactive_response { sessionId, requestId, behavior, answers? / message? }
server: interactive_resolved { sessionId, requestId, ok }
```

Claude CLI 侧对应 stdout `control_request` / stdin `control_response` 双向协议；`server.js` 的 `handleClaudeControlRequest` 与 `handleInteractiveResponse` 负责转发。Codex 与 AGY print 模式没有该通道。

### `system_message` 压缩提示示例

compact 相关提示（`kind: 'compact'`，走已有 system_message 默认渲染，前端无需新 case）：

```json
{ "type": "system_message", "kind": "compact", "message": "◎ 检测到上下文接近上限，先执行压缩再发送您的消息" }
{ "type": "system_message", "kind": "compact", "message": "◎ 上下文已压缩（前 93,158 → 后 5,762 tokens）" }
```

第一条在预防性水位压缩触发时（发送前）下发；第二条由 CLI 的 compact 边界事件透传（token 数取不到时为 `◎ 上下文已压缩`）。详见 [RUNTIME.md "自动 compact 重试"](./RUNTIME.md#自动-compact-重试)。

### WS 心跳

服务端每 `CC_WEB_WS_PING_INTERVAL_MS`（默认 25s）向所有客户端发协议级 ping；连续两轮未收到 pong 即 `terminate` 死连接。客户端无需处理（浏览器自动回 pong）。详见 [RUNTIME.md](./RUNTIME.md#ws-心跳与断线内容补齐)。

## HTTP 路由（共 4 个）

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/api/attachments` | 图片上传（10MB 上限） |
| `DELETE` | `/api/attachments/:id` | 删除附件 |
| `GET` | `/api/file-preview` | 只读文件预览（需 `Authorization: Bearer <token>`，传 `path`、可选 `sessionId`/`lineStart`/`lineEnd`；返回 `Cache-Control: no-store` JSON；支持 `~/`、相对 `session.cwd`（非严格模式下按 `CC_WEB_PREVIEW_FALLBACK_BASES`、`knowledge/`/`inbox/`→`$HOME/doc/kb`、含 `/`→`$HOME` 受控回退，404 时在 `meta.attemptedPaths` 返回最多 4 条尝试路径）、`file://` 与 `:line` 消歧，内置根目录白名单、敏感路径双向黑名单、NUL 二进制嗅探与大文件行窗口读取） |
| `GET` | `*` | 静态文件（`public/`，含 SPA fallback，路径校验 `startsWith(PUBLIC_DIR)`） |

### HTTP 响应头（所有响应统一）

服务端在 `http.createServer` 顶部为所有响应设置：

| 头 | 值 | 用途 |
|---|---|---|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self';` | XSS 纵深防御（DOMPurify 主防御失效时兜底） |
| `X-Content-Type-Options` | `nosniff` | 防 MIME 嗅探 |
| `Referrer-Policy` | `same-origin` | 不泄漏 referrer 到外部 |

### `/api/*` 前置封禁检查

所有 `/api/*` 路径在 token 检查**之前**先做 `isBanned(ip)`：

- IP 已被封禁 → 直接返回 `403 { ok:false, banned:true }`（不消耗 token 验证算力）
- 未封禁 → 继续走正常 token 校验流程（401 失败不触发 IP 计数，因为 token 失效属于 session_expired 不计入爆破）

### 客户端 IP 解析

服务端不再无脑信任 `X-Forwarded-For` 第一项。默认 clientIP = socket 真实远端地址；只有配置 `CC_WEB_TRUSTED_PROXIES` 后才使用标准算法（XFF 链 + socket，从右往左跳过可信代理，第一个非可信 IP）。详见 [CONFIG.md "客户端 IP 解析"](./CONFIG.md#客户端-ip-解析防-x-forwarded-for-伪造)。

## Session JSON 结构

详见 [RUNTIME.md "Session 对象关键字段"](./RUNTIME.md#session-对象关键字段)。文件路径：`sessions/<sessionId>.json`。

## 附件上传/删除流程

**上传协议**（非 multipart）：

- `POST /api/attachments`
- Header：`Authorization: Bearer <token>` + `Content-Type: image/png|jpeg|webp|gif` + `X-Filename: <原始文件名>`
- Body：**原始图片字节流**（直接 `req.on('data')` 流式收集，10MB 上限）
- 落盘：`sessions/_attachments/<uuid>.<ext>`（数据文件）+ `sessions/_attachments/<uuid>.json`（元数据）
- 返回：`{ ok, id, kind, filename, ... }`

**删除**：`DELETE /api/attachments/:id` → 移除数据文件 + 元数据文件。

**TTL 清理**：定时器扫 `sessions/_attachments/` 元数据，过期删除（`server.js` 顶部常量）。

## 原生会话导入

| 来源 | 路径 | 实现 |
|---|---|---|
| Claude 原生 | `~/.claude/projects` 下的 `.jsonl` | `list_native_sessions` / `import_native_session` |
| Codex 原生 | `~/.codex/sessions/` 下 rollout + SQLite（`state_5.sqlite` / `logs_1.sqlite`） | `list_codex_sessions` / `import_codex_session` |

⚠ Codex 导入/删除依赖宿主机 `sqlite3` 命令；`scripts/regression.js` 也依赖。

## 斜杠命令

服务端 `handleSlashCommand` switch 入口（`server.js`，按函数名定位最稳）：

| 命令 | 行为 |
|---|---|
| `/clear` | 清空当前会话消息 |
| `/mode` | 切换 permissionMode |
| `/model` | 查看/切换 Claude 模型 |
| `/cost` | 显示累计成本 |
| `/compact` | 执行原生上下文压缩 |
| `/init` | 分析项目并生成/更新 Agent 指南文件 |
| `/loop <间隔> <提示>` | 定期执行提示；支持 `s`、`m`、`h`（1 秒–24 小时） |
| `/github` | 注入 GitHub repos 上下文（来自 dev.json） |
| `/ssh` | 注入 SSH hosts 上下文（来自 dev.json） |
| `/cf [指令]` | 注入 Cloudflare API 上下文（endpoint + Bearer token + zones，来自 dev.json），交给 CLI 执行 DNS/缓存等操作 |
| `/help` | 显示帮助 |

### `/goal`（特殊路径，不在 switch 中）

`/goal` **绕过 slash 分发器**：

- 在 `handleMessage` 独立处理
- Claude 原样接收原生命令；Codex `exec` 会被转换为“创建、持久化并推进目标”的兼容提示，`/goal`（无条件）则请求清除目标
- 双重正则排除 `/^\/goal(?:\s|$)/i`（WS switch 前一处、`handleMessage` 内一处）防误走 switch
- 详见 [RUNTIME.md "/goal 多轮自治"](./RUNTIME.md#goal-多轮自治)

### `/loop <间隔> <提示>`

- 由 cc-web 调度，不依赖 Claude 或 Codex 的 TUI；每个会话只能保留一个循环
- 任务仍在运行时跳过本轮，不并发启动第二个 agent
- 配置持久化在 session 的 `loop` 字段，服务重启后恢复；`/loop off` 或 `/clear` 会停止并清除配置
