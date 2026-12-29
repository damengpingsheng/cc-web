# Agent 运行中上下文大小监控与防超限实施方案

> 目标：在不改动 `cc-web` 现有「无数据库 JSON 持久化 + detached 单轮子进程 + `output.jsonl` 流式 tail」主干架构的前提下，补齐 Agent 单轮长跑（数十至数百次工具调用）期间的上下文大小实时检查、原生自动压缩门控激活与超限前主动熔断续跑能力，彻底避免会话落入「超过网关硬上限后连 `--resume /compact` 都无法发出」的死锁状态。

---

## 1. 背景与故障根因复盘（`5187dd53` 实测链路）

在 Claude 会话 `5187dd53-fb3e-46aa-b288-2eae61396929`（对应 `cc-web` 会话 `e476489f`）中，单轮子进程 `pid=3182527` 连续运行 73 分钟（`09:30:53Z`–`10:44:06Z`），主链执行 **376 次** `tool_use`（`logs/process.log:7005` 显示 `toolCallCount: 200` 是因为 `lib/agent-runtime.js:65` 的 `MAX_TOOL_CALLS = 200` 截断了内存数组），最终报错：

```text
API Error: 400 {"error":{"message":"litellm.BadRequestError: ContextWindowExceededError: litellm.ContextWindowExceededError: Context window exceeded: Got 1021146 tokens, max is 1000000 for model gemini-4-hydrogen."}}
```

随后 `cc-web` 的事后自动 `/compact`（`pid=3403642`、`pid=3418389`）也因 `--resume` 必须先把整份落盘历史发给模型生成摘要，被 LiteLLM 预检直接拦截（`Got 1022514 / 1022785 tokens, max is 1000000`），会话彻底卡死。

结合源码、日志与 `/opt/claude-code/bin/claude.real`（`2.1.311`）反编译核实，导致该死锁共有 **4 个叠加缺口**，缺一不可：

1. **`cc-web` 现有的两道防线都在子进程外部，运行期间完全盲飞**
   - 事前预防压缩 P2（`server.js:5896-5931`、`lib/context-usage.js`）只在 `handleMessage` 准备 `spawn` 前检查一次。`09:29:48Z` 它曾成功把 `241,946` 压到 `14,633`（`logs/process.log:6855`、`5187dd53.jsonl:1126`），但 `09:30:53Z` 拉起 `pid=3182527` 之后长达 73 分钟的工具循环内，`cc-web` 没有任何检查逻辑。
   - 事后兜底压缩 P0（`server.js:3628, 3749-3756`）只在 `handleProcessComplete` 子进程退出后触发；此时落盘历史已突破 `1,000,000` tokens，`/compact` 本身已发不出去。

2. **切换 `gemini-4-hydrogen` 后，Claude Code `2.1.311` 自身的工具循环内自动压缩被门控关停**
   - 同一会话前半程用 `grok-4.7` 时，Claude Code 原生自动压缩曾在工具循环内成功触发过两次（`L372`: `trigger: "auto"`, `preTokens: 167973`；`L682`: `trigger: "auto"`, `preTokens: 168325`）。
   - `~/.claude/settings.json` 未配置 `autoCompactWindow`：
     - `grok-4.7` 配置了 `behavesAs: "claude-opus-5"`（默认无 opt-in 窗口 1M），配合 `CLAUDE_CODE_DISABLE_1M_CONTEXT="1"`（当前窗口 200K `< 1M`），Claude Code 内部 `US()` 返回 `source: "model-default"`（`!== "auto"`），每轮工具调用前的 `Asr()` 正常在 ~`167,000` tokens 触发自动压缩。
     - `gemini-4-hydrogen` 配置了 `behavesAs: "claude-haiku-4-5-20251001"`（固定 200K 模型，`apiContextWindowWithoutOptIn = 200000`、`longContextWindowWithoutOptIn = 0`），`US()` 落入兜底分支返回 `source: "auto"`。在 `Asr()` 中命中门控：
       ```js
       function qhe(e, n) { return US(e, n).source !== "auto"; }
       if (T$() && !qhe(n, r) && !S) return false;
       ```
       本地 CLI 会话 `T$() === true` 且 `qhe() === false`，导致整个 73 分钟工具循环里原生阈值压缩每一步都直接返回 `false`，退化为「等上游报 200K prompt-too-long 再被动压缩」——而 `apirouter` 上 `gemini-4-hydrogen` 实际放到 1M 才报错，等报错时已无余量执行 `/compact`。

