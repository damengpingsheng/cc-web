# Antigravity (`agy`) 集成评估与实施方案

> 目标：在保持 `cc-web` 现有「无数据库文件持久化 + detached 单轮子进程 + `output.jsonl` 流式 tail」架构不变的前提下，将本机团队托管版 Antigravity CLI（`/opt/antigravity/bin/agy`，基线版本 `v1.5.12`）作为与 Claude Code、Codex 并列的第 3 个原生 Agent 接入。

## 1. 可行性评估结论

### 1.1 总体判断

**完全可行，工程改动集中且风险可控（MVP 一期预计新增/修改约 450～600 行，无需重构底层进程管理与 WebSocket 主干协议）。**

当前环境存在两种使用反重力的方式，定位不同：

1. **仅复用远端模型（现状已支持，零改动）**：由现有的 Claude CLI 或 Codex CLI 经公司网关（`apirouter` / `llmproxy`）调用 `gemini-4-carbon`、`gemini-4-hydrogen` 等模型。局限在于受 Responses/Messages 协议转换约束，工具执行在桥接侧受限，无法使用 `agy` 原生的 `subagent` / `swarm` / `workflow`、多模态 `view_file` 及 `/opt/antigravity` 随包托管配置。
2. **原生接入 `agy` CLI（本方案目标）**：由 `cc-web` 直接拉起 `/opt/antigravity/bin/agy` 子进程，完整保留 `agy` 的工具链、子 Agent 编排、工作区沙箱与团队技能体系。

### 1.2 接口方案选型

| 候选接口 | 运行方式 | 与 `cc-web` 匹配度 | 选型结论 |
| --- | --- | --- | --- |
| `agy --print` + `stream-json` | 单轮 detached 子进程，stdin 喂入单条 NDJSON，stdout 落盘 `output.jsonl` 由 `FileTailer` 推送 | **极高**：完全复用 `server.js` 的进程守护、断线重连、`recoverProcesses` 恢复和进程组 `kill(-pid)` | **采用**。实测 `agy` print 模式自带后台任务排空等待（`waiting for background task(s) to finish`），不会因主回答先生成而提前杀死后台子任务 |
| `agy acp`（JSON-RPC stdio） | 常驻或 `--process-per-session` 双向 RPC 进程 | **低**：`server.js` 重启后 stdio 管道断开，无法按 PID + `output.jsonl` 恢复在途任务 | **不采用**。需单独维护常驻进程池与第二套状态机，收益低于维护成本 |
| Python SDK (`google-antigravity`) | Python 异步上下文管理器调用底层二进制 | **不适用**：`cc-web` 为纯 Node.js 无框架服务 | **不采用**。额外引入跨语言桥接层 |

---

## 2. `agy` (`v1.5.12`) 协议实测与适配契约

以下契约均基于本机 `/opt/antigravity/bin/agy` `v1.5.12` 实测确认，存在多处与 Claude Code / Codex CLI 不同的细节，编码时必须严格按本节实现。

### 2.1 三后端核心能力对照

