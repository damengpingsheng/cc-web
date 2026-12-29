# cc-web 竞品亮点调研与集成路线

> 竞品调研：2026-12-09（Codex 会话 `01a259fb-7d80-7941-8a91-a4da8841eab8`）；方案补全与 2026-12-22 复核整理入库。
> 原先保存在临时工作树 `/home/huxiaojie/work_dir/tmp/20261209-cc-web-workbench-research/docs/MULTI_AGENT_WORKBENCH_RESEARCH.md` 的文件因 12-10 会话重放回退到了初稿，本文已补全 12-10 讨论的「任务群自动接力」和「六类能力」内容，并附带 12-22 对代码现状的复核结论。
> 针对**钉钉双向 Bot + A/B 接力**的详细落地设计，见 [DINGTALK_BOT_AND_AB_RELAY_DESIGN.md](./DINGTALK_BOT_AND_AB_RELAY_DESIGN.md)。

## 执行摘要

`cc-web` 已有网页远控、多会话并发、后台脱离浏览器运行、重启恢复和 `/loop` 定时执行。对比 T3 Code、Herdr、Orca、Paseo、Paradev、Conductor 等多 Agent 工作台，最值得补的不是“再多开几个并发进程”，而是：

1. **任务绑定工作区与只读 Diff**：让并发任务有隔离目录（worktree），网页能直接看相对基线 SHA 改了什么，而不是只打开单个文件。
2. **单次跨 Agent 审查与固定 A/B 接力**：先落地人工发起的“把固定版本改动交给另一 Agent 审查”，再复用同一机制跑通「A 设计 → B 实现 → A 审查 → B 返工」。
3. **双向外部 Bot 入口**：把现有单向推送通知升级为企业内部应用 Stream 模式双向 Bot（优先钉钉），手机端直接发任务、查进度和回复人工决策。

---

## 一、竞品亮点对照

样本用于参考不同产品方向，不是市场排名（2026-12-09 官方文档快照）：