3. **单看 `assistant.message.usage` 会被内存态 microcompact 欺骗，漏掉落盘 JSONL 的真实膨胀**
   - `5187dd53.jsonl` 在 `L1126`（`09:30:52Z` 压缩后 `14,633` tokens）到 `L3013` 之间没有发生过任何 `compact_boundary`，但模型上报的 `usage` 却在内存态清缓存/microcompact 作用下发生过两次断崖回落：
     - `L1579 -> L1580`：`266,998 -> 37,843` tokens（`cache_read_input_tokens: 0`）
     - `L2397 -> L2398`：`511,844 -> 45,677` tokens（`cache_read_input_tokens: 0`）
   - 因此报错前最后一条成功记录 `L3013` 的 `usage` 看起来只有 `4,821 + 475,037 = 479,858` tokens，但 `L1126` 之后**落盘主链**实际已累积 **998 个节点、`2,986,019` 字符**（其中 `tool_result` 占 `2,760,151` 字符），全量请求与 `--resume /compact` 读取完整历史段时直接达到 `1,021,146` / `1,022,514` tokens。
   - **关键设计推论**：运行中监控绝不能只看流式事件里的 `message.usage`，必须同时监控「自上次 `compact_boundary` 以来的落盘未压缩段字节数 / 估算 token 数」。

4. **`lib/context-usage.js` 存在 `0` 值误信、旁支未过滤与越过 `compact_boundary` 扫描三个缺陷**
   - `sumUsageTokens`（`lib/context-usage.js:28-38`）允许 `input_tokens: 0` 返回 `total = 0`，既会把 `<synthetic>` 报错条目（`L3037`、`L3067`）当成 `0` tokens，也会把 `gemini-4-hydrogen` 正常工具调用条目（如 `L778`、`L2356`、`L2389`、`L2395`、`L3010` 均为 `isSidechain: false` 且 `usage` 全 `0`）当成 `0` tokens，导致 P2 直接放行。
   - 倒序扫描未过滤 `isSidechain === true`，也未在遇到 `compact_boundary` 时停下（若刚完成 `/compact` 且服务重启清空了内存 `preemptCompactGuard`，倒序扫描会越过 `compact_boundary` 读到压缩前的旧大数字）。

---

## 2. 总体方案：三层纵深防御

方案完全建立在 `cc-web` 现有 `FileTailer` + `processRuntimeEvent` + `handleProcessComplete` 状态机之上，不引入常驻守护进程或数据库：

| 防线层级 | 作用位置 | 解决的问题 | 对在途任务的影响 |
| --- | --- | --- | --- |
| **第 1 层：显式激活 Claude 原生运行中压缩门控** | `lib/agent-runtime.js` (`buildClaudeSpawnSpec`) | 消除 `behavesAs: haiku` 或未知别名落入 `US().source === "auto"` 导致工具循环内不压缩的问题 | **零中断**：由 Claude Code 在工具循环迭代间隙原地压缩并继续当前任务 |
| **第 2 层：`cc-web` 运行中双指标巡检与安全边界熔断续跑** | `lib/agent-runtime.js` + `server.js` (`FileTailer` / 心跳 / `handleProcessComplete`) | 兜底原生压缩未触发、单次超大 `tool_result` 冲顶、或「内存 `usage` 低但落盘 JSONL 已逼近 1M 硬上限」问题 | **优雅中断 + 自动续跑**：等待在途工具收尾后发 `SIGINT`，保存已完成进度，自动执行 `/compact` 后无缝续跑未竟任务 |
| **第 3 层：加固 `lib/context-usage.js` 估算器** | `lib/context-usage.js` + `server.js` P2 入口 | 修复 `0-usage`、旁支记录、越过 `compact_boundary` 倒扫，并把「未压缩段字节估算」纳入启动前检查 | **事前拦截**：下一轮 `spawn` 前准确识别真实上下文体积 |

---

## 3. 分模块详细设计

### 3.1 第 1 层：`buildClaudeSpawnSpec` 注入 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`

**修改文件**：`lib/agent-runtime.js`（`buildClaudeSpawnSpec`，约 `152-259` 行）