| 维度 | Claude (`claude`) | Codex (`codex`) | Antigravity (`agy`) |
| --- | --- | --- | --- |
| 默认可执行文件 | `CLAUDE_PATH` (`claude`) | `CODEX_PATH` (`codex`) | `AGY_PATH`（优先 `/opt/antigravity/bin/agy`，回退 `agy`） |
| 会话续接字段 | `session.claudeSessionId` | `session.codexThreadId` | `session.agyConversationId` |
| 续接参数 | `--resume <id>` | `exec resume <id> -` | `--conversation <id>` |
| `default` 权限模式 | `--permission-mode default` | `--full-auto` | `--mode accept-edits` |
| `plan` 权限模式 | `--permission-mode plan` | `-s read-only` | `--mode plan` |
| `yolo` 权限模式 | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` |
| 思考强度参数 | `--effort <lvl>` | `-c model_reasoning_effort="<lvl>"` | 模型与 effort 分开配置，由 cc-web 合成 `<family>-<effort>` 后缀（如 `gemini-4-carbon-high`、`gemini-helium-medium`）；不单独传 `--effort` |
| 附件传递方式 | `--input-format stream-json` + base64 image block | `--image <path>` | `--add-dir <attachmentsDir>` + prompt 内附绝对路径（由 `view_file` 读取） |
| 用量/费用口径 | `result.total_cost_usd`（美元费用） | `turn.completed.usage`（Token 计数） | `step_update.usage` 按步累加（`result.usage` 是整个会话累计值，不用于本轮） |
| Print 模式 `/compact` | 原生支持 | 原生支持 | **不支持**（会被当作普通用户提问消耗 Token） |

### 2.2 启动参数与 stdin 投喂规范（防坑重点）

1. **`-p` 参数解析陷阱**：
   `agy` 使用 Go `flag` 解析，`-p` / `--print` 必须携带字符串值。
   - 错误写法 1：`agy -p --output-format stream-json` —— 会把 `"--output-format"` 吞作 prompt 文本。
   - 错误写法 2：默认文本输入下传 `agy --output-format stream-json -p=""` —— 直接报 `Error: empty prompt` 并以退出码 1 结束。
2. **标准无长度上限投喂方式**：
   无论是否带附件，统一使用 `pipe` 模式向 `stdin` 写入单行 `stream-json` 消息后立即 `stdin.end()`，避免长文本触发系统 `ARG_MAX` 或在 `ps` 参数中泄漏对话内容：

   ```text
   agy --input-format stream-json --output-format stream-json -p="" \
       [--conversation <agyConversationId>] \
       [--model <modelId>] \
       [--effort <effort>] \
       [--add-dir <attachmentsDir>] \
       <modeFlags>
   ```

3. **stdin 单行 NDJSON 输入结构**：
   注意顶层判别键为 `"event": "user"`（Claude CLI 为 `"type": "user"`），且 `content` 数组元素仅支持 `{"type": "text", ...}`：

   ```json
   {"event":"user","message":{"content":[{"type":"text","text":"用户消息正文（如有附件则在末尾附本地文件绝对路径说明）"}]}}
   ```

### 2.3 stdout `stream-json` 事件映射规范

`agy` 输出三类顶层事件（`event: "init" | "step_update" | "result"`），`processAgyEvent(entry, event, sessionId)` 映射规则如下：

1. **`event === "init"`**
   - 样本：`{"event":"init","conversation_id":"4dfec90e-...","init":{"model":"gemini-4-hydrogen-low","cwd":"...","permission_mode":"always-proceed"}}`
   - 动作：提取顶层 `event.conversation_id`，当会话尚未绑定或处于新建上下文轮次时写入 `session.agyConversationId` 并 `saveSession(session)`。

2. **`event === "step_update"`（按 `step_update.step_type` 分流）**
   - **`step_type === "agent_response"`**：
     - 若含非空 `text_delta`：调用 `appendRuntimeTextSegment`、`appendFullText`，并向前端发送 `{ type: 'text_delta', text: step.text_delta }`。
     - 若含非空 `thinking_delta`（二期可选）：可聚合为思考折叠块或忽略，不混入正文 `fullText`。
   - **`step_type === "tool"`**：
     - 实测样本（开始）：
       `{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la docs"}}}}`
     - 实测样本（结束）：
       `{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.045,"tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la docs"},"output":"..."}}}`
     - **关键主键规则**：`agy` 工具事件不带独立 `tool_call_id`，同一工具调用的开始与结束共享同一个 `step_index`。适配器需合成稳定 ID：`const toolUseId = \`agy_step_${step.step_index}\``，并在 `entry` 上维护 `agySeenToolSteps` 集合防止重复推 `tool_start`。
     - `state === "ACTIVE"`：对 `step.tool_info?.parameters` 执行 `sanitizeToolInput`，记入 `entry.toolCalls` 并推送 `tool_start`（若 `tool_name === "run_command"`，可附带 `kind: 'command_execution'` 以复用前端命令卡片样式）。
     - `state === "DONE"`：截取 `String(step.tool_info?.output || '').slice(0, 2000)`，标记对应 `tc.done = true` 并推送 `tool_end`。

3. **`event === "result"`**
   - 样本：`{"event":"result","result":{"conversation_id":"...","status":"SUCCESS","response":"...","duration_seconds":12.16,"num_turns":1,"usage":{"input_tokens":19218,"output_tokens":855,"thinking_tokens":788,"cache_read_tokens":14198,"total_tokens":20073}}}`
   - **Token 统计口径（防漏算重点）**：
     `result.usage` 是 CLI 从会话创建起累计的用量，不是本轮值，不能用来算本轮速度。每一步的增量在 `step_update.step_update.usage` 里（`state: "DONE"` 时带 `input_tokens` / `cache_read_tokens` / `output_tokens` / `thinking_tokens` / `total_tokens`），按 `step_index` 保存最新值后求和得到本轮用量，`usageSource=agy_step_usage`。
     实测 `input_tokens` 仅为**未命中缓存的新增输入 Token**，不含 `cache_read_tokens`（例如某步 `input_tokens: 2966`、`cache_read_tokens: 14198`，实际总输入为 `17164`）。为与 Codex 的 `session.totalUsage`（`inputTokens` 含缓存、`cachedInputTokens` 单独列出）保持同一展示口径，按以下公式换算：
     - `addedCached = usage.cache_read_tokens || 0`
     - `addedInput = (usage.input_tokens || 0) + addedCached`
     - `addedOutput = (usage.output_tokens || 0)`（注：`output_tokens` 已包含 `thinking_tokens`，不可重复相加）
     累加本轮用量后合并进 `session.totalUsage`，并推送 `{ type: 'usage', totalUsage: session.totalUsage }`。`result.duration_seconds` 同样是会话累计时长，不用于本轮速度，本轮速度按进程墙钟计算。
   - **错误捕获**：当 `result.status !== "SUCCESS"` 或存在 `result.error` / `result.finished_reason === "error"` 时，将错误信息写入 `entry.lastError`，交由 `handleProcessComplete` 统一格式化提示。

### 2.4 企业网关路由与并发锁优化

1. **会话级网关切换**：
   团队托管的 `/opt/antigravity/bin/agy` 包装脚本在加载 `/opt/agents/load-env.sh` 后，若检测到 `~/.agents/apirouter.env` 存在且无 `~/.agents/use-llmproxy-gateway`，会无条件把 `AGY_LLM_GATEWAY_URL` 与 `AGY_LLM_GATEWAY_API_KEY` 覆盖成 `apirouter`。因此：
   - `agy` 无需经过 `codex-api-proxy`（直接走网关的 OpenAI Chat Completions 兼容端点 `{base}/v1/chat/completions`）。
   - 当会话显式选择 `apirouter` / `llmproxy` / `mm_magpie` 上游时，`buildAgySpawnSpec` 在检测到默认包装路径 `/opt/antigravity/bin/agy` 且真实二进制 `/opt/antigravity/cli/current/bin/agy` 存在时，直接拉起真实二进制并补齐 `AGY_LLM_GATEWAY_HEADERS`、`AGY_LLM_GATEWAY_MODELS`、`AGY_LLM_GATEWAY_TIER_*`、`AGY_CLI_AUTO_COMPACT_OVERRIDE`、`AGY_CLI_DISABLE_AUTO_UPDATE` 与 `NO_PROXY` 等非路由默认值，防止所选网关被启动脚本改写。
   - 若本机共享网关路由服务（`http://127.0.0.1:18787`，`stateless_route: true` + `0600` `data-token`）在线，三类 Agent 在内置网关模式下优先通过 `/route/<upstream>/<agent>` 转发，统一复用跨网关兼容恢复（含 AGY 发往 `mm_magpie` 时的 `<SYSTEM_MESSAGE>` 折叠）；服务不可达或未配置 token 时自动回退到直连上游。
   - 仅当会话未绑定具体网关（`cli-default`）时，依次回退 `~/.agents/antigravity.env` 与 `/opt/antigravity/bin/agy` 自身的团队默认配置。
2. **跳过重复的用户配置同步锁**：
   `/opt/antigravity/bin/agy` 每次启动默认运行 `python3 /opt/antigravity/libexec/sync-user-config.py` 并竞争 `~/.gemini/antigravity-cli/.team-sync.lock`。在 `cc-web` 中，对 `resume === true`（已有 `agyConversationId`）的轮次默认设置 `env.ANTIGRAVITY_USER_SYNC_DISABLED = '1'`，消除多会话并发锁等待与额外 Python 启动耗时；新建会话首轮保留同步以确保 `~/.gemini/config/mcp_config.json` 与技能目录最新。
3. **环境清理**：
   与 Claude / Codex 一致，子进程 `env` 删除 `CC_WEB_PASSWORD`、`CLAUDECODE`、`CLAUDE_CODE`，并置 `env.CC_WEB_SESSION = '1'`。

### 2.5 模型目录获取策略

优先级从快到慢：
1. 优先读取托管静态配置 `/etc/antigravity/admin_settings.json` 中的 `models.list`（纯本地小文件读取，<1ms，无子进程开销），补齐内置模型可读名称（如 `gemini-4-hydrogen-medium` → `Gemini 4 Hydrogen (Medium)`）。
2. 若 `/etc/antigravity/admin_settings.json` 不存在，异步执行 `agy models`（带 5 分钟成功缓存、短期失败缓存与并发请求合并，且仅在查询 Antigravity 目录或创建/切换 `agy` 会话时触发，避免阻塞事件循环或其他 agent 会话）。
3. 默认模型取目录首项（当前团队基线为 `gemini-4-hydrogen-medium`）；若模型目录不可用，新建会话不预写硬编码模型 ID，交由 `agy` CLI 自行使用默认模型。

---

## 3. 分阶段改造清单

### 3.1 一期（MVP）：完整对话、工具流、模型切换、附件识图与回归测试

#### (1) 配置与环境层

- `.env.example`：新增 `AGY_PATH=/opt/antigravity/bin/agy` 示例说明。
- `lib/gateway-env.js`：补充读取 `~/.agents/antigravity.env` 作为 `agy` 默认网关凭据的兜底来源（不改变现有 Claude/Codex 严格按 `APIROUTER_*` / `LLMPROXY_*` 解析的行为）。

#### (2) 运行时适配层（`lib/agent-runtime.js`）

- 工厂依赖注入新增 `AGY_PATH`、`loadAgyModels`。
- 新增 `buildAgySpawnSpec(session, options)`：
  - 组装 `--input-format stream-json --output-format stream-json -p=""`、权限模式参数、`--conversation`、`--model`；effort 合成为模型 ID 后缀，不再单独传 `--effort`（两者不一致时 agy 会拒绝启动）。
  - 当 `options.attachments` 非空时，提取去重后的附件父目录追加 `--add-dir <dir>`，并在返回规格中标记 `stdinFormat: 'agy-stream-json'`。
  - 按会话网关设置注入 `AGY_LLM_GATEWAY_*` 与 `ANTIGRAVITY_USER_SYNC_DISABLED`。
- 新增 `processAgyEvent(entry, event, sessionId)`，并在 `processRuntimeEvent` 中将二元 `if (entry.agent === 'codex') ... else ...` 改为按 `'claude' | 'codex' | 'agy'` 显式 switch 分派。

#### (3) 服务端核心收敛（`server.js`，消除约 35 处“非 Codex 即 Claude”假设）

切忌零散打 `if (agent === 'agy')` 补丁，先在 `server.js` 抽出统一的 Agent 描述辅助函数：

```js
// 说明性接口契约（非完整实现）
normalizeAgent(value)               // 合法集合扩展为 'claude' | 'codex' | 'agy'
getRuntimeSessionId(session)        // claude -> claudeSessionId, codex -> codexThreadId, agy -> agyConversationId
setRuntimeSessionId(session, id)    // 按 session.agent 写入对应字段
usesTokenUsageAccounting(agent)     // codex / agy 返回 true，claude 返回 false（美元计费）
supportsNativeSlashCompact(agent)   // claude / codex 返回 true，agy 返回 false
resolveDefaultModelForAgent(agent)  // claude -> MODEL_MAP.opus, codex -> resolveDefaultCodexModel(), agy -> resolveDefaultAgyModel()
```

随后逐点更新以下路径：
- `normalizeSession(session)`：初始化 `session.agyConversationId = null`。
- `handleMessage` 子进程拉起段：
  - 分派 `buildAgySpawnSpec`。
  - 当 `agent === 'agy'` 时，`stdin` 始终走 `pipe` 写入 `{"event":"user","message":{"content":[{"type":"text","text":...}]}}\n`；若有附件，将附件路径列表附加在文本末尾提示模型使用 `view_file` 查看。
  - 预防性水位压缩（P2）分支：对 `agent === 'agy'` 直接跳过，不触发 `/compact` 重放。
- 斜杠命令处理（`handleSlashCommand`）：
  - `/model`：`agy` 分支把模型与可选 `effort` 合成目录里实际存在的 `<family>-<effort>`（如 `gemini-4-neon-medium`、`gemini-helium-high`）；该 family 没有的档位回落到模型自带档位并提示。未知模型仍按原样放行。
  - `/effort`：`agy` 分支支持 `low | medium | high | xhigh`（无 `max`），实际通过切换同 family 的模型后缀生效。
  - `/cost`：复用 `usesTokenUsageAccounting(agent)`，展示累计输入/缓存/输出 Token。
  - `/compact`：`agent === 'agy'` 时直接回显系统提示：“Antigravity CLI 非交互模式暂不支持手动 `/compact`，其运行时会在内部自动管理上下文；若需彻底清空历史请新建会话。”（避免误发给模型白烧 Token）。
  - `/init`：`agent === 'agy'` 复用 `buildCodexInitPrompt(session.cwd)` 生成/更新仓库 `AGENTS.md`。
  - `/goal`：与 Codex 相同，将 `/goal` 改写为结构化自治目标提示词驱动多轮续跑。
- `formatRuntimeError(agent, raw, context)`：补充 `agy` 专属错误翻译（找不到 `agy` 可执行文件、`AGY_ERROR` 退出码 `3`、网关鉴权失败、配额限制等）。选择具体网关时，提示会带上本轮 `fixedRoute.gateway`；Google 禁用上游 Antigravity 账号与普通 HTTP 403 单独归类，不再误报为 API Key 或 `~/.agents/antigravity.env` 问题。
- `handleListModels`：当 `agent === 'agy'` 时返回 `loadAgyModels()` 结果，并附带 `agyFamilies`（基础模型 + 该模型实际存在的档位）与 `agyEfforts`（`low | medium | high | xhigh`）。

#### (4) 前端三态适配（`public/index.html`、`public/app.js`、`public/style.css`）

- `public/index.html` 与 `public/antigravity.svg`（或内置 SVG 图标）：在新建会话 / 顶栏 Agent 切换组中加入 `data-agent="agy"` 按钮。
- `public/app.js`（清理约 26 处二元判断）：
  - `normalizeAgent` 识别 `'agy'`。
  - 会话卡片徽标、侧栏计数、详情弹窗中的 Runtime ID 展示增加 `agyConversationId` 分支。
  - 模型选择器：对 `agy` 展示网关模型列表；网关路由下拉框对 `agy` 隐藏或置灰 `proxy-*`（仅保留默认/直连上游，或后台自动将 `proxy-llmproxy` 归一为直连 `llmproxy`）。
  - 用量状态栏：凡 `usesTokenUsage`（`codex` 与 `agy`）统一显示 Token 统计而非 `$0.0000`。
  - 本地会话导入按钮：一期选中 `agy` 时置灰并提示“暂不支持导入本地 Antigravity 会话”（二期开放）。

#### (5) 隔离回归测试（`scripts/mock-agy.js` + `scripts/regression.js`）

遵循 `PROJECT.md` 红线（唯一自动化验证为 `npm run regression`）：
- 新增 `scripts/mock-agy.js`：模拟校验 `-p=""`、`--input-format stream-json`、`stdin` 顶层 `"event":"user"` 结构，按序输出 `init` → `step_update (tool ACTIVE/DONE)` → `step_update (agent_response)` → `result` NDJSON 流，并在传入 `--conversation` 时验证会话续接。
- 在 `scripts/regression.js` 新增断言组：
  1. 新建 `agy` 会话并发消息，断言 `agyConversationId` 落盘、`text_delta` 流式拼接、`agy_step_<n>` 工具卡片闭合、`totalUsage`（含 `cache_read_tokens` 折算）准确。
  2. 第二轮消息断言携带 `--conversation <id>` 与 `ANTIGRAVITY_USER_SYNC_DISABLED=1`。
  3. 带附件消息断言携带 `--add-dir` 且 `stdin` 不含非法 `"image"` block。
  4. 发送 `/compact` 断言秒级返回拦截提示且**未拉起** `mock-agy` 子进程。
  5. Claude 与 Codex 原有全部回归用例零退化通过。

---

### 3.2 二期（增强）：本地历史导入、全文检索与子 Agent 可视化

1. **本地历史会话列表与导入**：
   - 索引源：`~/.gemini/antigravity-cli/conversation_summaries.db`（SQLite `conversation_summaries` 表，含 `conversation_id`、`title`、`preview`、`workspace_uris`、`last_modified_time`、`parent_conversation_id`；过滤 `parent_conversation_id = ""` 只列顶层会话，排除子 Agent 派生会话）。
   - 正文源：`~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`（将 `USER_INPUT` 与 `PLANNER_RESPONSE` 转换为 `cc-web` 的 `messages` 数组及 `toolCalls` 片段）。
2. **上下文水位只读展示**：
   - 在 `lib/context-usage.js` 新增 `estimateAgyContextUsage(transcriptPath)`，倒序读取最后一条 `PLANNER_RESPONSE` 的 `(input_tokens || 0) + (cache_read_tokens || 0)`，仅用于前端状态栏展示当前上下文占用，不触发 `/compact`。
3. **子 Agent 与思考过程渲染**：
   - 解析 `step_update` 中的 `thinking_delta` 与 `subagent_info`（含子会话 `conversation_id` 与角色说明），在前端渲染可折叠的思考过程与子 Agent 进度卡片。

---

## 4. 风险矩阵与应对措施

| 风险点 | 触发条件 | 影响 | 缓解措施 |
| --- | --- | --- | --- |
| 二元分支遗漏导致串改 Claude 状态 | 某处保留 `agent === 'codex' ? ... : claudeLogic` | `agy` 会话误写 `claudeSessionId` 或误调 Claude 模型校验失败 | 一期编码前先用 `rg "=== 'codex'|!== 'codex'|=== 'claude'|!== 'claude'"` 全量清点并替换为显式三分支 helper |
| 网关 URL 路径重复拼接 `/v1` | `APIROUTER_BASE_URL` 末尾带 `/v1` 直接赋给 `AGY_LLM_GATEWAY_URL` | `agy` 请求变成 `/v1/v1/chat/completions` 返回 404 | 在 `buildAgySpawnSpec` 中统一用 `.replace(/\/v1\/?$/i, '')` 归一化网关根地址 |
| 非工作区路径权限拦截 | Headless 模式下读取 `attachments/` 或软链目录 | 工具返回权限拒绝或挂起等待确认 | 附件目录统一追加 `--add-dir`；`default` 模式使用 `--mode accept-edits`，`yolo` 使用 `--dangerously-skip-permissions` |
| 团队部署升级改变 `agy` CLI 行为 | `/opt/antigravity` 升级新版本改动 `stream-json` 字段 | 事件解析漏字段或参数报错 | 解析器对未知 `step_type` 防御性忽略，兜底用 `result.response` 补齐正文（当流式 `fullText` 为空而 `result.response` 非空时回填），并在 `regression.js` 固化协议契约 |

---

## 5. 最小验证清单（上线前门禁）

1. 语法检查：`node --check server.js`、`node --check lib/agent-runtime.js`、`node --check public/app.js` 全部零报错。
2. 自动化回归：`npm run regression` 全量通过（含新增 `mock-agy` 用例及原有 Claude/Codex 用例）。
3. 真机冒烟（连本机 `/opt/antigravity/bin/agy`）：
   - 新建 Antigravity 会话（`gemini-4-hydrogen-low`），完成首轮问答 + 工具调用 + 第二轮续接（核对 `logs/process.log` 中 `resume: true`）。
   - 上传一张本地测试图询问画面内容，确认 `agy` 通过 `view_file` 正常读图回答。
   - 执行 `/cost`、`/model`、`/compact`、中途点击「停止」按钮（确认 `kill(-pid)` 干净回收进程组无残留 `agy` 进程）。
