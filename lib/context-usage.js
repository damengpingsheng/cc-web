/**
 * Claude 会话上下文水位估算与预防性压缩判定（P2 预防性水位压缩 + 运行中双指标估算核心）。
 *
 * 设计约束（最高优先级）：
 *   - 纯函数、零副作用：只读 jsonl，不写任何状态，便于 regression 直接单测
 *   - 任何读取/解析失败一律返回 null / false（调用方静默走原流程，正常路径零改变）
 *
 * inspectClaudeTranscriptContext(jsonlPath)：
 *   从 Claude 原生 transcript jsonl 末尾向前扫到最近一条主链 compact_boundary 即停，
 *   返回 API 上报 usageTokens、postCompactTokens、未压缩段字节数 segmentBytes、
 *   保守估算 token（ceil(segmentBytes / 3.0)）与 effectiveTokens（取较大值）。
 *
 * estimateClaudeContextUsage(jsonlPath)：
 *   保留原签名，委托给 inspectClaudeTranscriptContext(jsonlPath)?.effectiveTokens ?? null。
 *
 * shouldPreemptiveCompact(usageTokens, modelLabel, pctThreshold)：
 *   按模型标签推断 1M / 200k 窗口，返回 usageTokens >= window * pct / 100。
 *
 * Codex 不走这条路径：它由自身的 model_auto_compact_token_limit 在真实用户消息
 * 那一轮压缩，cc-web 注入 /compact 只会多一轮无意义的模型调用。
 *
 * stream-json compact 事件形态（Claude CLI 2.1.145 实测，见 lib/agent-runtime.js P1 注释）：
 *   stdout stream-json 为 snake_case compact_metadata.{pre_tokens,post_tokens}；
 *   落盘 transcript jsonl 为 camelCase compactMetadata.{preTokens,postTokens}。
 */

const fs = require('fs');

const BYTES_PER_TOKEN_CONSERVATIVE = 3.0;

// Binary base64 length is not a text-token count. Keep a modest placeholder;
// actual image/document token costs depend on the model and cannot be inferred here.
function estimateMessageBytes(message) {
  const json = JSON.stringify(message, function (key, value) {
    if (key === 'data' && this?.type === 'base64' && typeof value === 'string') return '';
    return value;
  });
  return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
}

/** 仅允许主链非错误、非 <synthetic> 的 assistant 条目参与 usage 判定 */
function isValidMainChainAssistantUsage(entry) {
  if (!entry || entry.type !== 'assistant') return false;
  if (entry.isSidechain === true) return false;
  if (entry.isApiErrorMessage === true) return false;
  if (entry.message?.model === '<synthetic>') return false;
  return true;
}