| 产品 | 最值得参考的能力 | 官方依据 |
| --- | --- | --- |
| **Orca** | 任务绑定终端和浏览器；diff 行评批量回传；SSH 远端 worktree；多仓 Task Folder；内置 **Bot Group** 与任务转交（`reassign`）；外部 Bot Connectors（飞书/Telegram/Slack/GitHub/Linear 等）；实验性结构化编排 CLI（`worker_done`、任务依赖、决策门） | [行评](https://orca.dev/docs/review/annotate-ai-diff)、[SSH](https://orca.dev/docs/recipes/remote-worktrees)、[Bot Group](https://orca.dev/docs/bots#work-together-in-a-group)、[Connectors](https://orca.dev/docs/bots/connectors)、[编排](https://orca.dev/docs/cli/orchestration) |
| **T3 Code** | 同题多模型独立 worktree；按回合看 diff；跨引擎委派和交接；持久化 Workflows（Labs） | [线程](https://t3.codes/docs/thread-sidebar)、[Diff](https://t3.codes/docs/diffs)、[委派](https://t3.codes/docs/subagents)、[交接](https://t3.codes/docs/portable-handoffs)、[工作流](https://t3.codes/docs/workflows) |
| **Herdr** | 持久终端进程，关界面后接回同一个交互终端；程序主动上报运行/等待状态；Agent 可启动和管理子 Agent | [herdr-core](https://herdr.dev/core/)、[TUI worktree](https://herdr.dev/tui/docs/cli-reference/#worktrees) |
| **Paseo** | 自托管 daemon，桌面/网页/手机/CLI 共用运行端；worktree 钩子；跨主机派发与“实现后交给另一 Agent 审查”用例 | [产品](https://paseo.sh/)、[Worktree](https://paseo.sh/docs/worktrees)、[编排用例](https://paseo.sh/docs/orchestration-workflows#implement-then-review) |
| **Paradev（原 Superset）** | 定时、Webhook、工单或 PR 事件触发 Agent，生成用户稍后可打开接手的工作区 | [产品](https://paradev.com/)、[自动化](https://docs.paradev.com/automations) |
| **Conductor** | 本机独立工作区集中看检查状态；云端 microVM 与多人共享协作 | [工作区](https://www.conductor.build/docs/first-workspace)、[Cloud](https://www.conductor.build/) |
| **Agent Teams AI / Agentrove** | 多 Agent 群聊频道，显示成员状态、任务负责人和依赖，支持多引擎 Agent 共用房间与审查协作 | [Agent Teams AI](https://github.com/777genius/agent-teams-ai)、[Agentrove Channels](https://github.com/Mng-dev-ai/agentrove#channels) |

> 补充：Claude Code 原生 [Agent Teams](https://code.claude.com/docs/en/agent-teams) 虽有共享任务表与成员互发消息，但仅限 Claude 且非交互 `-p` 模式不会创建 teammates，无法直接替代 `cc-web` 跨 Claude / Codex / Antigravity 的服务端编排。

---

## 二、cc-web 已有基础与核心缺口

1. **会话并行已有，但工作区未纳入管理**：新会话支持传 `cwd`，服务端按 `sessionId` 判忙，但 `cc-web` 不知道目录对应的仓库根、分支或基线 SHA；两个会话选同一个 `cwd` 会直接互改文件。现有会话分组仅用于侧栏归类，删分组会连带删除会话，不能拿来当任务群。
2. **文件预览已有，但缺基线 Diff 与行级审阅**：现有 `/api/file-preview` 能看单个文件，但无法直接核对某轮改动相对 `baseSha` 改了什么，也缺少把固定版本改动交给另一 Agent 审查的入口。
3. **后台执行已有，但缺持久化任务关系**：`cc-web` 已有 detached 子进程、`recoverProcesses()` 和无浏览器触发的 `/loop`，但自动续跑状态（`pendingCompactRetries` 等）全在内存里，重启会丢，缺少服务端落盘的跨会话任务状态机与防重复派发记录。
4. **通知推送已有，但缺双向外部 Bot 交互**：现有飞书、钉钉、Telegram 只是单向完结通知，不能在聊天软件里反过来派任务、查状态或回复人工拍板。
5. **远端原生执行与持久交互终端仍缺**：`cc-web` 的“远程任务”是本机 Agent 通过 SSH 操作远端，不是在远端原生运行 Agent；底层的 Claude/Codex/Antigravity 均为单轮退出 CLI，而非可随时接管的持久 PTY。

---

## 三、六类可集成能力与分期路线

| 能力类别 | cc-web 可集成项 | 工程量 | 优先级 |
| --- | --- | --- | --- |
| **1. 工作区管理** | 识别仓库/分支/基线、绑定已有 worktree、单仓新建 worktree（多仓 SDK repo manifest 另行验证） | 小～中 | P1（先绑定与识别，后自动建） |
| **2. 代码审阅** | 网页只读 Git diff、固定版本快照、一键交给另一 Agent 只读审查、行级批注回传 | 中 | P1 |
| **3. 多 Agent 协作** | 固定 A/B 接力流水线（设计 → 实现 → 审查 → 返工）、同题多模型对照；通用自由群聊与 DAG 暂缓 | 中～大 | P1（固定 A/B）/ P3（通用群聊） |
| **4. 双向 Bot 与外部系统** | 钉钉企业内部应用 Stream 双向 Bot（单聊/群聊控会话与人工拍板）；Jira / Gerrit / Jenkins / CT 只读状态卡；受控定时与 Webhook | 中 | P1（钉钉 Bot）/ P2（研发状态卡） |
| **5. 远端与交互终端** | 远端机器原生运行 worker、持久 PTY 接管（或先评估结构化审批通道） | 大 | P3（暂缓） |
| **6. 完整开发环境** | 工作区浏览器预览、多用户权限隔离、云沙箱（microVM） | 大 | 暂不列入 |

---

## 四、2026-12-22 源码复核补注（修正原调研中的 5 处偏乐观判断）

1. **Orca Bot 不只是内置群聊**：包含常驻身份目录、Bot 群聊和外部连接器（Connectors）三部分；做钉钉双向 Bot 时，必须使用企业内部应用 **Stream 模式**（免公网 IP），并且要把 `sessionWebhook` 过期后的 OpenAPI 主动推送一起做掉。
2. **不能直接靠现有内存 Map 和 `/loop` 拼自动接力**：当前 `server.js` 的 `pendingCompactRetries` 等续跑状态重启即丢；好在服务器已是 Node.js `v24.22.3` 并内置 `node:sqlite`，可以直接零依赖落地 SQLite 状态机与派发幂等表。
3. **只读审查不能要求 Agent 写文件或调本地端口，可写阶段也不能只靠解析聊天正文 JSON**：Codex `-s read-only` 会拦写盘和联网，而纯靠正文 JSON 极易误判假完成。因此改为双层回执（可写阶段调用本地 `scripts/ccweb-relay.js` 原子写回执，只读审查阶段校验固定格式代码块，任何异常一律失败即停转 `waiting_human`）。
4. **必须照顾 Claude / Codex / Antigravity 三家 CLI 差异**：三家都是单轮退出进程，运行中不可插话，且自动压缩机制互不对称，编排层只能在整轮彻底结算（`!willContinue`）后再决定下一步，并加返工次数、费用/token 预算和“返工零改动”三道硬保险。
5. **严禁继续撑大单文件**：`server.js`（9,495 行）和 `public/app.js`（12,544 行）已很庞大，新功能必须拆成独立 `lib/*.js` 和 `public/relay-panel.js` 模块。
