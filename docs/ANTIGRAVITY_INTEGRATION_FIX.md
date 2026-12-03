# Antigravity (`agy`) 集成 Review 修复记录

对应 [ANTIGRAVITY_INTEGRATION_REVIEW.md](ANTIGRAVITY_INTEGRATION_REVIEW.md) 的逐轮意见；每处理完一轮新增一个表格。

## 第 7 轮（2026-12-02）

| 编号 | 优先级 | 意见是否成立 | 修复内容 | 位置 | 验证 |
|---|---|---|---|---|---|
| R1 | P1 | 成立 | 首条消息的 `session_info` 标 `isRunning: true` 并带 `requestId`，前端按 `isRunning` 保留生成态；`attachPendingRunWs` 改到占用检查通过后登记，被拒的第二条消息不再覆盖取消 token | [server.js](../server.js#L933) · [server.js](../server.js#L7360) · [app.js](../public/app.js#L2797) | 等代理期间停止按钮可见；同一 WS 第二条消息被拒后，第一条仍可取消、不启动 CLI、不写历史 |
| R2 | P2 | 成立 | 欢迎页队列新增「取回」按钮与 `reclaimQueuedMessage`；`queueOwned=false` 的弹窗错误只结束自己的请求，不再暂停正常队列；done 带 `requestId` 时同步清 `welcomeQueueRequestByAgent` | [app.js](../public/app.js#L1518) · [app.js](../public/app.js#L4247) | 切页/取消后旧消息可取回且不串入新会话；弹窗报错后原队列继续发送 |
| R3 | P2 | 成立 | `/clear` 清空会话前调用 `cancelPendingRunsForSession`，取消该会话全部待启动请求 | [server.js](../server.js#L1003) · [server.js](../server.js#L6018) | 清空前的请求在代理就绪后不启动 CLI、不写历史；会话仍可继续发消息 |
| S1 | P2 | 成立 | 用户消息推迟到 `spawnSpec` 校验通过后再 `push` + `saveSession`；删除失效的 `lastIndexOf` 回滚 | [server.js](../server.js#L7318) · [server.js](../server.js#L7459) | direct-* 缺凭据时前端报错、spawn 次数为 0；重开会话看不到未执行的消息 |
| S2 | P2 | 成立 | F1 先 detach，再等 mock 收到模型目录请求；D1 改用独立代理端口，等假代理收到请求后再点停止 | [regression.js](../scripts/regression.js#L7816) · [regression.js](../scripts/regression.js#L8363) | 去掉无页面挂载的占用登记后 F1 稳定失败；D1 断言等待期间按钮能停掉原请求 |

### 验证

- `node scripts/regression.js` 退出码 0，输出 `Regression checks passed.` 与 `Review round 7 checks passed.`。
- 附带修复（非 review 意见）：usage fixture 的 `projectDirName` 改为与 mock cwd 一致，preempt 用例不再偶发多 spawn；done 处理器测试脚手架补 `welcomeQueueRequestByAgent`；第 7 轮用例的 `startModelServer` 补 `getRequests` 计数；`FileTailer` 在 `fs.watch` 建不起来时退化为 100ms 轮询，`mock-codex` 的 turn 窗口改为 200ms，避免同批读取导致输出速度为 0。

## 第 8 轮（2026-12-02）

| 编号 | 优先级 | 意见是否成立 | 修复内容 | 位置 | 验证 |
|---|---|---|---|---|---|
| R8-1 | P1 | 成立 | 会话列表与 `load_session` 的 `isRunning` 都并入 `hasPendingRunForSession`；新增 `findWsForSession`，停止请求在当前 WS 找不到 token 时按会话 ID 取消全部待启动请求；启动完成把输出改接到该会话当前挂载的 WS | [server.js](../server.js#L3348) · [server.js](../server.js#L6730) · [server.js](../server.js#L7014) · [server.js](../server.js#L7043) · [server.js](../server.js#L7708) | 新 WS 重连后列表和会话都显示运行中；发停止仍取消，spawn 为 0、历史无 user 消息；不停止时输出照常回填 |
| R8-2 | P1 | 成立 | `/clear` 在清空上下文时一并删除 `pendingCompactRetries`、`pendingSlashCommands`、`preemptCompactGuard`、`autoCompactReplayCounts`、`midRunCompactCounts`，并取消该会话待启动请求 | [server.js](../server.js#L6028) | 自动 `/compact` 飞行中执行 `/clear`，新消息只 spawn 一次并正常完成；无旧提示重放、无「继续执行」提示；历史只剩新 user 消息 |
| R8-3 | P2 | 成立 | busy 错误带 `reason: 'busy'`；前端收到后直接忽略，不隐藏原任务的停止按钮，也不暂停原消息队列 | [server.js](../server.js#L7160) · [app.js](../public/app.js#L4264) | 同 WS 第二条消息被拒后，第一条仍显示停止；点停后原请求不启动、不写历史 |
| R8-4 | P2 | 成立 | `finishPendingCancelled` 的 `done` 带 `cancelled: true`，前端收到后使该会话缓存失效并按需强制重载；`spawnSpec.error` 分支带 `resetHistory: true`，前端清掉 requestId 后重载，临时气泡不再残留在缓存里 | [server.js](../server.js#L7127) · [server.js](../server.js#L7514) · [app.js](../public/app.js#L4059) · [app.js](../public/app.js#L4267) | 取消后原页面、同页切回、重新加载三处历史一致；正常首轮仍显示并保存消息 |
| R8-5 | P2 | 成立 | `reclaimQueuedMessage` 取回前检查输入框与队列项合计是否超过 4 张，超限时报错并整条保留队列项，不再出现界面 5 张而服务端只发 4 张 | [app.js](../public/app.js#L1518) | 3+2 张时附件和队列都不丢；2+2 张时取回成功并带 `reuse` 标记 |
| R8-6 | P2 | 成立 | 校验通过后、等待代理就绪前固定本轮网关（`roundGateway`）与路由；spawn 时用该快照，磁盘上的会话保存用户新选择，下一轮才生效 | [server.js](../server.js#L7431) · [server.js](../server.js#L7493) | 代理等待中切网关：本轮 spawn 参数仍用旧网关路由，会话文件保留新网关；下一轮才走新网关 |
| S8-1 | P2 | 成立 | 回归用例从 `app.js` 提取真实停止按钮回调驱动；假代理先持续 503，等代理再次被轮询后才转为健康；保留代理失败后的取消用例 | [regression.js](../scripts/regression.js#L8571) | 按钮可点且发出 `abort`；代理健康后 spawn 与历史新增均为 0；原失败路径仍覆盖 |
| S8-2 | P3 | 成立 | `completedTurnStats` 优先使用 CLI 轮次窗口；窗口为 0 或缺失时回退进程墙钟时长并保持 `durationSource='process_wall_time'`，不再用 0ms 算速度 | [server.js](../server.js#L3723) | 同批开始/完成事件下 `durationMs` 取进程时长、`outputTokensPerSecond > 0` |

### 验证

- `node scripts/regression.js` 退出码 0，输出 `Regression checks passed.` 与 `Review round 8 checks passed.`。
- 第 8 轮用例覆盖：R8-5 取回上限、S8-2 轮次时长回退、R8-3/R8-4 前端处理分支、R8-1 重连后停止、S8-1 真实停止按钮 + 代理恢复、R8-2 `/clear` 打断飞行中的自动压缩、R8-6 等待期切网关。
- R8-2 用例预置了带 `claudeSessionId` 的原生 transcript，避免自动压缩续跑被 transcript 预检转成恢复弹窗。

## 第 9 轮（2026-12-02）

| 编号 | 优先级 | 意见是否成立 | 修复内容 | 位置 | 验证 |
|---|---|---|---|---|---|
| R9-1 | P1 | 成立 | 空闲页收到 `isRunning: true` 的待启动快照时补 `startGenerating()`；已有流式输出时保持不动 | [app.js](../public/app.js#L3791) | 切走再切回、刷新或重连后，CLI 启动前停止按钮都可见 |
| R9-2 | P1 | 成立 | `handleAbort` 先校验 WS 上待启动 token 的 `sessionId` 是否属于当前会话；不属于时再按当前挂载会话取消，不再无条件取消旧 token | [server.js](../server.js#L7061) | A、B 同时待启动时在 B 点停止只取消 B；A 仍 spawn 一次并正常落盘 |
| R9-3 | P2 | 成立 | 待启动取消终态改发当前挂载该会话的页面；代理失败与 `spawnSpec.error` 同样按当前挂载发送并带 `resetHistory`，撤掉未落盘气泡 | [server.js](../server.js#L7145) · [server.js](../server.js#L7493) | 关闭旧 WS 后新页面无需刷新即可收到 `cancelled` done；失败后页面与磁盘一致 |
| R9-4 | P2 | 成立 | `pendingUserMessage` 在第一个 `await` 前挂到待启动 token；`load_session` 据此补出该轮用户消息并计入 `historyTotal` | [server.js](../server.js#L7214) · [server.js](../server.js#L6698) | 重连页面在代理/模型校验期间即可看到用户消息；启动后落盘仅一条，不重复 |
| R9-5 | P2 | 成立 | 常规发送与队列派发都生成 `requestId` 并记录 `activeTurnRequestId`；busy 回执按 id 只撤销被拒请求的生成态、退回草稿并按磁盘重载；`finishGenerating` 清空该 id | [app.js](../public/app.js#L8259) · [app.js](../public/app.js#L1737) · [app.js](../public/app.js#L4285) | busy 不再留下假生成态；同会话另一轮仍显示停止，结束后被拒消息可重新发送 |
| R9-6 | P2 | 成立 | 取回队列项时把 `uploadingAttachments` 一并计入 4 张上限，超限保留队列项 | [app.js](../public/app.js#L1536) | 2 张就绪 + 1 张上传中取回 2 张会提示超限，附件与队列都不丢 |
| R9-7 | P2 | 成立 | 本轮网关与模型在进入代理等待前一起固定；spawn 用 `roundGateway`/`roundModel`，磁盘保留用户新选择供下一轮使用 | [server.js](../server.js#L7470) | 等待期 `/model` 切模型并切网关：本轮 spawn 仍是旧组合，磁盘保存新组合 |
| S9-1 | P2 | 成立 | 新用例用真实断线 + 新连接，由新页面发停止并接收终态；不再保留旧 WS 手发 `abort` | [regression.js](../scripts/regression.js#L9096) | 旧连接关闭后新页面点停止：spawn 与历史新增均为 0 |
| S9-2 | P3 | 成立 | `completedTurnStats` 用 `toFiniteMs` 排除 `null`/`''`/`undefined`；缺轮次时间时回退进程墙钟时长 | [server.js](../server.js#L3719) | 4 秒进程在缺轮次时间戳时记录 4000ms，速度正常 |

### 验证

- `node scripts/regression.js` 退出码 0，输出 `Regression checks passed.` 与 `Review round 9 checks passed.`。
- 第 9 轮用例覆盖：R9-6 上传中图片计入上限、S9-2 缺时间戳回退、R9-1/R9-5 前端分支、R9-2 双待启动停止归属、R9-3/R9-4 断线重连后的用户消息与取消终态、R9-7 等待期切模型与网关。
- 待启动窗口用可控的慢速模型目录服务构造，避免依赖代理启动超时；R9-2 的 A 启动时页面停在 B，因此用 spawn 与落盘历史断言，不等待当前页收 done。

## 第 10 轮（2026-12-02）

| 编号 | 优先级 | 意见是否成立 | 修复内容 | 位置 | 验证 |
|---|---|---|---|---|---|
| R10-1 | P1 | 成立 | `load_session` 的待启动快照改用独立数组（`recentMessages.concat`），不再 `push` 进 `session.messages`；清未读只落原历史，`historyTotal` 把待启动消息单独加一 | [server.js](../server.js#L6714) · [server.js](../server.js#L6676) | 带未读的短会话：取消后历史 0 条新增，正常完成后只存 1 条 user 消息，快照计数 3/3 正确 |
| R10-2 | P1 | 成立 | `handleAbort` 先按当前挂载会话匹配 token，有会话时不接受无 `sessionId` 的旧 token；欢迎页请求按发起视图匹配；`cancelPendingRunsForSession` 兜底 | [server.js](../server.js#L7070) | 欢迎页 `agy` 等待模型目录时切到另一待启动会话点停止：只取消当前会话，`agy` 仍 spawn 1 次并落盘 |
| R10-3 | P2 | 成立 | 新增 `findAllWsForSession`/`sendToSessionViews`，取消终态与启动前错误（模型校验失败、代理失败、会话删除、spawn 失败）同步给所有挂载页；未落盘时带 `resetHistory` | [server.js](../server.js#L7052) · [server.js](../server.js#L7062) · [server.js](../server.js#L7323) | 双标签页取消两端都收 `cancelled` done；真断线后模型校验失败由新页面收到 `error.resetHistory===true`，spawn 0 |
| R10-4 | P2 | 成立 | 前端用 `requestId` 判定过期 `done`（`staleDone`），旧终态不再结束新请求的生成态，也不派发队列 | [app.js](../public/app.js#L4087) | 挂起 A、取消并并发 B、放行 A 的迟到 done：B 的停止按钮、队列与请求状态不变 |
| R10-5 | P2 | 成立 | 新增 `requeueRejectedMessage(context)`，busy 回执按发起会话与请求归还被拒消息；已有独立草稿/附件时整条回队列，不覆盖当前编辑内容 | [app.js](../public/app.js#L1684) | 队首 busy 后原草稿与图片不变、被拒项可重试；切到会话 B 后 A 的回包只写回 A |
| R10-6 | P2 | 成立 | 历史「重新发送」与普通发送、队列派发共用 `requestId`/`activeTurnRequestId`/`activeTurnContext`，busy 走同一拒绝处理 | [app.js](../public/app.js#L1684) | 其他标签页占用时重发收到 busy，页面不留假生成态，消息可再次重试 |
| R10-7 | P2 | 成立 | 上传入口把 `pendingAttachments + uploadingAttachments + 新文件` 合并计算，超过 4 张直接拒绝并提示 | [app.js](../public/app.js#L1824) | 2 张就绪时选 2 张、上传完成前再粘贴第 3 张：被拒并提示，最终不超过 4 张 |
| R10-8 | P2 | 成立 | 已有会话在第一次 `await` 前固定 `roundGateway`/`roundModel`；`validateClaudeModelForRoute` 接收固定网关，校验期间不再回读磁盘 | [server.js](../server.js#L1938) · [server.js](../server.js#L7323) | 分别阻塞模型目录与代理就绪：首轮 spawn 用旧组合，磁盘保存新组合，次轮才生效 |
| S10-1 | P2 | 成立 | R9-2 用例改为两个独立 WS 分别提交 A、B；断线用例从 `app.js` 抽取真实停止按钮回调驱动 | [regression.js](../scripts/regression.js#L9586) | 去掉归属检查时双 WS 用例失败；断线后点停止无需刷新即恢复空闲 |
| S10-2 | P2 | 成立 | 网关用例夹具只写真实会话字段（`codexGateway`），断言两轮实际启动的 `--settings` URL 与模型 | [regression.js](../scripts/regression.js#L9586) · [mock-claude.js](../scripts/mock-claude.js) | 首轮 URL 命中代理 `/apirouter`、次轮命中 `127.0.0.1:1/llmproxy`；移除快照即失败 |
| S10-3 | P3 | 成立 | `process_spawn` 日志的模型改取实际启动配置 `spawnSession.model`，不再读保存后的会话 | [server.js](../server.js#L7722) | 等待期切模型：首轮日志模型与 CLI 实际参数一致 |
| S10-4 | P3 | 成立 | 同步协议：`message` 的 `requestId` 覆盖普通发送/队列/重发；`abort` 与 `done` 说明发给所有挂载页；`error` 说明 `resetHistory` 与 busy 关联字段 | [PROTOCOL.md](PROTOCOL.md#L14) · [PROTOCOL.md](PROTOCOL.md#L54) · [PROTOCOL.md](PROTOCOL.md#L73) | 契约覆盖原页、重连页、多标签页及未落盘回滚 |

### 验证

- `node scripts/regression.js` 退出码 0，输出 `Regression checks passed.` 与 `Review round 10 checks passed.`（日志 `regression-r10d.log`）。
- 第 10 轮用例覆盖：R10-1 短会话未读取消/完成落盘、R10-2 欢迎页与既有会话同时待启动的停止归属、R10-3 双标签页取消与断线后模型校验失败、R10-4 迟到 done 归属、R10-5 跨会话 busy 归还、R10-6 重发 requestId、R10-7 上传中附件计入上限、R10-8 模型目录/代理两处等待期固定路由。
- 慢速模型目录服务与慢速 LLMPROXY 分别构造「等模型」与「等代理」窗口；完成/失败场景用 `direct-llmproxy` 指向慢模型服务器，保证终态在重连页打开后送达。

## 第 11 轮（2026-12-02）

| 编号 | 优先级 | 意见是否成立 | 修复内容 | 位置 | 验证 |
|---|---|---|---|---|---|
| R11-1 | P2 | 成立 | 模型校验、代理未就绪、会话删除、spawn 失败的 `error` 回包都带 `sessionId`、`requestId`、`resetHistory: true`；欢迎页按发起时的 `requestId` 结束生成态，不误收其他请求的回执 | [server.js](../server.js#L7354) · [app.js](../public/app.js#L4406) | 模型校验失败回执含三项标识；欢迎页请求 ID 匹配才收尾，不匹配时停止按钮保持 |
| R11-2 | P2 | 成立 | `load_session` 快照新增 `turnRequestId`（待启动 token 或运行中进程的请求 ID）；前端收到后把它设为当前观察轮次，迟到终态按该 ID 过滤 | [server.js](../server.js#L6712) · [server.js](../server.js#L6776) · [app.js](../public/app.js#L3810) | 待启动期间重连：快照 `isRunning: true` 且 `turnRequestId` 与取消 `done.requestId` 一致；旧取消不结束新轮 |
| R11-3 | P2 | 成立 | 新增 `canRestoreRejectedToComposer`：仅当回执属于当前会话、输入框为空、无待发或上传中附件时才退回输入框；否则整条退回原队列 | [app.js](../public/app.js#L1694) | 会话 A 的 busy 不写进 B；有草稿或上传中图片时走队列，不覆盖当前编辑 |
| R11-4 | P1 | 成立 | 取消终态先 `pauseMessageQueueForSession` 再收尾；`resetHistory` 失败分支同样先暂停所属会话队列，队列不再自动发送队首 | [app.js](../public/app.js#L1684) · [app.js](../public/app.js#L4145) · [app.js](../public/app.js#L4406) | 双标签页停止与网关失败后队首都不发送；点「继续队列」后才恢复 |
| R11-5 | P2 | 成立 | 第一次 `await` 前解析有效路由：`roundGateway` 在会话字段为空时回退到 `loadCodexConfig().gateway`，校验、代理就绪检查与 spawn 共用这份快照 | [server.js](../server.js#L7354) | 旧会话继承全局网关，等目录时改全局默认：本轮 CLI 用旧 URL 与旧模型，次轮才用新默认 |
| R11-6 | P2 | 成立 | 上下文守护改用实际启动配置 `spawnSession` 初始化，不再读保存后的会话模型；磁盘仍保存下一轮选择 | [server.js](../server.js#L7904) | 等待期 1M↔普通双向切换：首轮 CLI 与守护阈值都按旧模型，次轮按新模型 |
| R11-7 | P2 | 成立 | `requestClaudeRecovery` 生成一份 token 后广播给当前挂载该会话的全部连接，不再只提示发起视图 | [server.js](../server.js#L8135) | 旧 WS 真断线后新页面能收到恢复提示，不启动 CLI、不写历史 |
| R11-8 | P2 | 成立 | 预防压缩的 `pendingCompactRetries`、压缩调用与重放调用都携带外层 `fixedRoute`，同一条用户消息的压缩轮和重放轮沿用已校验组合 | [server.js](../server.js#L7467) · [server.js](../server.js#L7492) | 等目录时切网关并触发压缩：本轮两次 spawn 都用旧组合，用户消息只落盘 1 条 |
| S11-1 | P2 | 成立 | R9-2 用例改为 tabA 提交 A 后打开 B，再由 tabA 点停止；断言只取消 B、A 仍 spawn 一次 | [regression.js](../scripts/regression.js#L9337) | 去掉会话归属判断后该用例失败 |
| S11-2 | P2 | 成立 | 新增第 11 轮行为用例：用真实 `done` 与 `resetHistory` 分支、真实 `canRestoreRejectedToComposer`、真实 WS 回执验收；R9-7 第二轮补 `--model` 断言 | [regression.js](../scripts/regression.js#L9995) · [regression.js](../scripts/regression.js#L9584) | 迟到终态、失败收尾、busy 归还、重连快照任一改坏都会失败 |
| S11-3 | P3 | 成立 | 运行时说明取消按当前挂载会话归属、终态带 `cancelled`；协议区分普通 `done` 与取消 `done`，并说明 `requestId` 回传与 `session_info.turnRequestId` 两种用途 | [RUNTIME.md](RUNTIME.md#L145) · [PROTOCOL.md](PROTOCOL.md#L58) · [PROTOCOL.md](PROTOCOL.md#L73) | 文档可区分普通结束、待启动取消和未落盘失败的字段与投递对象 |

### 验证

- `node scripts/regression.js` 退出码 0，输出 `Regression checks passed.` 与 `Review round 11 checks passed.`（日志 `regression8.log`）。
- 第 11 轮用例覆盖：真实 done 分支的迟到终态与取消暂停、真实 resetHistory 分支的欢迎页/已有会话收尾、busy 归还条件、失败回执标识与重连 `turnRequestId`、旧会话继承全局网关的两轮实际路由。
- 待启动窗口放在错误用例之前，避免模型目录 5 分钟缓存预热后窗口消失；R9-7 用例同步补第二轮 `--model` 断言。

## 第 12 轮（2026-12-03）

| 编号 | 优先级 | 意见是否成立 | 修复内容 | 位置 | 验证 |
|---|---|---|---|---|---|
| R12-1 | P1 | 成立 | 有效路由对 `agy` 保留空网关，不再回退 Codex 全局默认；空路由由 `buildAgySpawnSpec` 读取 `~/.agents/antigravity.env` 的 base URL / API key | [server.js](../server.js#L7369) · [agent-runtime.js](../lib/agent-runtime.js#L530) | 真 WS + mock agy、仅配置 antigravity.env：回复带 `gw=http://127.0.0.1:<port>/antigravity`，spawn 1 次 |
| R12-2 | P1 | 成立 | `claude_recovery_required` 先按 `sessionId` 判断是否属于当前视图，切到 B 后忽略 A 的迟到提示；弹窗注册与操作都绑定该会话 | [app.js](../public/app.js#L4360) · [app.js](../public/app.js#L10227) | 抽取真实分支：切到 B 后 A 的提示不显示、发送目标仍是 B |
| R12-3 | P2 | 成立 | 恢复 token 在服务端消费后广播 `claude_recovery_settled`（`recovered`/`cancelled`）给所有挂载页；`action=cancel` 也走同一结算 | [server.js](../server.js#L8236) · [server.js](../server.js#L8254) · [app.js](../public/app.js#L4385) | 两页共享 token：一页取消两页都收 `cancelled`；旧 token 再选报「已过期」且 spawn 0 |
| R12-4 | P2 | 成立 | 分开记录 `localPendingRequestId`/`localPendingRequestSessionId` 与观察中的 `turnRequestId`；`session_info` 快照不覆盖本页刚发出、尚未回执的请求 | [app.js](../public/app.js#L145) · [app.js](../public/app.js#L3822) | 源码断言快照分支带 `localPendingForThisView` 且比较两个字段 |
| R12-5 | P2 | 成立 | `resetHistory` 先判断失败回执是否属于该轮（`activeTurnRequestId` 或 `localPendingRequestId`），旧轮回执早退，不暂停新队列 | [app.js](../public/app.js#L4455) | 抽取真实 resetHistory 分支：旧 requestId 早退，匹配失败照常 pause/finish |
| R12-6 | P2 | 成立 | `done` 的取消分支先按会话计算 `staleCancelledInView` 再决定 UI 收尾与队列暂停，切页后仍暂停原会话队列 | [app.js](../public/app.js#L4126) | 抽取真实 done 分支：切到 B 后 A 的取消仍暂停 A；同会话旧轮不影响新轮 |
| R12-7 | P2 | 成立 | 轮次快照保留空模型（`fixedRoute.model`，用属性存在性判断），`pendingCompactRetries`、压缩与重放都携带 `fixedRoute` | [server.js](../server.js#L7372) · [server.js](../server.js#L4931) · [server.js](../server.js#L4951) | 源码断言空模型快照与三处 fixedRoute 传递 |
| R12-8 | P2 | 成立 | 新增 `failSpawnBeforeStart`：撤回刚落盘的用户消息、清 slash/运行目录，向所有挂载页发带 `sessionId`、`requestId`、`resetHistory` 的 `error`，并补发普通 `done` 结束生成态；同步 catch 与异步 `error` 事件共用 | [server.js](../server.js#L7703) | 两页挂载、CLI 路径不存在：两页都收带归属的 `error.resetHistory`，磁盘历史无该用户消息 |
| R12-9 | P2 | 成立 | Claude 切 custom 模板时跳过 Codex 托管代理健康检查（CLI 直接用模板地址）；`local` 代理模式仍先查健康 | [server.js](../server.js#L7590) | 禁用代理 + custom 模板：done 到达、spawn 1 次、settings 的 `ANTHROPIC_BASE_URL` 命中模板地址 |
| R12-10 | P2 | 成立 | `requestClaudeRecovery` 暂存原 `requestId`，恢复重放通过 `handleMessage` 带回；`turnRequestId` 与取消比对沿用同一 ID | [server.js](../server.js#L8206) · [server.js](../server.js#L8316) | 重放期间观察页快照 `isRunning && turnRequestId==='req-r12-replay'` |
| S12-1 | P2 | 成立 | 第 12 轮用例用真实 `done`/`resetHistory` 分支驱动撤泡、暂停与结束生成，保留真断线 + 重连快照断言，覆盖断线后停止的同一组收尾调用 | [regression.js](../scripts/regression.js#L9419) · [regression.js](../scripts/regression.js#L10376) | 断线重连后可取消且 spawn 0；取消分支暂停该会话队列并撤临时气泡 |
| S12-2 | P2 | 成立 | 新增第 12 轮行为用例：真实 done/resetHistory 分支、真实 `claude_recovery_required` 分支、`session_info` 与 fixedRoute 源码断言、真 WS 的 agy 默认路由/多页恢复/启动失败/custom 模板 | [regression.js](../scripts/regression.js#L10376) | 改坏归属判断、撤泡、暂停或路由时对应用例失败 |
| S12-3 | P3 | 成立 | 协议按实际投递列明：普通 `done` 不带 `requestId`、待启动取消带；启动前失败走 `error.resetHistory`；补充 `claude_recovery_choice` 的 `cancel` 与 `claude_recovery_settled`，并注明 `turnRequestId` 仅在有待启动/运行中轮次时出现 | [PROTOCOL.md](PROTOCOL.md#L15) · [PROTOCOL.md](PROTOCOL.md#L62) · [PROTOCOL.md](PROTOCOL.md#L73) | 文档可区分普通结束、待启动取消、启动失败与恢复结算的字段和投递范围 |

### 验证

- `node scripts/regression.js` 退出码 0，输出 `Regression checks passed.` 与 `Review round 12 checks passed.`（日志 `regression-r12k.log`）。
- 第 12 轮用例覆盖：R12-1 真 WS 的 agy 默认网关、R12-2 跨会话恢复提示隔离、R12-3/R12-10 双页共享 token 与重放 requestId、R12-4 快照不覆盖本地请求、R12-5 迟到失败归属、R12-6 切页后的取消队列状态、R12-7 空模型与 fixedRoute、R12-8 CLI 缺失的多页失败与历史撤回、R12-9 custom 模板绕过托管代理。
- 第 12 轮源码断言与前端真实分支抽取覆盖 R12-2/R12-4/R12-5/R12-6；S12-1/S12-2 复用真实断线与重连路径。