/** 从 jsonl 行解析出的 usage 三项之和；行不合法或全 0 占位返回 null */
function sumUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = Number(usage.input_tokens);
  if (!Number.isFinite(input) || input < 0) return null;
  let total = input;
  for (const key of ['cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return total > 0 ? total : null;
}

/**
 * 扫描 Claude 原生 transcript，返回未压缩段的水位快照。
 *
 * @param {string} jsonlPath - Claude 原生 transcript jsonl 路径
 * @returns {{
 *   usageTokens: number|null,
 *   postCompactTokens: number|null,
 *   segmentBytes: number,
 *   estimatedSegmentTokens: number,
 *   effectiveTokens: number|null,
 *   lastCompactLineOffset: number,
 * } | null}
 */
function inspectClaudeTranscriptContext(jsonlPath) {
  if (!jsonlPath || typeof jsonlPath !== 'string') return null;
  let content;
  try {
    content = fs.readFileSync(jsonlPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n');
  let usageTokens = null;
  let postCompactTokens = null;
  let segmentBytes = 0;
  let lastCompactLineOffset = 0;
  let lastCompactUuid = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;

    if (entry.type === 'system' && entry.subtype === 'compact_boundary' && entry.isSidechain !== true) {
      if (usageTokens === null) {
        const meta = entry.compactMetadata || entry.compact_metadata || null;
        const post = Number(meta?.postTokens ?? meta?.post_tokens);
        if (Number.isFinite(post) && post > 0) postCompactTokens = post;
      }
      lastCompactUuid = entry.uuid || null;
      const prefix = lines.slice(0, i + 1).join('\n');
      lastCompactLineOffset = Buffer.byteLength(prefix, 'utf8') + (i < lines.length - 1 ? 1 : 0);
      break;
    }

    if (entry.isSidechain === true) continue;

    if ((entry.type === 'user' || entry.type === 'assistant') && entry.message !== undefined) {
      segmentBytes += estimateMessageBytes(entry.message);
    }

    if (usageTokens === null && isValidMainChainAssistantUsage(entry)) {
      const total = sumUsageTokens(entry.message?.usage);
      if (total !== null) usageTokens = total;
    }
  }

  const estimatedSegmentTokens = segmentBytes > 0
    ? Math.ceil(segmentBytes / BYTES_PER_TOKEN_CONSERVATIVE)
    : 0;
  const baseTokens = usageTokens ?? postCompactTokens;
  const effectiveTokens = (baseTokens !== null || segmentBytes > 0)
    ? Math.max(baseTokens ?? 0, estimatedSegmentTokens)
    : null;

  return {
    usageTokens,
    postCompactTokens,
    segmentBytes,
    estimatedSegmentTokens,
    effectiveTokens,
    lastCompactLineOffset,
    lastCompactUuid,
  };
}

/**
 * 估算某 Claude 会话下一次请求的上下文规模（tokens）。
 *
 * @param {string} jsonlPath - Claude 原生 transcript jsonl 路径
 * @returns {number|null} - 无法确凿读到水位时返回 null（调用方跳过预防压缩）
 */
function estimateClaudeContextUsage(jsonlPath) {
  return inspectClaudeTranscriptContext(jsonlPath)?.effectiveTokens ?? null;
}

/**
 * 判断当前水位是否达到预防性压缩阈值。
 *
 * @param {number} usageTokens - estimateClaudeContextUsage 的返回值
 * @param {string} modelLabel - 模型标签，含 "[1m]" 视为 1M 窗口（如 claude-opus-4-6[1m]）
 * @param {number} pctThreshold - 阈值百分比（10-99，由调用方收敛）
 * @returns {boolean}
 */
function canSyncClaudeSnapshot(boundary, snapshot) {
  if (!snapshot) return false;
  if (!boundary) return true;
  if (boundary.uuid) return snapshot.lastCompactUuid === boundary.uuid;
  return boundary.afterOffset !== null && boundary.afterOffset !== undefined
    && snapshot.lastCompactLineOffset > boundary.afterOffset;
}

function isOneMillionContext(modelLabel, disable1m) {
  const disabled = String(disable1m || '').toLowerCase();
  return disabled !== '1' && disabled !== 'true' && /1m/i.test(String(modelLabel || ''));
}

function resolveClaudeWindowTokens(modelLabel, disable1m, windowOverride) {
  const disabled = String(disable1m || '').toLowerCase();
  const isDisabled = disabled === '1' || disabled === 'true';
  const override = Number(windowOverride);
  if (Number.isFinite(override) && override > 0) {
    return isDisabled ? Math.min(override, 200_000) : Math.min(override, 1_000_000);
  }
  return isOneMillionContext(modelLabel, disable1m) ? 1_000_000 : 200_000;
}

function shouldPreemptiveCompact(usageTokens, modelLabel, pctThreshold, disable1m, windowOverride) {
  const tokens = Number(usageTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) return false;
  const windowTokens = resolveClaudeWindowTokens(modelLabel, disable1m, windowOverride);
  const overrideNum = Number(windowOverride);
  const hasWindowOverride = Number.isFinite(overrideNum) && overrideNum > 0;
  if ((pctThreshold === null || pctThreshold === undefined) && hasWindowOverride) {
    // 自定义 autoCompactWindow 时，让原生压缩（window - 33K）先触发，cc-web 在 window - 25K 兜底
    const fallbackLimit = Math.max(Math.round(windowTokens * 0.8), windowTokens - 25_000);
    return tokens >= fallbackLimit;
  }
  const pct = Number(pctThreshold);
  const pctValue = Number.isFinite(pct) ? pct : 80;
  return tokens >= (windowTokens * pctValue) / 100;
}

/**
 * 扫描 Codex rollout jsonl 末尾至最近一次 compacted 事件，返回当前上下文占用与窗口大小。
 * 若文件不存在、读取失败或尚未记录有效 token_count，返回 null。
 */
function inspectCodexRolloutContext(rolloutPath) {
  if (!rolloutPath || typeof rolloutPath !== 'string') return null;
  let content;
  try {
    const stat = fs.statSync(rolloutPath);
    const maxBytes = 4 * 1024 * 1024;
    if (stat.size <= 0) return null;
    if (stat.size <= maxBytes) {
      content = fs.readFileSync(rolloutPath, 'utf8');
    } else {
      const fd = fs.openSync(rolloutPath, 'r');
      try {
        const offset = stat.size - maxBytes;
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, offset);
        const chunk = buf.subarray(0, bytesRead).toString('utf8');
        const firstNewline = chunk.indexOf('\n');
        content = firstNewline >= 0 ? chunk.slice(firstNewline + 1) : chunk;
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
  } catch {
    return null;
  }

  const lines = content.split('\n');
  let usageTokens = null;
  let windowTokens = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;

    if (rec.type === 'compacted') {
      break;
    }

    if (rec.type === 'event_msg' && rec.payload?.type === 'token_count' && rec.payload?.info) {
      const info = rec.payload.info;
      if (usageTokens === null) {
        const input = Number(info.last_token_usage?.input_tokens);
        if (Number.isFinite(input) && input > 0) usageTokens = input;
      }
      if (windowTokens === null) {
        const win = Number(info.model_context_window);
        if (Number.isFinite(win) && win > 0) windowTokens = win;
      }
      if (usageTokens !== null && windowTokens !== null) break;
    } else if (usageTokens === null && rec.type === 'token_usage_record' && rec.payload?.usage) {
      const input = Number(rec.payload.usage.input_tokens);
      if (Number.isFinite(input) && input > 0) usageTokens = input;
    }
  }

  if (usageTokens === null && windowTokens === null) return null;
  return {
    usageTokens,
    windowTokens,
    source: 'codex_rollout',
  };
}

/**
 * 提取 AGY stream-json 单步 step_update 的当前上下文占用（tokens）。
 *
 * 仅处理主响应步（step_type === 'agent_response'），忽略并行工具产生的全 0 占位步
 * 以及 checkpoint 等后台辅助步。实测 `input_tokens + cache_read_tokens + output_tokens`
 * 与 `agy` 自身 `/context` 及 ACP `usage_update.used` 逐 token 一致。
 */
function extractAgyStepContextTokens(step) {
  if (!step || typeof step !== 'object') return null;
  if (step.step_type !== 'agent_response') return null;
  const usage = step.usage;
  if (!usage || typeof usage !== 'object') return null;
  const input = Number(usage.input_tokens) || 0;
  const cached = Number(usage.cache_read_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  if (!Number.isFinite(input) || !Number.isFinite(cached) || !Number.isFinite(output)) return null;
  if (input < 0 || cached < 0 || output < 0) return null;
  if (input + cached <= 0) return null;
  return Math.round(input + cached + output);
}

/**
 * 解析 AGY_CLI_AUTO_COMPACT_OVERRIDE 环境变量为 token 上限。
 * 支持官方 CLI 接受的格式：纯数字（512000）、K/M 简写（800K、0.5M）、百分比（80%）。
 * 已知 modelWindowTokens 时自动裁剪不超过模型原始窗口；百分比格式依赖 modelWindowTokens。
 */
function parseAgyAutoCompactOverride(rawValue, modelWindowTokens = null) {
  const text = String(rawValue ?? '').trim();
  if (!text) return null;
  const rawModelWin = Number(modelWindowTokens);
  const hasModelWin = Number.isFinite(rawModelWin) && rawModelWin > 0;

  const pctMatch = text.match(/^([0-9]+(?:\.[0-9]+)?)\s*%$/);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100 || !hasModelWin) return null;
    const tokens = Math.round((rawModelWin * pct) / 100);
    return tokens > 0 ? Math.min(tokens, Math.round(rawModelWin)) : null;
  }

  const numMatch = text.match(/^([0-9]+(?:\.[0-9]+)?)\s*([kKmM])?$/);
  if (!numMatch) return null;
  const num = Number(numMatch[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (numMatch[2] || '').toLowerCase();
  const mult = unit === 'm' ? 1_000_000 : (unit === 'k' ? 1_000 : 1);
  const tokens = Math.round(num * mult);
  if (tokens <= 0) return null;
  return hasModelWin ? Math.min(tokens, Math.round(rawModelWin)) : tokens;
}

/**
 * 结合模型原始窗口与实际生效的 AGY_CLI_AUTO_COMPACT_OVERRIDE，计算 AGY 上下文统计分母。
 * 不写死任何固定阈值：未设置有效覆盖变量时直接回退到模型原始窗口。
 */
function resolveAgyEffectiveWindowTokens({ modelWindowTokens = null, autoCompactOverride = null } = {}) {
  const rawWinNum = Number(modelWindowTokens);
  const rawModelWin = Number.isFinite(rawWinNum) && rawWinNum > 0 ? Math.round(rawWinNum) : null;
  const overrideTokens = parseAgyAutoCompactOverride(autoCompactOverride, rawModelWin);
  if (overrideTokens !== null && overrideTokens > 0) {
    return {
      windowTokens: rawModelWin !== null ? Math.min(overrideTokens, rawModelWin) : overrideTokens,
      modelWindowTokens: rawModelWin,
      autoCompactOverrideTokens: overrideTokens,
      isOverridden: true,
    };
  }
  return {
    windowTokens: rawModelWin,
    modelWindowTokens: rawModelWin,
    autoCompactOverrideTokens: null,
    isOverridden: false,
  };
}

/**
 * 归一化为前端展示用的 contextUsage 对象。
 */
function buildContextUsagePayload({
  agent,
  usedTokens = null,
  windowTokens = null,
  modelWindowTokens = null,
  autoCompactOverride = null,
  autoCompactOverrideTokens = null,
  usageTokens = null,
  estimatedSegmentTokens = null,
  segmentBytes = null,
  source = 'unavailable',
  updatedAt = new Date().toISOString(),
} = {}) {
  const used = Number.isFinite(Number(usedTokens)) && Number(usedTokens) > 0
    ? Math.round(Number(usedTokens))
    : null;
  const win = Number.isFinite(Number(windowTokens)) && Number(windowTokens) > 0
    ? Math.round(Number(windowTokens))
    : null;
  const rawModelWin = Number.isFinite(Number(modelWindowTokens)) && Number(modelWindowTokens) > 0
    ? Math.round(Number(modelWindowTokens))
    : null;
  const overrideText = String(autoCompactOverride ?? '').trim() || null;
  const overrideTok = Number.isFinite(Number(autoCompactOverrideTokens)) && Number(autoCompactOverrideTokens) > 0
    ? Math.round(Number(autoCompactOverrideTokens))
    : null;
  const percent = used !== null && win !== null
    ? Math.round((used / win) * 1000) / 10
    : null;
  return {
    agent: agent || '',
    usedTokens: used,
    windowTokens: win,
    modelWindowTokens: rawModelWin,
    autoCompactOverride: overrideText,
    autoCompactOverrideTokens: overrideTok,
    percent,
    usageTokens: Number.isFinite(Number(usageTokens)) && Number(usageTokens) > 0
      ? Math.round(Number(usageTokens))
      : null,
    estimatedSegmentTokens: Number.isFinite(Number(estimatedSegmentTokens)) && Number(estimatedSegmentTokens) > 0
      ? Math.round(Number(estimatedSegmentTokens))
      : null,
    segmentBytes: Number.isFinite(Number(segmentBytes)) && Number(segmentBytes) > 0
      ? Math.round(Number(segmentBytes))
      : null,
    source: source || 'unavailable',
    updatedAt,
  };
}

module.exports = {
  BYTES_PER_TOKEN_CONSERVATIVE,
  buildContextUsagePayload,
  canSyncClaudeSnapshot,
  estimateClaudeContextUsage,
  estimateMessageBytes,
  extractAgyStepContextTokens,
  inspectClaudeTranscriptContext,
  inspectCodexRolloutContext,
  isOneMillionContext,
  isValidMainChainAssistantUsage,
  parseAgyAutoCompactOverride,
  resolveAgyEffectiveWindowTokens,
  resolveClaudeWindowTokens,
  shouldPreemptiveCompact,
  sumUsageTokens,
};
