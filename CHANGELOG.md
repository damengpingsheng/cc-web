# 更新记录

> **本仓库是 [ZgDaniel/cc-web](https://github.com/ZgDaniel/cc-web) 的个人分叉。**
> 分叉基线是上游 `v1.3.1`，此后两边独立演进，`v1.4.0` / `v1.5.0` / `v1.5.1`
> 三个号段被双方各自用过且内容不同。为免混淆，分叉侧的条目一律加「分叉」前缀，
> 上游章节保持原样；`v1.3.1` 及更早是两边共同的历史。
> 当前版本 `1.5.1+my.1` = 上游 `v1.5.1` + 下列全部分叉改动。

---

## 分叉 v1.5.63

### 修复与优化

- **取消自动标题 API 失败时的 Jira 兜底覆盖**：摘要 API 超时、输出被截断、解析失败或模型原样保留旧标题时直接保留原标题，不再回退取 `jiraIssues[0]` 拼出 48 字截断标题覆盖已有会话标题；裸 Jira ID 仅在首问派生标题上按模型实际返回的 ID 展开，不再降级已有自动标题。
- **修复 Jira 主题匹配与精准补全**：`titleIncludesJiraSummary` 改为对中文词组按 2-gram / 子串匹配且不再对未查到摘要的工单误判失败，避免重复拼接工单标题；补全逻辑只针对模型标题中实际写入的工单 ID 生效，不再错配 `jiraIssues[0]`；过滤长会话中后期多工单列表样例（如日报/周报样例）里的零散 Jira ID，并为保留工单附带 `firstTurn`/`turns` 与 `totalTurns`。
- **抑制摘要 API 思考耗尽与截断重试**：标题请求默认附带 `reasoning_effort: "none"` 与 `thinking: { type: "disabled" }`（遇 400/422 自动去掉该参数重试并按模型缓存）；精简主提示词减少多条约束冲突导致的反复拟草稿；首轮输出截断无正文时改用极简直出提示词单次重试。
- **区分首次命名与增量更新、节流极短确认轮并取消硬截断**：已有合法自动标题时允许模型原样返回 `oldTitle`（记录 `auto_title_unchanged` 而非失败），并对“继续 / 好的 / 提交推送”等极短确认轮次直接跳过重算；去掉 `.slice(0, 100)` 与 48/96 字省略号硬截断，标题校验拒绝超过 80 字或末尾带 `…`/`...` 的结果并触发单次精简重试。

### 验证

- `node --check` 通过 `server.js` 与 `scripts/regression.js`。
- 标题回归测试 `testSessionTitleAudit`、`testAutoSessionTitle` 与新增 `testAutoSessionTitleHardening` 全部通过（覆盖思考禁用参数及 400 回退缓存、截断单次精简重试与失败保原标题、后期多工单列表降噪、中文子串 Jira 主题匹配与定向补全、极短确认轮节流、受损省略号标题自愈、超长精简重试等场景）。
- 实测 `llmproxy` 上 `glm-5.3-flash` 并发 6 次请求 6/6 在 2.8~4.6 秒内返回且思考长度为 0~36 字符；并已备份后修复 12 条被截断或误覆盖的存量会话标题。

### 生效前提

- 本次仅修改 `server.js`，重启 cc-web 服务进程后生效；修复的存量标题刷新页面即可看到最新标题。

---

## 分叉 v1.5.62

### 新增

消息正文、流式输出、reasoning、续接摘要与 Markdown 文件预览支持 LaTeX 数学公式渲染：识别 `$...$` 行内公式与跨行 `$$...$$` 块级公式，使用本地 KaTeX 0.16.9 渲染，块级公式超宽时在气泡内横向滚动。`$5 和 $10` 这类货币写法、转义的 `\$` 与代码块内的 `$` 保持原样。KaTeX 资源放在 `public/vendor/katex/`，`MIME_TYPES` 增加 `.woff2`。

### 验证

- 用真实 agy 会话正文在 headless Chromium 跑 marked → DOMPurify → KaTeX，按生产 CSP 与 MIME 头提供本地资源：8 个公式全部渲染，0 个 KaTeX 错误、0 个控制台错误，`KaTeX_Main` 字体加载成功。
- 边界用例通过：货币写法、转义 `\$`、行内代码 `` `$x$` `` 保持原样；行内 `$$...$$` 与跨行 `$$` 块公式正常渲染。
- `node --check` 通过 `public/app.js` 与 `server.js`。

### 生效前提

- 本次包含 `server.js`（`.woff2` MIME）与前端静态文件改动，需要重启 cc-web 服务进程并刷新页面。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.95`。

---

## 分叉 v1.5.61

### 新增

Claude 会话支持回合内交互：CLI 通过 `control_request` 发起的 AskUserQuestion 与工具权限确认会显示为页面弹窗。AskUserQuestion 支持单选、多选、自定义回答与跳过；权限确认显示工具名、说明与输入，可允许或拒绝。待处理请求同步给同一会话的所有页面，重连或切回会话时重发；中止或本轮结束时自动收起。Claude 现在始终以 `--input-format stream-json` 启动，stdin 在整轮期间保持打开，收到 `result` 后关闭。

### 验证

- 新增回归 `testClaudeInteractiveRequests`：覆盖 AskUserQuestion 请求下发、重连重发、回答回写与结果、权限允许/拒绝，以及 spawn 参数包含 `--input-format stream-json` 和 `--permission-prompt-tool stdio`。
- 真实 Claude CLI 2.1.354 验证控制协议：AskUserQuestion 与权限确认的 allow/deny 均能正确继续或终止同一轮，yolo 模式下 AskUserQuestion 仍发控制请求，stream-json 输入下 `/compact` 正常。
- `node --check` 覆盖 `server.js`、`lib/agent-runtime.js`、`public/app.js`、`scripts/mock-claude.js`、`scripts/regression.js`；新增用例及后续单跑回归通过。
- 全量 `npm run regression` 仍有既有失败（`testMidRunRecoveryAttach`、`testAntigravityReviewFixes`、`testReviewRound5Checks` 等），已在 HEAD 基线副本上复现为同样失败，与本次改动无关；`testMidRunContextGuard` 未单独做基线对比。
- 前端交互对话框尚未做浏览器实测。

### 生效前提

- 本次包含 `server.js`、`lib/agent-runtime.js` 与前端静态文件改动，需要重启 cc-web 服务进程并刷新页面。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.94`。

---

## 分叉 v1.5.60

### 修复

llmproxy 与 APIRouter 额度胶囊在刷新失败时保留最后一次成功数据，不再把全部明细覆盖成“暂不可用”。两套统计都会持久化最后一次成功快照，服务重启后先显示上次数据并在后台刷新。llmproxy 后续只补拉最近变化并按 `request_id` 去重，避免每次从 2000 年开始扫描全部分页；APIRouter 的定时刷新改为使用服务端缓存，遇到 429 时按 `Retry-After` 退避。

### 验证

- llmproxy 单测覆盖快照恢复、增量合并、重叠请求去重、跨多月空档以及日/月累计重置。
- 真实 llmproxy 验证首轮全量 7908 条约 258 秒并落盘快照，第二次增量约 31 秒；两次历史调用数均为 7908，没有重复计数。
- APIRouter 单测覆盖快照恢复、强制刷新仍受失败退避约束、`Retry-After` 解析以及缓存旧数据回退。
- `node --check` 覆盖 `server.js`、`public/app.js`、两个 usage collector 和 `scripts/regression.js`；`git diff --check` 与全量 `npm run regression` 通过。

### 生效前提

- 本次包含 `server.js` 与 `lib/` 改动，需要重启 cc-web 服务进程并刷新页面。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.78`。

---

## 分叉 v1.5.59

### 新增

llmproxy 个人额度胶囊的今日、本月和历史累计明细新增模型拆分，按实际模型聚合调用次数、消费和 Token；模型按消费金额降序排列，胶囊悬停层可滚动查看较长列表。

### 验证

- llmproxy 用量单测覆盖今日、本月和历史累计按模型聚合、调用次数、消费与 Token 统计及排序；隔离 WebSocket 用例验证 `get_llmproxy_usage` 实际下发三组模型明细。
- `node --check` 覆盖 `lib/llmproxy-usage.js`、`public/app.js`、`scripts/regression.js`；执行 `git diff --check` 和 `npm run regression`。

### 生效前提

- 本次包含服务端与前端静态文件改动，需要重启 cc-web 服务进程并刷新页面。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.77`。

---

## 分叉 v1.5.58

### 新增

用户消息的悬停操作条新增“重发”按钮。点击后把该条提问作为新的一轮追加到当前会话末尾，不删除、不截断或修改已有对话，也不覆盖输入框里尚未发送的草稿。当前任务运行中时进入现有待发送队列，使用当前会话的模型、权限模式和 Agent。

历史图片仍在有效期内时随提问一起重发；过期图片会被跳过并给出提示。从队列移除一次历史附件重发时不会删除原消息仍在引用的附件。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- 全量 `npm run regression` 通过。
- 隔离 Chromium 验证复制、编辑、重发三项按钮顺序，追加重发、输入框草稿保留、运行中排队及页面无报错。

### 生效前提

- 本次仅改前端静态文件与变更记录，不需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.75`，刷新页面即可生效。

---

## 分叉 v1.5.57

### 新增

聊天页新增 llmproxy 个人本月额度胶囊，按 `end_user` 聚合今日、本月和历史消费及 Token。默认月额度按 $2000 展示当前消费、剩余额度与进度条；胶囊本身作为进度条，悬停或键盘聚焦显示用量明细。用量缓存 3 分钟，每 20 分钟自动刷新并支持手动刷新；达到额度仅提示，不阻断调用。

### 验证

- llmproxy 用量单测覆盖北京时间日/月边界、跨月与跨年、全量分页、`end_user` 过滤、今日/本月/历史归集、缓存失败后重试、额度百分比，以及响应不泄漏 API key；本地 mock 端到端验证认证后 WebSocket 下发与金额、Token 渲染。
- `node --check` 覆盖 `server.js`、`public/app.js`、`lib/llmproxy-usage.js`、`scripts/regression.js`；`git diff --check` 通过，全量 `npm run regression` 通过。

### 生效前提

- 本次包含 `server.js` 与 `lib/` 改动，需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.74`，刷新页面即可生效。

---

## 分叉 v1.5.56

### 新增

自动整理标题改为按完整会话的用户轮次构造分阶段上下文，覆盖开头、中间和结尾，不再只取最近 6 条用户需求和最后 3 条助手结论。超长会话按时间均匀分段，每段保留主要需求与最后有效结论；标题提示词要求同时保留前段和后续的不同主要事务，后段事务不能覆盖前段事务。

自动整理标题只从用户请求提取 Jira ID，并读取对应工单标题作为生成上下文。只有 Jira 工单本身构成会话主要事务时才要求写入标题；命令、日志、代码示例、验证样例或助手回复中顺带出现的 ID 不会触发工单查询，也不会被强制加入标题。若标题写了 Jira ID，服务端仍会校验并补齐对应工单主题，避免只剩 Jira ID 或丢掉工单主题。

会话总台搜索新增“正文”模式。开启后，服务端按需扫描会话 JSON，只匹配用户和 Agent 的正文；标题、项目目录、最后消息、会话 ID 等原有字段仍即时筛选，正文命中作为额外结果并入列表。工具调用、工具输出、system、压缩摘要和本地命令不参与正文匹配。

正文结果会显示命中总数和首个命中片段，并高亮命中词；普通模式按 Unicode 不区分大小写子串匹配，开启 `.*` 后复用 Unicode 不区分大小写正则。正文查询采用 300ms 防抖和请求 ID 丢弃过期响应，关闭正文或清除筛选会取消待执行请求并清空结果。

服务端按文件 `mtime + size` 缓存解析结果，未变化的会话不会重复解析；正则编译和执行在独立 `vm` 上下文中完成，单次超时 100ms。每个会话最多统计 1000 处命中，超过时显示 `1000+`。

### 验证

- 自动标题回归覆盖 Jira 工单标题读取、提示词注入、仅 Jira ID 回退，以及模型只写后续操作时补回工单主题；另构造超过最近 6 轮的事务一/事务二会话，断言全过程上下文同时进入提示词和最终标题，并验证助手回复中的示例 Jira ID 不触发工单查询或标题写入。
- 正文搜索单元覆盖用户/Agent 正文、工具参数和工具输出排除、system/压缩摘要/本地命令排除、大小写、正则、非法表达式、灾难性回溯超时、缓存更新、删除清理、片段上下文与空白折叠、空查询和长度上限。
- WebSocket 回归覆盖请求 ID 原样返回、正文命中数与片段、工具内容不命中、非法正则错误传播。
- 隔离 Chromium 验证普通正文、正则正文、无结果、非法表达式、清除筛选和 390px 布局；命中词高亮、正文片段和数量显示正确，`pageerror` 为空。
- `node --check` 覆盖 `server.js`、`public/app.js`、`scripts/regression.js`、`lib/session-body-search.js`；CSS 花括号配平和 `git diff --check` 通过，全量 `npm run regression` 通过。

### 生效前提

- 本次包含 `server.js` 与 `lib/` 改动，需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.73`，服务重启后刷新页面即可使用“正文”搜索。

---

## 分叉 v1.5.55

### 新增

会话总台的搜索框增加正则表达式模式。搜索框右侧新增 `.*` 开关，默认关闭并保持原有的不区分大小写子串搜索；开启后按 JavaScript Unicode 正则匹配标题、项目目录、最后消息、会话 ID、Agent 和分组。表达式分别作用于各字段，`^`、`$` 和 `.` 不会跨字段拼接生效。表达式非法时显示“正则无效”并给出修正提示，输入长度限制为 256 个字符；清除筛选会同时关闭正则模式。

### 验证

- 从 `public/app.js` 提取真实 `createSessionOverviewMatcher()` 运行 8 项断言，覆盖普通模式元字符按字面匹配、大小写不敏感、正则通配、字段级锚点、禁止跨字段匹配、非法表达式、长度上限和空查询。
- 隔离 Chromium 真实页面验证：普通模式 `foo.*` 命中 1 条，开启正则后命中 2 条，字段级锚点命中 1 条；非法表达式显示错误状态，清除筛选恢复全部会话并关闭正则模式；390px 宽度下输入框仍有 261px，`pageerror` 为空。
- `node --check public/app.js`、`node --check scripts/regression.js`、CSS 花括号配平和 `git diff --check` 通过。

### 生效前提

- 本次仅改前端静态文件与回归脚本，不需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.72`，刷新页面即可生效。

---

## 分叉 v1.5.54

### 改进

浏览器标签标题现在同时显示当前选中会话的标题和 `CC-Web`。从侧栏、会话总台或完成通知进入会话时，会先用列表中已有的标题立即切换浏览器标签，再等 `session_info` 返回校准；新建会话、手动改名和自动整理标题也会同步更新，标签悬停卡片因此能直接辨认各标签对应的会话。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- 核对全部标题来源：点击切会话使用 `sessions[].title` 即时更新，加载快照使用 `session_info`，改名使用 `session_renamed`，批量整理通过刷新后的 `session_list` 同步。
- 本笔只改前端静态文件，不需要重启服务进程，硬刷新即可（静态资源 `?v=` 已打到 `1.5.1-my.71`）。

---

## 分叉 v1.5.53

### 改进

Claude 与 Codex 历史现在保留同一条助手回复内的原生 `文本 → 工具 → 文本` 顺序。每两个连续工具调用折叠成一个独立工具组，正文、用户消息或系统消息结束当前工具段；跨文本的工具不会合并到前一组。单个工具保持平铺，运行中、收尾和刷新后的结构一致。旧 Claude 快照仅在用户消息、可读答复和工具顺序一致时迁移。旧 Codex 快照按用户轮次和助手文本首尾锚点迁移，保留 cc-web-only 轮次，也不会用较短的无关 rollout 截断历史。

### 修复

Codex 执行完工具后直接结束、没有输出最终总结时，页面曾正常恢复“发送”按钮且没有任何提示，看起来像回复被截断。现在运行时记录本轮的最后一个输出类型；正常结束且最后仍是非 reasoning 工具完成、又没有文本时，自动在同一 Codex thread 上追问一次最终总结。内部追问不写入会话历史。第二次仍为空会显示明确错误，不再循环。

用户中止、上下文压缩、隐藏的内部命令轮次、已有错误和空回复（没有执行工具）都不触发自动重试。第二次仍为空时，会话也保留一条带 `kind: 'codex-empty-final'` 的不完整记录及工具卡片，刷新后不会消失。

### 验证

- Codex 空最终回答专项回归覆盖：首轮工具完成即退出 → 自动 resume 并得到最终总结；内部追问不进入历史；第二轮再次为空 → 只重试一次并报错；两个场景总 spawn 数与 resume 参数符合预期。
- `recoveryReplay` 专项单元覆盖：Claude/Codex 恢复只收集 runtime ID、最终文本、usage 和 cost，不触发 `loadSession` / `saveSession`。
- 全量 `npm run regression` 通过；当前服务已在 `10.122.86.74:18342` 重新启动，首页与静态资源 `app.js?v=1.5.1-my.69` 均返回 HTTP 200。
- `node --check` 覆盖 `server.js`、运行时、Codex rollout 解析、mock 与回归脚本；`git diff --check` 通过。
- 启动恢复专项验证：含 3414 个 Claude `system` 事件的残留 `output.jsonl` 不再逐事件读写会话 JSON；恢复完成后进入监听，首页与静态资源请求正常。

### 生效前提

- 本次包含 `server.js` 与 `lib/` 改动，需要重启 cc-web 服务进程。服务已于 2026-11-04 重启并验证监听正常。

---

## 分叉 v1.5.52

### 修复

Claude transcript 被 CLI 按保留期清理后，cc-web 不再继续执行必然失败的 `--resume`。发送消息前会检查原生 transcript；缺失时保留本轮输入但不写入历史、不启动 CLI，并让用户选择从完整性校验通过的本地会话快照恢复，或保留 cc-web 历史并以新的 Claude 上下文继续。恢复后只重放一次原消息。

修复 Codex CLI 正常退出但 stderr 含非致命诊断时，页面误报“Codex 任务失败”的竞态。正常 `exit` 事件现在立即保存真实退出码，PID 监控优先使用该结果；即使监控先于延迟收尾观察到进程消失，也不会把退出码 0 替换成未知信号。`codex_memories_write::phase2: Phase 2 no changes` 已识别为非致命诊断，不再单独触发任务失败提示。

### 新增

通知设置新增“每轮结束后自动整理标题”。每轮最终回复完成后，服务端在后台根据最近 6 条用户需求和最后 3 条助手结论生成会话标题，不阻塞 `done`；标题变化后广播 `session_renamed` 与 `session_list`，当前页和侧栏即时同步。

自动整理只接管首问派生标题和此前自动生成的标题。用户通过会话重命名或标题体检应用后的命名会记录为 `manual`，后续轮次不会覆盖。同一会话限制一个在途请求；请求期间出现新一轮、手工改名、会话删除或开关关闭时，旧结果会丢弃，写回前还会复核标题与消息数。compact 重放、Codex 重试和 `/goal` 续跑等中间轮次不触发自动命名。

### 验证

- `node --check server.js`、`node --check public/app.js`、`node --check scripts/regression.js`、`git diff --check` 通过。
- `npm run regression` 全部通过，包含 `Session title audit checks passed` 与 `Auto session title checks passed`。
- Claude transcript 恢复专项覆盖：缺失时阻止 spawn 且不写历史；无快照时以新上下文继续；有效快照按 SHA-256 恢复并 resume；两条路径都只重放一次原消息。
- 自动标题专项覆盖：最终轮完成触发、标题落盘与广播、标题来源为 `auto`、API 只调用一次、手工标题在下一轮后仍保持 `manual`。
- Codex 诊断竞态专项覆盖：PID 监控 50ms 先于最终收尾、stderr 含无害 Phase 2 日志，结果仍保持 `exitCode=0` 且页面无任务失败提示。
- 回归可通过测试专用 `CC_WEB_PID_MONITOR_INTERVAL_MS=50` 稳定覆盖监控竞态。

### 生效前提

- 本次包含 `server.js`、前端和协议字段改动，需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.68`，服务重启后刷新页面，在“通知设置”中启用“每轮结束后自动整理标题”。

## 分叉 v1.5.51

### 改进

会话总台把“继续工作”调整为跨分组的“最近活跃”，最多展示 8 条未置顶会话；这些条目不会再在下方的普通分组中重复出现。其余分组按组内最新活动时间倒序排列，使近期活跃的未分组会话优先展示。搜索和 Agent/状态筛选仍作用于最近活跃区域与后续分组。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- 当前 139 条真实会话数据复算：最近活跃区会优先包含未分组和 `sensor` 中当天更新的会话，`cc-web` 组内仍按原有活动顺序展示。

### 生效前提

- 本次仅改前端脚本与静态资源版本，不需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.67`，刷新页面即可生效。

## 分叉 v1.5.50

### 修复

多标签页打开同一会话时，后打开的页面会接管该会话的实时 WebSocket 通道，原页面因此只会收到 `background_done`，不会收到 `done` 与随后的 `session_list`。原页面虽然结束了生成 UI，但侧栏缓存的 `isRunning` 仍是旧值，消息队列的派发守卫便会一直认为任务仍在运行，队首消息长期停在“待发送 1 条”。

现在 `session_info` 与当前会话的 `background_done` 到达时，都会把服务端权威的运行状态同步回 `sessions` 和会话快照缓存；队列仍由原有的 `finishSessionSwitch()` 单一路径派发，不会因多个完成信号重复发送队首消息。`background_done` 处理其他会话时也复用同一同步逻辑。

### 验证

- 隔离 Chromium 双标签页回归先复现原症状：主任务结束后队列仍显示“待发送 1 条”；修复后同一场景自动发送队首消息、队列状态清空，并断言该用户消息只出现 1 次。
- `scripts/regression.js` 增加 `session_info` / `background_done` 运行态同步守卫。
- `node --check public/app.js`、`node --check scripts/regression.js`、`git diff --check` 通过。
- `npm run regression` 连续两次均在既有 Codex 自动 `/compact` 用例 `scripts/regression.js:711` 超时，尚未运行到本次新增守卫；该处与本次前端改动无关，新增守卫已单独执行通过。

### 生效前提

- 本次仅改前端脚本、回归脚本与静态资源版本，不需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.66`，刷新页面即可生效。

## 分叉 v1.5.49

### 新增

会话总台增加“整理标题”按钮。按钮沿用会话标题整理规则，扫描 Claude 与 Codex 两侧会话，只把完整复制、首行截断或跨行截断首条用户消息的标题列为候选；独立的内容型标题不会进入列表。弹窗会展示原标题、后续用户意图和助手结论，并允许逐条修改、确认后批量应用。

配置了可用的 Claude 或 Codex 自定义 API 时，服务端调用现有通知摘要模型生成 12–30 字的内容型标题建议，要求概括整段会话的实际工作、去掉“帮我 / 我想 / 是否可以”等提问外壳，并保留有辨识度的 Jira/Gerrit ID、pipe、寄存器或芯片标识。没有可用 API 或生成失败时仍会列出候选供手工填写，不会静默跳过或改写。

应用前重新校验会话状态和原标题，运行中的会话会阻止整批写入；写入前统一备份，随后只替换顶层 `title` 并校验非标题数据未变化。标题弹窗和会话总台各自占用一层浏览器历史，后退时先关闭弹窗、再关闭总台，不会直接跳回进入 cc-web 前的网页。

### 验证

- `node --check public/app.js`、`node --check server.js`、`node --check scripts/regression.js`、`git diff --check` 通过。
- 标题专项回归通过：首问候选识别、语义标题排除、运行中整批阻止、预校验失败不写入、成功后只改变 `title`、生成可恢复备份、`session_list` 广播新标题。
- Chromium 实测桌面和 390×844 窄屏布局；手工填写后自动勾选，应用后总台即时显示新标题；弹窗后退、总台后退和 ESC 返回路径符合预期。
- 完整回归中的新增标题用例可单独通过；全量连续运行时仍会在既有 Codex 自动 `/compact` 用例超时，该失败位于改动之外。

### 生效前提

- 本次包含 `server.js` 改动，需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.65`，服务重启后需刷新页面。

## 分叉 v1.5.48

### 新增

侧栏增加“会话总台”入口，在一个独立的全屏视图中汇总 Claude 与 Codex 会话。总台按 Agent、运行中、未读状态筛选，支持搜索标题、项目目录和 CLI 会话 ID，并复用现有分组展示跨 Agent 会话；点击条目会关闭总台并直接打开对应会话。

总台顶部增加“继续工作”快捷区，优先展示运行中、未读、置顶和最近更新的会话；会话条目补充最后一条有效消息摘要。会话可以收藏并进入独立“置顶”分组，收藏状态保存在浏览器本地，同时增加“收藏”筛选，摘要内容也纳入搜索范围。

### 验证

- `node --check public/app.js`、`node --check server.js`、`git diff --check` 通过。
- `npm run regression` 全部通过。
- Chromium 在 1440×1000 和 390×844 下验证了混合列表、Agent/状态筛选、搜索与清除筛选、空状态、跨 Agent 打开会话、ESC 返回，以及 Washi Warm / CoolVibe Light 两套主题。
- 第二版额外验证了最后消息摘要与摘要搜索、收藏/取消收藏、独立置顶分组、收藏筛选、刷新后收藏保留、收藏操作后的键盘焦点、快捷区打开跨 Agent 会话，以及窄屏单列布局。
- Chromium 实测浏览器后退只关闭总台并保留当前 cc-web 页面，前进可重新打开总台；ESC 关闭后再后退会正常离开 cc-web，不会多出一次无效后退。

### 生效前提

- 本次包含 `server.js` 的会话摘要字段调整，需要重启 cc-web 服务进程。
- 前端静态资源 `?v=` 已打到 `1.5.1-my.64`，服务重启后需刷新页面。

## 分叉 v1.5.47

### 修复

长会话中靠得较近的提问会压缩成一条粗线，导致提问导航条看起来从较晚的序号才开始。导航刻度现在保留 6px 的最小纵向间距，密集位置先向下错开，末尾再反向校正，保证刻度和问题顺序都可辨认；只有轨道不足以容纳全部刻度时才按可用高度压缩间距。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- 使用用户指出的 Claude 会话 `7bfe3f8d-57e6-470c-9e58-f6e03c0777de` 在真实页面前端中验证：32 个提问均保留，`#1`、`#2`、`#3` 的纵向位置从 `0px`、`2px`、`4px` 调整为 `0px`、`6px`、`12px`；全部相邻刻度最小间距 6px，前 8 个刻度的中心位置分别命中对应序号；末尾 `#30`、`#31`、`#32` 为 `831px`、`837px`、`843px`，反向校正后没有越界。
- `npm run regression` 重跑全部通过。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.61` 打到 `my.62`。

## 分叉 v1.5.46

### 新增

生成期间可以把后续普通消息加入待发送队列。输入框为空时仍显示停止按钮；输入文字或附加已上传图片后，发送按钮出现并切换为“加入队列”。当前回复正常结束后自动发送队首消息，并连续进入下一轮生成。

队列按会话隔离，支持查看、移除和限制最多 20 条；新会话拿到服务端 ID 后会自动迁移队列。用户主动停止任务或任务报错时队列暂停，可从队列栏点击“继续队列”恢复。斜杠命令不进入队列，避免交互式选择器在稍后执行时失去上下文。

服务端 `done` 事件新增 `willContinue` 字段。自动 compact、compact 后重放及 Codex resume 兜底期间该字段为 `true`，前端不会把排队消息误发到仍在续跑的进程上。

### 验证

- `node --check public/app.js`、`node --check server.js`、`git diff --check` 通过。
- 队列状态机检查通过：发送/停止按钮切换、文字与图片入队、生成中禁止提前派发、空闲后按原 `mode` / `agent` / 附件发送、暂停后保留队列、新会话 ID 迁移均符合预期。
- `npm run regression` 全部通过，覆盖流式输出、断线补齐、进程收尾及 Codex abort 路径。
- 本改动包含 `server.js` 协议附加字段，需要重启 cc-web 服务后生效；静态资源 `?v=` 已打到 `1.5.1-my.61`。

## 分叉 v1.5.45

### 修改

悬停操作条改为 `position: sticky; bottom: 8px`。长回复滚到聊天区底部时，正在悬停（或键盘聚焦）的那条消息操作条会沿消息停靠在视口底部，不必滚到回复末尾；短回复仍保持原来的自然底边位置。未改为 `position: fixed`，因此操作条不会脱离消息范围遮挡输入区。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- Chromium 真实页面中，585px 高的聊天滚动区里放入约 1516px 的长回复：滚到长回复顶部并悬停时，操作条自动停在视口底部、保持可点击，折叠按钮也能正常触发；短回复的操作条仍贴自身底边，没有飞到视口底部。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.58` 打到 `my.59`。

## 分叉 v1.5.44

### 新增

回复消息的悬停操作条增加“收起已完成工具”按钮。点击后会立即把该条回复中所有已完成（`Done` / `Exit`）的工具调用收进唯一的顶层工具分组并关闭分组；仍在 `Running` 的调用保持外露。没有完成项时按钮隐藏；之后又有工具调用完成时会更新按钮数量，再次点击即可收进同一分组。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- Chromium 真实页面验证了两种路径：历史回复的 3 个完成项可一键收进唯一的顶层组；实时回复中的 2 个 `Done` 与 1 个 `Running` 混排时，点击后顶层组只含 2 个完成项并处于关闭状态，`Running` 项仍留在组外。再次点击后仍只有 1 个组、组内仍为 2 项，没有重复分组。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.57` 打到 `my.58`。
- 未实测：超长会话的虚拟列表在点击折叠后的滚动锚点没有做专门压力测试。

## 分叉 v1.5.43

### 新增

会话内搜索（`Ctrl+F`）增加“区分大小写”和“全词”两个复选框，默认都不勾选，保持原先不区分大小写的子串搜索行为。切换任一选项都会立即按当前关键词重搜，并沿用“含工具”切换时的逻辑尽量保留当前命中所在位置。

“全词”按 Unicode 字母、数字和下划线判断单词字符，只检查查询首尾本身的边界，因此多词查询会作为一个完整短语匹配；例如 `foo` 不匹配 `foobar`，`安全` 不匹配 `安全性`，而 `foo bar` 只匹配完整短语。查询首尾是标点等非单词字符时不额外施加边界，仍按字面子串匹配。

### 验证

- `node --check public/app.js`、`git diff --check` 通过。
- 从 `public/app.js` 切出真实的 `createSearchMatcher()` 实现跑了 9 组匹配：默认不区分大小写、大小写敏感、全词排除前后相邻字母、中文连续文本边界、多词完整短语、正则元字符按字面匹配、标点查询、补充平面 Unicode 字母边界，全部通过。
- 未实测：本机无可用浏览器，复选框在真实页面中的交互和不同窗口宽度下的排版没有实机验证。纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.56` 打到 `my.57`。

## 分叉 v1.5.42

### 修复

长会话里，会话内搜索命中落在超长消息内部时，当前命中会被虚拟化窗口摘掉：计数继续增加，但页面看不到当前高亮，连续按“下一个”还可能向上移动。根因是 `virtRange()` 在滚动偏移位于一条高度超过 `VIRT_OVERSCAN_PX` 的消息内部时，把窗口起点算成了下一条；搜索跳转中的第二次重排也没有把目标消息固定在新窗口里。

修复会保证滚动偏移所在的消息留在虚拟化窗口内，并让搜索展开折叠内容后的重排围绕目标消息进行。HEAD 版本在同一 Codex 会话中可复现相同问题，因此这是虚拟化搜索跳转的既有缺陷，不是“含工具”复选框引入的。

### 验证

- 使用用户指出的 Codex 会话 `01a13e9e-160d-7a41-9b81-e689d6ba5bbe` 复现：搜索“安全”得到 10 个正文命中，修复前第 1–6 次跳转的当前命中均被摘出 DOM、页面向上回退；修复后 10 次跳转的当前命中全部挂载并在视口内，除末项循环外 `scrollTop` 随结果顺序单调向前。
- 既有长会话虚拟化回归 25/25、会话内搜索范围回归 22/22 全部通过；`node --check public/app.js`、`git diff --check` 通过。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.55` 打到 `my.56`。

## 分叉 v1.5.41

### 新增

会话内搜索（`Ctrl+F`）增加“含工具”复选框，默认勾选，保持原来的全量搜索行为。取消勾选后，工具调用卡片、折叠工具组以及导入会话中的本地命令都不参与匹配，只搜索用户与 agent 的正文。切换范围会立即按当前关键词重搜，并尽量保留当前命中所在的消息位置。

### 验证

- `node --check public/app.js`、`git diff --check` 通过；纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.54` 打到 `my.55`。
- Chromium 真实页面回归 22 项全部通过，覆盖默认包含工具、取消后排除工具、重新勾选恢复、导入本地命令随范围过滤、切换时保留命中位置，以及 360px 窄屏布局；`pageerror` / 控制台错误均为空。探针为 `~/work_dir/tmp/20261019-msg-search-scope/browser-check.js`，不在仓库内。

## 分叉 v1.5.40

### 修改

长会话里「从底部往上翻」会被吸底逻辑整格吃回去。用户报的是 `sessions/32865b58-…`（4059 条 / 4.1MB，cc-web 会话 `32865b58-d063-4937-a39a-1695ed332027`）「从底部往上翻有短暂卡顿」，实测下来是两件事叠在一起：上翻滚不动（每滚一格都被写回底部），以及滚动事件 → rAF → `virtRebalance()` 每帧改写 spacer 带来的每帧重排 / 重绘。这一笔修的是前者，后者随之前者一起消失（不再每帧有「钉回底部」这次回写，就没有这次强制布局）。

根因是吸底判定只看「当前距底多少」：

```js
stickToBottom = scrollHeight - scrollTop - clientHeight <= JUMP_EDGE_TOLERANCE;   // 24px
```

滚轮 / 触控板一格会被浏览器拆成多帧、单帧位移常常不到 24px，于是**从底部起手**的上翻在头几帧里 `stickToBottom` 仍是 `true`，`virtRebalance()` 的 `pinTail`（[public/app.js:3382](/home/huxiaojie/Tools/cc-web-my/public/app.js:3382)）就把 `scrollTop` 写回 `scrollHeight`——用户的上翻一步也没走成。

1. **解除吸底改看方向，不再只看距离**（[public/app.js:4484](/home/huxiaojie/Tools/cc-web-my/public/app.js:4484)）。新增 `virtScrollMark`：应用自己每次回写 `scrollTop`（钉底、按锚点校正、跳转、prepend 保位）都同步记下（[public/app.js:3185](/home/huxiaojie/Tools/cc-web-my/public/app.js:3185)、[public/app.js:3383](/home/huxiaojie/Tools/cc-web-my/public/app.js:3383)），用户滚动不会动它；`scroll` 里 `scrollTop` 比这个标记小就说明这一帧是用户往上推的，立刻退出吸底。反向也一样：阅读态里用户把视口推回底部（`scrollTop` 变大且贴底）就交还吸底，跟随自动恢复。
2. **输入手势当场登记上翻意图**（[public/app.js:4424](/home/huxiaojie/Tools/cc-web-my/public/app.js:4424)、[public/app.js:4505](/home/huxiaojie/Tools/cc-web-my/public/app.js:4505)）。`wheel` / `touchstart` / `touchmove` / 拖滑块（[public/app.js:4554](/home/huxiaojie/Tools/cc-web-my/public/app.js:4554)）置 `userReadingUp` 并同步清 `stickToBottom`。光靠 `scroll` 事件推方向有个竞态：补历史的分块由定时任务送达，定时任务可能抢在该帧 `scroll` 事件派发之前跑完，那时 `stickToBottom` 还是旧值，`pinTail` 照样把人钉回底部、顺带把标记也刷成底部位置。输入事件早于定时任务，没有这个口子。
3. **补历史期间不再按过期的吸底钉底**（[public/app.js:2069](/home/huxiaojie/Tools/cc-web-my/public/app.js:2069)）。`session_history_chunk` 的 `preserveScroll` 由 `!blocking` 改成 `!blocking || !stickToBottom`：用户在读历史时，新到的一块走「保住当前滚动位置」那条路，而不是钉到底。
4. **加载收尾不强制落底**（[public/app.js:1539](/home/huxiaojie/Tools/cc-web-my/public/app.js:1539)）。`finishSessionSwitch` 原来走 `scrollToBottom(true)`，最后一块历史到齐时无条件把人拽回底部；改成 `scrollToBottom()`，没往上翻过的人口径不变（仍是落底）。
5. 打开会话、发消息、点「回到底部」这些必须落底的场景仍走 `scrollToBottom(true)`，并在那里清掉阅读态（[public/app.js:4397](/home/huxiaojie/Tools/cc-web-my/public/app.js:4397)）；导航刻度 / 搜索跳转落到历史处时一并置为阅读态（[public/app.js:3835](/home/huxiaojie/Tools/cc-web-my/public/app.js:3835)、[public/app.js:4718](/home/huxiaojie/Tools/cc-web-my/public/app.js:4718)）。

### 取舍

- 阅读态里不再跟随流式输出（原本由「距底 24px」这个随时会被重算的标志决定，现在由用户手势决定）：要恢复跟随，用手指 / 滚轮 / 拖滑块把视口推回底部即可，发消息、点「回到底部」也都会恢复。
- 上翻是按「手势方向」判的：如果用户上翻时视口本来就在顶部（没有可翻的余量），也会进入阅读态，效果与之前一样（本来就没在吸底）。

### 验证

- `node --check public/app.js` 通过；纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.53` 打到 `my.54`。
- 探针都在 `~/work_dir/tmp/20261015-scrollup-jank/`，对照组 `public-before/` 是 `git show HEAD:public/app.js` 的 HEAD 版本（同一套 HTML/CSS，只换 app.js）。
- **单格上滚**（CDP 真滚轮，从最底部起手，600ms 后离底多少，`wheel.js` `ONESHOT=1`，各测 3 次结果一致）：

  | 一格位移 | 本笔之前 | 本笔 |
  |---|---|---|
  | -20px | 0px（整格作废） | **20px** |
  | -100px | 0px（整格作废） | **100px** |
  | -200px | 166px | **200px** |

- **连续上滚 40 格**（`wheel.js`，意图位移 vs 实际离底）：-20px×40 由 800px 意图 → 0px（生效 0%）变成 768px（96%）；-100px×40 由 3779px（94%）变成 3886px（97%）。
- **加载中上翻**（`blockflow-real.js`，点会话走 blocking 加载 + 真滚轮 40px/次）：两个版本在这条路径上的滚轮都被加载遮罩挡住（遮罩可见 163/253 帧、消失于 7.5s，之后才开始收得到 `wheel`），所以只有对照组在遮罩消失后重新被钉底——本笔之前最大离底 24px、结束离底 0px、7 帧被钉回；本笔最大离底 = 结束离底 1400px、被钉回 0 帧。
- **补历史期间的小幅上翻**（非阻塞补历史、无遮罩，`blockflow-real.js MODE=bg GAP=150 STEP=20 WHEEL_COUNT=6`：滚 6 格共 120px 后停手，看后续 169 块历史到齐期间视口会不会被拽回）：本笔之前最大离底 20px、结束离底 0px、**307/326 帧被钉回底部**；本笔最大离底 95px、结束离底 77px、被钉回 0 帧。
- **吸底回路回归**（`rearm.js` 5 条）：加载完成停在底部、上翻一格确实离开底部、阅读态里流式增量不把人拽回底部、滚回底部、回到最底后新流式增量重新跟上——本笔全 PASS，对照组第 2 条 FAIL（离开底部失败，离底 0px）。
- 虚拟化功能回归 25 条（`~/work_dir/tmp/20261015-virtual-scroll/func-check2.js`，真实会话 + 真 `marked`/`DOMPurify`）全 PASS、无控制台错误，覆盖加载后停底、流式吸底与归位、`system_message` / `imported_messages_replaced` 就地替换、用户发新消息、导航跳转、会话内搜索、滚回底部。
- 稳态帧率没退化（`browse-fps.js`，同一条会话 4059 条）：持续滚动 1.5s 由 61.0 fps → 61.2 fps，流式中不拖动 60.0 fps → 60.0 fps，导航 / 搜索跳转同步段 19.1ms → 14.9ms。新增的 `wheel` / `touch` 监听都在输入路径上、`passive: true`，不进每帧热路径。

---

## 分叉 v1.5.39

### 修改

提问导航条悬停时的提问原文气泡调大字号、同时也放宽容量，长提问能多看到些内容（[public/style.css:1377](/home/huxiaojie/Tools/cc-web-my/public/style.css:1377)）。原值是 `font-size: 12px` / `max-width: 260px` / `-webkit-line-clamp: 3`，现改成 `16px` / `min(400px, calc(100% - 44px))` / `6`：字号比默认大两档，宽度约 1.54 倍，可见行数翻倍。宽度用 `min()` 加了一层兜底（[public/style.css:486](/home/huxiaojie/Tools/cc-web-my/public/style.css:486) 已有同样写法），窄窗口下最多占满容器再留 44px（左侧留白 + 与轨道的间距），不会因为变宽把左边缘顶出 `.messages-wrap` 被裁掉。

只改 `.msg-nav-tip` 的三条声明；`right: 22px`、`padding`、`line-height` 与 JS 侧的落位逻辑都没动——气泡的 `top` 仍按 `messagesDiv.clientHeight - offsetHeight` 夹取（[public/app.js:4629](/home/huxiaojie/Tools/cc-web-my/public/app.js:4629)），气泡变高后贴边那条会自动往上收，越界时退化成贴顶显示。导航刻度本身是 2px 横线、没有文字，不涉及。

### 验证

- 只有 CSS 里的三条声明变化，`public/app.js` 未动，`node --check public/app.js` 不适用；改动后 `git diff` 只含这几行加版本号与本节记账。
- **可见容量实测**：登录页进不去聊天区，就用仓库里真实的 `public/style.css`（去掉首行拉 Google Fonts 的 `@import`，离线会一直等 link 的 load）复刻 `.messages-wrap` + `.msg-nav-tip` 的结构量。同一条 216 字的提问，逐字量 Range rect 数「实际露出来的字数」：

  | 聊天列宽 | 旧（12px/260px/3 行） | 新（16px/min()/6 行） |
  |---|---|---|
  | 980px | 气泡 260×64，露 58 字 | 气泡 400×151，**露 137 字** |
  | 520px | 气泡 260×64，露 58 字 | 气泡 400×151，**露 137 字** |
  | 320px（窄面板） | 气泡 260×64，露 58 字 | 气泡 276×151（`min()` 兜底生效），**露 94 字** |

  三档列宽下左边缘都在 `.messages-wrap` 内（`clippedLeft` 均为 false），窄到 320px 也只是收窄而不会被裁掉。探针脚本 `~/work_dir/tmp/20261015-navg-tip/probe2.js`。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.50` 打到 `my.53`（中途两档 `my.51`、`my.52` 是 14px / 16px 那两版，在同一条未提交的改动上逐次重打，避免浏览器吃旧缓存）。

---

## 分叉 v1.5.38

### 修改

上一笔把拖动全程做到了满帧，但用户实测「拖动完成后的明显卡顿」还在：松手那一帧要按新宽度把 3648 条消息全部重新换行。把这一笔的钱拆开量（真实会话 `sessions/32865b58-…`，3648 条消息 / 9.3 万节点，真 `marked` + `DOMPurify`，Chromium 1280×800）：松手同步段 0.2ms、随后的强制布局 118~135ms、PrePaint + Paint 220~270ms，合计 380~450ms，且**与会话长度成正比**。既然「每条消息都得按新宽度重新排一遍」这件事躲不掉，就让需要重排的消息只剩下视口里的那几十条——**消息列表虚拟化**（[public/app.js:3133](/home/huxiaojie/Tools/cc-web-my/public/app.js:3133)）。

1. **窗口 + 上下 spacer**（[public/app.js:3253](/home/huxiaojie/Tools/cc-web-my/public/app.js:3253)）。DOM 形状永远是 `[topSpacer][视口 ±900px、至少 24 条的消息][botSpacer][流式气泡]`，被摘掉的那些消息的高度由两个 spacer 顶住，spacer 高度按高度缓存的前缀和算：`top = Σ_{j<s}h[j] + gap·s − gap`、`bot = Σ_{j≥e}h[j] + gap·(n−e) − gap`。含 spacer 自己两侧的 `row-gap` 在内，总高度与「全部挂载」时逐像素一致（`gap` 和容器 `padding-top` 都是运行时从 computed style 读的，没写死）。spacer 必须 `flex: 0 0 auto`——`.messages` 是 flex 列容器，空 div 的 `min-height` 是 0，不锁住会被压扁。
2. **摘出去的消息不销毁**（[public/app.js:3133](/home/huxiaojie/Tools/cc-web-my/public/app.js:3133)）。元素引用留在 `virtItems` 里，展开态、代码预览、搜索高亮 `<mark>`、事件监听都跟着节点走，滚回来直接挂回去，不重新解析 markdown。高度是在消息**还挂在 DOM 里**的时候量的（加载收尾量一次、之后追加 / 滚回来时补量），所以 spacer 高度、滚动条长度、导航刻度落位都是真实值而不是估算值。摘出去又挂回来的元素会把 `style.animation` 掐成 `none`，免得每滚动一步新进视口的消息都再淡入一次。
3. **重排后按锚点把视口钉回原处**（[public/app.js:3327](/home/huxiaojie/Tools/cc-web-my/public/app.js:3327)）。收窗口前先记下窗口第一条的 `offsetTop − scrollTop`，量完（高度变了）再按这个锚点写回 `scrollTop`；`stickToBottom` 时改钉 `pinTail`（窗口一定含最后一条，吸底依赖的 `scrollHeight` 才是真实值）。
4. **改宽后的补量放进空闲时间**（[public/app.js:3411](/home/huxiaojie/Tools/cc-web-my/public/app.js:3411)、[public/app.js:3438](/home/huxiaojie/Tools/cc-web-my/public/app.js:3438)）。可见窗口立刻按新宽度重量；窗口外那些的高度缓存还是旧宽度的值（滚动条长度会偏），交给 `requestIdleCallback` 在空闲时按「8ms 预算 + 每 6 条看一眼时间」分小段补量，Safari 没有 rIC 时退回 120ms 间隔的 `setTimeout`。
5. **搜索 / 导航 / 流式跟着改口径**。会话内搜索改为遍历 `virtItems` 里全部元素（[public/app.js:3713](/home/huxiaojie/Tools/cc-web-my/public/app.js:3713)），命中的消息被摘出去时先把它挂回来再量 `rect`（[public/app.js:3799](/home/huxiaojie/Tools/cc-web-my/public/app.js:3799)）；导航刻度改用 `virtItems` 下标 + `virtOffset()`，去掉原来那条 MutationObserver，改由 `scheduleNavRebuild()` 在增删消息后重排（[public/app.js:4576](/home/huxiaojie/Tools/cc-web-my/public/app.js:4576)）；流式气泡始终留在文档里（代码里多处 `getElementById('streaming-msg')` 的守卫依赖它），一轮跑完才纳入高度缓存。

### 取舍

- 窗口外的消息不在 DOM 里：浏览器原生 Ctrl+F、开发者工具的元素搜索找不到它们（自建搜索已覆盖全量）；依赖「所有消息都在文档里」的第三方脚本也会看不到。
- 滑动窗口意味着 `scrollHeight` 由「实量高度取整后的和」拼出来，与不虚拟化的真实值差 0.2%~0.8%（`offsetHeight` 是整数；3648 条累积起来约 1~4k px）。滚动仍按锚点自校正，导航 / 搜索跳转都会先把目标挂回文档再按真实 `offsetTop` 落位，所以偏的只是滚动条长度的零点几个百分点。
- 松手后仍要补量窗口外的高度，`requestIdleCallback` 路径实测约 5s 收敛完（每次回调只占几毫秒、不产生长任务），Safari 的 `setTimeout` 路径慢一些（约 1 分钟），期间滚动条长度会慢慢变准。
- 这一笔只动 `public/app.js`（外加版本号与本节记账），没有新增 CSS；spacer 的样式全部写在行内。

### 验证

- `node --check public/app.js` 通过。`node scripts/regression.js` 这次卡在 `Codex /compact` 那条 WS 时序用例上超时；把改动 `git stash` 掉、在**未改动的 HEAD** 上重跑，同一位置同样超时（这套时序用例在机器负载高时偶发，脚本遇错即停，后面的用例没跑到），已确认与本次改动无关。这一笔只碰前端，服务端行为未动。
- jsdom 25 条、Playwright Chromium / Firefox 各 45 条、拖动期间流式 4 条旧断言全 PASS，未回归。
- 新增虚拟化功能回归 25 条（`~/work_dir/tmp/20261015-virtual-scroll/func-check2.js`，真实会话 + 真 `marked`/`DOMPurify`）全 PASS，覆盖：加载后停在底部且只挂一屏多的消息、流式气泡挂在列表里 / 增量渲染 / 跑完归位成最后一条 / 仍吸底、`system_message` 与 `imported_messages_replaced` 就地替换（走的是替换分支而不是整会话重开）、用户发新消息、导航刻度跳转、会话内搜索（命中落在被摘出去的消息里 → 挂回来 → 滚进视口，连按「下一个」3 步都成立）、滚回底部。
- **虚拟化前后同一会话、同一列宽的总高对比**（列宽 520px）：不虚拟化 581381px，虚拟化 582773px（+0.24%）；把列宽从 900px 拖到 520px 后收敛到 586039px（+0.80%）。
- 性能（同一条真实会话，同 1.2s 合成拖动，真 `marked` + `DOMPurify`）：

  | 场景 | 本笔之前 | 本笔 |
  |---|---|---|
  | 加载完成后 `#messages` 里挂着的消息 | 3648 条 / 整页 100098 节点 | **24 条 / 920 节点** |
  | 松手：同步段 | 0.2ms | 0.1~0.6ms |
  | 松手：强制布局（按新宽度重排聊天区） | 118~135ms | **0.6~6.8ms** |
  | 松手后长时间里的 50ms 以上长任务 | 每约 130ms 一次，55~99ms（改宽后的补量一次挂 120 条） | **0 个**（观察窗口 155s） |
  | 长会话里持续滚动 1.5s 的帧率（帧间隔中位） | 24.8 fps（40.2ms） | **60.3 fps（16.7ms，p90 16.9ms）** |
  | 同上，这一窗口里 50ms 以上的长任务 | 2 个 / 合计 114ms | **0 个** |
  | agent 流式输出中不拖动，1.5s 的帧率（帧间隔中位） | 47.4 fps（p90 42.7ms、max 51.3ms） | **60.0 fps（p90 18.2ms、max 29.4ms）** |

- v1.5.37 记的那笔「流式期间每帧 20~30ms 花在『内容变高 → 吸底滚动 → 视口新暴露区域绘制』、1.5s 内累计 300~500ms 长任务」这一笔基本吃掉了：那套成本的规模取决于文档里的消息数，而虚拟化之后文档里只剩几十条。上面第 5、6 行是同一口径的前后对照（47.4 fps / p90 42.7ms → 60.0 fps / p90 18.2ms）。
- 仍未解决（另记账）：
  - 流式输出中松手仍有一次 22~37ms 的同步段——那是拖动期间攒下的流式文本在松手时补渲染一次，与列表长度无关；真实使用中增量渲染只重渲未完成的尾巴，比探针里 40ms 灌一大段的合成场景轻。
  - 会话首次加载没变快：分块渲染仍然要把 3648 条消息各建一次元素（markdown 解析 + 建 DOM 是 O(n) 的活），虚拟化省掉的是「它们一直留在文档里」之后的排版 / 绘制 / 滚动扫描，不是创建。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.49` 打到 `my.50`。

---

## 分叉 v1.5.37

### 修改

延续 v1.5.36 的记账（「agent 运行中、不拖动时页面也只有约 30fps」）。真会话里逐项归因后，这一笔把剩下的三段成本都砍掉了：流式每帧重建整条气泡、导航刻度全量重写、以及给 `body` 加类改继承属性引发的全文档样式重算。

1. **流式气泡改成「前缀提交 + 尾巴」增量渲染**（[public/app.js:2638](/home/huxiaojie/Tools/cc-web-my/public/app.js:2638)、切点判断 [public/app.js:2601](/home/huxiaojie/Tools/cc-web-my/public/app.js:2601)）。原来每约 100ms 一次 `flushRender` 都把累积的整段 `pendingText` 重新交给 `marked.parse` 再 `innerHTML` 重建，代价随消息长度线性增长（实测 30k 字符一次 ≈30ms）。现在把气泡切成「已经写完的块（渲染一次就不再动）」和「还没写完的那一块（每帧只重渲这一小段）」：只在空行处切，且当下一行可能是续行（列表 / 引用 / 表格 / 缩进代码块）时不切，围栏内部与还没收到换行的末行也不切。每一帧的渲染代价因此与消息总长度无关；`finishGenerating` 仍走全量渲染，最终输出与以前逐字节一致。尾部用 `display: contents` 的包装承载（[public/style.css:1847](/home/huxiaojie/Tools/cc-web-my/public/style.css:1847) 的 `.msg-stream-part`），不进盒树，所以气泡内的块级盒子与整段全量渲染时完全一致。
2. **导航刻度只更新变化的那几条**（[public/app.js:4023](/home/huxiaojie/Tools/cc-web-my/public/app.js:4023)、[public/app.js:3996](/home/huxiaojie/Tools/cc-web-my/public/app.js:3996)）。`updateMsgNavActive` 记下当前高亮下标，只在换轮次时摘一个、挂一个；`layoutMsgNav` 写入前先比缓存，落位量化到 0.5px 后绝大多数刻度直接跳过写 `style`。长会话里这里有 170+ 条刻度，原来每次滚动都逐个 `classList.toggle` + 逐个写样式。
3. **拖动光标与文字选择改由整页遮罩承担**（[public/style.css:595](/home/huxiaojie/Tools/cc-web-my/public/style.css:595)、[public/app.js:4657](/home/huxiaojie/Tools/cc-web-my/public/app.js:4657)、[public/app.js:4739](/home/huxiaojie/Tools/cc-web-my/public/app.js:4739)）。这是用户实测「拖动还是不流畅」的真正原因：原来 `body.sidebar-resizing` 上写着 `cursor` 和 `user-select`，两者都是**继承属性**，给 `body` 加/摘这个类会让浏览器重算全文档 computed style——93k 节点的会话里按下要 763ms、松手要 588ms（`UpdateLayoutTree` 单次最大 656ms），也就是「抓起手柄卡一下、松手再卡一下」。改成拖动期间显示一个 `#drag-shield` 全屏遮罩（`cursor: col-resize; user-select: none`），只有一个元素要算；`body.sidebar-resizing` 保留为纯 JS 状态位（无 CSS 规则，加/摘免费）。
4. **每条消息加 `contain: layout`**（[public/style.css:1593](/home/huxiaojie/Tools/cc-web-my/public/style.css:1593)）。探针实测：在 3381 条消息 / 93k 节点的会话里，只往一个可见段落里追加几个字符，一帧就要 Layout 14ms + PrePaint 27ms（帧率被压到 41fps）；加上 layout containment 后 PrePaint 归零（2.5s 内 671ms → 48ms）、帧率回到 58~60fps。`.msg` 上本来就有 0.25s 的 `fadeIn` transform 动画，等于这段时间每条消息本来就会成为包含块，所以 containment 带来的包含块 / 层叠上下文变化没有引入新的视觉或定位差异。

### 验证

- `node --check public/app.js` 通过；`node scripts/regression.js` 12 项全过。
- jsdom 25 条、Playwright Chromium / Firefox 各 45 条全 PASS；拖动期间流式行为 4 条 PASS。
- **增量渲染等价性**：把 11 段 markdown（段落 / 列表 / 松散列表 / 围栏代码块 / 表格 / 引用 / 缩进代码块 / setext 标题 / 嵌套列表 / 2k 字长段落 / 围栏内含反引号）按 1~13 字符切片喂给「旧实现（HEAD 的 app.js，每帧全量重建）」与「新实现」，逐帧比对气泡 DOM 结构（忽略 `display: contents` 包装），**550/550 帧完全一致**，含每段收尾后 `done` → 新一轮不残留、`resume_generating` 整体改写正文两条路径。
- **增量确实在生效**：流式 860 字符 / 43 片的过程中，已提交块数随流式增长（5 → 12），尾巴始终只含当前未完成块（85 字符 → 最后 6 字符）。
- **`contain: layout` 的布局/视觉回归**：同一会话 3381 条消息，加上前后逐条比 `offsetTop / offsetHeight / offsetWidth`、气泡几何、导航刻度落位、`scrollHeight`（515125 不变）全部一致；8 个滚动位置 + 代码块 Preview 展开态的前后截图逐像素比对，差异均为 0（个别位置 4 像素、最大通道差 43，属抗锯齿噪声）。
- 性能（真实会话 3257 条消息 / `#messages` 93k 节点，agent 流式输出中，真 `marked` + `DOMPurify`）：

  | 场景 | v1.5.36（本笔之前） | 本笔 |
  |---|---|---|
  | 流式输出中不拖动，帧率 | 26.3 / 26.5 / 27.1 fps（帧间隔中位 26~32ms） | **50.7 / 49.6 / 50.5 fps（中位 16.7ms）** |
  | 同上，1.5s 内 50ms 以上长任务 | 630 / 647 / 586ms | 116 / 155 / 69ms |
  | 流式输出中拖动列宽，帧率 | 57.7 fps / 长任务 925ms（其中按下那一下 909ms） | **56.8 fps / 长任务 0 个（中位 16.7ms、p90 21.9ms）** |
  | 拖动窗口里 `UpdateLayoutTree` 单次最大 | 656ms | **9ms** |

- 仍未解决（另记账）：流式期间每帧仍有约 20~30ms 花在「内容变高 → 吸底滚动 → 视口新暴露区域绘制」这一套上，1.5s 内累计 300~500ms 长任务。要彻底吃掉得上消息列表虚拟滚动 / `content-visibility`（即之前讨论的 C 方案），本笔不动。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.48` 打到 `my.49`。

---

## 分叉 v1.5.36

### 修改

- **拖动列宽期间把流式渲染也推迟到松手：agent 正在跑的时候拖动不再被输出打断。**起因是 v1.5.35 之后用户在那条 3252 条消息的真实会话里实测，agent 运行中拖动仍然不流畅。把真会话（`sessions/32865b58-…`，3257 条消息 / `#messages` 内 66468 个节点）喂进浏览器复测后发现：**拖动本身已经是免费的**（拖动期间聊天区尺寸变化 0 次、0 次强制布局），剩下的是流式输出自己——每约 100ms 一次 `flushRender` 要把累积的整段文本重新解析、重建气泡 DOM 再重排一次，实测单次约 60ms。agent 在跑的时候这条链本来就让页面只有 ~30fps，叠在拖动上就是「每 100ms 卡一下」。

  1. **拖动期间不排新的流式渲染**（[public/app.js:2560](/home/huxiaojie/Tools/cc-web-my/public/app.js:2560)）：`scheduleRender()` 在 `body.sidebar-resizing` 期间只累积 `pendingText` 并置 `renderPendingResize`，复用 `renderPendingHidden`（后台标签页）那条同款思路。
  2. **在途的那次定时器也一起推迟**（[public/app.js:4641](/home/huxiaojie/Tools/cc-web-my/public/app.js:4641)）：守卫只管新调度进来的 delta，`pointerdown` 时可能已经有一个 100ms 定时器在队列里，不拦住它会照常在拖动中触发一次全量重排。
  3. **松手时补渲染一次**（[public/app.js:4622](/home/huxiaojie/Tools/cc-web-my/public/app.js:4622)）：和滚动条 / 吸底一样，先摘掉 `sidebar-resizing` 再补，补完文本与一直不动的会话完全一致。

### 验证

- `node --check public/app.js` 通过；`node scripts/regression.js` 12 项全过（这台机器负载高时这套 WS 时序用例偶发超时，同一份代码连跑通过，已确认与本次改动无关）。
- jsdom 25 条、Playwright Chromium / Firefox 各 45 条旧断言全 PASS，未回归。
- 新增真实浏览器断言 4 条（`stream-drag-check`）：拖动前流式已渲染；拖动期间确实处于拖动态；**拖动期间流式气泡没被重渲染**（内容停在拖动前那一段）；松手后把拖动期间攒下的文本补渲染出来。
- 性能（真实会话 3252 条消息 / 66468 节点，agent 流式输出中，同 1.5s 合成拖动）：

  | 指标 | v1.5.35 | 本笔 |
  |---|---|---|
  | 拖动期间帧率 | 38~50 fps（夹杂 50~60ms 的流式长任务） | **52~54 fps，帧间隔中位 16.7ms、p90 16.9~19ms** |
  | 拖动期间 50ms 以上的长任务 | 2~6 个（每个 50~60ms，来自流式渲染） | 0 个 |

- 仍未解决（与本笔无关、另记账）：**agent 运行中、不拖动时页面本身只有约 30fps**。同一份 trace 归因显示这段时间主要花在 `updateMsgNavActive`（每轮 flush 把 172 个导航刻度逐个 `classList.toggle`，2.5s 窗口内 JS 自耗时 97~122ms）以及随之而来的 PrePaint（2.5s 内 630ms）/Layout（253ms），是「每 100ms 一次的流式重排」这套机制本身的成本，要单独优化。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.47` 打到 `my.48`。

---

## 分叉 v1.5.35

### 修改

- **拖动列宽期间让聊天区「不参与重排」：几千条消息的会话里拖动提速到满帧。**v1.5.34 之后剩下的卡顿只剩一项——聊天列宽度一变，整条消息列表的文字都要重新换行，这一项跟我们的 JS 无关，测出来是「什么都不做、只强制一次布局」就要 72ms（3260 条消息 / 39120 节点）。既然躲不掉，就让它整段拖动里只发生一次：

  1. **拖动期间侧栏临时摘出文档流，槽位改用 `.app` 的 `padding-left` 钉在拖动前的列宽上**（[public/style.css:979](/home/huxiaojie/Tools/cc-web-my/public/style.css:979) 的 `.app.sidebar-dragging .sidebar`，配合 [public/app.js:4630](/home/huxiaojie/Tools/cc-web-my/public/app.js:4630) 在 pointerdown 写 padding、[public/app.js:4609](/home/huxiaojie/Tools/cc-web-my/public/app.js:4609) 在松手时摘掉）。侧栏照样跟手改宽度，但只重排它自己那十几个会话条目；聊天区宽度全程不变，于是那 72ms 一次都不付。松手时侧栏回到文档流、聊天区按最终宽度重排这一次。
  2. **收起/展开动画期间不响应拖动**（[public/app.js:4623](/home/huxiaojie/Tools/cc-web-my/public/app.js:4623)）：那 300ms 里侧栏已经在 absolute + 过渡中，插进来会把两套状态叠在一起，这一次直接不理会。

### 取舍

- 拖动中侧栏会浮在聊天内容上：往宽拖时盖住左边一部分文字，往窄拖时露出一条聊天背景的空隙，松手后文字按新宽度归位。换来的是拖动全程满帧，以及松手时仅一帧的重排。
- 拖动前就在收起态、以及窗口窄于 769px 时手柄本来就不响应，行为不变。

### 验证

- `node --check public/app.js` 通过。
- jsdom 25 条断言全 PASS，含新增四条：拖动期间 `.app` 挂 `sidebar-dragging` 且 `padding-left` 钉在拖前列宽；松手后两者一并摘掉；动画期间 pointerdown 不进入拖动态；动画结束后恢复可拖动。
- Playwright 真实浏览器 45 条断言全 PASS，Chromium 与 Firefox（无头）各跑一遍。新增五条：拖动中侧栏 `position:absolute`（跟手不带过渡）；拖动中 `.app` 挂 `sidebar-dragging` 且 `padding-left:280px`；**拖动中列宽已跟到 400 而聊天区仍是拖动前的 1000**（这是本方案的核心保证）；松手后侧栏回到 `relative`、两类状态清干净；展开动画进行中 pointerdown 不进入拖动态、动画结束后无残留状态。
- 性能（同一台机器、3000 条消息 / 39120 节点的合成会话、同 1.5s 合成拖动）：

  | 指标 | v1.5.34 | 本笔 |
  |---|---|---|
  | 拖动帧率（Chromium 无头） | 3.5 fps（帧间隔中位 299ms） | **60.4 fps（中位 16.6ms、p90 16.9ms）** |
  | 拖动帧率（Firefox 无头） | 23.1 fps（中位 27ms、p90 78ms） | **60.8 fps（中位 17ms）** |
  | 拖动期间聊天区尺寸变化次数（ResizeObserver 计数） | 每帧一次 | **0 次** |
  | 松手那一帧（真正重排聊天区） | —— | 33.8ms（Chromium）/ 21ms（Firefox） |

- 未实测：真实 Chrome / Edge / Safari 上的绝对数字与视觉细节（本机只有无头浏览器）；改后的每帧成本已经与消息数量脱钩，剩下的绝对开销来自侧栏自己那十几个条目。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.46` 打到 `my.47`。

---

## 分叉 v1.5.34

### 修改

- **拖会话列不再每帧重算整棵文档的样式，拖动期间滚动条与吸底也延后到松手。**起因是长会话里拖列宽明显卡：一轮 agent 正在跑、去拖右边缘，窗口跟不上手，输出也随之顿。实测（同机无头 Firefox，3000 条消息 / `#messages` 内 36000 个节点）每次改宽要 320ms，帧率 6fps；把开销拆开是**全文档样式重算 230~254ms + 消息列表重排 55~58ms**——前者几乎全是「`--sidebar-width` 写在 `:root` 上，浏览器只能把整棵文档的 computed style 全部失效重算」，后者是改宽本身躲不掉的文字重排。空会话同口径只要 1~2ms，所以卡顿和会话长度强相关。

  1. **宽度变量从 `:root` 收窄到 `.sidebar`**（[public/app.js:4569](/home/huxiaojie/Tools/cc-web-my/public/app.js:4569)）：同一份 DOM 下「写变量 + 强制布局」从 320ms 降到 60ms（对照：`.sidebar` 范围下 57~60ms，其中 55~58ms 是无改动也要付的布局）。连带一处必须处理：`.app.sidebar-animating:not(.sidebar-collapsed) { padding-left: var(--sidebar-width) }` 是给收起/展开动画撑槽位用的，而 `.app` 现在读不到写在 `.sidebar` 上的变量，于是 [`setSidebarCollapsed()`](/home/huxiaojie/Tools/cc-web-my/public/app.js:4526) 在**展开**方向把同一个像素值落到 `.app` 的 `padding-left` 上（收尾清掉）；收起方向、以及从没拖动过（没有内联变量）的情况一律不写，沿用 CSS 默认值，行为与改前一致。

  2. **拖动侧收口**：pointermove 用 rAF 合并，一帧最多改一次宽度、松手时结算压在帧里的最后一条（[public/app.js:4587](/home/huxiaojie/Tools/cc-web-my/public/app.js:4587)）；`updateScrollbar()`（[public/app.js:3828](/home/huxiaojie/Tools/cc-web-my/public/app.js:3828)）与 `scrollToBottom()`（[public/app.js:3774](/home/huxiaojie/Tools/cc-web-my/public/app.js:3774)）在 `body.sidebar-resizing` 期间直接返回——它们每帧都会读 `scrollHeight`、还会让导航条按 1500 个提问刻度整体重排，和改宽叠在一起等于双份重排；松手时 `onResizeEnd` 补一次，`force` 的那些调用（切会话 / 加载完历史）不受影响。

  3. **拖动中途窗口失焦兜底**：alt-tab、弹窗抢焦点这类情况下收不到 `pointerup`，于是给 `blur` 也挂上 `onResizeEnd`（[public/app.js:4630](/home/huxiaojie/Tools/cc-web-my/public/app.js:4630)），照样结算最后一条 move 并收尾；否则 `sidebar-resizing` 会一直挂在 `body` 上，把滚动条同步和吸底一起关掉。

### 验证

- `node --check public/app.js` 通过。
- jsdom（真实 `index.html` + `app.js`，只换 WebSocket / CDN 桩）21 条断言全 PASS，含新增的三条：同帧内两条 pointermove 都还没落样式、下一帧才按最后一条落；松手时把未执行的那帧结算掉；拖动期间 `:root` 上的内联变量始终为空。
- Playwright + 本机 firefox（无头）39 条断言全 PASS，含新增的动画槽位四条（没拖动过时收起/展开动画都不写内联 padding、来回后列宽回到 280；拖动到 900 后展开动画确实按 `900px` 撑槽位、收尾清干净）与失焦收尾三条（失焦前确实在拖动态、失焦后拖动态收干净、失焦收尾时结算最后一条 move 并落库）。
- 性能前后对比（同一台机器、同一个 3000 条消息的合成会话、同 1.5s 合成拖动）：

  | 指标 | 改前 | 改后 |
  |---|---|---|
  | 单次改宽（写变量 + 样式 + 布局） | 320ms | 60ms |
  | 真实拖动帧率 | 6.0 fps（帧间隔中位 350ms） | 22.6 fps（中位 27ms） |
  | 流式输出中拖动 | 约 3 fps（329ms/次改宽） | 14~19 fps |
  | 拖动期间滚动条 thumb 样式写入 | —— | 0 次，松手后补齐（与按新几何算出的期望值一致） |
  | 拖动期间流式正文 | —— | 仍在增长（4000+ 字符），没被饿死 |

- 未实测：真实 Chrome / Edge / Safari 上的绝对数字（本机只有旧版 firefox 可用，Chrome 的样式与布局都快得多，方向性结论不变）；改后剩下的每帧 ~30ms 就是消息列表自己的文字重排，要从根上解决仍得做消息虚拟化（[上游问题，本笔未动]）。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.45` 打到 `my.46`。

---

## 分叉 v1.5.33

### 新增

- **会话列右边缘可拖动调宽。**`#sidebar` 末尾加了一个 6px 宽的手柄（`#sidebar-resizer`，[public/index.html:56](/home/huxiaojie/Tools/cc-web-my/public/index.html:56)），按住左右拖动即改会话列宽度。宽度只写 `:root` 的 `--sidebar-width`（[public/app.js:4552](/home/huxiaojie/Tools/cc-web-my/public/app.js:4552)）：列宽本身、桌面端收起动画期间撑位置的 `padding-left` 全都读这一个变量（[public/style.css:559](/home/huxiaojie/Tools/cc-web-my/public/style.css:559)、[public/style.css:969](/home/huxiaojie/Tools/cc-web-my/public/style.css:969)），所以没引入新的布局状态，也没动 `setSidebarCollapsed()` 那套收放逻辑。松手宽度落进 localStorage（`cc-web-sidebar-width`），刷新后恢复；范围 200~560px，窗口窄时上限再跟着收，保证聊天区至少 360px。手柄平时透明，悬停/拖动时亮一条 `--accent-light`，拖动期间整页切 `col-resize` 光标并关掉文字选择（`body.sidebar-resizing`，[public/style.css:592](/home/huxiaojie/Tools/cc-web-my/public/style.css:592)）。收起态（`.app.sidebar-collapsed`）与移动端抽屉（`max-width: 768px`）都把手柄隐藏，并给移动端侧栏补了 `max-width: 86vw`，免得桌面端拖出来的大宽度带到手机上撑破视口。

  事件用 pointer 系列挂在 `window` 上（[public/app.js:4583](/home/huxiaojie/Tools/cc-web-my/public/app.js:4583)），拖出列外、拖出窗口也跟得住；`.sidebar` 只多了一行 `position: relative` 给手柄定位，其余原有规则一字未改。

  移动端那条宽度上限必须带 `min-width: 0`（[public/style.css:597](/home/huxiaojie/Tools/cc-web-my/public/style.css:597)）：基础规则里的 `.sidebar { min-width: var(--sidebar-width) }` 优先级高于 `max-width`，只写 `max-width: 86vw` 实测无效——420px 视口下抽屉仍是 560px 宽，撑出屏幕。

  上限最后定在 900px（`SIDEBAR_WIDTH_MAX`，[public/app.js:4542](/home/huxiaojie/Tools/cc-web-my/public/app.js:4542)）：初版按 560px 出，试过之后嫌太窄，改成 900px；窗口不够宽时仍按「聊天区至少 360px」再往下收，所以 1280px 视口实际能拉到 900px（聊天区剩 380px），1024px 视口拉到 664px。

### 验证

- `node --check public/app.js` 通过。
- jsdom 加载**未改动的公共脚本入口** `public/index.html` + `public/app.js`（只把 `WebSocket` / `ResizeObserver` / `marked` / `DOMPurify` / `hljs` 换桩，`getBoundingClientRect` 按当前 `--sidebar-width` 伪造出真实列宽），手动发 pointer 事件跑分支（脚本 `~/work_dir/tmp/20261014-sidebar-resize/resize-check.js`，不在仓库内），19 条断言全 PASS：

  | 分支 | 结果 |
  |---|---|
  | 无存档启动 | 不写 `--sidebar-width`，localStorage 保持空（主题默认 280px 原样） |
  | 右拖 100px | `--sidebar-width: 380px`，落库 `380` |
  | 松手后再 `pointermove` | 宽度不再变，`dragging` / `body.sidebar-resizing` 都已摘掉 |
  | 狂拖到最右 / 最左 | 夹到窗口允许的上限（1024px 视口 = 664px）/ 200px，落库为夹住后的值 |
  | 收起态按下手柄 | 不进入拖动态，宽度不变 |
  | 鼠标右键按下手柄 | 不进入拖动态；左键正常 |
  | 存档 420 启动 | 恢复 `--sidebar-width: 420px`，且不重写 localStorage |
  | 存档 900 启动 | 启动即按窗口上限夹到 664px（1024px 视口） |

- **真实浏览器里用鼠标真拖了一遍**（Playwright 1.36 + 本机缓存里的 firefox-1419，无头）：静态起 `public/`、只把 CDN 的三个库换成桩，1280×800 视口下 26 条断言全 PASS（脚本 `~/work_dir/tmp/20261014-sidebar-resize/browser-check.js`，不在仓库内），补上了 jsdom 测不到的部分：

  | 观测 | 结果 |
  |---|---|
  | 手柄几何 | 宽 6px，右缘落在列右边框内侧 1px（`right: 0` 相对 padding box，不是 border box） |
  | 悬停 | 计算样式底色从 `rgba(0, 0, 0, 0)` 变成 `--accent-light`；光标 `col-resize` |
  | 真拖 120px | 列宽 280 → 400、聊天区 1000 → 880；拖动中 `body` 光标 `col-resize`、手柄带 `dragging` |
  | 松手 | `dragging` / `body.sidebar-resizing` / 光标全部复位（`auto`） |
  | 越界真拖 | 夹到 200 / 900 并落库（1280px 视口能到满上限 900） |
  | 刷新 | 恢复 900px |
  | 点「«」收起 | 列宽 0、手柄 `display: none`、在列缘拖动不改宽度；点 ☰ 展开回到 900 |
  | 视口缩到 420px | 手柄隐藏，抽屉宽度 ≤ 86vw（就是上面那条 `min-width: 0` 的来源） |

  另截了两张边界特写（`~/work_dir/tmp/20261014-sidebar-resize/edge-hover.png`、`edge-dragging.png`），确认悬停/拖动时列右缘确实亮起一条浅色竖线。

- 未实测：其他主题下的观感（`--accent-light` 两套主题各有取值，未逐套截图）；触屏设备上的拖拽（手柄在移动端隐藏，桌面宽度下的粗指针设备未经真机验证）。
- 纯前端改动，**不需要重启 cc-web 服务进程**；`public/index.html` 的两个 `?v=` 由 `my.43` 打到 `my.45`（先 `my.44`，改上限后为了让已经刷过旧页面的浏览器重新取 `app.js` 再打一档）。

---

## 分叉 v1.5.32

### 修复

- **Codex 会话里本轮的工具卡片不再停在 `Running` 等到刷新才变 `Done`。**现象：一轮 agent 回复已经结束，但卡片（最常见的是本轮第一张 reasoning 卡片）仍显示灰点闪烁的 `Running`，刷新页面后全部变成 `Done`。根因在前端用 DOM id 当卡片身份：每张卡片都带 `id="tool-<toolUseId>"`（[public/app.js:3563](/home/huxiaojie/Tools/cc-web-my/public/app.js:3559)），`tool_end` 更新时走 `document.getElementById('tool-' + toolUseId)`，而该方法按规范只返回**文档序第一张**同名卡片。Claude 的 tool id 是 `toolu_*` UUID，跨轮唯一，所以一直没暴露；Codex 的 item id 每轮进程从 `item_0` 重新计数（本机 20 个 Codex 会话实测，几乎每轮首条都是 `item_0`），于是本轮卡片与页面上早先轮次的卡片重名，`tool_end` 更新到了旧卡片，**本轮那张永远是 `Running`**。刷新之所以「治好」它，是因为历史重建走 `buildMsgElement()`，第三个参数把 `done` 写死成 `true`（[public/app.js:3008](/home/huxiaojie/Tools/cc-web-my/public/app.js:3008)），与内存里的真实状态无关。

  修法是给卡片记一份本轮的直接引用，两处、共 4 行：`appendToolCall` 建完元素后在 `activeToolCalls` 的条目上记一份（[public/app.js:3603](/home/huxiaojie/Tools/cc-web-my/public/app.js:3603)），`updateToolCall` 优先用它、`getElementById` 降级为兜底（[public/app.js:3642](/home/huxiaojie/Tools/cc-web-my/public/app.js:3642)）。没有改卡片 id、没有动折叠策略与收尾逻辑；引用挂在现有 `activeToolCalls` 条目上，随 `startGenerating` / `finishGenerating` 既有的 `activeToolCalls.clear()` 一起清，不新增需要维护的生命周期。`goal_feedback` 封口气泡（只摘 `streaming-msg`、不清 `activeToolCalls`）之后到达的 `tool_end` 也因此仍能落到正确卡片上——这条路径以前会走 DOM 兜底、有可能误命中旧卡片。

  遗留（本笔未改）：超出 `MAX_TOOL_CALLS = 200` 之后，`ensureCodexToolCall` 仍会对存不下的 item 照发 `tool_start`（[lib/agent-runtime.js:361](/home/huxiaojie/Tools/cc-web-my/lib/agent-runtime.js:361)），于是 `item.started` + `item.completed` 会给同一个 id 发两次 `tool_start`，多出来的那张卡片没有任何 `tool_end` 认领，仍会停在 `Running`（合成 205 条 reasoning + 1 条命令实测：`tool_start 207 / tool_end 206`）。要修得动服务端，留待后续。

### 验证

- `node --check public/app.js` 通过。
- 用 jsdom（真实 DOM 语义）加载**未做改动的公共脚本入口** `public/index.html` + `public/app.js`，只把 `WebSocket` / `ResizeObserver` / `marked` / `DOMPurify` / `hljs` 换成桩，按 Codex 的真实事件序列灌入两轮（每轮 `tool_start` → `tool_end`，两轮 id 都为 `item_0` / `item_2`），比较卡片状态（脚本 `/tmp/ccweb-dom/drive.js`，不在仓库内）：

  | 观测 | 改之前 | 改之后 |
  |---|---|---|
  | 第 1 轮两张卡片 | `Done` / `Exit 0` | `Done` / `Exit 0`（未破坏） |
  | 第 2 轮 reasoning 卡片 | `Running`（错） | `Done` |
  | 第 2 轮命令卡片 | `Running`（错） | `Exit 0` |

  同一序列的「先加载带历史的会话、再发一条消息」版本（`/tmp/ccweb-dom/drive-history.js`）结果一致：改之前本轮两张卡片都停在 `Running`，改之后都正确收尾。jsdom 的 `getElementById` 行为已单独核对为「返回文档序第一张」，与浏览器一致。

- 边界（`/tmp/ccweb-dom/edge.js`）：没有本轮 `tool_start` 的孤儿 `tool_end`（走 DOM 兜底，不抛错、不误改状态）通过；`tool_start` → `goal_feedback` 封口 → `tool_end` 的状态为 `Exit 0`（落在正确卡片）通过；`resume_generating` 重放两张卡片后补 `tool_end`，结果为 `Done` / `Exit 0` 且未影响更早的卡片，通过。

- 未实测：真实浏览器内的观感（本机无浏览器；动的是纯 DOM 查找路径，jsdom 已覆盖）。
- **纯前端改动，不需要重启 cc-web 服务进程**；`public/app.js` 变了，`public/index.html` 的两个 `?v=` 已一起从 `my.42` 打到 `my.43`。

---


## 分叉 v1.5.31

### 修改

- **普通命中再加强一档：底色 `#ffe066` → `#ffd83d`，并加一条内嵌 1px 描边。**v1.5.30 那版把普通命中调实过一次，但在长会话里仍然偏淡：命中落在 `#fff9f2` 的助手气泡上，黄底和暖白背景的明度差不够，「一眼扫出命中的位置」还是吃力。这一版换成更饱和的高亮黄，再加 `box-shadow: inset 0 0 0 1px rgba(160, 104, 0, 0.45)`（[public/style.css:27](/home/huxiaojie/Tools/cc-web-my/public/style.css:27)、[public/style.css:1481](/home/huxiaojie/Tools/cc-web-my/public/style.css:1481)）。描边用 `inset` 而不是外描边，是因为命中密排时外描边会互相叠、糊成一片；下划线方案（`text-decoration-thickness: 2px`）在密集正文里也偏弱，都试过截图对比后弃用。当前命中保持 v1.5.30 的样子不变（2px 深棕描边 + 5px 光晕 + `search-hit-pop`），因为实测它对性能没有可测影响（见下）。

- **会话内搜索的输入框加 120ms 防抖，跳转前先把待执行的那次搜索结算掉。**起因是实测发现「命中多时搜索卡」的根因不在渲染而在搜索本身：一圈搜索（清高亮 + 重扫 + 重建 `<mark>` + 首次强制布局）在顶到 `SEARCH_HIT_CAP = 2000` 命中时要 61~67ms，其中样式重算 + 布局占 42~50ms —— 平均每个 `<mark>` 三四十微秒，成本几乎全在新建元素引发的样式/布局，跟底色、描边无关（同样一份 DOM 搜一个不命中的词只要 1~3ms）。而 `searchInput` 的 `input` 处理器原来是无防抖的 `runSearch(searchInput.value)`（[public/app.js:3294](/home/huxiaojie/Tools/cc-web-my/public/app.js:3294) 一带），逐键跑整圈：模拟逐字符输入 `android` 累计 508ms（每键约 72ms，等于每敲一下卡四五帧）。

  改法：`input` 改成 120ms 防抖（新增 `SEARCH_INPUT_DEBOUNCE`，与 `SEARCH_HIT_CAP` 同处声明），命中列表只在停手后重建一次；防抖期间按回车 / Shift+回车 / 上下方向键 / 「‹」「›」按钮时，先用新增的 `flushSearchInput()` 把待执行的那次立刻跑掉再跳转，否则会拿着上一个词的命中列表跳（这与改之前的行为一致：改之前 input 事件已经先跑过一遍搜索了）。`closeMsgSearch()` 里在原有 `clearTimeout(searchRescanTimer)` 旁边补了一行 `clearTimeout(searchInputTimer)`，避免「输入后马上 Esc 关掉搜索、120ms 后又补一刀高亮」。

### 验证

- `node --check public/app.js` 通过。
- 防抖时序：把 `public/app.js` 里真实的 `let searchInputTimer` / `const SEARCH_INPUT_DEBOUNCE` / `closeMsgSearch()` / `if (searchBar && searchInput) {…}` 用花括号切出来，套桩 DOM（记录 `runSearch` / `stepSearchHit` 调用序列）跑 6 个分支，全部 PASS（脚本 `/tmp/search-hit-check/debounce-check.js`，不在仓库内）：

  | 分支 | 结果 |
  |---|---|
  | 连敲三下（`a`→`an`→`and`） | 防抖期内 0 次搜索，停手后 1 次，用的是 `and` |
  | 输入后立刻回车 | 调用序为 `runSearch('android')` → `stepSearchHit(1)`（先搜后跳） |
  | 输入后立刻 Shift+回车 | `runSearch('android')` → `stepSearchHit(-1)` |
  | 停手后（无待执行搜索）回车 | `runSearch` 仍是 1 次，不重复扫描 |
  | 输入后立刻 Esc | `runSearch` 0 次、`closeMsgSearch` 已跑、搜索条已隐藏 |
  | 输入后立刻点「›」 | 先搜后跳，方向为 +1 |

- 性能 A/B（playwright-core 1.36 + 缓存里的 firefox-1419 headless，本地静态页引真实 `public/style.css`，复刻 `app.js` 的同一套搜索算法，300 条消息 / 2000 命中，两组交替跑三轮取中位；脚本 `/tmp/search-hit-check/perf.js`、`perf-normal.js`，不在仓库内）：

  | 观测 | 结果 |
  |---|---|
  | 一圈搜索（2000 命中） | 61~68ms（clear 12 + 包 mark 8~11 + 布局 42~50）|
  | 同样 DOM 搜不命中的词 | 1~3ms |
  | 逐字符输入 `android`（7 次 input） | 改前 508ms → 防抖后一次约 65ms |
  | 普通命中加描边前 / 后 | 一圈 68.0ms / 66.0ms（布局同为 45ms），全页截图代理 122ms / 113ms → 无回归 |
  | 当前命中的 3 种样式（描边+光晕+动画 / 只有描边 / 只有底色）帧间隔 | 16.64 / 16.66 / 16.66ms，900 命中 DOM 下无差异 |

- 真浏览器 computed style（三套主题）：普通命中 `rgb(255, 216, 61)` + `rgba(160, 104, 0, 0.45) 0 0 0 1px inset`；当前命中仍是 `rgb(255, 159, 26)` + 2px 深棕描边 + 光晕 + `search-hit-pop`，截图确认助手气泡 / 用户气泡 / 行内代码 / 深色代码块四种落点都清楚，`pageerror` 全程为空。
- 未实测：真实 cc-web 页面里连续打字的实际手感（本机起服务要密码，只做了静态渲染与桩 DOM 时序）；防抖 120ms 意味着高亮比按键晚约 0.12s 出现，若嫌迟钝可调小 `SEARCH_INPUT_DEBOUNCE`。
- 纯前端改动（`public/style.css` 改 1 个色值 + 1 条 `box-shadow`，`public/app.js` 新增 2 个声明 + 1 个 `flushSearchInput` + 3 处 `flushSearchInput()` 调用，`public/index.html` 的 `?v=` 由 `1.5.1-my.41` 打到 `1.5.1-my.42`），**不需要重启服务进程**，刷新页面即可生效。

---


## 分叉 v1.5.30

### 修改

- **会话内搜索的高亮重新调色：普通命中换成更实的黄，当前命中换成橙底 + 深色描边 + 一圈光晕，并在跳到新命中的瞬间让光晕闪一下。**原来的三个色值是 `#ffe9a8` / `#ffb454`，两个都是浅黄系，当前项只比普通项深一点点、外圈只有 1px，扫一眼容易看不出「现在停在哪一条」；命中本身落在 `#fff9f2` / `#d8e6f4` 这类浅底色上也不够跳。

  改动全在 [public/style.css](/home/huxiaojie/Tools/cc-web-my/public/style.css:27) 的三个色值加一条新变量 `--search-hit-current-glow`（`#ffe066` / `#ff9f1a` / `#8f4300` / `rgba(255, 159, 26, 0.35)`），以及 [public/style.css:1487](/home/huxiaojie/Tools/cc-web-my/public/style.css:1487) 的 `mark.search-hit.current`：描边从 1px 加到 2px、外面再套一圈 5px 光晕，圆角 2px → 3px，文字取 `--text-primary`（深色代码块里底是橙的，继承浅色代码文字会读不清），并挂一个 0.5s 的 `search-hit-pop` 动画把外圈从 12px 收到 5px。动画只动外圈，底色从第一帧起就是最终色，所以就算动画没重放（同一个 `<mark>` 连着被 `focusSearchHit` 重设 `.current` 时不会重放），当前项也一直是橙底描边的样子。三个主题（默认 / coolvibe / editorial）都只有 `:root` 定义这套变量，没有各自的覆盖，所以一次改动三套主题同时生效。

  JS 一行没动：`.current` 仍然是 `focusSearchHit()` 那一套 `classList` 增删（[public/app.js:3215](/home/huxiaojie/Tools/cc-web-my/public/app.js:3215)），跳到下一个命中时目标 `<mark>` 是新拿到 `.current` 的元素，动画自然会重放一次。

### 验证

- `node --check public/app.js` 通过（本笔未改 JS，仅作没被连带破坏的确认）。
- 真浏览器渲染（playwright-core 1.36 + 缓存里的 firefox-1419，headless，本地静态页直接引 `public/style.css`，喂同一套 `<mark class="search-hit">` / `.current` 结构；脚本与截图在 `/tmp/search-hit-check/`，不在仓库内）：

  | 观测 | 结果 |
  |---|---|
  | 三套主题的普通命中 computed 背景 | `rgb(255, 224, 102)` |
  | 三套主题的当前命中 computed 背景 | `rgb(255, 159, 26)`，`border-radius` 3px |
  | 当前命中 computed `box-shadow` | `rgb(143, 67, 0) 0 0 0 2px` + `rgba(255, 159, 26, 0.35) 0 0 0 5px`（动画播放中能观察到 6.4~7.8px 的中间态，说明关键帧生效） |
  | 当前命中 computed `animation-name` | `search-hit-pop` |
  | 三套主题 @ 助手气泡 / 用户气泡 / 行内代码 / 深色代码块 | 截图确认：普通命中是实黄色块，当前命中是橙块 + 深棕描边 + 光晕；深色代码块里当前命中文字为深色，读得清 |
  | `pageerror` | 全程为空 |

- 未实测：真实 cc-web 页面里按 Enter / Shift+Enter 连续跳转时的观感（本机起服务要密码，只做了静态渲染）；光晕是 `box-shadow`，在横向溢出的宽表格 / 长代码行里贴近容器边缘时可能被裁掉一小截（`mark` 自身不裁剪，容器 `overflow` 才会）。
- 纯前端改动（`public/style.css` 改 3 个色值 + 新增 1 个变量，`mark.search-hit.current` 一条规则再新增一个 `@keyframes`；`public/index.html` 的 `?v=` 由 `1.5.1-my.40` 打到 `1.5.1-my.41`），**不需要重启服务进程**，刷新页面即可生效。

---


## 分叉 v1.5.29

### 新功能（服务端）

- **给 CLI 子进程加一个 `CC_WEB_SESSION=1` 标记，好让 hooks 能判断「这一轮是 cc-web 拉起来的」。**起因是上一笔（v1.5.28）的状态条只能**事后**提示，管不了「模型自己以为完成通知会来」这件事；而模型在本环境里**无法自行分辨**自己在 cc-web 还是在终端 —— `-p` 模式和交互模式拿到的 Bash 工具说明是同一份，里面写着 `run_in_background` 的 `it keeps running across turns and re-invokes you when it exits`，与实际行为相反（回合进程一退，后台命令就被 kill，任务输出文件里只剩 `[killed]`，见 v1.5.28 的实测）。所以「按环境收紧规则」这件事必须由运行时告诉模型和 hook，不能留给模型判断。

  落地方式是给两处 spawn spec 加一行：`buildClaudeSpawnSpec`（[lib/agent-runtime.js:119](/home/huxiaojie/Tools/cc-web-my/lib/agent-runtime.js:119)）与 `buildCodexSpawnSpec`（[lib/agent-runtime.js:252](/home/huxiaojie/Tools/cc-web-my/lib/agent-runtime.js:252)）在组装子进程 env 时置 `env.CC_WEB_SESSION = '1'`，并各自留了注释说明为什么只在 cc-web 置位。终端里的交互会话不带这个标记，所以配套 hook（拒绝 `run_in_background`、注入环境说明）对非 cc-web 场景零影响 —— 这正是加标记而不是无条件收紧的原因：终端下后台任务真的能跨回合存活、完成通知也真的会把人叫醒。

  为什么环境说明不走 `--append-system-prompt`：这个 CLI 的 `--system-prompt-snapshot` 默认 `on`，会把系统提示在会话的**第一次请求**时记录并在后续请求 / `--resume` 中逐字复用（`claude --help` 原文：`every later request and resume sends the record as-is, even when a later launch passes different text, until the conversation is compacted`）。那会带来两个问题：已经存在的会话（含事故会话）resume 时拿不到追加文本，除非压缩重来；反过来，在 cc-web 里新建、之后在终端 resume 的会话会一直带着「你在 cc-web 下」这句，污染终端会话。SessionStart hook 是每次进程启动时注入，两个问题都不存在，所以这一笔只留环境标记，说明文本交给配套 hook。

### 验证

- `node --check lib/agent-runtime.js` 通过。
- 不依赖模型的确定性验证：用桩依赖调 `createAgentRuntime(...)`，再调两个 build\*SpawnSpec 打印参数与环境（脚本 `~/work_dir/tmp/20261013-bgcheck/verify_spawn.js`，不在仓库内）：

  | 观测 | 结果 |
  |---|---|
  | claude 侧 env | `CC_WEB_SESSION = "1"` |
  | `CC_WEB_PASSWORD` / `CLAUDECODE` | 仍被剔除，未被本次改动破坏 |
  | 其他环境变量（`FOO`） | 照旧透传 |
  | codex 侧 env | `CC_WEB_SESSION = "1"` |
  | claude 参数行 | `-p --output-format stream-json --verbose --dangerously-skip-permissions --resume abc-123`（本次未新增参数） |

- 未实测：模型侧对「自己在 cc-web 下」的感知依赖配套 hook（本笔不含 hook）；且验证时本机模型网关整体不可用（`403 Insufficient account balance` / 多条通道超时），跑不了真实一轮。
- **本笔动了 `lib/agent-runtime.js`，需要重启 cc-web 服务进程才生效**；前端一行没动，不需要 bump `?v=`。

---


## 分叉 v1.5.28

### 新功能

- **一轮跑完时，只要这一轮启动过后台任务，就在该轮气泡末尾补一条状态条和一个「唤醒」按钮。**起因是一次真实的事故：会话里把板端编译丢进后台（工具入参 `run_in_background: true`），然后以「现在编译进行中（-j8），完成后我验证产物、替换 /opt/lib 并通知你」收尾；编译 2 秒后就跑完了，但之后十分钟页面毫无动静，提交按钮一直可用，只能由用户自己再追问一句才继续。

  根因不在渲染，而在架构。cc-web 是「一条用户消息 = 一个一次性 `claude -p` 进程」（[lib/agent-runtime.js](/home/huxiaojie/Tools/cc-web-my/lib/agent-runtime.js:86) 组装 `-p`，[server.js](/home/huxiaojie/Tools/cc-web-my/server.js:4583) 把这一轮的输入写进 stdin 后立刻 `end()`），回合收尾进程就退出 —— 后台任务比回合活得久时，它的完成通知**没有活着的收件人**。CLI 侧本身还有一层投递窗口：同一份会话记录里 `dequeue`（真正送达）与 `remove`（丢弃）是两种动作，那个会话 14 条后台完成通知里 10 条走的是 `remove`。两层叠加，「跑完自动叫醒我」这条路径在本架构下不可靠，而 cc-web 之前对此**完全不可见**（`<task-notification>` 还会被导入历史过滤掉，见 [server.js](/home/huxiaojie/Tools/cc-web-my/server.js:4850)）——用户只能感到「模型突然不说话了」。

  界面能做的只有别让人干等：把这一轮的收尾如实标出来，并给一个一键补发的入口。状态条文案 `本轮已结束。后台任务 bg123 跑完后不会自动继续`，按钮「唤醒」替用户发一条 `后台任务跑完了吗？继续`。

  实现（纯前端，未改 `server.js`）：新增 `isBackgroundToolInput()` / `extractBackgroundTaskId()` / `rememberBackgroundTask()` / `attachBackgroundTaskId()` / `collectBackgroundTasks()` / `buildBackgroundNoteElement()` / `appendBackgroundNote()` 与常量 `BACKGROUND_WAKE_TEXT`（[public/app.js](/home/huxiaojie/Tools/cc-web-my/public/app.js:2670) 起）。判据是工具入参里的 `run_in_background: true`（对象形态；被服务端 `truncateObj` 截断成长字符串时退化成匹配 `"run_in_background":true`）。**实时路径**：`tool_start` 先按入参记一笔（[public/app.js:2186](/home/huxiaojie/Tools/cc-web-my/public/app.js:2186)），`tool_end` 再从结果里的 `Command running in background with ID: <id>` 补出任务 id（[public/app.js:2197](/home/huxiaojie/Tools/cc-web-my/public/app.js:2197)），`resume_generating` 重连补流时同上（[public/app.js:2318](/home/huxiaojie/Tools/cc-web-my/public/app.js:2318)）；`finishGenerating()` 封口气泡时把状态条追加进该轮的 `.msg-bubble`（[public/app.js:2527](/home/huxiaojie/Tools/cc-web-my/public/app.js:2527)）。**历史路径**：原生会话记录保留了工具入参，`buildMsgElement()` 用同一判据补同样的状态条（[public/app.js:3045](/home/huxiaojie/Tools/cc-web-my/public/app.js:3045)），所以刷新 / 切回会话后它仍挂在该轮下方（历史里没有工具结果，拿不到任务 id，文案退化成不带 id 的那句）。**唤醒按钮**：先留一份手上草稿，把输入框置成继续指令，直接调既有的 `sendMessage()` —— 与手敲回车完全同一条路径（渲染用户气泡、进入生成态、记入历史），发完把草稿放回去。没有 `run_in_background` 的轮次什么都不出现。

  样式在 [public/style.css:1654](/home/huxiaojie/Tools/cc-web-my/public/style.css:1654)（`.msg-bg-note` / `.msg-bg-note-text` / `.msg-bg-note-btn`）：挂在气泡内部末尾、与工具卡片同级，`唤醒` 是描边药丸按钮，悬停反色。状态条自己的文案已进 `SEARCH_SKIP_SELECTOR`（[public/app.js:3133](/home/huxiaojie/Tools/cc-web-my/public/app.js:3133)），不会被会话内搜索命中。

### 验证

- `node --check public/app.js` 通过。
- 真浏览器实测（playwright + headless firefox，本地静态托管 `public/`，用假 WebSocket 灌入 `session_info` 历史 + `tool_start` / `tool_end` / `text_delta` / `done`；驱动脚本 `~/work_dir/tmp/20261013-bg-note-e2e/drive.py`，不在仓库内）：

  | 观测 | 结果 |
  |---|---|
  | 历史里带 `run_in_background` 的那条 assistant 回复 | 出现状态条：`本轮已结束。这一轮启动过后台任务，它跑完后不会自动继续` |
  | 同一份历史的另外 3 条 assistant 回复 | 均无状态条（4 条 assistant 共 1 条状态条） |
  | 实时一轮（`tool_start` → `tool_end` → `text_delta` → `done`） | 收尾后出现状态条并带出任务 id：`本轮已结束。后台任务 bg123 跑完后不会自动继续` |
  | 只有前台工具调用的一轮 | 收尾后状态条数量不变（2 → 2） |
  | 点「唤醒」 | 真的发出 `{type:'message', text:'后台任务跑完了吗？继续', sessionId:'s1', mode:'yolo', agent:'claude'}` |
  | 流式气泡 / 输入框 | 气泡已封口（无 `#streaming-msg`）、输入框可用 |
  | 会话内搜索 | 搜 `本轮已结束` → `无结果`、`0` 个 `<mark>`；搜正文 `好，我丢后台跑` → `1/1` |
  | 视觉 | 截图确认状态条挂在气泡内、与工具卡片同级，`唤醒` 为描边药丸按钮 |
  | `pageerror` | 全程为空 |

- 未覆盖：Codex 侧 `run_in_background` 的真实入参形态（判据取的是通用入参字段，但没有 Codex 样本可验）；历史路径拿不到后台任务 id。
- 纯前端改动（`public/app.js` 净新增 97 行、`public/style.css` 新增 41 行、`public/index.html` 的 `?v=` 由 `1.5.1-my.39` 打到 `1.5.1-my.40`），**不需要重启服务进程**，刷新页面即可生效。

---

## 分叉 v1.5.27

### 新功能

- **每条对话气泡加上悬停操作条：agent 回复可一键复制，用户输入可复制或放回输入框编辑。**参考桌面版 agent 客户端的交互——鼠标移到某条消息上，气泡外侧（assistant 在右、user 在左）浮出图标按钮（不占文字）：所有 assistant / user 消息都有一个复制图标，user 消息另有一个铅笔图标；文案由 `title` / `aria-label` 承担，悬停可看到「复制 / 编辑」。复制取的是**原始文本**（assistant 是 markdown 源文本，user 是输入原文），不是渲染后的 `innerText`——否则代码块围栏、`**加粗**`、列表符号会在复制时丢失；复制成功图标换成对勾并染成主题绿 1.5s，失败则染红。点编辑图标把该条输入原文写回输入框、自动调整高度并聚焦，光标停在末尾等待修改，原气泡保持不动。

  实现集中在三处：新增 `attachMsgActions()`（`public/app.js:2616` 起）在 `createMsgElement` 构建气泡时挂上按钮，三个内联 SVG 图标（复制 / 铅笔 / 对勾，`currentColor` 跟随主题）定义在函数上方，原始文本挂在元素 `_ccRawText` 上；流式回复的文本边流边变，`flushRender`（`public/app.js:2564`）每次同步刷新这个字段，所以进行中的 assistant 气泡也能复制到当前全文；`SEARCH_SKIP_SELECTOR`（`public/app.js:3036`）补上 `.msg-actions`，注入的 UI 文案不会被会话内搜索命中。按钮样式在 `public/style.css`（`.msg-actions` / `.msg-action-btn`）：默认透明且 `pointer-events:none`，`:hover` 或 `:focus-within` 时显现；`@media (hover: none)` 下常显，保证触屏也能点到。tool 调用卡片、本地命令卡片、系统消息不带操作条。

### 验证

- `node --check public/app.js` 通过。
- 真浏览器实测（playwright + headless firefox，本地静态托管 `public/`，用假 WebSocket 灌入 `session_info` 历史 + `text_delta`，并把 `navigator.clipboard.writeText` 换成记录函数来断言复制内容）：

  | 观测 | 结果 |
  |---|---|
  | user 消息按钮 | 2 个图标（复制 + 编辑） |
  | assistant 消息按钮 | 1 个图标（复制） |
  | 复制 assistant（含代码块） | 得到 markdown 源文本 `你好，这是 **markdown**。\n\n```js\nconsole.log(1)\n``` ` |
  | 复制 user（含 `**`） | 得到原文 `第一行\n第二行 **加粗**文本` |
  | 复制成功反馈 | 图标短暂换成对勾并加 `.copied`（主题绿），1.5s 后复原 |
  | 点编辑图标 | `#msg-input` 值 = 该条原文，`document.activeElement` 为 `#msg-input`，高度自动调整 |
  | 流式 assistant 气泡复制 | 得到累积全文 `流式第一段 第二段` |
  | hover 行为（`ui.primaryPointerCapabilities=6`） | 移开鼠标 `opacity:0 / pointer-events:none`，悬停 `opacity:1 / pointer-events:auto` |
  | 触屏分支（`hover:none`） | 操作条常显，按钮可点 |
  | 会话内搜索 | 搜 `markdown` 命中 `1/1`；图标按钮不产生可搜索文本 |
  | 边界：带图 user 消息复制 / 编辑 | 只带文本，不含附件；仅工具调用的空 assistant 消息点复制无异常 |
  | `pageerror` | 全程为空 |

- 纯前端改动（`public/app.js` 新增 `attachMsgActions` + `flushRender` 补 1 行同步 + `SEARCH_SKIP_SELECTOR` 补 1 项，`public/style.css` 新增操作条样式，`public/index.html` 的 `?v=` 由 `1.5.1-my.37` 打到 `1.5.1-my.39`），**不需要重启服务进程**，刷新页面即可生效。

---

## 分叉 v1.5.26

### 修复

- **多标签页 / 多设备旁观同一个会话时，任务跑完不再停在残缺或空白的内容上，不需要手动刷新页面。**现象：A 页正看着某个会话，B 页在同一个会话里发起一轮；B 页正常流式出字、正常收尾，A 页从头到尾一个字都不动，卡在上一轮的旧内容（若 A 页是刚打开的空视图，就一直空白），只有手动刷新把历史拉回来才看得到结果。

  根因是「流式推送」和「跑完通知」走了两条不同的通道。`text_delta` / `tool_start` / `tool_end` 只推给 `entry.ws`（当前挂在这个进程上的那一条连接），`done` 也只发给 `entry.ws`（`server.js:2585`）。A 页这条连接不是 `entry.ws`，所以本轮一条 delta 都收不到；它能收到的只有 `background_done` —— 而这条恰恰是「跳过发起端」发出去的（`server.js:2588` 的 `broadcastBackgroundDone(sessionId, entry, entry.ws)`，只发给除 `entry.ws` 以外的连接，函数体在 `server.js:2415`）。前端在 `background_done` 命中当前会话时只调用 `finishGenerating()` 封口（`public/app.js:2378` 起），不重新拉历史：气泡本来就是空的，于是永久停在空 / 残缺状态。刷新页面能救回来，是因为刷新走 `load_session`，那条路径会做完整的 `session_history` 回放。

  改法是在 `background_done` 命中当前会话时，紧跟 `finishGenerating()` 之后补一条既有的静默补同步（`public/app.js:2396`，新增 6 行、未改动任何已有行）：

  ```js
  beginSessionSwitch(msg.sessionId, { blocking: false, force: true });
  ```

  这是 `session_list` 兜底那条同款调用（`public/app.js:1977`，那里的注释写着「服务端确认 isRunning 从 true→false 且前端仍在生成态，说明 done/background_done 因 WS detach 漏掉了」）——非阻塞、不弹遮罩，拿到完整历史后按正常收尾渲染。能走到这一支，就说明本连接不是发起端、必然漏了本轮 delta，所以不需要再额外判断是否 `entry.ws`。

### 验证

- `node --check public/app.js` 通过。
- 真浏览器 A/B（playwright + headless firefox，本仓库首次有可跑的浏览器实测）。从当前 `HEAD` 起一份干净副本当对照组，使两边差异只剩这笔 6 行；两条腿各跑一遍两标签页场景——① B 页建会话、跑一轮 `WARMUP`；② A 页打开同一会话（此刻没有进程在跑，A 一定不是 `entry.ws`，且已看到 WARMUP 内容）；③ B 页发第二条，mock 分 6 块、每块 400ms 吐字，最后补一句 `E2E_FINAL_ANSWER`；④ A / B 两页各读 `#messages` 的文本：

  | 观测 | HEAD（改前） | 改后 |
  |---|---|---|
  | A 页看到 WARMUP 内容 | ✓ | ✓ |
  | 运行中 A 页收到 `CHUNK_1` | ✗ | ✗ |
  | 运行中 B 页收到 `CHUNK_1` | ✓ | ✓ |
  | 跑完 B 页有 `E2E_FINAL_ANSWER` | ✓ | ✓ |
  | **跑完 A 页（全程未刷新）有 `E2E_FINAL_ANSWER`** | **✗** | **✓** |
  | 跑完 A 页 6 块 `CHUNK_1..6` 齐全 | ✗ | ✓ |

  两条腿两个页面都没有 `pageerror`，改后 A 页输入框保持可用。
- 未实测：只覆盖了「A 页停在底部空白 / 残缺」这一支；`beginSessionSwitch` 里「用户往上滚读旧消息时会被带到最新」的分支没造场景验证——行为与既有的 `session_list` 兜底完全一致（同一函数、同一参数），风险不变。
- 纯前端改动（`public/app.js` 新增 6 行 + `public/index.html` 的 `?v=` 由 `1.5.1-my.36` 打到 `1.5.1-my.37`），**不需要重启服务进程**，刷新页面即可生效。

---

## 分叉 v1.5.25

### 修复

- **正文里成对出现的半角区间符号（`57~58`、`900~1793`、`1593~1740`）不再被渲染成删除线。**cc-web 用 CDN 上的 marked 12.0.1 渲染 Markdown，它的内联 del 规则是 `/^(~~?)(?=[^\s~])([\s\S]*?[^\s~])\1(?=[^~]|$)/`，`~~?` 里的第二个 `?` 让**单个 `~`** 也算删除线定界符（GFM 规范只认 `~~`）。于是同一条消息里两个互不相干的区间号被配成一对，中间一大段正文被划掉：agent 写的「日志 165608 行…两 pipe 各 1795 帧 ALG_IN」那条回复里，`1593~1740` 与 `44~107` 的两个 `~` 配对，把 `1740 有 47 次 luma 突变（44` 划掉；`57~58` 与 `900~1793` 又配成一对，把「两个稳态观察」bullet 里跨 3 行的正文划掉。

  另外，配成对的那两个 `~` 会被当成定界符吃掉，屏幕上直接显示成 `15931740`、`9001793`；没配对的 `3.8~4.8` 才正常显示，这是定位成因的关键线索。

  改法是在 `marked.setOptions` 之后加一段 `marked.use({ tokenizer: { del } })`（`public/app.js`，新增 13 行，未改动任何已有行），把 del 的定界符收窄成 `~~`（正则去掉 `~~?` 的第二个 `?`）。不匹配时返回 `undefined`：marked 的 tokenizer 扩展只在自定义实现返回 `false` 时才回落到默认实现，返回 `false` 等于没改。

### 验证

- 把那条回复的原文（会话文件里的 `第二段有效，不需要重测` 那条 assistant 消息）喂给同版本 marked 12.0.1：改动前输出 2 个 `<del>`、且区间号里的 `~` 被吃掉，逐字对应现场圈出的两处横线；改动后 0 个 `<del>`、`1593~1740` / `44~107` / `57~58` / `900~1793` 全部原样保留。
- 真浏览器复核：playwright + firefox 载入与 `index.html` 同 URL 的 marked 12.0.1 / DOMPurify 3.0.11，按 `renderMarkdown` 的同一路径（`marked.parse` → `DOMPurify.sanitize`）渲染这段原文，改动前 2 处删除线、改动后 0 处，截图与现场症状一致。
- 回归用例：`~~删除线~~` 仍渲染成 `<del>`（含与 `**加粗**` 嵌套的情形）、`a~b ~~c~~ d~e` 只划掉 `~~c~~`、`57~58` 与 `900~1793` 原样显示。
- 纯前端改动（`public/app.js` 与 `public/index.html` 的 `?v=`，`my.35` → `my.36`），**不需要重启服务进程**，刷新页面即可生效。

---

## 分叉 v1.5.24

### 修复

- **新建空白会话时，正在运行的旧会话的流式输出不再串进来，输入框里的内容也不再被「正在生成」状态吃掉。**`handleNewSession` 只做了 `wsSessionMap.set(ws, id)`，漏了 `handleLoadSession` 开头那段「把本 ws 从旧进程上摘下来」（`server.js:4064`）。于是「看着某个正在跑的会话 → 点新建会话」时，旧进程的 `entry.ws` 仍然指着这个连接：`text_delta` / `tool_start` / `tool_end` 继续推过来，而前端这几个 case 是按「ws 上的流就是当前会话」渲染的（消息体里也没带 `sessionId`，见 `lib/agent-runtime.js:449`），空白新会话就显示成了旧会话的内容；同时第一个 `text_delta` 触发前端 `startGenerating()`，把 `isGenerating` 置真、发送按钮换成停止按钮，而 `sendMessage()` 第一行就是 `if (isGenerating) return`，于是消息发不出去。来回切会话能恢复，是因为切换走 `load_session`/`detach_view`，那两条路径本来就会摘挂载——但每次切回时还在管道里的 delta 会再次把新会话置成生成态，所以要靠反复切。

  改法就地照抄 `handleLoadSession` 的同名逻辑（新增 6 行，未改动任何已有行）：`saveSession(session)` 之后、`wsSessionMap.set(ws, id)` 之前，把本 ws 从所有 `activeProcesses` entry 上摘掉，再 `stopImportedSync(ws)`。旧会话就此转入既有的后台语义（跑完走 `hasUnread` 红点 + `background_done` 通知），与手动切到别的会话完全一致，不需要新增任何机制。

### 验证

- `node --check server.js` 通过。
- `npm run regression` 全绿。本机没有 `sqlite3` CLI，仍用转发到 python3 `sqlite3` 模块的临时 shim（只在 /tmp，未进仓库）。
- 隔离 A/B：把 `HEAD` 版和改动版各起一个隔离实例（独立 PORT/CONFIG/SESSIONS/LOGS/HOME，`CLAUDE_PATH` 指向一个每 300ms 吐一块文本的慢速 mock），同一个驱动跑两遍——① 建会话并让它开跑，② 在它还在跑时再 `new_session` 建一个空白会话，③ 统计空白会话在「没有提问」的那 3.5s 窗口里收到多少条旧会话的 `text_delta`：

  | | 旧版 | 改动后 |
  |---|---|---|
  | 空白会话收到的旧会话 delta | 11 条（每 300ms 一条，实测值） | 0 条 |

  改动后空白会话再发第一条消息能正常起进程、正常流式回包（同一驱动里那 5 条 delta 是它自己那轮的回复，不是旧会话的）。
- 未实测：「点发送发不上去」这一步是纯前端 `isGenerating` 门控（`public/app.js:4684`），裸 WebSocket 驱动复现不了，只能靠代码路径推断；本机也没有可用浏览器验证真实观感。**这次动了 `server.js`，需要重启服务进程才生效**；前端一行没动，不需要 bump `?v=`，也不用刷页面。

---

## 分叉 v1.5.23

### 新增

- **Codex 侧会话列表也显示会话 id 和复制按钮，跟 Claude 侧一致。**侧栏每个会话项标题下方那行 CLI 侧 session id 之前只有 Claude 会话有：`buildSessionItem` 按 `normalizeAgent(s.agent) === 'claude'` 取 `s.claudeSessionId`，Codex 会话走的是另一套 `codexThreadId`，所以一直是空的 —— 想拿 Codex 的 rollout thread id 得回 `~/.codex/sessions` 自己找。

  服务端 `sendSessionList` 的列表摘要之前只挑出 `claudeSessionId` 一个 id 字段（侧栏只需要几个字段，全量解析会话 JSON 太慢，走的是 mtime+size 缓存），这里补上 `codexThreadId`。缓存键没变，agent-runtime 写入新 thread id 会改会话文件 mtime，缓存自然失效重解析。

  前端新增一段独立的 `codexIdRow`（不动原有 `claudeIdRow`）：同样是标题下方一整行，同样 hover 才露出复制按钮，宽度/折行那套排布直接复用 `.session-item-claude-id` 的样式，只多挂一个 `.session-item-codex-id` 便于区分。未拿到 thread id 的新会话（首轮跑完前）不渲染这一行，与 Claude 侧行为一致。

  点击委托里新增 Codex 分支，**必须放在 Claude 分支之前**：Codex 那枚按钮为了复用定位/显隐样式也挂了 `.session-item-claude-id-copy`，顺序反了会先命中 Claude 分支，把空的 `claudeSessionId` 复制走、还弹一句「Claude 会话 ID 已复制」。代码里对这一条留了注释。

### 验证

- `node --check public/app.js` / `node --check server.js` 通过。
- `npm run regression` 全绿（含导入/删除、模式切换保 thread id 等 Codex 相关场景）。本机没有 `sqlite3` CLI，临时用了一个转发到 python3 `sqlite3` 模块的 shim（只在 /tmp，未进仓库）才跑起来。
- 临时起了一个隔离实例读 `session_list`：Codex 会话摘要带上了 `codexThreadId`、Claude 会话带 `claudeSessionId`、未跑过的 Codex 会话为空串。
- 从 `public/app.js` 抽出 `buildSessionItem` 在最小 DOM stub 里实跑：三种会话的渲染、以及两枚复制按钮在「两个 class 同时命中」时的取值与提示文案都符合预期。
- 未实测：本机没有可用浏览器，真实侧栏里 Codex 那行的观感没看过。**这次动了 `server.js`，需要重启服务进程才生效**（新字段进的是 `session_list` 摘要缓存）；重启后强刷页面（`?v=` 已打到 `1.5.1-my.34`）。

---

## 分叉 v1.5.22

### 新增

- **侧栏会话标题悬停可看完整标题。**标题落在 `.session-item-title` 上，`flex: 1` 加 `text-overflow: ellipsis`，长标题在 280px 侧栏里只剩前半截，改名和辨识都得靠点进去看。

  改法走原生 `title`：`<span class="session-item-title">` 上补一个 `title`，值就是 `escapeHtml(s.title || 'Untitled')`——跟同一段模板里 Claude 会话 ID 那行（`.session-item-claude-id`）用的同一套写法，也走同一个 `escapeHtml`（它已经把 `"` 转成 `&quot;`），标题里带引号或尖括号不会把属性提前截断。原生 tooltip 只在悬停时弹出，不进布局，`text-overflow: ellipsis` 的截断观感不变；非截断的短标题悬停也会弹一次，内容与标题完全一致，不构成干扰。

  改名后的临时回填（`startEditSessionTitle` 的 `save()` 里重建 span）同步设 `span.title = newTitle`，避免刚改完名字、服务端广播新列表之前那一小段时间里 tooltip 还是旧标题。

### 验证

- `node --check public/app.js` 通过。
- 未实测：本机没有可用浏览器，未在真实侧栏里 hover 过。**纯前端改动，不需要重启服务进程**，刷新页面即可（`?v=` 已打到 `1.5.1-my.33`）。

---

## 分叉 v1.5.21

### 修复

- **会话头部那颗网关徽标改成一眼看得出是按钮的样子。**上一笔给的样式跟旁边的项目路径（`.chat-cwd`）几乎是一个模子：`--text-muted` 字色、`--bg-tertiary` 底色、不加边框、6px 小圆角，比路径只多一个 `cursor: pointer`；鼠标移上去才把底色换成 `#e9e0d4`。于是它读起来像一枚只读标签——看不出能点，也看不出点开是个下拉。

  改法照仓库里已有的「可点状态徽标」先例 `.chat-model-state`（输入框左侧那颗模型/强度）来：`--accent` 字色 + `--accent-light` 底 + 1px `--border-color` 描边，圆角收到 999px 做成药丸。再补一个 `::after` 小三角 `▾`，位置与旁边「Codex」徽标那颗（`right: 8px`、`--text-secondary`）对齐，两枚下拉在头部排成一条线；右内边距相应从 8px 放到 22px，给三角留位。hover 只动描边色（换成 `--accent`），跟 `.chat-model-state` 同一套手感。

  置灰态（custom 模式）保留，只是把强调全撤掉：`--text-muted` 字色 + `--bg-tertiary` 底 + 透明描边，`::after` 用 `content: none` 摘掉箭头，退回原来的只读标签观感；另加 `padding-right: 10px`，把上面为三角留出的那 22px 收回来，置灰时左右内边距对称。

  配色全部走主题变量，coolvibe / editorial 两套主题不用另加规则——它们本来就是在 `html[data-theme='...']` 里重定义这几个变量，顺带也避开了「再加一条主题规则去覆盖 `.chat-agent-btn` 同款选择器」会带来的 specificity 纠纷。

### 验证

- `public/style.css` 花括号配平 552/552。
- 未实测：本机没有可用浏览器，药丸在真实头部里的观感、以及窄屏下与「运行中」/cwd/模式选择挤在一行的表现都没看过。**纯 CSS 改动，不需要重启服务进程**，刷新页面即可（`?v=` 已打到 `1.5.1-my.32`）。

---

## 分叉 v1.5.20

### 修复

- **打开会话后，侧栏那枚未读红点现在会立刻灭掉，不用再等下一次列表刷新。**红点在服务端只有一个置位点（`server.js:2533`，任务收尾时该任务的输出没人挂着），也只在 `handleLoadSession` 里清除——但它清的是磁盘上那份，且这个分支没跟着推 `session_list`（新建/删除/改名/归组/任务收尾/重连都有推，只有它没有）。前端侧栏读的是本地 `sessions`，那份只在 `session_list` 到达时整体替换，于是「切过去读了，红点还在」，一直挂到下一次列表刷新（别的会话跑完、改名归组、刷新页面、标签页切回来）才消失；顺带还让 `getSessionCacheDisposition` 在这期间给不出 `strong`（`hasUnread` 是排除项），那段时间每次点开这条会话都要走一次完整 `load_session`。

  改法在前端：`case 'session_info'` 里收到服务端快照后调用新增的 `markSessionReadLocally(msg.sessionId)`，把本地 `sessions` 里这一条的 `hasUnread` 抹掉，随后 `applySessionSnapshot` 里的 `renderSessionList()` 就把它渲染掉。选 `session_info` 这个入口是因为它等价于「服务端已经清过了」的确认信号（`handleLoadSession` 先清盘再回这个包），不存在「本地灭早了、下次刷新又冒出来」的窗口；传进去的 `snapshot.hasUnread` 是清除前抓的副本，仍然照原样拿去弹「后台任务已完成」toast，不受影响。函数只改命中的那一条（整数组按现有写法重建，其余字段原样带过去），当前会话不在列表里、或那条已经没有未读时直接原样返回。

### 验证

- `node --check public/app.js` 通过。
- 桩 DOM 另跑一轮（切出 `renderSessionList` / `buildSessionItem` / `markGroupsWithUnreadSessions` / `markSessionReadLocally` 等真实函数体）：读掉 s1 后只有 s1 的条目红点消失、s3/s4 保留；折叠态下它所在分组组头的红点同步消失、别的分组与未分组段不受影响；逐个读掉后未分组段那枚仍在；重复读同一条（已无未读）数组引用原样返回不重建；读一个不在列表里的 id 不报错、其他条目一个不动，全部通过。
- 同一次改动没有碰上一笔的分组徽标：`markGroupsWithRunningSessions` / `markGroupsWithUnreadSessions` 那 12 条断言重跑仍全 PASS。
- 未实测：真实浏览器里红点消失的即时观感（这台机器没有可用浏览器）。纯前端改动，不需要重启服务进程（`?v=` 已打到 `1.5.1-my.31`）。

---

## 分叉 v1.5.19

### 新增

- **折叠起来的分组里若有会话在跑 / 有未读，组头也挂上对应标记。**组内条目被收起来了，不标就完全看不出里面还有任务在跑、还有没读的东西；展开态不标——条目自己就带「运行中」和红点，标了是重复。

  两枚标记分别由挂在 `renderSessionList()` 末尾的 `markGroupsWithRunningSessions()` 和 `markGroupsWithUnreadSessions()` 插上：按当前 agent 的可见会话算出「哪些分组键里有 `isRunning` / `hasUnread`」（含 `''`=未分组段），只给已折叠且命中的组头插一个 `span`——「运行中」复用条目那枚 `.session-item-status`，红点直接复用条目那枚 `.session-unread-dot`，都插在计数徽标之前（两枚同时出现时顺序是「运行中」→ 红点 → 计数）。展开、切 agent、折叠/展开、任务起停与未读变化（`session_list` 到达即重渲染）都会即时跟上；数据是现成的，渲染时算一次就够，不需要额外的定时刷新。

  样式只在 `.session-group-header` 下覆盖两处：「运行中」的 `padding` 压到 `1px 7px`、去掉那 1px 边框，让它跟旁边的计数徽标同为「10px 字 + 上下 1px」的一档，徽标出现/消失不会把组头顶高或压扁（避免又出现上次那种几像素的错位）；红点去掉它贴右时留的那 4px `margin-left`，跟组头里其他元素一样只吃 `gap`。

### 验证

- `node --check public/app.js` 通过。
- 从 `public/app.js` 里按花括号切出 `renderSessionList` / `buildGroupHeader` / `buildSessionItem` / `toggleGroupCollapse` / `highlightCurrentGroupHeader` / `markGroupsWithRunningSessions` / `markGroupsWithUnreadSessions` / `getVisibleSessions` 的真实函数体，套桩 DOM 走完整链路：折叠组里有运行中的会话 → 该组头插上「运行中」且位置在计数徽标之前；折叠组里有未读会话 → 插上红点；同一组两样都有 → 顺序是「运行中」→ 红点 → 计数；同样情况展开 → 都不插；折叠组里既没在跑也没未读 → 不插；命中的会话属于另一个 agent → 不插；未分组段折叠且里面有会话在跑/未读 → 未分组段头插上；点组头折叠/展开即时增删；`hasUnread` 由 true 转 false 后红点消失；上一笔「当前分组高亮」未被破坏，全部通过。
- 未实测：真实浏览器里的观感（呼吸点动画、与组名/计数徽标挤在一行时的疏密）。纯前端改动，不需要重启服务进程（`?v=` 已打到 `1.5.1-my.30`）。

---

## 分叉 v1.5.18

### 新增

- **当前会话落在已折叠的分组里时，组头高亮，方便一眼看出会话在哪个分组；分组展开着（列表里能看到那条 active 会话）就不高亮。**收起的分组不渲染组内会话，列表里没有 `active` 条目可以定位，所以把高亮补到 `.session-group-header` 上（`highlightCurrentGroupHeader()`），只在「该组正是当前会话所在组」且「该组已折叠」时加 `.session-group-current`；展开态照旧只靠会话条目的 `active`，不重复标两处。高亮跟着 `renderSessionList()` 和 `highlightActiveSession()` 一起走，收起/展开、切会话、切 agent 都会即时刷新。

  底色不能直接铺在组头盒子上：组头的 `padding` 是「上 10 / 下 4」的偏心值（下面那 4px 是跟首个会话条目之间的间隔），直接铺底色，方框中线会比组名高 3px。中途试过用下移 3px 的实心 `box-shadow` 冒充底色，结果只剩盒子外面那 3px 一条边——外层阴影画在盒子内部的那部分在用户环境里没被画出来（同一份 CSS 里换成 `background` 就正常显示），所以最终改成：给方框腾一个 3px 的透明上边框，底色只画 padding box（`background-clip: padding-box`），方框整体下移 3px、上下各留 7px；上边框撑高的 3px 由 `padding-top` 10→7 抵消（行内文字位置不动），方框下移多出的 3px 由 `margin-bottom: -3px` 抵掉（下方元素一个没挪）。

### 验证

- `node --check public/app.js` 通过。
- 用桩 DOM 把 `highlightCurrentGroupHeader()` 的真实函数体切出来跑了分支：当前会话在折叠组 / 在展开组 / 在未分组且未分组段折叠 / 当前会话属于另一个 agent / 无当前会话，断言 `.session-group-current` 只落在该落的那一个组头上。
- 又从 `public/app.js` 里按花括号切出 `renderSessionList` / `buildGroupHeader` / `buildSessionItem` / `toggleGroupCollapse` / `highlightCurrentGroupHeader` / `getVisibleSessions` 的真实函数体，套桩 DOM 走完整链路：展开态当前会话不高亮 → 点组头折叠 → 该组头拿到 `.session-group-current` → 再展开 → 高亮摘掉 → 折叠别的组不高亮 → 未分组段折叠只亮未分组段头 → 切会话后重算，全部通过（意思是「手动折叠后没高亮」是渲染问题，不是 class 没加上）。
- 未实测：真实浏览器里的观感（`--accent-light` 底色 + 组名/箭头取 `--accent`，两套主题各自取色；方框下沿比组头盒子低 3px，落在与首个会话条目之间的那段间隔里，若下方正好有 hover/active 的会话条目会把那 3px 盖住）。纯前端改动，不需要重启服务进程（`?v=` 已打到 `1.5.1-my.28`）。

---

## 分叉 v1.5.17

### 新增

- **会话头部（「Codex」徽标与项目路径之间）显示当前网关，徽标本身就是会话内换网关的按钮；这一项只对 Codex 会话显示。**Claude 会话不走这一项：Claude 侧只有一个全局 `ANTHROPIC_BASE_URL`，没有会话级网关可选，所以徽标对 claude 直接隐藏。

  取值口径跟 spawn 逻辑对齐（`lib/agent-runtime.js` 里那个 `session.codexGateway || codexConfig.gateway`）：建会话时选过的用会话级值；老会话、从终端导入的会话没这个字段，跟着全局 `config/codex.json` 的 `gateway` 走；custom 模式既不选 apirouter 也不选 localproxy，直接打在 profile 的 `apiBase` 上，徽标改标「自定义 Profile」，tooltip 里给出 API Base。文字取「公司 apirouter」/「本地代理」两个词，跟设置面板里的选项名一致；tooltip 再补一句来源（「本会话创建时选择」/「全局配置（本会话未单独指定）」），省得会话级与全局配了两个不同值时对不上。

  数据是现成的，之前只是没下发：`session.codexGateway` 在建会话时就落盘了（commit 3e445e2 那笔只把这个字段写进了会话文件，没在 UI 上露出来），只是 `session_info` 没带着它。现在服务端在新建会话、`load_session` 以及 `/clear` 回推的 `session_info` 里补上原始值，前端 `normalizeSessionSnapshot` 收进快照——这一步不能省，切会话命中本地快照缓存时也要能拿到。另外收到 `codex_config` 时重算一次，于是在设置里改全局网关，开着的会话徽标立刻跟上，不用等重新 load。

  徽标同时是这个会话的换网关入口：点开是个跟旁边「Codex」徽标同款的下拉，两项就是公司 apirouter 与本地代理（当前生效的那项标「当前」）。选中即写进本会话的 `session.codexGateway`；服务端只落这一个字段、回一条 `session_gateway`，前端据此同步徽标与本地快照，不重渲染消息，也不碰 `session.updated`（配置项，不是内容变更）。切换是下一轮生效：provider 的 `-c` 覆盖挂在 exec 层，resume 轮同样吃得到（commit 6f32562 修的就是这处），而且 local 模式两种网关共用同一个 `~/.codex`，thread id 不变，中途换网关不会丢上下文。custom 模式下网关二选一不成立，徽标置灰不可点，tooltip 指路去设置里改回「本地配置」。

### 验证

- `node --check public/app.js`、`node --check server.js` 均通过。
- 起临时 server（`mkdtemp` 隔离 config/sessions/logs，`CLAUDE_PATH`/`CODEX_PATH` 指向仓库 mock，随机空闲端口）过 WS 实测 `session_info`：`codex + codexGateway=localproxy` → `codexGateway=localproxy`；`codex` 不带该字段 → 回落 `apirouter`；`claude` → `''`；对 localproxy 那个会话再 `load_session` 与 `/clear`，字段都还在（`/clear` 这条不能漏：这条 payload 是回显已加载会话，漏掉会让徽标错跳回全局配置）。
- 端到端验了「换网关真的换到 spawn 参数上」（mock codex + 同一套临时 server）：新建会话跑一轮，`process.log` 的 `process_spawn` 行不带 provider 覆盖；发 `set_session_gateway=localproxy` 后回执、会话文件都到位，再跑一轮，新的 spawn 行出现 `model_provider="localproxy"` 与 `localproxy.base_url=http://127.0.0.1:8787/v1`，且仍是 `resume`（thread id 没换）；切回 apirouter 再跑一轮，provider 覆盖消失；claude 会话发同一条指令被服务端回错拒绝。
- 从 `public/app.js` 里按花括号切出 `updateGatewayBadge` / `syncGatewayMenu` / `closeGatewayMenu` 的真实函数体（不是抄一份），套桩 DOM 跑了 7 个分支：claude 会话 / 无会话时隐藏、会话级 localproxy、老会话回落全局 localproxy 与 apirouter、`codex_config` 还没到时的兜底、custom 模式取 profile 的 apiBase 且按钮置灰不可点，全部通过；菜单里当前生效项是否标 active 一并断言。
- 未实测：本机无浏览器，徽标在真实 header 里的观感、以及窄屏下与「运行中」/cwd/模式选择挤在一行的表现都没看过。`npm run regression` 因本机缺 `sqlite3` 仍跑不起来，且该套件不覆盖前端渲染。
- **生效前提：本笔含 `server.js` 改动，需要重启服务进程**（前端 `?v=` 已打到 `1.5.1-my.25`）。

---

## 分叉 v1.5.16

### 修复

- **新建会话：点目录输入框不再清空刚输入的路径。**目录列表原先有两个「整块重建」的触发器，都重建 `localView.innerHTML`：输入框一拿到焦点走一遍，行容器上的 click 再走一遍（只放过 ★/✕）。重建时预设行的值重新取自 localStorage 的 pinned/recent 列表，自定义行是新建的空 input，于是刚输入的路径、以及手动改过的预设路径都会被打回去；重建后又对新建节点调 `focus()`，新节点上挂着同样的 focus 处理器，还会递归重建直到 `RangeError: Maximum call stack size exceeded`。

  现在新增 `applyLocalSelection()`：只按 `selectedLocalIndex` 同步行高亮（边框/背景）与 `.ns-cwd-radio` 的选中态，不碰输入框节点；focus 与行 click 两处改调它，未提交的输入原地保留。★ 固定 / ✕ 移除仍走 `renderLocalView()` 重建（列表内容真的变了，该重建），同时删掉重建后 `freshInput.focus()` + `setSelectionRange()` 那段只为重建后光标服务的补偿代码。

### 验证

- `node --check public/app.js` 通过。
- 把 `showNewSessionModal` 的真实函数体切出来在 jsdom 里跑：自定义目录输入后聚焦，值保留、节点未替换、无 `RangeError`（改前是空值 + 栈溢出），选中态正确落到自定义行；预设行改值后聚焦值保留；点行只切高亮、不丢输入；点预设行创建 → `cwd=/dir/a`，输入自定义目录创建 → `cwd=/tmp/mydir2`；★/✕ 仍正常更新 pinned/recent，重建后高亮也对。
- 未实测：本机没有可用浏览器（Playwright 在 ubuntu 20.04 上不支持 chromium），真机点击未手验；`npm run regression` 因本机缺 `sqlite3` 跑不起来。
- **生效前提：纯前端改动，不需要重启服务进程**，刷新页面即可（`?v=` 已打到 `1.5.1-my.23`）。

## 分叉 v1.5.15

### 修复

- **刷新后按本标签页自己的状态恢复，不再被全局「最后一次选择」带偏。**有两处状态原先都记在全局 localStorage 里，多个标签页时会互相覆盖：
  - **界面在哪侧**：A 页停在 Claude 侧，B 页切到 Codex，回到 A 刷新就被拽到 Codex 侧。现在 `setCurrentAgent` 在写 localStorage 之外，把当前选择同时记一份 `sessionStorage`（按标签页隔离、刷新不丢、关页才清空）；初始化优先读它，新开标签页没有本页记录时才回退到 localStorage，行为不变。
  - **刷新后落在哪个会话**：原先恢复的是该 Agent 侧「最后打开的会话」（`cc-web-session-${agent}`，全局共享），没有「默认选中第一个会话」的逻辑；单页使用时恢复的就是刷新前在看的那个（通常正是列表第一个、最近活跃的），多标签页时才会被别的页打开的会话带偏。现在 `setLastSessionForAgent` / `getLastSessionForAgent` 同样加一份 per-tab 的 `sessionStorage`，读写本页记录优先；删除会话时两处一起清。

### 验证

- `node --check public/app.js` 通过；全文件 `currentAgent` 赋值仅初始化与 `setCurrentAgent` 两处，`'cc-web-agent'` 读写也仅这两处，所有切换路径（agent 菜单、`resetChatView`、`applySessionSnapshot`）都经 `setCurrentAgent`，per-tab 记录不会漏。`'cc-web-session-${agent}'` 的读写只有 `getLastSessionForAgent` / `setLastSessionForAgent` / 删除清理三处，全部同步覆盖两个 storage；初始恢复链路（首连 auth → 服务端推 `session_list` → `syncViewForAgent` loadLast → `openSession`）核对过完整。
- 未实测：本机无浏览器，双标签页互相隔离、以及新开标签页回退全局值的实际行为没有验证过。
- 已知边界：刷新前停在「新会话」（尚未发送、还没有会话 id）时，刷新后落回本页上一个真正打开过的会话，而不是空白新会话；per-tab 记录记的是「最后打开的会话」，空白态无处可记。
- **生效前提：纯前端改动，不需要重启服务进程**，刷新页面即可（`?v=` 已打到 `1.5.1-my.22`，顺带激活了前一笔网关选择未 bump 的前端部分）。

## 分叉 v1.5.14

### 新增

- 消息区右侧常显一条提问导航条，每轮用户提问对应一根小横条：悬停看提问原文，点击跳到那一轮，落点带一次短暂描边。长会话里不必再靠滚动条盲拖找「刚才那个问题问在哪」。

  提问集合直接取 `.msg.user`。`local-command` 卡片是 `msg local-command`、上下文续接摘要是 `msg system compact-summary`，两者都不带 `user` 类，那些从 jsonl 带进来的注入条目天然进不了导航条，不需要额外过滤。

  横条按「内容占比」落位（`offsetTop / scrollHeight`），与滚动条 thumb 的「滚动进度」（`scrollTop / (scrollHeight - clientHeight)`）是两套坐标，没有强行对齐：横条回答的是「这轮提问在整个会话的哪个位置」，属 minimap 语义。高亮则始终恰好一条——取最后一条起点已被划过的提问，像目录的当前项。

  轨道占右起 `[0,16)`，与 `.scroll-jump` 的 `[16,48)` 正好不重叠；与 `.custom-scrollbar` 的 `[2,8)` 是有意重叠的，DOM 上导航条排在滚动条之前，thumb 因此压在上层、拖动优先。代价是 thumb 当前覆盖的那一小段横条点不到，而那正是当前视口所在位置，本来也不需要跳转。

  重建靠 `MutationObserver` 且只观察 `messagesDiv` 的直接子节点：流式输出改的是气泡内部（subtree），不会触发；只有消息增删才触发，再经 rAF 节流 + 节点逐一比对，条数没变时只重排不重建 DOM。

  跳转沿用会话内搜索 `focusSearchHit` 已经踩过的坑——只改 `messagesDiv.scrollTop`，不用 `scrollIntoView`（会连带滚动 window 和侧栏）。跳转后同步把 `stickToBottom` 置 false：`scroll` 事件要到下一帧才重算，这中间若有新消息到达，`scrollToBottom` 会读到旧值把人拉回底部。

  `layoutMsgNav` 里先批量读 `offsetTop` 再批量写 `style.top`。初版读写交替，每根横条各触发一次强制重排，而流式生成时 `scrollHeight` 每帧都在变，长会话足以卡住；拆成两趟后一帧只剩一次 layout flush。滚动时的高亮判断用布局时缓存的 `top`，完全不读 DOM。

  触摸设备整条隐藏：没有 hover，且 `@media (pointer: coarse)` 下加宽到 18px 的滚动条会把轨道完全盖住。

### 验证

- `node --check public/app.js` 通过，`public/style.css` 花括号配平通过，三个文件的类名 / ID 引用对应齐全。
- 右侧几何按像素区间核对过，结论见上（导航条 / 跳转按钮不重叠，导航条 / 滚动条有意重叠）。
- 未实测：本机无浏览器，横条在真实长会话里的疏密观感、tooltip 与跳转按钮重叠时的视觉、以及点击跳转的落点位置都没有看过。`npm run regression` 因本机缺 `sqlite3` 仍跑不起来，且该套件不覆盖前端渲染。
- **生效前提：本笔是纯前端改动，不需要重启服务进程**，刷新页面即可（`?v=` 已打到 `1.5.1-my.20`）。

## 分叉 v1.5.13

### 修复

- 一轮里正文和工具调用交替出现时，正文会被拼成连续的一大段，工具卡片全部堆到对话末尾；本轮结束后也不会归位，必须手动刷新页面才按真实顺序穿插回正文之间。

  Claude 原生 jsonl 把**每个 text block 和每个 tool_use 各写成一条独立的 assistant 条目**（实测某会话 95 条工具条目全是 1 个 `tool_use`，text 与 tool_use 混在同一条目的 0 条；14 轮里 9 轮出现 `文本→工具→文本` 交替，最长交替段 24 段）。历史通道 `parseJsonlToMessages` 一条目一条消息、`buildMsgElement` 一条消息一个气泡且相邻 assistant 不合并，所以刷新后看到的才是真实顺序。

  而实时通道结构上就放不下穿插：`startGenerating` 把气泡固定切成 `.msg-text` + `.msg-tools` 两个容器，`flushRender` 每次把整段 `pendingText` 全量重渲染进前者，`appendToolCall` 一律 append 到后者。落盘同样丢了顺序——`handleProcessComplete` 把一轮存成单条 `{ content: fullText, toolCalls: [...] }`，扁平文本加扁平数组，没有任何位置信息。

  真正让它「结束了也不自动归位」的是第三层：原生历史监听的 `onChange` 开头有 `if (activeProcesses.has(sessionId)) return`，运行期间的文件变动全被丢弃；而进程收尾（`activeProcesses.delete`）之后没有任何地方补一次同步——全仓 `syncImportedSession` 只有监听器和 `handleLoadSession` 两个调用点，后者正是手动刷新/切会话走的路。现在收尾时补一次 `resyncNativeHistoryAfterRun`，复用现成的 `imported_messages_replaced` 通道把本轮气泡重排成原生顺序。

  两个必须踩准的点。其一，claude 那条 append-only 捷径（`fromIndex = previousTotal`）在这条路径上不成立：`handleProcessComplete` 刚 push 过一条合并版 assistant 消息，已落盘快照不再是原生历史的前缀，按 `previousTotal` 取增量会错位。给 `syncImportedSession` 加了 `diffChanged` 开关，收尾路径改走 `firstChangedMessageIndex` 按内容 diff，默认路径行为完全不变。其二，重排必须排在 `done` 之后——前端要先 `finishGenerating` 把流式气泡封口成普通 `.msg`，DOM 里的条数才对得上 `previousTotal`；紧接着还要再起一轮的（codex 重试 / compact 重放 / goal 续跑）跳过，等那一轮自己收尾时再重排。

  `next.length >= previousTotal` 的保护沿用：jsonl 还没写完时保持 `fromIndex = -1` 直接跳过，绝不用更短的历史覆盖掉已落盘的轮次，最坏情况只是退回原来的「手刷才归位」。

### 已知行为

- 本轮出现过上下文压缩摘要或任何 `system_message` 时，DOM 里会多出不在 `session.messages` 里的 `.msg` 元素，条数对不上 `previousTotal`，前端落到 `openSession({ forceSync: true })` 兜底整段重载。结果一样正确（等同自动刷新一次），只是开销比精确替换大。
- 只发给发起这一轮的那个标签页。其它标签页本来就没跟着流式更新，属于既有行为，不在本次范围内。

### 验证

- 从 `server.js` 抽出真实的 `parseJsonlToMessages` 与 `firstChangedMessageIndex`，用真实 jsonl（168 条消息）重放收尾那一刻的输入，9 条断言全绿：稳态下 `fromIndex` 精确落在本轮 user 上、替换段等于本轮全部 22 条消息且 `文本→工具→文本` 交替顺序完整还原、走 replaced 而非 appended 分支、替换前确实只有 1 条合并版 assistant；jsonl 落后时跳过同步、无变化时不发消息；默认 append-only 路径两条断言确认未受影响。
- 交替形态的统计口径见上，脚本对同一份 jsonl 逐轮打印压缩后的 `T→U→T` 序列。
- `node --check server.js` / `node --check public/app.js` 通过；`npm run regression` 因本机缺 `sqlite3` 仍在建表阶段跑不起来。
- 未实测：本机无浏览器，重排瞬间的滚动位置跳变、以及工具卡片展开状态在重建后丢失的观感没有验证。
- **生效前提：本笔改的是 `server.js`，必须重启常驻服务进程才生效**，光硬刷新页面没用。

## 分叉 v1.5.12

### 新增

- 流式气泡末尾常驻一组跳动的指示点，表示这一轮还没跑完。`v1.5.10` 修好 `tool_end` 之后工具卡片会在 0.1 秒内正确变 done（本会话 108 次调用实测 `tool_use`→`tool_result` p50 0.09s、p90 0.22s，超过 3s 的只有两次 Bash），而模型思考加生成的空档 p50 10.8s、p90 42s、最长 143s，这段时间根本没有工具在跑。以前那些永不熄灭的 running 小点其实被当成了「还在干活」的活动指示，现在它们正确停下，空档期就完全静止了，只能靠底部是「停止」还是「发送」按钮判断。

  指示点挂在 `.msg-bubble` 末尾，而不是放回 `.msg-text` 里：`flushRender` 每 100ms 就把 `.msg-text` 整个重写一遍，放进去会被第一段文本冲掉——这正是原先 `startGenerating` 那个 indicator 的下场，它只在本轮第一个字出现前可见。挂在气泡末尾则天然排在文本和工具卡片之后，`flushRender` 写 `.msg-text`、`appendToolCall` 写 `.msg-tools`，谁都碰不到它。`ensureTypingIndicator` 幂等；收尾时由 `finishGenerating` 用 `querySelectorAll` 全删，原先的 `querySelector` 只摘第一个，被 `goal_feedback` 封口过的气泡里会留下第二串。

  顺带把 `flushRender` 在空文本时的行为改成清空 `.msg-text`，而不是继续走 `renderMarkdown('')`：后者会往里再吐一个 indicator，和气泡末尾那个撞成两串点（`resume_generating` 带空 `text` 时就会踩到）。

### 验证

- 从 `public/app.js` 抽出真实的 `ensureTypingIndicator`，在最小 DOM stub 下跑 9 条断言全绿：气泡子节点顺序为 `.msg-text` / `.msg-tools` / 指示点、重复调用幂等、重写 `.msg-text` 与追加工具卡片都不影响它、指示点不会被 `.tool-call` 选择器误收、收尾后清零、折叠组提前后顺序正确、两个气泡各留一串时 `querySelectorAll` 能全删。
- 生命周期静态核对：创建点只有 `startGenerating`（`resume_generating` 复用气泡时指示点必然还在，它只可能被 `finishGenerating` 删掉，而那条路径会摘掉 `#streaming-msg` 的 id）；删除点是 `finishGenerating` 与 `goal_feedback` 封口，而 `done` / `error` / `background_done` / WS detach 兜底四条收尾路径都汇入 `finishGenerating`；全文件确认只有建气泡时的 `bubble.innerHTML = ''` 会清掉它，`createMsgElement` 那处 `bubble.innerHTML` 只作用于历史消息。
- `node --check public/app.js` 通过；`npm run regression` 因缺 `sqlite3` 仍在建表阶段就跑不起来，且该套件不覆盖前端渲染。
- 本机无浏览器，指示点与文本/工具卡片之间的间距（`.typing-indicator` 自带 `padding: 8px 4px`，现在前面可能紧跟 markdown 段落的下边距）未做实测。
- 生效前提：本笔只改前端静态文件，不必重启服务进程，硬刷新即可（静态资源 `?v=` 已打到 `1.5.1-my.18`）。

## 分叉 v1.5.11

### 修复

- 多个浏览器标签各开一个会话时，切到或切离「运行中的长会话」那个标签会卡顿数秒，越在后台待得久越明显，其它标签不受影响。三条独立成因：

  1. `visibilitychange` 原先只要 `isGenerating || currentSessionRunning || 有流式气泡` 就重发 `load_session`。但标签切后台并不发 `detach_view`，WS 全程 OPEN，流式 delta 一直在到达，历史消息树也从未被动过 —— 这次重载等于把整棵树推倒重建：`renderMessages` 开头 `messagesDiv.innerHTML = ''`，然后 12 条近期消息 + N 块 chunk 逐块经 `prependHistoryMessages` 重排，每块 3 次强制同步布局。实测一个 2197 条消息 / 1479 张工具卡片 / 782K markdown 字符 / 183 个代码块的会话要重建 92 块 chunk、约 276 次强制布局。现在只在本地确实缺流式气泡（状态不一致）时才回退到全量重载；断线恢复本来就由 `auth_result` 的重连兜底负责重新 attach 并补齐 `fullText`，这里不必重复。

  2. `scrollToBottom` 里的 `requestAnimationFrame` 没有去重守卫。隐藏标签里 rAF 被浏览器完全暂停，而 `setTimeout` 仍在跑（节流到 ≥1s，且活跃的 WS 流量会压制 intensive throttling），回调一路堆积，切回标签的第一帧集中执行，每个都要读 `scrollHeight` 再读 `updateScrollbar` 里的尺寸，两次强制同步布局。加 `scrollBottomRaf` 句柄守卫，同一帧内只留一个。

  3. 隐藏标签里 `scheduleRender` 照常每 100ms 触发 `flushRender`，而 `flushRender` 是整段 `pendingText` 的全量重解析（`marked.parse` → `DOMPurify.sanitize` → `decorateCodeBlocks`），后台白烧 CPU，还顺带堆出上面那些 rAF 回调。现在 `document.hidden` 时只累积文本、置一个 `renderPendingHidden` 标志，转回前台由 `visibilitychange` 补渲染一次。守卫只能加在 `scheduleRender`，不能加在 `flushRender`：收尾路径（`finishGenerating` / `resume_generating` / `goal_feedback`）直接调 `flushRender` 且随后就清 `pendingText`，加在那里会让后台完成的任务永久丢掉最终文本。

### 优化

- `sendSessionList` 按 mtime+size 缓存每个会话的侧栏字段。侧栏只用到 id / title / updated / hasUnread / agent / group / claudeSessionId，但会话文件里 `messages` 占体积的 99%，每次 `list_sessions` 都要全量 `JSON.parse` 一遍 —— 本机 40 个会话实测 47.20ms 的同步阻塞，而这个函数在每轮任务 `done`、导入、重命名、归组、以及每次标签转回前台时都会被调。缓存后 0.10ms。`isRunning` 只存在于内存（`activeProcesses`），不进缓存、每次实时计算；会话文件被删时同步剔除缓存条目，避免 Map 无限增长。

### 验证

- 逐条核对了改动的安全性：标签切后台不发 `detach_view`，`entry.ws` 始终有效，`pendingText += msg.text` 在 `scheduleRender` 守卫之前执行，`tool_start` / `tool_end` 本来就直接改 DOM 不走 `scheduleRender`。
- `sendSessionList` 缓存在独立副本上验过三种边界：`hasUnread` 经 `atomicWriteJson` 翻转后立即失效 ✓、等长标题改名（size 不变）靠 `mtimeMs` 的亚毫秒精度识别 ✓、删除会话后缓存条目被剔除 ✓。
- `node --check` 两个改动文件通过；`npm run regression` 因缺 `sqlite3` 仍跑不起来，且该套件不覆盖前端渲染与会话列表。
- 本机无浏览器，切标签的实际卡顿改善程度未做实测，上述规模数字来自对真实会话文件的静态统计。
- 生效前提：本笔改了服务端（`server.js`），必须重启服务进程；前端另需硬刷新（静态资源 `?v=` 已打到 `1.5.1-my.17`）。

## 分叉 v1.5.10

### 修复

- 上下文压缩正好发生在一轮对话开头时，压缩摘要会顶着灰底、全文平铺在这一轮的**最后**，刷新页面后才变成折叠卡片并回到这一轮**之前**。根因在 `lib/agent-runtime.js` 的 `case 'user'`：CLI 把摘要作为 `type:'user'` 事件吐出来，而 stdout 上的 `isSynthetic` 是 `isMeta || isVisibleInTranscriptOnly || isCompactSummary` 合并后的结果，不透传具体来源，于是摘要被当成 hook 反馈发了 `kind:'hook_feedback'`，前端 `appendSystemMessage` 把它追加到消息列表末尾。刷新走的是另一条通道——`parseJsonlToMessages` 认 jsonl 里的 `isCompactSummary`、给出 `kind:'compact-summary'`，由 `buildCompactSummaryElement` 渲成折叠块，所以同一条内容两次看到的位置和样式都不一样。

  现在实时通道按内容分流：命中 `COMPACT_SUMMARY_PREFIX`（`This session is being continued from a previous conversation`）的发新的 `kind:'compact_summary'`，前端复用同一个 `buildCompactSummaryElement`；命中 `isInjectedClaudeUserEntry` 的 caveat / `<system-reminder>` / local-command 回显直接丢弃——此前它们同样会变成一个灰色系统气泡，只是不如摘要那么显眼；剩下的才当 `hook_feedback` / `goal_feedback`。`claudeUserEventText` 同时接受裸字符串和 text block 数组两种 content 形态，同一字段在不同 CLI 版本里两种都出现过。

- 最后一次工具调用停在「灰点闪烁未完成」的状态，且卡片挂在 agent 气泡下方，刷新后才变成完成态并跑到气泡上方。根因同样在 `case 'user'`：`tool_result` 只出现在 `type:'user'` 事件里（该事件另带 `tool_use_result` 字段），而原代码在 `case 'assistant'` 的 content 里找它，`case 'user'` 又因为 `!isSynthetic` 提前 break——`tool_end` 从来没发出去过。平时看不出来是因为 `FOLD_AT=3` 的折叠组把卡片藏了起来，只有本轮工具少、没凑够一组时才裸露出那个闪烁的小点。顺带 `entry.toolCalls[].result` 也一直是空的，翻历史时展开工具卡片看不到 Output；修好后这部分开始落盘，`sessions/*.json` 会相应变大（单条上限仍是 2000 字符）。

  `tool_result` → `tool_end` 抽成 `emitClaudeToolEnd`，`user` 与 `assistant`（旧版 CLI 形态）两处共用。位置差异另修：流式侧收尾时若已折叠成组，把 `.msg-tools` 提到 `.msg-text` 前面，与历史重建的 `bubble.insertBefore(group, bubble.firstChild)` 对齐；没折叠时两边都留在文本下方，仍然一致。系统消息也不再无条件 append——`insertBeforeStreaming` 在存在 `#streaming-msg` 时插到流式气泡之前，这才是刷新后历史里的位置。

### 验证

- 用真实 `sessions/*-run/output.jsonl` 全量重放 `processClaudeEvent`：44 个 `tool_use` / 43 个 `tool_result`（全部在 user 事件里，assistant 事件里 0 个）的会话发出 44 个 `tool_start` + 43 个 `tool_end`，`toolCalls` 里 43 条 `done` 且 `result` 非空——缺的那个是重放时仍在跑的工具；另一个 31/31 的会话完全对齐。前一个会话恰好含一次压缩，其唯一的 synthetic user 事件产出 1 个 `compact_summary`、0 个 `hook_feedback`。
- 针对 `case 'user'` 的 7 组形态断言全绿：tool_result 置 `done`/`result` 并发 `tool_end`、字符串与 block 数组两种摘要都识别、`<system-reminder>` 与 `isMeta` caveat 丢弃、`Stop hook feedback:` 仍走 `goal_feedback`、普通 hook 文本走 `hook_feedback`、非 synthetic 文本不产生任何输出。
- `node --check` 三个改动文件通过；`npm run regression` 因缺 `sqlite3` 仍在建表阶段就跑不起来，且该套件不覆盖事件归一化。
- 本机无浏览器，折叠组提到文本上方之后的视觉效果未做实测。
- 生效前提：本笔改了服务端（`lib/agent-runtime.js`、`server.js`），必须重启服务进程；前端另需硬刷新（静态资源 `?v=` 已打到 `1.5.1-my.16`）。

## 分叉 v1.5.9

### 新增

- 用户与 agent 的气泡旁多一枚 11px 的分钟级时间（钉钉风格）：用户消息在气泡左下角，agent 消息在气泡右下角。鼠标悬停显示带日期的完整时间——只有 `HH:MM` 的话，回看几天前的会话分不清是哪天。

  时间元素是 `.msg` 的第三个 flex 子节点（`align-self: flex-end`），不进 `.msg-bubble`：气泡里是 markdown/工具卡片/附件的渲染结果，塞进去要么被 `p:last-child` 之类的排版规则影响，要么被会话内搜索当成对话内容高亮。左右位置不用写方向判断——`.msg.user` 本身是 `row-reverse`，同一份 DOM 顺序自然得到「用户在左、agent 在右」。同时把 `.msg-time` 加进 `SEARCH_SKIP_SELECTOR`，否则搜数字会命中一堆时间戳。

  数据全部来自已有的 `message.timestamp`（服务端各处 push 消息时早就在写，只是前端没用过），没动服务端也没动会话文件格式。导入的会话里该字段可能是 `null`，此时不渲染，也不占位。

  流式气泡的时间在 `startGenerating` 就打上（用本地时刻），`finishGenerating` 再用 `setMsgTimeText` 原地校准一次。两段都需要：若只在收尾插入元素，气泡会在每轮输出结束时被挤窄一次、正文重排；若只在开始打时间，服务端存的是进程收尾时刻的 `timestamp`，刷新页面后时间会往后跳。`HH:MM` 定宽，校准不改变布局。

### 验证

- 从 `public/app.js` 抽出真实的 `setMsgTimeText` / `buildMsgTimeElement` / `createMsgElement`，在最小 DOM stub 下跑 24 条断言全绿：零填充 `09:05`、title 带日期、时间是 `.msg` 直接子节点且在 bubble 之后、不落进气泡正文、ISO 串与毫秒数都认、`null`/空串/非法值都不渲染、system 消息不带时间、附件路径不受影响、收尾校准只改文本不改节点数；外加调用点与 `SEARCH_SKIP_SELECTOR` 的静态核对。
- `node --check public/app.js` 通过。
- 本机无浏览器，真实页面里的视觉位置与各主题下的对比度未做实测；`npm run regression` 因缺 `sqlite3` 仍跑不起来，且该套件只覆盖服务端行为。
- 生效前提：本笔只改前端静态文件，不必重启服务进程，硬刷新即可（静态资源 `?v=` 已打到 `1.5.1-my.15`）。

## 分叉 v1.5.8

### 修复

- 上翻浏览对话历史时，只要最新一轮还在输出，视口就被反复拽回页面底部，没法安静看完一段旧内容。根因是 `scrollToBottom()` 无条件把 `scrollTop` 推到 `scrollHeight`，前端完全没有「用户正在上翻」这个状态；流式期间 `text_delta` → `scheduleRender` → `flushRender` 每 100ms（`RENDER_DEBOUNCE`）就调一次，每个 `tool_start` 再加一次，于是一秒能被拽回十次。

  现在由 `stickToBottom` 一个标志决定要不要跟随，`scrollToBottom(force)` 在未贴底且非强制时直接返回。关键是这个标志只在 `messagesDiv` 的 `scroll` 事件里更新，而不是在滚动前现场测距：`flushRender` 是先写 `innerHTML` 再滚，此时容器已被新增文本撑开，现场测出的距底距离恒大于 0，24px 容差下会在「跟随 / 不跟随」之间抖动。内容增高本身不触发 `scroll` 事件，所以该标志的语义恰好是「用户最后一次把视口放在哪」，上翻期间稳定为 `false`。容差复用跳转按钮的 `JUMP_EDGE_TOLERANCE`，跟右下角「到底」箭头的显隐判定保持一致。

  跟随与否按语义分流：流式文本、工具卡片、轮次开始、系统消息与错误、外部 CLI 历史增量都尊重该标志；切会话、整区重渲染、用户自己发消息、点「到底」按钮这四类必须落底，走 `force` 并把标志置回 `true`。

  顺带删掉 `imported_messages_replaced` 里原有的局部 `wasNearBottom`——它是同一问题的旧补丁，且因为在 DOM 改动**前**测距，在「用户贴着底、内容刚增高」时会误判为未贴底而中断跟随，现在统一交给 `stickToBottom`。

  `stickToBottom` 声明放在文件顶部的全局状态区而不是 `scrollToBottom` 旁边：后者是提升的函数声明，若在 `let` 语句执行前被同步调用会撞上 TDZ 抛 `ReferenceError`。

### 验证

- `node --check public/app.js` 通过。
- 全文件确认无把 `scrollToBottom` 当回调传递的裸引用（`.then(scrollToBottom)` 之类会意外收到 truthy 实参当 `force`），三处名字命中都在注释里。
- 本机无浏览器，真实页面里的滚动手感未做实测；`npm run regression` 因缺 `sqlite3` 仍在建表阶段就跑不起来，且该套件只覆盖服务端行为。
- 注意生效前提：本笔只改前端静态文件，不必重启服务进程，硬刷新即可（静态资源 `?v=` 已打到 `1.5.1-my.14`）。

## 分叉 v1.5.7

### 新增

- 左侧会话列表里，每个 Claude 会话的标题下方多一行小字（11px 等宽），显示该会话在 Claude CLI 侧的 session id —— 也就是 `~/.claude/projects/<项目>/<id>.jsonl` 的文件名，不是 cc-web 自己的会话 id。

  数据源是 `session_list` 新增的 `claudeSessionId` 字段，而不是 `session_info`：列表本来就在每轮任务 `done`、导入、重命名、归组后被服务端重推，`--resume` 换了 id 也能跟上，不必新增推送通道，也不动会话快照缓存。

  id 行挂在 `.session-item` 上（`flex-wrap` 换行），而不是塞进 `.session-item-main`：后者的宽度还要跟时间戳和操作按钮分，36 字符的 UUID 会被挤断，hover 露出按钮时还会重新折行。宽度不够时整体折行而不是省略号——截断了就没法拿去对 jsonl 文件名。

  id 文本本身不吃点击，点它跟点标题一样是切会话；复制交给行尾一枚 hover 才露出的小按钮（`pointer-events: none` 落在其 svg 上，保证委托判定认得出按钮本身），复制走已有的 `copyTextToClipboard`，在内网 HTTP（非 secure context）下自动降级到 `execCommand`。按钮绝对定位到卡片右侧的内边距区、不占流内宽度：11px 字号下 36 字符的 UUID 约 238px，已经吃满 240px 的内容宽（280 侧栏 − 16 列表 padding − 24 项 padding），按钮但凡占一点宽度就会把 id 挤成两行；id 行本身再向右借 8px 内边距，给字体度量差留出余量。触屏没有 hover，所以移动端跟 ✎/⧉/× 那排一样常显。

  新建会话在首轮跑完前服务端还拿不到 id，此时不渲染这一行；Codex 会话同样不渲染（它是另一套 `codexThreadId`）。

### 验证

- 隔离目录起服务实测 `session_list`：Claude 会话的 `claudeSessionId` 原样透传且不等于 cc-web 侧会话 id，Codex 会话该字段为空串（前端据此不渲染 id 行）。
- 从 `public/app.js` 抽出真实的 `buildSessionItem`，在最小 DOM stub 下跑九例：导入的 Claude 会话出现 id 行且内容是 CLI id 而非 cc-web id、行内同时有 id 文本与复制按钮、运行中会话的「运行中」徽标与 id 行共存、无 id 的新会话与 Codex 会话都不出现该行、id 行位于操作按钮之后（即换行到第二行）、标题仍被转义；点击委托两例——点复制按钮只复制且不 `openSession`，点 id 文本只 `openSession` 且不复制。
- `node --check server.js` / `node --check public/app.js` 通过。本机无浏览器，真实页面里的视觉效果与剪贴板落值未做实测；`npm run regression` 因缺 `sqlite3` 仍跑不起来。
- 注意生效前提：`server.js` 有改动，必须重启服务进程；只刷新浏览器不够（静态资源 `?v=` 已打到 `1.5.1-my.13`）。

## 分叉 v1.5.6

### 修复

- 代码块的 Copy 按钮在内网 HTTP 访问下点了没反应。`navigator.clipboard` 只在 secure context（`https` 或 `localhost`）下存在，而本服务是纯 HTTP、通常从内网 IP 访问，该对象是 `undefined`，`writeText` 直接抛 `TypeError`；原来的 `.then()` 没有 `.catch()`，异常只进控制台，按钮文字和剪贴板都没有任何变化。

  现在优先走 `navigator.clipboard`，不可用（或 reject）时降级到临时 `<textarea>` + `document.execCommand('copy')`。降级必须留在 click 的同步调用栈里，`execCommand` 一旦脱离用户手势就会被浏览器拒掉。复制失败时按钮显示 `Failed`，不再静默。

  与代码块语言无关，此前所有语言的 Copy 都是坏的；同一代码块上的 Preview 按钮一直正常，因为它不碰 clipboard。

### 验证

- 浏览器实测：无语言 fence、显式 `plaintext`、`js`、`python`、`html` 五种代码块的 Copy 均恢复，粘贴内容与块内文本一致，`html` 块的 Preview 不受影响。本机缺 `sqlite3`，`npm run regression` 仍跑不起来。

## 分叉 v1.5.5

### 新增

- 输入框左侧新增模型徽标，常驻显示当前会话的模型与思考强度（`模型 · 强度`），未显式设过强度时显示「默认」。Claude 侧取 `/model` 与 `/effort` 的当前值，Codex 侧从模型名的 `(level)` 后缀里拆出强度；点击徽标等同于 `/model`，可直接改模型和强度。

  服务端下发的 Claude 模型名是 `opus` / `sonnet` / `haiku` 槽位别名，徽标上再用
  `model_options` 带来的 `aliasModels` 还原成真实模型名（已剥 `[1m]` 后缀，与终端
  `/model` 的显示口径一致），槽位名退到 tooltip 里。`aliasModels` 需要等网关响应，
  通常晚于 `session_info` 到达，因此目录到手后会补刷一次徽标。

  导入会话的 `model` 可能为空（终端侧没写模型字段），此时徽标显示「默认模型」，
  只有在欢迎页（没有会话）才整个隐藏。

### 修复

- 会话快照解析漏掉了服务端下发的 `effort` 字段，导致切换会话后前端记录的思考强度被清空（`/effort` 再查才恢复）。

### 验证

- 端到端覆盖 `session_info` 携带 `effort`、`/model <模型> <effort>` 同时回带两项、`/effort` 单独切换、重新 `load_session` 后强度保留，以及 `model_options.aliasModels` 能把槽位名还原成剥掉 `[1m]` 的真实模型名。本机缺 `sqlite3`，`npm run regression` 仍跑不起来。

## 分叉 v1.5.4

### 修复

- Codex `local` 会话不再被隔离到独立的 `CODEX_HOME`。此前浏览器下发的轮次会落入隔离目录下的 rollout，一旦重开浏览器，因原生 `~/.codex` 里没有该轮次而丢失。现取消 `local` 会话的 `CODEX_HOME` 隔离，浏览器下发的轮次直接写入原生 rollout，与 Claude Code 的行为对称。

### 加固

- 导入会话同步新增“更短不覆盖”保护：仅当重新解析得到的消息数不小于既有总数时才替换，避免在 rollout 被截断或原子替换的瞬间读到更短内容、覆盖掉已渲染的消息。

### 验证

- 回归新增护栏用例覆盖上述“更短不覆盖”场景，`npm run regression` 全绿。

## 分叉 v1.5.3

### 修复

- Codex 导入会话现在可以识别真实 rollout 中的 `custom_tool_call` 与 `custom_tool_call_output`，终端通过 MCP/自定义工具产生的调用、完成状态和输出会同步到浏览器。
- 文件监听器现在可以检测 rollout 文件被原子替换、truncate 或 inode 变化，自动从新文件重新读取，避免长时间运行时漏掉后续 CLI 输出。

### 验证

- 回归覆盖 Claude 追加同步、Codex 追加同步、Codex 同长度工具结果更新、`custom_tool_call` 输出、rollout 原子替换、token usage 持久化及本地 rollout/SQLite 删除清理。

## 分叉 v1.5.2

### 修复

- Codex 导入会话现在会与终端 CLI 实时同步

  v1.5.0 的实时同步链路只识别 `claudeSessionId`，监听目标也固定为
  `~/.claude/projects/.../*.jsonl`；Codex 导入会话保存的是 `codexThreadId` 与
  `importedRolloutPath`，因此虽然可以导入快照，却从未启动 rollout watcher。

  现在会按 Agent 选择原生历史源：Claude 继续监听 project JSONL，Codex 监听
  `~/.codex/sessions/.../rollout-*.jsonl`。打开会话时先补齐遗漏内容，打开期间的
  新用户消息、助手回复、工具调用结果和 token usage 会在 400ms 防抖后同步到浏览器。

  Codex rollout 可能在消息条数不增加时补写当前助手消息或工具结果，因此新增了
  “变化后缀替换”协议；纯追加仍沿用原事件以保持兼容。前端只重绘变化位置之后的
  消息，DOM 状态不一致时自动做一次非阻塞重载，避免重复或漏消息。

- 首次导入 Claude/Codex 会话后立即启动 watcher，无需切走再重新打开；切换会话、
  detach、断开连接或删除会话时同步释放订阅。

### 验证

- 隔离回归覆盖 Claude 追加同步、Codex 追加同步、Codex 同长度工具结果更新、
  token usage 持久化及本地 rollout/SQLite 删除清理。

## 分叉 v1.5.1

### 新增

- 模型与思考强度（effort）可切换，候选列表从网关动态获取

  此前 `/model` 只认写死的三个别名（opus / sonnet / haiku），网关上实际可用的
  几十个模型选不到；claude 的 `--effort` 参数则完全没接，思考强度无法调整。

  现在候选列表改为向网关的 `/v1/models` 端点动态获取（5 分钟缓存），过滤掉
  embedding / reranker / OCR 这类无法用于对话的模型，Claude 原生模型排在前面。
  网关不可达时回落到内置别名，选择器始终有内容可用，不阻塞切换。

  `/model` 改为两级联动：先选模型、再选 effort，一次点完；也支持
  `/model <模型> <effort>` 一条命令同时设定。新增 `/effort` 用于只调强度。
  两者的合法值取自 `claude --help` 的权威列表（low / medium / high / xhigh /
  max），另有 `default` 哨兵值用于清除设置、交回 CLI 默认。

  别名仍然可用且优先解析，因此 `/model opus` 的行为不变。未指定 effort 时保留
  会话原有设置，不会被静默重置。`session.effort` 随会话持久化，并跟随
  `session_info` 快照下发，切换会话时前端状态不会残留。

## 分叉 v1.5.0

### 新增

- 导入会话实时同步：终端 CLI 侧产生的消息会实时同步到浏览器端

  从终端 CLI 导入的会话（带 `importedFrom` 与 `claudeSessionId`），正文由
  claude CLI 写入 `~/.claude/projects/<projectDir>/<claudeSessionId>.jsonl`。
  在终端里继续同一个 CLI 会话时，新消息只进 JSONL 不进 cc-web 的会话文件，
  浏览器端因此看不到进度，也无法判断会话是否已完成。现在做两件事：

  - 打开会话时重新解析 JSONL，补齐此前遗漏的消息
  - 会话打开期间监听 JSONL 变更，新增消息实时推送并追加渲染

  实现上复用已有的 `FileTailer`（`fs.watch` + 500ms 轮询兜底），变更后 400ms
  防抖再解析，避免 CLI 高频写入时反复全量解析。同一会话的多个客户端共享一个
  监听器，按订阅计数启停，最后一个订阅者断开时释放。会话正在 cc-web 侧运行时
  跳过同步，正文仍由流式事件推送，不会重复。

  JSONL 是超集：cc-web 侧发出的消息同样会被 CLI 落盘，因此整体重解析可以安全
  覆盖，不会丢失经由 cc-web 产生的内容。合并时按位置回填 `attachments` 等
  cc-web 独有字段。

- 长会话跳转：消息区右下角提供「到最前 / 到最后」圆钮

  长会话里逐屏翻找很费劲。现在只显示可去的方向：处于中间时两枚都在，滚到
  最前只留「到最后」，滚到最后只留「到最前」；内容不足两屏时整组不出现，
  短对话里不干扰。距边缘 24px 内视作已到顶/到底，避免像素级抖动导致闪烁。

  状态计算并入既有的 `updateScrollbar()`，不新增滚动监听。服务端打开会话时
  一次性推完全部历史块，DOM 内即全量消息，跳转只需设 `scrollTop`，不触发额外
  加载。跳转采用瞬时定位而非平滑动画：数百条消息的长距离 smooth 滚动耗时数秒
  且中途难以打断。

### 修复

- 任务完成结果在浏览器端可能完全收不到

  `handleProcessComplete` 判断客户端在线只用了 `!!entry.ws`，没有检查
  `readyState`。socket 已进入 CLOSING/CLOSED 但 `close` 事件尚未触发
  `handleDisconnect` 时（进程退出回调或 2 秒 PID 巡检抢在同一 tick 之前），
  会走进「在线」分支，而 `wsSend` 对非 OPEN 状态是静默丢弃，于是 `done`、
  错误信息、系统消息全部丢失，`background_done` 兜底分支也永不触发。改为
  `!!entry.ws && entry.ws.readyState === 1`，与同一函数内 `shouldAutoCompact`
  等处既有的判活写法保持一致。该值同时用于日志，此前会出现 socket 已失效却
  记为 `wsConnected: true` 的误导。

- 任务完成只通知发起的标签页，其他标签页与设备无感知

  完成结果仅推给 `entry.ws`。现在抽出 `broadcastBackgroundDone()`，在线分支
  推完 `done` 后广播给其余客户端并排除自己，离线分支复用同一实现。前端收到
  `background_done` 时：正在查看该会话则重载，否则刷新会话列表。

## 分叉 v1.4.0

### 新增

- 钉钉机器人通知通道：支持自定义关键词安全设置，可选发送时 @所有人
- `HOST` 配置项：可指定服务监听地址，默认 `127.0.0.1`，设为局域网 IP 即可供内网访问

### 修复

- 修复自建网关/第三方中转场景下会话报 `Not logged in · Please run /login`：
  子进程环境过滤原会删除全部 `ANTHROPIC_*` 变量，导致 CLI 丢失凭据，
  现改为白名单保留 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` /
  `ANTHROPIC_API_KEY` / `ANTHROPIC_CUSTOM_HEADERS`
- 修正登录封禁提示文案：实际封禁时长为 7 天，原文案误写为「永久封禁」

---

## v1.5.1

### 新功能

- **会话分组管理**：左侧会话列表支持分组——点“+ 分组”直接创建（自动命名“分组1、分组2…”，重名自动跳号），点击分组名称即可修改；会话可**拖拽到分组标题**完成归档（手机端无拖拽，每个会话提供“归组”按钮）；点击分组标题可**收起/展开**该分组，收起状态自动记忆；删除分组时会**连同组内全部会话一起删除**，删除前弹确认框并明确显示会话数量
- **Cloudflare API 接入**：设置的开发者配置新增 Cloudflare 卡片（API Token + 域名清单管理）；新增 `/cf` 命令，用自然语言即可让 AI 查询和管理 DNS 解析、域名等（如 `/cf 查看 example.com 的 DNS 记录`）；Token 在界面全程以掩码显示，明文绝不写入聊天记录

### 修复

- **会话时间“集体同秒”**：保存模型配置后，所有会话的“最后活跃时间”会被统一刷新成保存那一刻，导致列表时间和排序全部失真；现已根治，历史被污染的时间也已按各会话最后一条消息恢复
- **任务偶发“秒完成、无回复”**：上一个任务收尾的瞬间若正好发出新任务，新任务的回复可能凭空丢失、界面直接显示完成；现已根治

### 体验改进

- 新建分组、新建 Claude 模板不再弹出浏览器原生输入框（系统样式的那种小窗），改为自动命名后直接打开应用内编辑窗口，与 Codex 的体验一致
- 网页资源加载带版本号，版本更新后浏览器不再使用旧缓存

## v1.5.0

### 新功能

- **`/loop` 定期执行**：让 AI 按设定间隔自动执行任务（如 `/loop 10m 检查部署状态并汇报异常`），间隔从 1 秒到 24 小时；上一轮任务没跑完时自动跳过本轮、不会叠加执行；设置随会话保存，服务重启后自动恢复；`/loop off` 随时停止
- **Codex 支持 `/goal`**：建立并持续维护目标，Claude 与 Codex 双端用法一致

### 修复

- **断线时输入内容凭空消失**：连接闪断的几秒内发送消息，此前会被无声丢弃、界面假装"运行中"随后一切如常消失。现在断线期间内容保留在输入框、聊天区顶部亮起连接状态提示，重连成功后提示自动消失、可立即重发
- **长任务画面卡死十几分钟**：连接闪断会造成输出"黑洞"——任务实际在跑、界面却长时间无显示，任务结束时记录才一次性涌出。现在断线重连后界面会自动补齐缺失内容，实时恢复

### 体验改进

- **连接更稳**：服务端主动保活连接，失效连接秒级发现清理，从源头减少闪断
- **长会话自动压缩（三级保障）**：① 接近上下文上限时提前自动压缩，不打断任务 ② 万一超限，自动压缩并重放你刚才的消息，不再需要手动 `/compact` ③ 压缩过程在页面显示提示（含压缩前后占用变化）
- **任务完成不打断阅读**：回复完成后不再自动滚动到底部、不强制刷新当前会话
- **Codex 会话续接失败自愈**：历史会话因工具记录无法回放而报错时，自动重建上下文并重试本次请求
- **后台会话完成即时可见**：会话列表实时刷新完成状态

## v1.4.0

### 安全加固（5 大目标）

- **鉴权系统现代化**：密码改 scrypt 哈希（`N=16384 r=8 p=1`）+ 16 字节随机 salt；token 改 sha256 指纹存储（绝不落盘原始值），新增 24h 滑动续期 + 7 天绝对过期；改密走 `revokeAllTokens` 原子封装（先空 `tokens.json` → 再写 hash → 签新 token），任意点崩溃都不会出现「密码已改但旧 token 仍可用」
- **改密踢下线**：A 标签页改密后，B 标签页等所有其他已认证 WS 连接立即被关闭（前置 `_ccwebAuthed=false` 防 close race），旧 token 失效，旧 WS 重连时被踢回登录页
- **聊天内容 XSS 纵深防御**：marked 解析 → **DOMPurify sanitize**（fail-closed：未加载时降级 `<pre>escape</pre>`）→ decorateCodeBlocks 用 DOM API 注入 Copy/Preview 受信任 UI；兜底为统一 CSP 响应头（禁止 `unsafe-inline`、`object-src 'none'`、仅允许 cdnjs CDN）
- **客户端 IP 解析加固**：默认**完全不信任** `X-Forwarded-For`（防 XFF 伪造绕过 IP 封禁）；新增 `CC_WEB_TRUSTED_PROXIES` 环境变量，配置后启用「XFF 链 + socket，从右往左跳过可信代理」标准算法；非法 IP token 污染整条 XFF 链时整体丢弃回退 socket
- **HTTP `/api/*` 前置封禁**：被封 IP 调用 API 直接返回 403，不消耗 token 验证算力
- **长期健壮性**：所有 session / config 落盘改走 `atomicWriteJson`（tmp + rename），含密钥的 `dev.json` / `codex.json` / `notify.json` / `auth.json` / `tokens.json` 强制 `0600`；中断按钮改用 `kill(-pid)` 杀**整个进程组**，避免孙子进程变孤儿继续烧 token

### 体验改进

- **WS 重连不打断阅读**：前端 `hasInitialAuthCompleted` 区分「首次鉴权成功」与「重连鉴权成功」，重连不再触发会话列表/历史重载，保留用户当前滚动位置与正在浏览的旧消息

### 文档

- 新增 `docs/ARCHITECTURE.md` 「安全防御层」（8 层纵深防御表 + 兜底）与「前端渲染管线」（marked → DOMPurify → decorateCodeBlocks 流程图）
- 新增 `docs/RUNTIME.md` 「原子写」「中断进程组」「WebSocket 重连与改密踢下线」三节
- 新增 `docs/PROTOCOL.md` 「HTTP 响应头」「/api/* 前置封禁」「客户端 IP 解析」「鉴权握手细节」四节
- 新增 `docs/CONFIG.md` 「客户端 IP 解析（防 X-Forwarded-For 伪造）」整节
- 更新 `README.md` / `README.en.md`：Nginx 反代示例补 `X-Forwarded-For $remote_addr` 清洗行 + `CC_WEB_TRUSTED_PROXIES` 配置说明

### 测试

- `scripts/regression.js` 新增 7 项独立断言模块：改密原子失效集成、token 迁移单元、CSP + DOMPurify + 无内联 onclick、WS 重连不重渲染、原子写 + 进程组 kill + 旧 token 拒绝、XFF 纯函数 8 case、IP 封禁 trusted_proxies 场景

## v1.3.1

### 新增

- Codex 模型配置：支持通过配置动态管理可选模型
- 浏览器标签页：新增站点 favicon

### 修复

- 修复长时间运行服务中的内存泄漏风险
- 修复新建会话时本地目录输入与选择状态不同步的问题
- 修复 Claude 认证 token 处理异常的问题

## v1.3.0

### 新增

- 开发者配置：新增 SSH 主机管理（支持密钥/密码认证），新增 /ssh 命令便捷连接远程主机
- 开发者配置：新增 GitHub Token 与仓库管理，新增 /github 命令快速提交仓库
- 设置面板：统一 Claude 与 Codex API 配置到同一面板
- 设置面板：新增"本地配置"模板化机制，支持读取/快照/恢复本地 API 配置
- 新建会话：新增"本地任务/远程任务"选择，支持固定目录和 SSH 远程主机

## v1.2.12

### 修复

- 修复 Claude opus/sonnet 会话在切换自定义 API 模板后因模型名 `[1m]` 后缀不匹配导致 403 报错的问题
- 修复编辑模板模型名或删除模板后，已有会话的模型名无法正确重映射的问题

## v1.2.11

### 改进

- Claude 默认设置为 1M 上下文（opus / sonnet 自动使用 `[1m]` 模型，haiku 保持不变）

## v1.2.10

### 改进

- 实现与原生 claude code / codex cli 一致的 `/init` 功能

## v1.2.9

### 新功能

- **通知 AI 摘要** — 任务完成时调用 Claude API 生成摘要内容推送，支持正常完成/异常/上下文压缩等多种情况分类，摘要 API 凭证可独立配置或复用活跃 Claude 模板/Codex Profile，各渠道按字符限制自动截断，摘要失败时降级为原始信息
- **通知配置收进二级菜单** — Claude 和 Codex 设置面板中的通知区域改为 nav-card 入口，点击进入独立子页，与主题设置风格统一

## v1.2.8

### 新功能

- **Codex 双 Agent** — 新建会话时可选 Claude 或 Codex，共享后端内核，侧边栏按 Agent 隔离
- **图片上传** — 拖拽 / 粘贴 / 附件按钮上传图片，客户端自动压缩，单条消息最多 4 张
- **主题系统** — 新增 CoolVibe Light 等多套主题，设置中一键切换
- **Codex 本地历史导入** — 导入 `~/.codex/sessions/` 下的会话历史
- **隔离式回归脚本** — `npm run regression` 使用 mock CLI 在临时目录中校验主路径

### 改进

- 会话加载增加遮罩与热缓存，减少切换卡顿
- 移动端侧栏支持右滑唤起 / 左滑关闭
- 后端 spawn 与事件解析拆分为独立模块

### 修复

- 切后台再切回时运行中内容短暂消失
- 移动端附件按钮、新会话按钮比例失调

## v1.2.7

- 导入本地 CLI 会话（`~/.claude/projects/`），可续接历史对话
- 新建会话时指定工作目录
- 设置面板新增「检查更新」

## v1.2.6

- 工具调用超过 5 个时自动折叠
- 模板编辑弹窗支持拉取上游模型列表
- AskUserQuestion 选项预览区
- 自定义滚动条，会话历史分批渲染
- 修复配置文件写入竞争导致的随机 401
- 修复流式输出与工具调用 UI 共存时的覆盖问题
- 删除会话时同步清除本地 CLI 历史

## v1.2.3

- 模型配置系统：local / custom 两种模式，支持多 API 模板切换

## v1.2.2

- `/compact` 对齐 Claude Code 原生压缩策略
- 上下文超限时自动压缩并重放失败请求

## v1.2.1

- 修复 AskUserQuestion 交互选项不显示的问题
- 点击选项快捷填充到输入框

## v1.2

- 修复长代码块导致页面横向溢出
- 移动端回车改为换行，发送改为按钮触发

## v1.1

- Windows 环境兼容支持
