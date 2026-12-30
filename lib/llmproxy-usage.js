/**
 * llmproxy 个人用量汇总与缓存。
 *
 * llmproxy 使用共享 key 时，账号维度的 /user/daily/activity 会把多个人的请求
 * 算在同一个 key 所属用户下。个人用量应从 spend log 的 end_user 字段聚合。
 * 本模块只查询配置中固定的个人标识，避免把共享 key 下其他用户的数据带进来。
 */

const fs = require('fs');
const path = require('path');

const SNAPSHOT_VERSION = 2;
const DEFAULT_LLMPROXY_BUDGET_API_URL = 'https://xiaozhi.aixin-chip.com/dashboard/api/premium-budget';
const BUDGET_API_TIMEOUT_MS = 8000;
// Spend logs may arrive slightly after a request completes. Normal and manual polls
// re-read a fast 10m overlap (usually 1 small page) while keeping a 6h dedup window
// so an hourly background deep reconciliation catches any unusually delayed rows.
const FAST_INCREMENTAL_OVERLAP_MS = 10 * 60 * 1000;
const DEEP_INCREMENTAL_OVERLAP_MS = 6 * 60 * 60 * 1000;
const DEEP_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 45000;
const WIDE_RANGE_PROBE_TIMEOUT_MS = 15000;
const WIDE_RANGE_MS = 31 * 24 * 60 * 60 * 1000;
const BACKFILL_CHUNK_MS = 4 * 24 * 60 * 60 * 1000;
const LOG_PAGE_SIZE = '1000';
const LOG_PAGE_CONCURRENCY = 3;
const DAY_RANGE_CONCURRENCY = 2;

const DEFAULT_HIGH_TIER_PATTERNS = [
  'gpt-*-astra',
  'claude-fable-*',
  'claude-opus-*',
  'gemini-4-carbon',
];

function linkAbortSignal(parent, timeoutMs) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  parent.addEventListener('abort', onParentAbort, { once: true });
  const timer = timeoutMs > 0
    ? setTimeout(() => controller.abort(new Error(`llmproxy request timed out after ${timeoutMs}ms`)), timeoutMs)
    : null;
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

function defaultBudgetApiUrlForBase(baseUrl) {
  if (!baseUrl) return '';
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'llmproxy.aixin-chip.com') return DEFAULT_LLMPROXY_BUDGET_API_URL;
  } catch {
    // Ignore invalid URL.
  }
  return '';
}

function normalizeConfig(raw = {}) {
  const monthlyQuotaUsd = Number(raw.monthlyQuotaUsd);
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  const budgetApiUrl = raw.budgetApiUrl !== undefined
    ? String(raw.budgetApiUrl || '').trim()
    : defaultBudgetApiUrlForBase(baseUrl);
  return {
    enabled: raw.enabled !== false,
    baseUrl,
    authToken: String(raw.authToken || '').trim(),
    endUser: String(raw.endUser || '').trim(),
    monthlyQuotaUsd: Number.isFinite(monthlyQuotaUsd) && monthlyQuotaUsd >= 0 ? monthlyQuotaUsd : 2000,
    timezone: String(raw.timezone || 'Asia/Shanghai').trim() || 'Asia/Shanghai',
    historyStart: String(raw.historyStart || '2000-01-01').trim() || '2000-01-01',
    monthlyStart: normalizeMonthlyStart(raw.monthlyStart),
    budgetApiUrl,
  };
}

/**
 * 月度高阶额度看板按“起算量”统计，起算点之前的消费不计入本月。
 * monthlyStart 支持单个时间字符串（对所有模型生效）、JSON 对象字符串，或
 * { "模型通配符": "时间" } 映射；匹配时先去掉 provider 前缀。
 */
function normalizeMonthlyStart(raw) {
  if (raw === null || raw === undefined || raw === '') return [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return normalizeMonthlyStart(parsed);
        }
      } catch {
        // Fall back to treating as a single date/time string if not valid JSON.
      }
    }
    return [{ match: '*', start: trimmed }];
  }
  if (typeof raw === 'number') {
    const start = String(raw).trim();
    return start ? [{ match: '*', start }] : [];
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return [];
  const rules = [];
  for (const [match, start] of Object.entries(raw)) {
    const pattern = String(match || '').trim();
    const value = start === null || start === undefined ? '' : String(start).trim();
    if (!pattern || !value) continue;
    rules.push({ match: pattern, start: value });
  }
  return rules;
}