1. **原理（基于 `/opt/claude-code/bin/claude.real` `US()` 实测）**：
   `US(e, n)` 优先读取环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`（经 `U3t()` 解析，合法范围 `100000`–`1000000`），一旦存在立即返回 `{ window: Math.min(contextWindow, configured), configured, source: "env" }`。`source: "env"` 使 `qhe(n, r)` 恒为 `true`，彻底绕开 `behavesAs` 模型分类差异。
2. **注入规则**：
   - 若宿主机进程环境已显式设置 `process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` 或 `process.env.DISABLE_AUTO_COMPACT`，尊重外部配置不覆盖。
   - 若用户通过 `CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW` 指定了数值（`0` 表示关闭注入），按该值注入。
   - 默认按会话模型标签推断目标压缩窗口：
     - 模型名匹配 `/1m/i`（且当前未设置 `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`）：注入 `"800000"`（预留 200K 安全缓冲，防落盘膨胀冲过网关 1M 线）；
     - 其余常规模型（含 `grok-4.7`、`gemini-4-hydrogen` 等网关别名）：注入 `"200000"`（Claude Code 内部按 `200000 - 20000 - 13000 = 167000` 在工具循环内自动压缩）。
   - 同时写入 `spawnSpec.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW`（及 `spawnSpec.settingsEnv`，若启用了 `settingsPath`），保证脱离终端环境一致生效。

---

### 3.2 第 3 层：重写并扩展 `lib/context-usage.js`

**修改文件**：`lib/context-usage.js`

将单一的「找最后一条 usage」升级为同时返回 **API 上报 token** 与 **当前未压缩段字节估算 token** 的纯函数组，保持零副作用、读取失败返回 `null` 的契约不变。

#### 3.2.1 过滤与扫描规则修正

```js
const BYTES_PER_TOKEN_CONSERVATIVE = 3.0; // 5187dd53 实测 2,986,019 chars ≈ 946k tokens (3.15 B/tok)，取 3.0 保守上界

function isValidMainChainAssistantUsage(entry) {
  if (!entry || entry.type !== 'assistant') return false;
  if (entry.isSidechain === true) return false;
  if (entry.isApiErrorMessage === true) return false;
  if (entry.message?.model === '<synthetic>') return false;
  return true;
}

function sumUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = Number(usage.input_tokens);
  if (!Number.isFinite(input) || input < 0) return null;
  let total = input;
  for (const key of ['cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  // 关键修复：total === 0 在网关别名模型（如 gemini-4-hydrogen）与 <synthetic> 错误行中均代表无效占位，绝不能当作 0 tokens
  return total > 0 ? total : null;
}
```

#### 3.2.2 新增 `inspectClaudeTranscriptContext(jsonlPath)`

一次扫描（从文件末尾向前扫到最近一条主链 `compact_boundary` 即停）返回结构化快照：

```js
/**
 * @returns {{
 *   usageTokens: number|null,          // 最近一条有效主链 assistant 的 input+cache tokens
 *   postCompactTokens: number|null,    // 若最近压缩边界之后尚无有效 assistant usage，取 postTokens
 *   segmentBytes: number,              // 自最近一次 compact_boundary（或文件头）起的对话负载字节数
 *   estimatedSegmentTokens: number,    // Math.ceil(segmentBytes / 3.0)
 *   effectiveTokens: number|null,      // max(usageTokens ?? postCompactTokens ?? 0, estimatedSegmentTokens)
 *   lastCompactLineOffset: number,     // 最近一次 compact_boundary 结束处的文件字节偏移，供运行期增量 stat 使用
 * } | null}
 */
```

关键细节：
- 倒序遇到 `entry.type === 'system' && entry.subtype === 'compact_boundary' && !entry.isSidechain` 时立即终止更早历史的扫描；若此时还没找到有效的 `usageTokens`，读取 `entry.compactMetadata?.postTokens ?? entry.compact_metadata?.post_tokens`，杜绝「刚压缩完却读到压缩前 24 万旧值」。
- `segmentBytes` 只统计 `type === 'user' | 'assistant'`（跳过 `isSidechain === true`、`progress`、`file-history-snapshot`、`queue-operation` 等非请求体记录）的 `JSON.stringify(entry.message).length`，与真实发往上游的 messages 体积对齐，不被纯 UI 进度日志放大。
- `estimateClaudeContextUsage(jsonlPath)` 保留原签名兼容现有调用方与单测，内部委托给 `inspectClaudeTranscriptContext(jsonlPath)?.effectiveTokens ?? null`（若既有 `usageTokens` 又有 `estimatedSegmentTokens`，取较大值——直接封死 `5187dd53` 中 `usage=479,858` 而未压缩段已达 `995,340` 估算 tokens 的漏判）。

---

### 3.3 第 2 层：运行中实时监控与主动熔断续跑

#### 3.3.1 `activeProcesses` 的 `entry` 新增运行时监控字段

**修改文件**：`server.js`（`handleMessage` 构造 `entry` 处约 `6163-6195` 行，以及 `recoverProcesses` 重新 attach 处约 `3990-4045` 行）

在 `entry` 上增加 `contextGuard` 状态对象（纯内存态，无需写进 `session.json`）：

```js
contextGuard: {
  claudeJsonlPath: isClaudeSession(session) && session.claudeSessionId
    ? locateClaudeSessionJsonl(session.claudeSessionId)
    : null,
  liveUsageTokens: 0,           // 本轮流式收到的最新单次 API 上报上下文 tokens
  baseSegmentBytes: initialSnap?.segmentBytes || 0, // spawn 前已存在的未压缩段 message 字节数
  deltaSegmentBytes: 0,         // 本轮流式新增的 assistant + tool_result 字节数
  inFlightToolIds: new Set(),   // 当前已 tool_start 但尚未 tool_end 的工具调用 ID
  lastCheckAtMs: processStartedAtMs,
  pendingTrigger: null,         // { reason, liveTokens, persistedEstTokens, detectedAtMs }
  graceTimer: null,             // 等待在途工具收尾的宽限计时器
  abortedForCompact: false,     // 区分系统防爆熔断与用户点击停止按钮
}
```

> 新建 Claude 会话首轮尚未拿到 `claudeSessionId` 时，在 `processClaudeEvent` 的 `case 'system'` / `case 'assistant'` 首次捕获 `event.session_id` 时回填 `contextGuard.claudeJsonlPath`。

#### 3.3.2 流式事件实时计量（零额外磁盘 I/O）

**修改文件**：`lib/agent-runtime.js`（`processClaudeEvent` 约 `566-688` 行、`processCodexEvent` 约 `709-805` 行）

1. **Claude 流式计量（`processClaudeEvent`）**：
   - `case 'system'`（`subtype === 'compact_boundary'`）：
     原生第 1 层自动压缩在运行中成功触发！立即重置当前段计数：
     - `guard.liveUsageTokens = Number(meta?.post_tokens ?? meta?.postTokens) || 0`
     - `guard.baseSegmentBytes = 0`
     - `guard.deltaSegmentBytes = 0`
     - 若此前已挂起 `guard.pendingTrigger` 但尚未发信号，取消 `graceTimer` 并清除 `pendingTrigger`（原生压缩已经帮我们把上下文降下来了）。
   - `case 'assistant'`：
     - 计算单次请求有效上下文：`const stepTokens = sumUsageTokens(event.message?.usage)`（`> 0` 且非 `<synthetic>` 时更新 `guard.liveUsageTokens = stepTokens`）。
     - 累加 `event.message` 内容字节到 `guard.deltaSegmentBytes`。
     - 遍历 `content`：遇到 `tool_use` 时 `guard.inFlightToolIds.add(block.id)`。
     - 调用 `onContextCheck?.(sessionId, entry, 'assistant')`。
   - `case 'user'`（工具结果返回）：
     - 累加 `event.message`（含大型 `tool_result`）字节数到 `guard.deltaSegmentBytes`。
     - 在 `emitClaudeToolEnd` 标记完工具结束后，从 `guard.inFlightToolIds.delete(toolUseId)`。
     - **关键时机**：此时刚写完一条 `tool_result`，若 `guard.inFlightToolIds.size === 0`，说明一轮并行工具已全部收尾，正是无损中断的最佳边界——立即调用 `onContextCheck?.(sessionId, entry, 'tool_end')`。

2. **Codex 周期与事件协同计量（`processCodexEvent` + 15s 巡检器）**：
   - `codex exec --json` 的 stdout 只在 `turn.completed` 给线程累计值，但 Codex 运行中会实时把每次模型调用的 `event_msg(payload.type === 'token_count')` 写入 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`。
   - 在 `entry.contextGuard` 记录 `codexRolloutPath` 与 `codexRolloutOffset`（按字节偏移只读新增行，与 `FileTailer` 同理，避免反复全量读几十 MB rollout）：
     - 遇到 `event_msg` + `payload.type === 'token_count'`：更新 `guard.liveUsageTokens = payload.info?.last_token_usage?.input_tokens || 0`；
     - 遇到 `compacted` 或 stdout 的 `item.completed(compaction | context_compaction)`：重置 `guard.deltaSegmentBytes = 0`；
     - `item.started`（非 `agent_message`/`reasoning`/`compaction`）加入 `inFlightToolIds`，`item.completed` 移除并在归零时触发 `onContextCheck`。

3. **全局轻量级巡检定时器（补充长耗时命令与落盘校准）**：
   - 在 `server.js` 新增 15s 间隔巡检（复用 `activeProcesses` 遍历，平时无活跃进程时开销为 0）：
     - 对运行超过 15s 的 Claude 进程，若 `claudeJsonlPath` 存在且距上次校准 `>= 30s`，可选做一次轻量校验（确认未漏算子代理/hook 注入内容）；
     - 对运行中的 Codex 进程，按偏移增量读取 `codexRolloutPath` 新增的 `token_count` 行并调用 `evaluateMidRunContextGuard(sessionId, entry, 'timer')`。

#### 3.3.3 阈值设定与两级熔断判定

**新增环境变量（均带开箱即用默认值，写进 `docs/CONFIG.md`）**：

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW` | 自动（常规 `200000` / `1m` 模型 `800000`） | 传给 Claude CLI 的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`；设为 `0` 关闭第 1 层注入 |
| `CC_WEB_MIDRUN_GUARD` | `1` | 设为 `0` 时关闭第 2 层 `cc-web` 运行中主动熔断（仅保留日志观测） |
| `CC_WEB_MIDRUN_CLAUDE_LIVE_LIMIT` | `170000`（普通模型）/ `820000`（`1m` 模型） | Claude 单次 API 上报触发保护的上限；兼容旧变量 `CC_WEB_MIDRUN_LIVE_LIMIT` |
| `CC_WEB_MIDRUN_CODEX_LIVE_LIMIT` | `800000` | Codex 单次 API 上报触发保护的上限 |
| `CC_WEB_MIDRUN_PERSISTED_LIMIT` | `170000`（普通模型）/ `800000`（`1m` 模型） | 自上次压缩起未压缩对话段估算 token 触发保护的上限 |
| `CC_WEB_MIDRUN_EMERGENCY_LIMIT` | `180000`（普通模型）/ `900000`（`1m` 模型） | 紧急线：突破后不再等待在途工具宽限期，立即终止 |
| `CC_WEB_MIDRUN_GRACE_MS` | `15000` | 达到常规熔断线但仍有在途工具未返回时，等待工具自然收尾的最大宽限毫秒数 |
| `CC_WEB_MIDRUN_MAX_CONTINUATIONS` | `3` | 单次用户请求允许连续触发「运行中熔断 → 压缩 → 自动续跑」的最大次数（防异常死循环） |

> 普通 200K 模型的常规阈值设为 `170,000`：高于约 `167,000` 的原生自动压缩点，但仍可能在原生压缩完成前触发外层保护。`1m` 模型使用更高阈值。对话字节数除以 3 只是启发式估算，不能准确反映多模态 token，也不能保证大输出后一定能在网关硬限制前完成压缩。

#### 3.3.4 安全中断点（避免留下无 `tool_result` 的半截工具调用）

`evaluateMidRunContextGuard(sessionId, entry, source)` 执行逻辑：

1. **跳过条件**：
   - `CC_WEB_MIDRUN_GUARD === '0'`
   - `entry.recoveryReplay`、或当前进程本身就是 `/compact`（`pendingSlashCommands.get(sessionId)?.kind === 'compact'`）
   - `entry.abortedByUser` 或 `guard.abortedForCompact` 已为 `true`
2. **计算当前双指标**：
   - `liveTokens = guard.liveUsageTokens`
   - `persistedEstTokens = Math.ceil((guard.baseSegmentBytes + guard.deltaSegmentBytes) / 3.0)`
   - 判断是否越过 `LIVE_LIMIT` 或 `PERSISTED_LIMIT`；未越线直接返回。
3. **分情况执行优雅中断 `triggerMidRunCompactAbort(sessionId, entry)`**：
   - **情况 A（无在途工具：`guard.inFlightToolIds.size === 0`，或已突破 `EMERGENCY_LIMIT`）**：
     立即置 `guard.abortedForCompact = true`，写 `plog('WARN', 'midrun_context_abort', ...)`，复用 `handleAbort` 同款三级信号阶梯（先 `SIGINT` 给 CLI 刷盘机会 → `2000ms` 后仍存活发 `SIGTERM` → 再 `1000ms` 发 `SIGKILL`）。
   - **情况 B（存在在途工具：`guard.inFlightToolIds.size > 0` 且未达 `EMERGENCY_LIMIT`）**：
     置 `guard.pendingTrigger = { liveTokens, persistedEstTokens, detectedAtMs: Date.now() }`，启动一次性 `graceTimer`（`15000ms`）：
     - 若宽限期内最后一个工具完成（`tool_end` 使 `inFlightToolIds.size === 0`），立即清掉 `graceTimer` 并执行中断；
     - 若 `15000ms` 到期工具仍未结束，到期回调直接执行中断。

---

### 3.4 `handleProcessComplete` 自动压缩与无缝续跑闭环

**修改文件**：`server.js`（`handleProcessComplete`，约 `3621-3928` 行）

现有 `server.js:3621` 写的是：

```js
const intentionalAbort = !!entry.abortedByUser || signal === 'SIGINT' || signal === 'SIGTERM';
```

这会把我们的运行中防爆 `SIGINT` 当成用户手动点击停止按钮，从而跳过后续压缩与重放。需要做以下精确拆分：

1. **区分用户中止与防爆熔断中止**：
   ```js
   const midRunCompactAbort = !!entry.contextGuard?.abortedForCompact;
   const userAbort = !midRunCompactAbort && (!!entry.abortedByUser || signal === 'SIGINT' || signal === 'SIGTERM');
   const intentionalAbort = userAbort || midRunCompactAbort;
   ```
   这样 `rawCompletionError` 在 `midRunCompactAbort` 下仍为 `null`（不会向前端弹出红色的 `进程被信号 SIGINT 终止` 报错框），而本轮已经产出的 `entry.fullText`、`entry.toolCalls`、`entry.segments` 会照常在 `server.js:3695-3709` 落盘为一条完整的阶段性 `assistant` 消息，用户已等待几十分钟的中间成果一点不丢。

2. **防无限续跑护栏（`midRunCompactCounts: Map<sessionId, number>`）**：
   - 维护模块级 `const midRunCompactCounts = new Map();`。
   - 用户主动发送新消息（`!options.midRunContinuation && !hideInHistory`）或删除会话时重置为 `0`。
   - 当 `midRunCompactAbort === true` 时：
     - 读取 `count = (midRunCompactCounts.get(sessionId) || 0) + 1`。
     - 若 `count > MAX_MIDRUN_CONTINUATIONS`（默认 `3`）：不再自动续跑，向前端发 `system_message`：`◎ 本次任务已连续 ${MAX_MIDRUN_CONTINUATIONS} 次触发运行中上下文保护上限，已保存当前进展并暂停，请检查是否存在超大输出循环后手动继续。`

3. **Claude 会话的压缩 + 自动续跑编排（复用现有 `pendingSlashCommands` + `pendingCompactRetries`）**：
   当 `midRunCompactAbort && entry.agent === 'claude' && count <= MAX_MIDRUN_CONTINUATIONS && session && session.claudeSessionId` 时：
   - 记录 `midRunCompactCounts.set(sessionId, count)`。
   - 取出本轮原始任务描述 `rootTaskText = entry.rootTaskText || pendingRetry?.text || entry.inputText`（首轮记录 `rootTaskText`，避免第 2 次续跑时把续跑模板再套一层模板）。
   - 构造对模型清晰的隐藏续跑提示词：
     ```js
     function buildMidRunContinuationPrompt(rootTaskText, count) {
       return [
         `[系统提示：上一轮执行过程中因上下文接近窗口安全上限，cc-web 已在第 ${count} 次安全边界暂停并完成了 /compact 上下文压缩。]`,
         '请基于压缩摘要与当前工作区已落盘的真实状态，直接接着完成先前尚未收尾的工作，不要从头重复已经完成的步骤。',
         rootTaskText ? `原始任务要求：\n${rootTaskText}` : '',
       ].filter(Boolean).join('\n\n');
     }
     ```
   - 写入现有重放状态机（增加 `hideInHistory: true` 与 `rootTaskText` 字段）：
     ```js
     pendingCompactRetries.set(sessionId, {
       text: buildMidRunContinuationPrompt(rootTaskText, count),
       rootTaskText,
       mode: entry.mode || session.permissionMode || 'yolo',
       reason: 'auto',
       hideInHistory: true,
     });
     shouldAutoCompact = true;
     ```
   - 向前端推送提示（若在线）：
     `wsSend(entry.ws, { type: 'system_message', kind: 'compact', message: '◎ 运行中上下文接近安全上限，已保存当前进展并自动压缩后继续执行' });`
   - 在 `server.js:3907-3915` 的重放出口透传 `hideInHistory` 与 `midRunContinuation`：
     ```js
     handleMessage(
       continuationWs,
       { text: retry.text, sessionId, mode: retry.mode || session.permissionMode || 'yolo' },
       { hideInHistory: !!retry.hideInHistory, midRunContinuation: !!retry.hideInHistory, rootTaskText: retry.rootTaskText || null },
     );
     ```
     > **细节收益**：顺手把 `hideInHistory` 支持补进 `pendingCompactRetries` 后，不仅运行中续跑不会在前端多塞一条人工伪造的用户气泡，连浏览器断开（`continuationWs === null`）场景也能照常在后台跑完 `/compact -> 自动续跑 -> background_done 推送通知` 全链路！

4. **Codex 会话的运行中越界处置**：
   - Codex 不支持注入 `/compact`（`5b68f82`），正常情况下 `~/.codex/config.toml` 的 `model_auto_compact_token_limit = 200000` 会在工具循环内部自己发 `compaction`。
   - 只有当监控到 Codex rollout 的 `last_token_usage` 越过 `800,000`（说明原生自动压缩异常失效，即将撞死网关 `1M` 上限）时，`midRunCompactAbort` 在工具边界安全停机、保存已有消息，并向前端提示：`◎ Codex 运行中上下文已超过安全阈值（约 N tokens），为避免线程超限损坏已自动暂停，请精简后续指令或新建会话继续。`（不注入无效的 `/compact`）。

---

## 4. 边界场景与兼容性核对

1. **服务重启恢复（`recoverProcesses`，`server.js:3963`）**
   - 子进程仍存活重新 attach 时：先对 `claudeSessionId` 跑一次 `inspectClaudeTranscriptContext(jsonlPath)` 初始化 `contextGuard.baseSegmentBytes`，再重放已有 `output.jsonl` 到最新字节偏移，运行中守护无缝接续。
   - 死亡进程回放（`recoveryReplay: true`）时：第 3.3.4 节第 1 条已显式跳过 `entry.recoveryReplay`，绝不会在启动恢复阶段误发信号或误触发重放。

2. **与 `/goal` 多轮自治循环共存**
   - `/goal` 依赖 Claude 的 Stop hook 或 `handleProcessComplete` 循环。当某一轮内部因工具调用过多触发 `midRunCompactAbort` 时，`willContinue === true`，前端气泡正常封口并立即进入 `/compact` + 续跑轮；续跑轮携带相同的 `session.claudeSessionId`，Claude 的 `/goal` 状态仍保存在会话环境内不丢失。

3. **附件消息（`resolvedAttachments.length > 0`）**
   - 首轮带图片附件的用户消息已经在 `session.messages` 落盘且图片内容已被 Claude 写入原生 transcript；运行中半途触发压缩时，`/compact` 会把图片关键信息纳入压缩摘要，后续续跑文本不再需要重传原始图片 base64，因此带图任务的长工具循环同样受保护。

4. **内网非安全上下文（HTTP + IP 访问）**
   - 本方案全部逻辑位于服务端 `lib/context-usage.js`、`lib/agent-runtime.js`、`server.js`，向前端仅复用已有的 `{ type: 'system_message', kind: 'compact', message }` 与 `{ type: 'done', willContinue: true }` 协议，**前端零改动**，不触碰任何浏览器高权限 API。

5. **`server.js` 重启注意事项**
   - 代码落盘后需重启 `cc-web` 常驻服务才生效；重启前确认无不可中断任务，或利用 `recoverProcesses` 平滑接管。

---

## 5. 代码改动清单与预估规模

| 文件 | 改动内容 | 预估行数 |
| --- | --- | --- |
| `lib/context-usage.js` | 修复 `sumUsageTokens` 跳过 `<= 0`、过滤 `isSidechain` / `isApiErrorMessage` / `<synthetic>`、在 `compact_boundary` 处截断倒扫；新增 `inspectClaudeTranscriptContext` 计算未压缩段字节与估算 token | ~95 行 |
| `lib/agent-runtime.js` | `buildClaudeSpawnSpec` 默认注入 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`；`processClaudeEvent` / `processCodexEvent` 维护 `inFlightToolIds`、`liveUsageTokens`、`deltaSegmentBytes` 并在 `compact_boundary` 重置、在 `tool_end` 回调检查 | ~90 行 |
| `server.js` | 新增运行中防爆配置常量、15s 轻量巡检器、`evaluateMidRunContextGuard` + 宽限期 `SIGINT/SIGTERM/SIGKILL` 熔断器；`handleProcessComplete` 拆分 `midRunCompactAbort` 与 `userAbort` 并驱动 `/compact` + 隐藏续跑提示词 | ~140 行 |
| `test/regression.test.js`（或独立单测脚本） | 覆盖 `context-usage.js` 新边界与 mock CLI 运行中超阈值自动熔断 → `/compact` → 自动续跑闭环 | ~120 行 |
| `docs/RUNTIME.md` & `docs/CONFIG.md` | 同步新增环境变量表与运行中上下文守护状态流转说明 | ~45 行 |

合计约 **490 行**（核心逻辑约 325 行），不引入任何新增 npm 依赖。

---

## 6. 分步落地与验证计划

### 步骤 1：落地第 3 层与第 1 层（低风险、立竿见影）
1. 修改 `lib/context-usage.js`：修复 `0-usage`、旁支过滤、`compact_boundary` 截断与未压缩段字节估算。
2. 修改 `lib/agent-runtime.js`：在 `buildClaudeSpawnSpec` 注入 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`。
3. **验证**：
   - 用真实故障样本 `5187dd53-fb3e-46aa-b288-2eae61396929.jsonl` 的不同阶段截断切片跑单测：
     - 切片到 `L3010`（`gemini-4-hydrogen` 正常 `0-usage` 行）：旧版返回 `0`，新版必须返回 `> 900,000`；
     - 切片到 `L3013`（`usage=479,858`，但未压缩段 `2.98MB`）：新版 `effectiveTokens` 必须返回 `~940,000+` 并触发 `shouldPreemptiveCompact === true`；
     - 切片到 `L1128`（刚完成 `compact_boundary`，`postTokens=14,633`）：新版必须返回 `14,633`，不越界读到 `L1125` 的 `241,946`。
   - 用 `gemini-4-hydrogen`（`behavesAs: "claude-haiku-4-5-20251001"`）在测试会话跑多步文件读取循环，确认 `transcript.jsonl` 在 `~167k` tokens 处重新出现 `compact_boundary`（`trigger: "auto"`）。

### 步骤 2：落地第 2 层运行中监控与主动熔断续跑
1. 在 `lib/agent-runtime.js` 与 `server.js` 接入 `contextGuard`、宽限期中断与 `handleProcessComplete` 隐藏续跑链路。
2. **验证（Mock CLI 端到端闭环）**：
   - 构造 mock `claude` 脚本：忽略 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，连续输出 5 个各含 `450KB` `tool_result` 的 `assistant/user` stream-json 事件，设置 `CC_WEB_MIDRUN_PERSISTED_LIMIT=300000`：
     1. 断言在第 3 个 `tool_result` 收尾（`inFlightToolIds.size === 0`）时收到 `SIGINT`（不在工具执行半途强杀）；
     2. 断言前半程已输出的文本与 3 个工具调用已保存到 `sessions/<id>.json`；
     3. 断言 `server.js` 自动拉起第 2 个子进程发送 `/compact`；
     4. 断言 `/compact` 退出码 `0` 后自动拉起第 3 个子进程发送续跑提示词（且 `sessions/<id>.json` 不多出重复可见 `user` 消息），最终推送 `done (willContinue: false)`；
     5. 断言若连续超过 `CC_WEB_MIDRUN_MAX_CONTINUATIONS` 次仍超限，服务端正常停机告警而不进入死循环。
   - 执行 `node --check server.js && node --check lib/agent-runtime.js && node --check lib/context-usage.js`（若宿主机具备 `sqlite3` 则完整执行 `npm run regression`）。