function escapeRegExpText(value) {
  return String(value).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function monthlyStartPatternToRegExp(pattern) {
  const source = String(pattern || '*').split('*').map(escapeRegExpText).join('.*');
  return new RegExp(`^${source}$`, 'i');
}

function parseMonthlyStartDate(value, timeZone) {
  const text = String(value || '').trim();
  if (!text) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (local) {
    const [, year, month, day, hour = '0', minute = '0', second = '0'] = local;
    return localDateTimeToUtc({
      year: Number(year),
      month: Number(month),
      day: Number(day),
      hour: Number(hour),
      minute: Number(minute),
      second: Number(second),
    }, timeZone).getTime();
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid llmproxy monthlyStart: ${value}`);
  return parsed;
}

function extractRemotePremiumBudgetSync(body, endUser, expectedMonthKey, timeZone) {
  if (!body || typeof body !== 'object') return null;
  const remoteMonth = String(body.month || '').trim();
  if (remoteMonth && remoteMonth !== expectedMonthKey) return null;

  const channelResets = {};
  const rawResets = body.channel_resets;
  if (rawResets && typeof rawResets === 'object' && !Array.isArray(rawResets)) {
    for (const [channel, rawAt] of Object.entries(rawResets)) {
      const key = String(channel || '').trim().toLowerCase();
      const ms = Date.parse(String(rawAt || ''));
      if (key && Number.isFinite(ms)) {
        channelResets[key] = ms;
      }
    }
  }
  const globalResetMs = body.reset_at ? Date.parse(String(body.reset_at)) : NaN;

  const rawModels = Array.isArray(body.models)
    ? body.models.map((item) => String(item?.model || '').trim()).filter(Boolean)
    : [];
  const patterns = rawModels.length > 0 ? rawModels : DEFAULT_HIGH_TIER_PATTERNS;

  const rules = [];
  for (const pattern of patterns) {
    const lower = pattern.toLowerCase();
    let channelMs = NaN;
    for (const [channel, ms] of Object.entries(channelResets)) {
      if (lower === channel || lower.startsWith(`${channel}-`)) {
        channelMs = Number.isFinite(channelMs) ? Math.max(channelMs, ms) : ms;
      }
    }
    const effectiveMs = Number.isFinite(channelMs) && Number.isFinite(globalResetMs)
      ? Math.max(channelMs, globalResetMs)
      : (Number.isFinite(channelMs) ? channelMs : globalResetMs);
    if (Number.isFinite(effectiveMs)) {
      rules.push({
        match: pattern,
        start: formatUtcBoundary(partsInTimeZone(new Date(effectiveMs), timeZone)),
      });
    }
  }

  let quotaUsd = null;
  const normalizedUser = String(endUser || '').trim().toLowerCase();
  if (normalizedUser && Array.isArray(body.users)) {
    const matched = body.users.find(
      (user) => String(user?.login || '').trim().toLowerCase() === normalizedUser,
    );
    const userLimit = Number(matched?.limit_usd);
    if (Number.isFinite(userLimit) && userLimit > 0) {
      quotaUsd = userLimit;
    }
  }
  if (quotaUsd === null) {
    const baseLimit = Number(body.limit_usd);
    if (Number.isFinite(baseLimit) && baseLimit > 0) {
      quotaUsd = baseLimit;
    }
  }

  return {
    monthKey: remoteMonth || expectedMonthKey,
    rules,
    quotaUsd,
  };
}

function mergeMonthlyStartRules(localRules, remoteRules, timeZone) {
  const byMatch = new Map();
  for (const rule of localRules) {
    byMatch.set(rule.match.toLowerCase(), { match: rule.match, start: rule.start });
  }
  for (const remote of remoteRules) {
    const key = remote.match.toLowerCase();
    const existing = byMatch.get(key);
    if (!existing) {
      byMatch.set(key, { match: remote.match, start: remote.start });
      continue;
    }
    const existingMs = parseMonthlyStartDate(existing.start, timeZone);
    const remoteMs = parseMonthlyStartDate(remote.start, timeZone);
    if (remoteMs !== null && (existingMs === null || remoteMs > existingMs)) {
      byMatch.set(key, { match: remote.match, start: remote.start });
    }
  }
  return Array.from(byMatch.values());
}

function compileMonthlyStart(rules, timeZone) {
  return rules.map((rule) => {
    const at = parseMonthlyStartDate(rule.start, timeZone);
    return {
      match: rule.match,
      start: rule.start,
      at: at ?? NaN,
      regex: monthlyStartPatternToRegExp(rule.match),
    };
  });
}

function monthlyStartSignature(rules) {
  return JSON.stringify(rules.map((rule) => ({ match: rule.match, start: rule.start })));
}

function parseMonthlyStartSignature(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const rules = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') return null;
      const match = String(item.match || '').trim();
      const start = String(item.start || '').trim();
      if (!match || !start) continue;
      rules.push({ match, start });
    }
    return rules;
  } catch {
    return null;
  }
}

function modelNameCandidates(modelName) {
  const full = String(modelName || '').trim();
  const short = full.split('/').pop().replace(/\[[^\]]*\]$/, '').trim();
  return short && short !== full ? [short, full] : [full];
}

function effectiveModelStartMs(modelName, rules, monthStartMs) {
  if (!rules || rules.length === 0) return monthStartMs;
  const names = modelNameCandidates(modelName);
  for (const rule of rules) {
    if (names.some((name) => rule.regex.test(name))) {
      return Number.isFinite(rule.at) ? Math.max(monthStartMs, rule.at) : monthStartMs;
    }
  }
  return monthStartMs;
}

function computeChangedRuleNewStarts(oldRules, newRules, monthStartMs) {
  const oldByMatch = new Map();
  const newByMatch = new Map();
  for (const rule of oldRules) {
    const key = rule.match.toLowerCase();
    if (!oldByMatch.has(key)) oldByMatch.set(key, Math.max(monthStartMs, rule.at));
  }
  for (const rule of newRules) {
    const key = rule.match.toLowerCase();
    if (!newByMatch.has(key)) newByMatch.set(key, Math.max(monthStartMs, rule.at));
  }
  const allKeys = new Set([...oldByMatch.keys(), ...newByMatch.keys()]);
  const changedStarts = [];
  for (const key of allKeys) {
    const oldAt = oldByMatch.get(key) ?? monthStartMs;
    const newAt = newByMatch.get(key) ?? monthStartMs;
    if (oldAt !== newAt) {
      changedStarts.push(newAt);
    }
  }
  // If only rule ordering changed between overlapping patterns, conservatively include all new starts.
  if (changedStarts.length === 0 && monthlyStartSignature(oldRules) !== monthlyStartSignature(newRules)) {
    changedStarts.push(monthStartMs, ...newByMatch.values());
  }
  return changedStarts;
}

function localDayBoundsForTimestamp(timestampMs, timeZone) {
  const local = partsInTimeZone(new Date(timestampMs), timeZone);
  const year = Number(local.year);
  const month = Number(local.month);
  const day = Number(local.day);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const startMs = localDateTimeToUtc({ year, month, day }, timeZone).getTime();
  const endMs = localDateTimeToUtc({
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  }, timeZone).getTime();
  return {
    dateKey: `${local.year}-${local.month}-${local.day}`,
    startMs,
    endMs,
  };
}

function localDayBoundsForDateKey(dateKey, timeZone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    startMs: localDateTimeToUtc({ year, month, day }, timeZone).getTime(),
    endMs: localDateTimeToUtc({
      year: next.getUTCFullYear(),
      month: next.getUTCMonth() + 1,
      day: next.getUTCDate(),
    }, timeZone).getTime(),
  };
}

function cloneDailyBuckets(source) {
  const result = {};
  if (!source || typeof source !== 'object') return result;
  for (const [dateKey, models] of Object.entries(source)) {
    if (!models || typeof models !== 'object') continue;
    const clonedModels = {};
    for (const [modelName, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object') continue;
      clonedModels[modelName] = {
        model: entry.model || modelName,
        calls: Number(entry.calls) || 0,
        spend: Number(entry.spend) || 0,
        totalTokens: Number(entry.totalTokens) || 0,
        promptTokens: Number(entry.promptTokens) || 0,
        completionTokens: Number(entry.completionTokens) || 0,
        cacheReadTokens: Number(entry.cacheReadTokens) || 0,
      };
    }
    result[dateKey] = clonedModels;
  }
  return result;
}

function addLogToDailyBuckets(buckets, dateKey, row) {
  if (!buckets[dateKey]) buckets[dateKey] = {};
  const modelName = String(row?.model || row?.model_group || '').trim() || 'unknown-model';
  let model = buckets[dateKey][modelName];
  if (!model) {
    model = {
      model: modelName,
      calls: 0,
      spend: 0,
      totalTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
    };
    buckets[dateKey][modelName] = model;
  }
  model.calls += 1;
  model.spend += Number(row?.spend) || 0;
  model.promptTokens += Number(row?.prompt_tokens) || 0;
  model.completionTokens += Number(row?.completion_tokens) || 0;
  model.totalTokens += Number(row?.total_tokens) || 0;
  model.cacheReadTokens += cacheReadTokensFromRow(row);
}

function addModelEntryToMetrics(metrics, entry) {
  metrics.spend += Number(entry.spend) || 0;
  metrics.promptTokens += Number(entry.promptTokens) || 0;
  metrics.completionTokens += Number(entry.completionTokens) || 0;
  metrics.totalTokens += Number(entry.totalTokens) || 0;
  metrics.cacheReadTokens += Number(entry.cacheReadTokens) || 0;

  let model = metrics._modelMap.get(entry.model);
  if (!model) {
    model = {
      model: entry.model,
      calls: 0,
      spend: 0,
      totalTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
    };
    metrics._modelMap.set(entry.model, model);
    metrics.models.push(model);
  }
  model.calls += Number(entry.calls) || 0;
  model.spend += Number(entry.spend) || 0;
  model.promptTokens += Number(entry.promptTokens) || 0;
  model.completionTokens += Number(entry.completionTokens) || 0;
  model.totalTokens += Number(entry.totalTokens) || 0;
  model.cacheReadTokens += Number(entry.cacheReadTokens) || 0;
}

function removeModelsFromMetrics(metrics, predicate) {
  const kept = [];
  metrics._modelMap.clear();
  metrics.spend = 0;
  metrics.totalTokens = 0;
  metrics.promptTokens = 0;
  metrics.completionTokens = 0;
  metrics.cacheReadTokens = 0;
  for (const entry of metrics.models) {
    if (predicate(entry.model)) continue;
    kept.push(entry);
    metrics._modelMap.set(entry.model, entry);
    metrics.spend += Number(entry.spend) || 0;
    metrics.totalTokens += Number(entry.totalTokens) || 0;
    metrics.promptTokens += Number(entry.promptTokens) || 0;
    metrics.completionTokens += Number(entry.completionTokens) || 0;
    metrics.cacheReadTokens += Number(entry.cacheReadTokens) || 0;
  }
  metrics.models = kept;
}

function mergeTimeSlices(slices) {
  const valid = slices
    .filter((slice) => slice.endMs > slice.startMs)
    .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
  if (valid.length <= 1) return valid;
  const merged = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i += 1) {
    const prev = merged[merged.length - 1];
    const next = valid[i];
    if (next.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, next.endMs);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

function rowModelNames(row) {
  const full = String(row?.model || row?.model_group || '').trim();
  const short = full.split('/').pop().replace(/\[[^\]]*\]$/, '').trim();
  return short && short !== full ? [short, full] : [full];
}

function monthlyStartForRow(row, rules) {
  if (!rules || rules.length === 0) return null;
  const names = rowModelNames(row);
  for (const rule of rules) {
    if (names.some((name) => rule.regex.test(name))) return rule.at;
  }
  return null;
}

function monthRowIncluded(row, timestamp, rules) {
  const start = monthlyStartForRow(row, rules);
  return start === null || !Number.isFinite(start) || timestamp >= start;
}

function partsInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
}

function formatUtcBoundary(parts) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${parts.year}-${parts.month}-${parts.day} ${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

function localDateTimeToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const desired = Date.UTC(year, month - 1, day, hour, minute, second);
  const offsetText = new Intl.DateTimeFormat('en-US', {
    timeZone, timeZoneName: 'longOffset',
  }).formatToParts(new Date(desired)).find((part) => part.type === 'timeZoneName')?.value || 'GMT';
  const offset = /^GMT([+-])(\d{2}):?(\d{2})$/.test(offsetText)
    ? (() => {
      const match = offsetText.match(/^GMT([+-])(\d{2}):?(\d{2})$/);
      const sign = match[1] === '-' ? -1 : 1;
      return sign * (Number(match[2]) * 60 + Number(match[3])) * 60 * 1000;
    })()
    : 0;
  return new Date(desired - offset);
}

/**
 * llmproxy 的 spend log 日期参数按 UTC 解释，但月/日边界要按用户时区计算。
 * 返回日期范围使用紧凑格式，避免 URL 编码后部分网关无法解析。
 */
function buildUsageRanges(now = new Date(), timeZone = 'Asia/Shanghai', historyStartDate = '2000-01-01') {
  const local = partsInTimeZone(now, timeZone);
  const year = Number(local.year);
  const month = Number(local.month);
  const day = Number(local.day);
  const nextMonth = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  const nextDayDate = new Date(Date.UTC(year, month - 1, day + 1));
  const monthStart = localDateTimeToUtc({ year, month, day: 1 }, timeZone);
  const monthEnd = localDateTimeToUtc({ ...nextMonth, day: 1 }, timeZone);
  const dayStart = localDateTimeToUtc({ year, month, day }, timeZone);
  const dayEnd = localDateTimeToUtc({
    year: nextDayDate.getUTCFullYear(),
    month: nextDayDate.getUTCMonth() + 1,
    day: nextDayDate.getUTCDate(),
  }, timeZone);
  const historyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(historyStartDate);
  if (!historyMatch) throw new Error(`Invalid llmproxy historyStart: ${historyStartDate}`);
  const [historyYear, historyMonth, historyDay] = historyMatch.slice(1).map(Number);
  const historyStart = localDateTimeToUtc({ year: historyYear, month: historyMonth, day: historyDay }, timeZone);
  return {
    timezone: timeZone,
    today: {
      start: formatUtcBoundary(partsInTimeZone(dayStart, 'UTC')),
      end: formatUtcBoundary(partsInTimeZone(dayEnd, 'UTC')),
    },
    month: {
      start: formatUtcBoundary(partsInTimeZone(monthStart, 'UTC')),
      end: formatUtcBoundary(partsInTimeZone(monthEnd, 'UTC')),
    },
    history: {
      start: formatUtcBoundary(partsInTimeZone(historyStart, 'UTC')),
      end: formatUtcBoundary({
        year: String(now.getUTCFullYear()).padStart(4, '0'),
        month: String(now.getUTCMonth() + 1).padStart(2, '0'),
        day: String(now.getUTCDate()).padStart(2, '0'),
        hour: String(now.getUTCHours()).padStart(2, '0'),
        minute: String(now.getUTCMinutes()).padStart(2, '0'),
        second: String(now.getUTCSeconds()).padStart(2, '0'),
      }),
    },
  };
}

function emptyMetrics() {
  const metrics = {
    spend: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, models: [],
  };
  Object.defineProperty(metrics, '_modelMap', { value: new Map(), enumerable: false });
  return metrics;
}

function cloneMetrics(source) {
  const metrics = emptyMetrics();
  if (!source) return metrics;
  metrics.spend = Number(source.spend) || 0;
  metrics.totalTokens = Number(source.totalTokens) || 0;
  metrics.promptTokens = Number(source.promptTokens) || 0;
  metrics.completionTokens = Number(source.completionTokens) || 0;
  metrics.cacheReadTokens = Number(source.cacheReadTokens) || 0;
  for (const sourceModel of Array.isArray(source.models) ? source.models : []) {
    const model = {
      model: String(sourceModel?.model || 'unknown-model'),
      calls: Number(sourceModel?.calls) || 0,
      spend: Number(sourceModel?.spend) || 0,
      totalTokens: Number(sourceModel?.totalTokens) || 0,
      promptTokens: Number(sourceModel?.promptTokens) || 0,
      completionTokens: Number(sourceModel?.completionTokens) || 0,
      cacheReadTokens: Number(sourceModel?.cacheReadTokens) || 0,
    };
    metrics.models.push(model);
    metrics._modelMap.set(model.model, model);
  }
  return metrics;
}

function toPlainMetrics(metrics) {
  return {
    spend: metrics.spend,
    totalTokens: metrics.totalTokens,
    promptTokens: metrics.promptTokens,
    completionTokens: metrics.completionTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    models: metrics.models.map((item) => ({ ...item })),
  };
}

function usageIdentity(config) {
  return {
    baseUrl: config.baseUrl,
    endUser: config.endUser,
    timezone: config.timezone,
    historyStart: config.historyStart,
  };
}

function sameUsageIdentity(left, right) {
  return left?.baseUrl === right?.baseUrl
    && left?.endUser === right?.endUser
    && left?.timezone === right?.timezone
    && left?.historyStart === right?.historyStart;
}

function rowIdentity(row) {
  if (row?.request_id) return `request:${row.request_id}`;
  return `row:${JSON.stringify([
    row?.startTime,
    row?.endTime,
    row?.model,
    row?.spend,
    row?.total_tokens,
    row?.prompt_tokens,
    row?.completion_tokens,
  ])}`;
}

function buildSnapshotCachedPayload(snapshot) {
  if (!snapshot?.payload) return null;
  return {
    ...snapshot.payload,
    type: 'llmproxy_usage',
    ok: true,
    stale: true,
    warning: '显示上次成功数据',
    today: toPlainMetrics(cloneMetrics(snapshot.payload.today)),
    monthToDate: toPlainMetrics(cloneMetrics(snapshot.payload.monthToDate)),
    history: toPlainMetrics(cloneMetrics(snapshot.payload.history)),
  };
}

function cacheReadTokensFromRow(row) {
  const usage = row?.metadata?.usage_object;
  if (!usage || typeof usage !== 'object') return 0;
  const candidates = [
    usage.prompt_tokens_details?.cached_tokens,
    usage.input_tokens_details?.cached_tokens,
    usage.cache_read_input_tokens,
    usage.cached_tokens,
  ];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const value = Number(candidate);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return 0;
}

function addLogToMetrics(metrics, row) {
  metrics.spend += Number(row?.spend) || 0;
  metrics.promptTokens += Number(row?.prompt_tokens) || 0;
  metrics.completionTokens += Number(row?.completion_tokens) || 0;
  metrics.totalTokens += Number(row?.total_tokens) || 0;
  const cacheReadTokens = cacheReadTokensFromRow(row);
  metrics.cacheReadTokens += cacheReadTokens;

  const modelName = String(row?.model || row?.model_group || '').trim() || 'unknown-model';
  let model = metrics._modelMap.get(modelName);
  if (!model) {
    model = {
      model: modelName, calls: 0, spend: 0, totalTokens: 0, promptTokens: 0, completionTokens: 0, cacheReadTokens: 0,
    };
    metrics._modelMap.set(modelName, model);
    metrics.models.push(model);
  }
  model.calls += 1;
  model.spend += Number(row?.spend) || 0;
  model.promptTokens += Number(row?.prompt_tokens) || 0;
  model.completionTokens += Number(row?.completion_tokens) || 0;
  model.totalTokens += Number(row?.total_tokens) || 0;
  model.cacheReadTokens += cacheReadTokens;
}

function sortModelMetrics(metrics) {
  metrics.models.sort((a, b) => (b.spend - a.spend)
    || (b.totalTokens - a.totalTokens)
    || (a.model || '').localeCompare(b.model || ''));
}

function buildUsagePayload(config, now, metrics, monthlyStart = [], extra = {}) {
  const effectiveQuota = extra.monthlyQuotaUsd ?? config.monthlyQuotaUsd;
  return {
    type: 'llmproxy_usage',
    ok: true,
    ...(extra.stale ? { stale: true } : {}),
    ...(extra.warning ? { warning: extra.warning } : {}),
    endUser: config.endUser,
    timezone: config.timezone,
    monthlyQuotaUsd: effectiveQuota,
    monthlyStart: monthlyStart.map((rule) => ({ match: rule.match, start: rule.start })),
    updatedAt: now.toISOString(),
    ...metrics,
  };
}

function createUsageCollector({
  fetchImpl = globalThis.fetch,
  cacheTtlMs = 3 * 60 * 1000,
  initialTimeoutMs = 15 * 60 * 1000,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  snapshotPath = '',
  nowProvider = () => new Date(),
  log = () => {},
} = {}) {
  let activeCacheTtlMs = cacheTtlMs;
  let cache = null;
  let cachedAt = 0;
  let cacheIdentity = null;
  let cacheMonthlyStartKey = null;
  let refreshedInMemory = false;
  let snapshot = null;
  let pending = null;
  let pendingKey = '';
  let pendingController = null;
  let pendingProgressListeners = new Set();
  let lastRemoteBudget = null;

  function readSnapshot() {
    if (!snapshotPath) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
      if ((parsed?.version !== SNAPSHOT_VERSION && parsed?.version !== 1)
          || !parsed?.payload
          || !Number.isFinite(Date.parse(parsed.lastSyncedAt))) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function writeSnapshot(nextSnapshot) {
    if (!snapshotPath) return;
    const directory = path.dirname(snapshotPath);
    const tempPath = `${snapshotPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(tempPath, `${JSON.stringify(nextSnapshot, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tempPath, snapshotPath);
    } catch {
      try { fs.rmSync(tempPath, { force: true }); } catch {}
    }
  }

  snapshot = readSnapshot();
  cache = buildSnapshotCachedPayload(snapshot);
  cachedAt = Date.parse(snapshot?.payload?.updatedAt || '') || 0;
  cacheIdentity = snapshot?.identity || null;

  async function fetchRemotePremiumBudget(config, monthKey, signal) {
    if (!config.budgetApiUrl) return null;
    const linked = linkAbortSignal(signal, BUDGET_API_TIMEOUT_MS);
    try {
      const res = await fetchImpl(config.budgetApiUrl, {
        headers: { Accept: 'application/json' },
        signal: linked.signal,
      });
      if (!res.ok) return null;
      const body = await res.json();
      const parsed = extractRemotePremiumBudgetSync(body, config.endUser, monthKey, config.timezone);
      if (parsed) {
        lastRemoteBudget = parsed;
        log(`[llmproxy] premium-budget synced rules=${parsed.rules.length} quota=${parsed.quotaUsd ?? 'local'}`);
        return parsed;
      }
      return null;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log(`[llmproxy] premium-budget sync skipped: ${msg}`);
      return lastRemoteBudget && lastRemoteBudget.monthKey === monthKey ? lastRemoteBudget : null;
    } finally {
      linked.cleanup();
    }
  }

  async function fetchLogsPage(config, range, page, signal, timeoutOverrideMs) {
    const params = new URLSearchParams({
      start_date: range.start,
      end_date: range.end,
      end_user: config.endUser,
      page: String(page),
      page_size: LOG_PAGE_SIZE,
      sort_by: 'startTime',
      sort_order: 'asc',
    });
    const linked = linkAbortSignal(signal, timeoutOverrideMs ?? requestTimeoutMs);
    const startedAt = Date.now();
    try {
      const res = await fetchImpl(`${config.baseUrl}/spend/logs/v2?${params}`, {
        headers: { Authorization: `Bearer ${config.authToken}`, Accept: 'application/json' },
        signal: linked.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body?.total_is_capped === true) throw new Error('llmproxy spend log result is capped');
      return body;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log(`[llmproxy] page=${page} range=${range.start}..${range.end} failed in ${Date.now() - startedAt}ms: ${msg}`);
      throw error;
    } finally {
      linked.cleanup();
    }
  }

  async function fetchLogs(config, range, signal) {
    const startedAt = Date.now();
    const startMs = Date.parse(`${range.start.replace(' ', 'T')}Z`);
    const endMs = Date.parse(`${range.end.replace(' ', 'T')}Z`);
    const page1Timeout = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs > WIDE_RANGE_MS
      ? Math.min(requestTimeoutMs, WIDE_RANGE_PROBE_TIMEOUT_MS)
      : requestTimeoutMs;
    const firstBody = await fetchLogsPage(config, range, 1, signal, page1Timeout);
    const totalPages = Math.max(1, Number(firstBody?.total_pages) || 1);
    const firstRows = Array.isArray(firstBody?.data) ? firstBody.data : [];
    log(`[llmproxy] range=${range.start}..${range.end} page=1/${totalPages} rows=${firstRows.length} (${Date.now() - startedAt}ms)`);
    if (totalPages === 1) return firstRows;

    const pageBuckets = new Array(totalPages);
    pageBuckets[0] = firstRows;
    let nextPage = 2;
    const workerCount = Math.min(LOG_PAGE_CONCURRENCY, totalPages - 1);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextPage <= totalPages) {
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('llmproxy fetch aborted');
        }
        const currentPage = nextPage;
        nextPage += 1;
        const body = await fetchLogsPage(config, range, currentPage, signal);
        pageBuckets[currentPage - 1] = Array.isArray(body?.data) ? body.data : [];
      }
    }));
    const rows = pageBuckets.flat();
    log(`[llmproxy] range=${range.start}..${range.end} done pages=${totalPages} totalRows=${rows.length} (${Date.now() - startedAt}ms)`);
    return rows;
  }

  async function fetchLogsAdaptive(config, range, signal, depth = 0) {
    try {
      return await fetchLogs(config, range, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const startMs = Date.parse(`${range.start.replace(' ', 'T')}Z`);
      const endMs = Date.parse(`${range.end.replace(' ', 'T')}Z`);
      const msg = error instanceof Error ? error.message : String(error);
      const splittable = /capped|timed out|HTTP (?:502|504)/i.test(msg);
      if (depth >= 24 || !splittable
          || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs - startMs <= 60000) {
        throw error;
      }
      const mid = formatUtcBoundary(partsInTimeZone(new Date(startMs + Math.floor((endMs - startMs) / 2)), 'UTC'));
      log(`[llmproxy] splitting range ${range.start}..${range.end} at ${mid} (reason: ${msg})`);
      const left = await fetchLogsAdaptive(config, { start: range.start, end: mid }, signal, depth + 1);
      const right = await fetchLogsAdaptive(config, { start: mid, end: range.end }, signal, depth + 1);
      return left.concat(right);
    }
  }

  function buildDailyRanges(startMs, endMs, timeZone) {
    const out = [];
    let cursorMs = startMs;
    while (cursorMs < endMs) {
      const local = partsInTimeZone(new Date(cursorMs), timeZone);
      const dayStart = localDateTimeToUtc({
        year: Number(local.year), month: Number(local.month), day: Number(local.day),
      }, timeZone).getTime();
      const next = new Date(Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day) + 1));
      const dayEnd = localDateTimeToUtc({
        year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(),
      }, timeZone).getTime();
      if (!(dayEnd > cursorMs)) break;
      const rangeStartMs = Math.max(dayStart, startMs);
      const rangeEndMs = Math.min(dayEnd, endMs);
      if (rangeEndMs > rangeStartMs) {
        out.push({
          start: formatUtcBoundary(partsInTimeZone(new Date(rangeStartMs), 'UTC')),
          end: formatUtcBoundary(partsInTimeZone(new Date(rangeEndMs), 'UTC')),
        });
      }
      cursorMs = dayEnd;
    }
    return out;
  }

  async function fetchRangesConcurrent(config, ranges, signal) {
    if (ranges.length === 0) return [];
    const buckets = new Array(ranges.length);
    let nextIdx = 0;
    const workers = Math.min(DAY_RANGE_CONCURRENCY, ranges.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (nextIdx < ranges.length) {
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error('llmproxy fetch aborted');
        }
        const idx = nextIdx;
        nextIdx += 1;
        buckets[idx] = await fetchLogsAdaptive(config, ranges[idx], signal);
      }
    }));
    return buckets.flat();
  }

  async function rebuildMonthToDate(config, { monthStartMs, monthEndMs, nowMs, rules, signal }) {
    const metrics = emptyMetrics();
    const dailyBuckets = {};
    const seen = new Set();
    const dayRanges = buildDailyRanges(monthStartMs, Math.min(nowMs, monthEndMs), config.timezone);
    const rows = await fetchRangesConcurrent(config, dayRanges, signal);
    for (const row of rows) {
      const key = rowIdentity(row);
      if (seen.has(key)) continue;
      seen.add(key);
      const timestamp = Date.parse(String(row?.startTime || ''));
      if (!Number.isFinite(timestamp) || timestamp < monthStartMs || timestamp >= monthEndMs) continue;
      const { dateKey } = localDayBoundsForTimestamp(timestamp, config.timezone);
      addLogToDailyBuckets(dailyBuckets, dateKey, row);
      if (!monthRowIncluded(row, timestamp, rules)) continue;
      addLogToMetrics(metrics, row);
    }
    sortModelMetrics(metrics);
    return { metrics, dailyBuckets };
  }

  async function refresh(rawConfig, {
    timeoutMs = 120000,
    force = false,
    cacheTtlMs: overrideCacheTtlMs,
    onProgress,
  } = {}) {
    if (typeof overrideCacheTtlMs === 'number' && overrideCacheTtlMs >= 0) {
      activeCacheTtlMs = overrideCacheTtlMs;
    }
    const config = normalizeConfig(rawConfig);
    if (!config.enabled) {
      return { status: 'disabled', message: 'llmproxy 用量统计已关闭' };
    }
    if (!config.baseUrl) throw new Error('LLMPROXY_BASE_URL is not configured');
    if (!config.authToken) throw new Error('LLMPROXY_API_KEY is not configured');
    if (!config.endUser) {
      throw new Error('llmproxy usage configuration incomplete: endUser is required');
    }
    const identity = usageIdentity(config);
    const monthlyStartKey = JSON.stringify(config.monthlyStart);
    const checkNowMs = nowProvider().getTime();
    if (!force && cache && sameUsageIdentity(cacheIdentity, identity)
        && checkNowMs - cachedAt < activeCacheTtlMs && cacheMonthlyStartKey === monthlyStartKey) {
      return cache;
    }
    const currentKey = JSON.stringify({
      identity,
      monthlyStartKey,
      budgetApiUrl: config.budgetApiUrl,
      hasAuth: Boolean(config.authToken),
      authLength: config.authToken.length,
      authTail: config.authToken.slice(-6),
    });
    if (pending) {
      if (pendingKey === currentKey) {
        if (typeof onProgress === 'function') pendingProgressListeners.add(onProgress);
        return pending;
      }
      pendingController?.abort(new Error('llmproxy config changed'));
    }

    const controller = new AbortController();
    const progressListeners = new Set();
    if (typeof onProgress === 'function') progressListeners.add(onProgress);
    pendingKey = currentKey;
    pendingController = controller;
    pendingProgressListeners = progressListeners;

    const runPromise = (async () => {
      const now = nowProvider();
      const ranges = buildUsageRanges(now, config.timezone, config.historyStart);
      const usableSnapshot = snapshot && sameUsageIdentity(snapshot.identity, identity) ? snapshot : null;
      const historyStartMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(config.historyStart);
      if (!historyStartMatch) throw new Error(`Invalid llmproxy historyStart: ${config.historyStart}`);
      const [historyYear, historyMonth, historyDay] = historyStartMatch.slice(1).map(Number);
      const historyStartMs = localDateTimeToUtc(
        { year: historyYear, month: historyMonth, day: historyDay },
        config.timezone,
      ).getTime();

      const nowMs = now.getTime();
      const localNow = partsInTimeZone(now, config.timezone);
      const todayKey = `${localNow.year}-${localNow.month}-${localNow.day}`;
      const monthKey = `${localNow.year}-${localNow.month}`;
      const todayStart = Date.parse(`${ranges.today.start.replace(' ', 'T')}Z`);
      const todayEnd = Date.parse(`${ranges.today.end.replace(' ', 'T')}Z`);
      const monthStart = Date.parse(`${ranges.month.start.replace(' ', 'T')}Z`);
      const monthEnd = Date.parse(`${ranges.month.end.replace(' ', 'T')}Z`);

      const lastDeepSyncMs = usableSnapshot
        ? Date.parse(usableSnapshot.lastDeepSyncAt || usableSnapshot.lastSyncedAt || '')
        : NaN;
      const shouldDeepReconcile = !!usableSnapshot
        && !force
        && Number.isFinite(lastDeepSyncMs)
        && nowMs - lastDeepSyncMs >= DEEP_RECONCILE_INTERVAL_MS;
      const overlapMs = shouldDeepReconcile ? DEEP_INCREMENTAL_OVERLAP_MS : FAST_INCREMENTAL_OVERLAP_MS;

      const incrementalStartMs = usableSnapshot
        ? Math.max(historyStartMs, Date.parse(usableSnapshot.lastSyncedAt) - overlapMs)
        : historyStartMs;
      const fetchRange = usableSnapshot
        ? {
            start: formatUtcBoundary(partsInTimeZone(new Date(incrementalStartMs), 'UTC')),
            end: ranges.history.end,
          }
        : ranges.history;

      const initialEffectiveTimeoutMs = usableSnapshot ? timeoutMs : Math.max(timeoutMs, initialTimeoutMs);
      let timer = setTimeout(
        () => controller.abort(new Error(`llmproxy sync timed out after ${initialEffectiveTimeoutMs}ms`)),
        initialEffectiveTimeoutMs,
      );

      const syncMode = !usableSnapshot
        ? 'initial'
        : (shouldDeepReconcile ? 'incremental-deep' : 'incremental-fast');
      log(`[llmproxy] sync start mode=${syncMode} range=${fetchRange.start}..${fetchRange.end}`);

      try {
        let remoteBudget = null;
        let prefetchedIncrementalRows = null;
        if (usableSnapshot) {
          [remoteBudget, prefetchedIncrementalRows] = await Promise.all([
            fetchRemotePremiumBudget(config, monthKey, controller.signal),
            fetchLogsAdaptive(config, fetchRange, controller.signal),
          ]);
        } else {
          remoteBudget = await fetchRemotePremiumBudget(config, monthKey, controller.signal);
        }

        const effectiveMonthlyStart = remoteBudget && remoteBudget.rules.length > 0
          ? mergeMonthlyStartRules(config.monthlyStart, remoteBudget.rules, config.timezone)
          : config.monthlyStart;
        const effectiveMonthlyQuotaUsd = remoteBudget && remoteBudget.quotaUsd !== null
          ? remoteBudget.quotaUsd
          : config.monthlyQuotaUsd;

        const startRules = compileMonthlyStart(effectiveMonthlyStart, config.timezone)
          .filter((rule) => Number.isFinite(rule.at) && rule.at > monthStart);
        const startSignature = monthlyStartSignature(startRules);
        const needsMonthRebuild = !!usableSnapshot && usableSnapshot.monthKey === monthKey
          && (usableSnapshot.monthlyStartSignature ?? '[]') !== startSignature;

        if (usableSnapshot && needsMonthRebuild) {
          const rebuildTimeoutMs = Math.max(timeoutMs, initialTimeoutMs);
          clearTimeout(timer);
          timer = setTimeout(
            () => controller.abort(new Error(`llmproxy sync timed out after ${rebuildTimeoutMs}ms`)),
            rebuildTimeoutMs,
          );
        }

        const today = usableSnapshot?.todayKey === todayKey
          ? cloneMetrics(usableSnapshot.payload.today)
          : emptyMetrics();
        const history = usableSnapshot
          ? cloneMetrics(usableSnapshot.payload.history)
          : emptyMetrics();

        let monthDailyBuckets = {};
        let monthDailyBucketsComplete = false;
        if (!usableSnapshot || usableSnapshot.monthKey !== monthKey) {
          monthDailyBuckets = {};
          monthDailyBucketsComplete = true;
        } else if (usableSnapshot.monthDailyBucketsComplete && usableSnapshot.monthDailyBuckets) {
          monthDailyBuckets = cloneDailyBuckets(usableSnapshot.monthDailyBuckets);
          monthDailyBucketsComplete = true;
        }

        let monthToDate = usableSnapshot?.monthKey === monthKey
          ? cloneMetrics(usableSnapshot.payload.monthToDate)
          : emptyMetrics();

        const recentCutoff = nowMs - DEEP_INCREMENTAL_OVERLAP_MS;
        const recentKeepFrom = Math.min(incrementalStartMs, recentCutoff);
        const recentRows = (Array.isArray(usableSnapshot?.recentRows) ? usableSnapshot.recentRows : [])
          .filter((item) => item && item.key && Number.isFinite(Number(item.at))
            && Number(item.at) >= recentKeepFrom);
        const processed = new Set(recentRows.map((item) => item.key));
        let totalFetchedRows = 0;

        const ingestRows = (rows, skipMonthKeys = null, skipAllMonth = false) => {
          totalFetchedRows += rows.length;
          for (const row of rows) {
            const key = rowIdentity(row);
            if (processed.has(key)) continue;
            processed.add(key);
            addLogToMetrics(history, row);
            const timestamp = Date.parse(String(row?.startTime || ''));
            if (Number.isFinite(timestamp)) {
              if (timestamp >= todayStart && timestamp < todayEnd) addLogToMetrics(today, row);
              if (timestamp >= monthStart && timestamp < monthEnd) {
                if (monthDailyBucketsComplete) {
                  const { dateKey } = localDayBoundsForTimestamp(timestamp, config.timezone);
                  addLogToDailyBuckets(monthDailyBuckets, dateKey, row);
                }
                if (!skipAllMonth && !(skipMonthKeys && skipMonthKeys.has(key))
                    && monthRowIncluded(row, timestamp, startRules)) {
                  addLogToMetrics(monthToDate, row);
                }
              }
              if (timestamp >= recentCutoff) recentRows.push({ key, at: timestamp });
            }
          }
        };

        const buildCurrentPayload = (extra = {}) => {
          sortModelMetrics(today);
          sortModelMetrics(monthToDate);
          sortModelMetrics(history);
          const plainToday = toPlainMetrics(today);
          const plainMonth = toPlainMetrics(monthToDate);
          const plainHistory = toPlainMetrics(history);
          const remainingUsd = effectiveMonthlyQuotaUsd - plainMonth.spend;
          const usedPercent = effectiveMonthlyQuotaUsd > 0
            ? (plainMonth.spend / effectiveMonthlyQuotaUsd) * 100
            : null;
          return buildUsagePayload(
            config,
            now,
            { today: plainToday, monthToDate: plainMonth, history: plainHistory, remainingUsd, usedPercent },
            startRules,
            { ...extra, monthlyQuotaUsd: effectiveMonthlyQuotaUsd },
          );
        };

        if (usableSnapshot) {
          const incrementalRows = prefetchedIncrementalRows ?? [];
          if (!needsMonthRebuild) {
            ingestRows(incrementalRows);
          } else {
            const parsedOldRules = parseMonthlyStartSignature(usableSnapshot.monthlyStartSignature);
            if (!parsedOldRules) {
              const fullRebuilt = await rebuildMonthToDate(config, {
                monthStartMs: monthStart,
                monthEndMs: monthEnd,
                nowMs,
                rules: startRules,
                signal: controller.signal,
              });
              monthToDate = fullRebuilt.metrics;
              monthDailyBuckets = fullRebuilt.dailyBuckets;
              monthDailyBucketsComplete = true;
              ingestRows(incrementalRows, null, true);
            } else {
              const compiledOldRules = compileMonthlyStart(parsedOldRules, config.timezone)
                .filter((rule) => Number.isFinite(rule.at) && rule.at > monthStart);
              const isModelAffected = (modelName) => (
                effectiveModelStartMs(modelName, compiledOldRules, monthStart)
                !== effectiveModelStartMs(modelName, startRules, monthStart)
              );
              const changedNewStarts = computeChangedRuleNewStarts(compiledOldRules, startRules, monthStart);

              removeModelsFromMetrics(monthToDate, isModelAffected);
              const rebuiltAffectedKeys = new Set();
              const monthCapEndMs = Math.min(nowMs, monthEnd);

              if (monthDailyBucketsComplete) {
                const rawSlices = [];
                for (const newAt of changedNewStarts) {
                  if (newAt <= monthStart || newAt >= monthCapEndMs) continue;
                  const bounds = localDayBoundsForTimestamp(newAt, config.timezone);
                  if (newAt > bounds.startMs) {
                    rawSlices.push({
                      startMs: newAt,
                      endMs: Math.min(bounds.endMs, monthCapEndMs),
                    });
                  }
                }
                const extraSlices = mergeTimeSlices(
                  rawSlices
                    .map((slice) => ({
                      startMs: slice.startMs,
                      endMs: Math.min(slice.endMs, incrementalStartMs),
                    }))
                    .filter((slice) => slice.endMs > slice.startMs),
                );
                const extraRanges = extraSlices.map((slice) => ({
                  start: formatUtcBoundary(partsInTimeZone(new Date(slice.startMs), 'UTC')),
                  end: formatUtcBoundary(partsInTimeZone(new Date(slice.endMs), 'UTC')),
                }));
                const boundaryRows = extraRanges.length > 0
                  ? await fetchRangesConcurrent(config, extraRanges, controller.signal)
                  : [];
                log(`[llmproxy] month rebuild mode=buckets extraSlices=${extraRanges.length} extraRows=${boundaryRows.length}`);

                for (const [dateKey, dayModels] of Object.entries(monthDailyBuckets)) {
                  const bounds = localDayBoundsForDateKey(dateKey, config.timezone);
                  if (!bounds) continue;
                  for (const [modelName, entry] of Object.entries(dayModels)) {
                    if (!isModelAffected(modelName)) continue;
                    const modelStart = effectiveModelStartMs(modelName, startRules, monthStart);
                    if (bounds.startMs >= modelStart) {
                      addModelEntryToMetrics(monthToDate, entry);
                    }
                  }
                }

                const seenBoundary = new Set();
                for (const row of [...boundaryRows, ...incrementalRows]) {
                  const key = rowIdentity(row);
                  if (seenBoundary.has(key)) continue;
                  seenBoundary.add(key);
                  const modelName = String(row?.model || row?.model_group || '').trim() || 'unknown-model';
                  if (!isModelAffected(modelName)) continue;
                  const timestamp = Date.parse(String(row?.startTime || ''));
                  if (!Number.isFinite(timestamp) || timestamp < monthStart || timestamp >= monthEnd) continue;
                  const modelStart = effectiveModelStartMs(modelName, startRules, monthStart);
                  const startDay = localDayBoundsForTimestamp(modelStart, config.timezone);
                  if (modelStart > startDay.startMs && timestamp >= modelStart && timestamp < startDay.endMs) {
                    addLogToMetrics(monthToDate, row);
                    rebuiltAffectedKeys.add(key);
                  }
                }
              } else {
                const minChangedNewStart = changedNewStarts.length > 0
                  ? Math.max(monthStart, Math.min(...changedNewStarts))
                  : monthStart;
                const extraRanges = minChangedNewStart < incrementalStartMs
                  ? buildDailyRanges(minChangedNewStart, Math.min(incrementalStartMs, monthCapEndMs), config.timezone)
                  : [];
                const extraRows = extraRanges.length > 0
                  ? await fetchRangesConcurrent(config, extraRanges, controller.signal)
                  : [];
                log(`[llmproxy] month rebuild mode=targeted extraDays=${extraRanges.length} extraRows=${extraRows.length}`);

                const seenAffected = new Set();
                for (const row of [...extraRows, ...incrementalRows]) {
                  const key = rowIdentity(row);
                  if (seenAffected.has(key)) continue;
                  seenAffected.add(key);
                  const modelName = String(row?.model || row?.model_group || '').trim() || 'unknown-model';
                  if (!isModelAffected(modelName)) continue;
                  const timestamp = Date.parse(String(row?.startTime || ''));
                  if (!Number.isFinite(timestamp) || timestamp < monthStart || timestamp >= monthEnd) continue;
                  if (!monthRowIncluded(row, timestamp, startRules)) continue;
                  addLogToMetrics(monthToDate, row);
                  rebuiltAffectedKeys.add(key);
                }
              }

              ingestRows(incrementalRows, rebuiltAffectedKeys);
            }
          }
        } else {
          const recentStartMs = Math.max(historyStartMs, monthStart);
          if (nowMs > recentStartMs) {
            const monthRanges = buildDailyRanges(recentStartMs, nowMs, config.timezone);
            const monthRows = await fetchRangesConcurrent(config, monthRanges, controller.signal);
            ingestRows(monthRows);
          }

          if (historyStartMs < recentStartMs) {
            const partialPayload = buildCurrentPayload({
              stale: true,
              warning: '已完成本月统计，正在后台补齐历史累计…',
            });
            for (const listener of progressListeners) {
              try { listener(partialPayload); } catch {}
            }
            let cursorMs = recentStartMs;
            let consecutiveEmpty = 0;
            while (cursorMs > historyStartMs) {
              if (consecutiveEmpty >= 2) {
                const probeRange = {
                  start: formatUtcBoundary(partsInTimeZone(new Date(historyStartMs), 'UTC')),
                  end: formatUtcBoundary(partsInTimeZone(new Date(cursorMs), 'UTC')),
                };
                const probeRows = await fetchLogsAdaptive(config, probeRange, controller.signal);
                log(`[llmproxy] backfill probe=${probeRange.start}..${probeRange.end} rows=${probeRows.length}`);
                ingestRows(probeRows);
                break;
              }
              const chunkStartMs = Math.max(historyStartMs, cursorMs - BACKFILL_CHUNK_MS);
              const chunkRange = {
                start: formatUtcBoundary(partsInTimeZone(new Date(chunkStartMs), 'UTC')),
                end: formatUtcBoundary(partsInTimeZone(new Date(cursorMs), 'UTC')),
              };
              const chunkRows = await fetchLogsAdaptive(config, chunkRange, controller.signal);
              log(`[llmproxy] backfill chunk=${chunkRange.start}..${chunkRange.end} rows=${chunkRows.length}`);
              if (chunkRows.length === 0) {
                consecutiveEmpty += 1;
              } else {
                consecutiveEmpty = 0;
                ingestRows(chunkRows);
              }
              cursorMs = chunkStartMs;
            }
          }
        }

        const payload = buildCurrentPayload();
        cache = payload;
        cachedAt = nowMs;
        cacheIdentity = identity;
        cacheMonthlyStartKey = monthlyStartKey;
        refreshedInMemory = true;

        // Keep every row inside the 6h overlap window (never slice by count) so high-traffic
        // periods (>1500 rows/6h) cannot drop keys and repeatedly re-count rows on later polls.
        const nextSnapshot = {
          version: SNAPSHOT_VERSION,
          identity,
          lastSyncedAt: now.toISOString(),
          lastDeepSyncAt: !usableSnapshot || shouldDeepReconcile
            ? now.toISOString()
            : (usableSnapshot.lastDeepSyncAt || usableSnapshot.lastSyncedAt),
          todayKey,
          monthKey,
          monthlyStartSignature: startSignature,
          recentRows,
          ...(monthDailyBucketsComplete ? { monthDailyBuckets, monthDailyBucketsComplete: true } : {}),
          payload,
        };
        snapshot = nextSnapshot;
        writeSnapshot(nextSnapshot);
        log(`[llmproxy] sync done fetchedRows=${totalFetchedRows} monthSpend=${payload.monthToDate?.spend.toFixed(2)} historySpend=${payload.history?.spend.toFixed(2)}`);
        return payload;
      } finally {
        clearTimeout(timer);
      }
    })();

    pending = runPromise;
    try {
      return await runPromise;
    } finally {
      if (pending === runPromise) {
        pending = null;
        pendingKey = '';
        pendingController = null;
        pendingProgressListeners = new Set();
      }
    }
  }

  function getCached(rawConfig) {
    if (!rawConfig || !cacheIdentity) return cache;
    const config = normalizeConfig(rawConfig);
    if (!sameUsageIdentity(cacheIdentity, usageIdentity(config))) return null;
    if (!cache) return null;
    const localNow = partsInTimeZone(nowProvider(), config.timezone);
    const currentMonthKey = `${localNow.year}-${localNow.month}`;
    const effectiveQuota = lastRemoteBudget && lastRemoteBudget.monthKey === currentMonthKey
      && lastRemoteBudget.quotaUsd !== null
      ? lastRemoteBudget.quotaUsd
      : config.monthlyQuotaUsd;
    const monthSpend = Number(cache?.monthToDate?.spend) || 0;
    return {
      ...cache,
      monthlyQuotaUsd: effectiveQuota,
      remainingUsd: effectiveQuota - monthSpend,
      usedPercent: effectiveQuota > 0 ? (monthSpend / effectiveQuota) * 100 : null,
    };
  }

  function isFresh() {
    return refreshedInMemory && !!cache && nowProvider().getTime() - cachedAt < activeCacheTtlMs;
  }

  return { refresh, getCached, isFresh };
}

module.exports = {
  DEFAULT_LLMPROXY_BUDGET_API_URL,
  buildUsageRanges,
  buildUsagePayload,
  addLogToMetrics,
  cacheReadTokensFromRow,
  emptyMetrics,
  formatUtcBoundary,
  compileMonthlyStart,
  createUsageCollector,
  extractRemotePremiumBudgetSync,
  mergeMonthlyStartRules,
  monthRowIncluded,
  monthlyStartSignature,
  normalizeConfig,
  normalizeMonthlyStart,
  parseMonthlyStartDate,
};
