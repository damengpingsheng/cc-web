/**
 * APIRouter 模型 key 可读用量。
 *
 * 仅使用模型 API key 可访问的接口：/api/status、/api/usage/token/ 和 /api/log/token。
 * 订阅余额取当前 key 最新一条带订阅计费信息的日志；同时将 /api/log/token 按天增量
 * 归档到本地台账，统计今日 / 近 3 天 / 近 7 天费用、Token 与按模型明细，并在离线日志
 * 缺口时按 key total_used 每日快照差值补齐费用。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SNAPSHOT_VERSION = 2;
const LOG_BATCH_CAP = 1000;
const LEDGER_RETENTION_DAYS = 35;
const SEEN_LOG_RETENTION_BUFFER_SEC = 3600;
const SEEN_LOG_MIN_WINDOW_SEC = 24 * 3600;

function normalizeConfig(raw = {}) {
  return {
    enabled: raw.enabled !== false,
    baseUrl: String(raw.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, ''),
    authToken: String(raw.authToken || '').trim(),
    timezone: String(raw.timezone || 'Asia/Shanghai').trim() || 'Asia/Shanghai',
  };
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseRetryAfterMs(value, now = Date.now()) {
  if (value === null || value === undefined || value === '') return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

function fingerprintToken(authToken) {
  if (!authToken) return '';
  return crypto.createHash('sha256').update(authToken).digest('hex').slice(0, 12);
}

function usageIdentity(config) {
  return {
    baseUrl: config.baseUrl,
    timezone: config.timezone,
    keyFingerprint: fingerprintToken(config.authToken),
  };
}

function sameUsageIdentity(left, right) {
  if (!left || !right) return false;
  if (left.baseUrl !== right.baseUrl || left.timezone !== right.timezone) return false;
  if (left.keyFingerprint && right.keyFingerprint) {
    return left.keyFingerprint === right.keyFingerprint;
  }
  return true;
}

function buildSnapshotCachedPayload(snapshot) {
  if (!snapshot?.payload) return null;
  return {
    ...snapshot.payload,
    type: 'apirouter_usage',
    ok: true,
    stale: true,
    warning: '显示上次成功数据',
  };
}

function buildQuotaDisplay(statusData) {
  const quotaPerUnit = finiteNumber(statusData?.quota_per_unit);
  if (!quotaPerUnit || quotaPerUnit <= 0) {
    throw new Error('APIRouter quota_per_unit is unavailable');
  }
  const type = String(statusData?.quota_display_type || 'USD').trim().toUpperCase();
  const usdExchangeRate = finiteNumber(statusData?.usd_exchange_rate) || 1;
  const customExchangeRate = finiteNumber(statusData?.custom_currency_exchange_rate) || 1;
  const customSymbol = String(statusData?.custom_currency_symbol || '').trim() || '¤';
  if (type === 'CNY') return { type, quotaPerUnit, exchangeRate: usdExchangeRate, symbol: '¥' };
  if (type === 'TOKENS') return { type, quotaPerUnit, exchangeRate: 1, symbol: '' };
  if (type === 'CUSTOM') return { type, quotaPerUnit, exchangeRate: customExchangeRate, symbol: customSymbol };
  return { type: 'USD', quotaPerUnit, exchangeRate: 1, symbol: '$' };
}

function quotaToDisplay(value, display) {
  const quota = finiteNumber(value);
  if (quota === null) return null;
  if (display.type === 'TOKENS') return quota;
  return (quota / display.quotaPerUnit) * display.exchangeRate;
}

function parseLogOther(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function dateKeyInTimeZone(epochMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const map = Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
  return `${map.year}-${map.month}-${map.day}`;
}

function shiftDateKey(dateKey, deltaDays) {
  const match = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateKey;
  const utcMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays);
  return new Date(utcMs).toISOString().slice(0, 10);
}

function localDayStartSec(dateKey, timeZone) {
  const match = String(dateKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return 0;
  const desired = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0);
  const offsetText = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  }).formatToParts(new Date(desired)).find((part) => part.type === 'timeZoneName')?.value || 'GMT';
  const offsetMatch = offsetText.match(/^GMT([+-])(\d{2}):?(\d{2})$/);
  const offsetMs = offsetMatch
    ? (offsetMatch[1] === '-' ? -1 : 1) * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3])) * 60 * 1000
    : 0;
  return Math.floor((desired - offsetMs) / 1000);
}

function enumerateDateKeys(startDateKey, endDateKey, maxDays = 60) {
  if (!startDateKey || !endDateKey || startDateKey > endDateKey) return [];
  const result = [];
  let current = startDateKey;
  for (let i = 0; i < maxDays && current <= endDateKey; i += 1) {
    result.push(current);
    current = shiftDateKey(current, 1);
  }
  return result;
}

function createEmptyDayBucket(date) {
  return {
    date,
    calls: 0,
    quota: 0,
    totalTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    models: {},
    minLogAt: null,
    maxLogAt: null,
    completeFromStart: false,
    hasLogGap: false,
    startTotalUsedQuota: null,
    endTotalUsedQuota: null,
    endTotalUsedAt: null,
  };
}

function cloneLedger(ledger) {
  if (!ledger) {
    return {
      allHistoryComplete: false,
      firstObservedDate: null,
      firstCompleteDate: null,
      lastLogMaxAt: null,
      lastTotalUsedQuota: null,
      lastPollAt: null,
      seenLogKeys: [],
      days: {},
    };
  }
  const clonedDays = {};
  for (const [dateKey, day] of Object.entries(ledger.days || {})) {
    const clonedModels = {};
    for (const [model, entry] of Object.entries(day.models || {})) {
      clonedModels[model] = { ...entry };
    }
    clonedDays[dateKey] = {
      ...day,
      models: clonedModels,
    };
  }
  return {
    allHistoryComplete: Boolean(ledger.allHistoryComplete),
    firstObservedDate: ledger.firstObservedDate || null,
    firstCompleteDate: ledger.firstCompleteDate || null,
    lastLogMaxAt: finiteNumber(ledger.lastLogMaxAt),
    lastTotalUsedQuota: finiteNumber(ledger.lastTotalUsedQuota),
    lastPollAt: finiteNumber(ledger.lastPollAt),
    seenLogKeys: Array.isArray(ledger.seenLogKeys)
      ? ledger.seenLogKeys.map((item) => ({ key: String(item.key), at: Number(item.at) || 0 }))
      : [],
    days: clonedDays,
  };
}

function ensureDayBucket(days, dateKey) {
  if (!days[dateKey]) {
    days[dateKey] = createEmptyDayBucket(dateKey);
  }
  return days[dateKey];
}

function parseConsumeLogRow(row) {
  const rowType = finiteNumber(row?.type);
  if (rowType !== null && rowType !== 2) return null;

  const createdAt = finiteNumber(row?.created_at);
  if (createdAt === null || createdAt <= 0) return null;

  const quota = Math.max(0, finiteNumber(row?.quota) ?? 0);
  const rawPrompt = Math.max(0, finiteNumber(row?.prompt_tokens) ?? 0);
  const completionTokens = Math.max(0, finiteNumber(row?.completion_tokens) ?? 0);
  const other = parseLogOther(row?.other);
  const cacheReadTokens = Math.max(0, finiteNumber(other?.cache_tokens) ?? 0);
  const cacheWriteTokens = Math.max(
    0,
    finiteNumber(other?.cache_write_tokens ?? other?.cache_creation_tokens) ?? 0,
  );

  if (
    quota === 0
    && rawPrompt === 0
    && completionTokens === 0
    && cacheReadTokens === 0
    && cacheWriteTokens === 0
  ) {
    return null;
  }

  const usageSemantic = String(other?.usage_semantic || '').trim().toLowerCase();
  const promptExcludesCache = usageSemantic === 'anthropic'
    || (cacheReadTokens > 0 && rawPrompt < cacheReadTokens);
  const promptTokens = promptExcludesCache
    ? rawPrompt + cacheReadTokens + cacheWriteTokens
    : rawPrompt;
  const totalTokens = promptTokens + completionTokens;
  const model = String(row?.model_name || '').trim() || 'unknown';
  const requestId = String(row?.request_id || '').trim();
  const dedupKey = requestId
    ? `req:${requestId}`
    : `row:${createdAt}:${model}:${quota}:${rawPrompt}:${completionTokens}:${cacheReadTokens}:${cacheWriteTokens}`;

  return {
    dedupKey,
    createdAt,
    model,
    quota,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  };
}

function updateApirouterLedger({
  prevLedger,
  now,
  timeZone,
  currentTotalUsedQuota,
  logs,
  logsOk,
  logBatchCap = LOG_BATCH_CAP,
}) {
  const nowSec = Math.floor(now.getTime() / 1000);
  const todayKey = dateKeyInTimeZone(now.getTime(), timeZone);
  const ledger = cloneLedger(prevLedger);
  const todayBucket = ensureDayBucket(ledger.days, todayKey);

  if (logsOk) {
    const rawRows = (Array.isArray(logs) ? logs : []).filter((row) => !!row && typeof row === 'object');
    const isFullBatch = rawRows.length >= logBatchCap;

    let batchMinAt = null;
    let batchMaxAt = null;
    for (const row of rawRows) {
      const createdAt = finiteNumber(row.created_at);
      if (createdAt === null || createdAt <= 0) continue;
      if (batchMinAt === null || createdAt < batchMinAt) batchMinAt = createdAt;
      if (batchMaxAt === null || createdAt > batchMaxAt) batchMaxAt = createdAt;
    }

    const seenSet = new Set(ledger.seenLogKeys.map((entry) => entry.key));
    for (const row of rawRows) {
      const parsed = parseConsumeLogRow(row);
      if (!parsed || seenSet.has(parsed.dedupKey)) continue;
      seenSet.add(parsed.dedupKey);
      ledger.seenLogKeys.push({ key: parsed.dedupKey, at: parsed.createdAt });

      const rowDateKey = dateKeyInTimeZone(parsed.createdAt * 1000, timeZone);
      const bucket = ensureDayBucket(ledger.days, rowDateKey);
      bucket.calls += 1;
      bucket.quota += parsed.quota;
      bucket.totalTokens += parsed.totalTokens;
      bucket.promptTokens += parsed.promptTokens;
      bucket.completionTokens += parsed.completionTokens;
      bucket.cacheReadTokens += parsed.cacheReadTokens;
      bucket.cacheWriteTokens += parsed.cacheWriteTokens;
      bucket.minLogAt = bucket.minLogAt === null ? parsed.createdAt : Math.min(bucket.minLogAt, parsed.createdAt);
      bucket.maxLogAt = bucket.maxLogAt === null ? parsed.createdAt : Math.max(bucket.maxLogAt, parsed.createdAt);

      const modelBucket = bucket.models[parsed.model] || {
        calls: 0,
        quota: 0,
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      modelBucket.calls += 1;
      modelBucket.quota += parsed.quota;
      modelBucket.totalTokens += parsed.totalTokens;
      modelBucket.promptTokens += parsed.promptTokens;
      modelBucket.completionTokens += parsed.completionTokens;
      modelBucket.cacheReadTokens += parsed.cacheReadTokens;
      modelBucket.cacheWriteTokens += parsed.cacheWriteTokens;
      bucket.models[parsed.model] = modelBucket;
    }

    if (!prevLedger) {
      if (!isFullBatch) {
        ledger.allHistoryComplete = true;
        const allDates = Object.keys(ledger.days).sort();
        for (const dateKey of allDates) {
          ledger.days[dateKey].completeFromStart = true;
        }
        const earliest = allDates[0] || todayKey;
        ledger.firstObservedDate = earliest;
        ledger.firstCompleteDate = earliest;
      } else if (batchMinAt !== null) {
        const batchMinDate = dateKeyInTimeZone(batchMinAt * 1000, timeZone);
        ledger.firstObservedDate = batchMinDate;
        for (const dateKey of enumerateDateKeys(batchMinDate, todayKey)) {
          const bucket = ensureDayBucket(ledger.days, dateKey);
          if (localDayStartSec(dateKey, timeZone) > batchMinAt) {
            bucket.completeFromStart = true;
            if (!ledger.firstCompleteDate || dateKey < ledger.firstCompleteDate) {
              ledger.firstCompleteDate = dateKey;
            }
          } else {
            bucket.completeFromStart = false;
            if (dateKey === todayKey) {
              bucket.hasLogGap = true;
            }
          }
        }
      } else {
        ledger.firstObservedDate = todayKey;
      }
    } else {
      const prevWatermark = prevLedger.lastLogMaxAt ?? prevLedger.lastPollAt;
      const gapDetected = isFullBatch && batchMinAt !== null && prevWatermark !== null && batchMinAt > prevWatermark;
      if (gapDetected) {
        const gapStartDate = dateKeyInTimeZone(prevWatermark * 1000, timeZone);
        const gapEndDate = dateKeyInTimeZone(batchMinAt * 1000, timeZone);
        for (const dateKey of enumerateDateKeys(gapStartDate, gapEndDate)) {
          const bucket = ensureDayBucket(ledger.days, dateKey);
          bucket.hasLogGap = true;
        }
        for (const dateKey of enumerateDateKeys(shiftDateKey(gapEndDate, 1), todayKey)) {
          const bucket = ensureDayBucket(ledger.days, dateKey);
          if (localDayStartSec(dateKey, timeZone) > batchMinAt) {
            bucket.completeFromStart = true;
            if (!ledger.firstCompleteDate || dateKey < ledger.firstCompleteDate) {
              ledger.firstCompleteDate = dateKey;
            }
          }
        }
      } else if (prevWatermark !== null) {
        const prevDateKey = dateKeyInTimeZone(prevWatermark * 1000, timeZone);
        for (const dateKey of enumerateDateKeys(shiftDateKey(prevDateKey, 1), todayKey)) {
          const bucket = ensureDayBucket(ledger.days, dateKey);
          bucket.completeFromStart = true;
          if (!ledger.firstCompleteDate || dateKey < ledger.firstCompleteDate) {
            ledger.firstCompleteDate = dateKey;
          }
        }
      }
      if (ledger.allHistoryComplete && !todayBucket.hasLogGap) {
        todayBucket.completeFromStart = true;
      }
    }

    if (batchMaxAt !== null) {
      ledger.lastLogMaxAt = ledger.lastLogMaxAt === null ? batchMaxAt : Math.max(ledger.lastLogMaxAt, batchMaxAt);
    }

    const earliestDateInDays = Object.keys(ledger.days).sort()[0] || todayKey;
    if (!ledger.firstObservedDate || earliestDateInDays < ledger.firstObservedDate) {
      ledger.firstObservedDate = earliestDateInDays;
    }

    const minKeepAt = Math.min(batchMinAt ?? nowSec, nowSec - SEEN_LOG_MIN_WINDOW_SEC) - SEEN_LOG_RETENTION_BUFFER_SEC;
    ledger.seenLogKeys = ledger.seenLogKeys.filter((entry) => entry.at >= minKeepAt);
  } else if (!ledger.firstObservedDate) {
    ledger.firstObservedDate = todayKey;
  }

  if (currentTotalUsedQuota !== null && currentTotalUsedQuota >= 0) {
    const counterReset = ledger.lastTotalUsedQuota !== null && currentTotalUsedQuota < ledger.lastTotalUsedQuota;
    if (counterReset) {
      for (const bucket of Object.values(ledger.days)) {
        bucket.startTotalUsedQuota = null;
        bucket.endTotalUsedQuota = null;
        bucket.endTotalUsedAt = null;
      }
    }

    todayBucket.endTotalUsedQuota = currentTotalUsedQuota;
    todayBucket.endTotalUsedAt = nowSec;

    if (todayBucket.startTotalUsedQuota === null) {
      if (todayBucket.completeFromStart && !todayBucket.hasLogGap && currentTotalUsedQuota >= todayBucket.quota) {
        todayBucket.startTotalUsedQuota = currentTotalUsedQuota - todayBucket.quota;
      } else {
        const yesterdayBucket = ledger.days[shiftDateKey(todayKey, -1)];
        if (
          yesterdayBucket?.endTotalUsedQuota !== null
          && yesterdayBucket?.endTotalUsedQuota !== undefined
          && yesterdayBucket.endTotalUsedQuota <= currentTotalUsedQuota
        ) {
          todayBucket.startTotalUsedQuota = yesterdayBucket.endTotalUsedQuota;
        }
      }
    }

    // Backfill earlier complete day boundaries backwards from today when logs are unbroken.
    let cursorKey = todayKey;
    for (let step = 0; step < 14; step += 1) {
      const currentBucket = ledger.days[cursorKey];
      if (
        !currentBucket
        || !currentBucket.completeFromStart
        || currentBucket.hasLogGap
        || currentBucket.startTotalUsedQuota === null
      ) {
        break;
      }
      const prevKey = shiftDateKey(cursorKey, -1);
      const prevBucket = ledger.days[prevKey];
      if (!prevBucket) break;
      if (prevBucket.endTotalUsedQuota === null) {
        prevBucket.endTotalUsedQuota = currentBucket.startTotalUsedQuota;
      }
      if (
        prevBucket.startTotalUsedQuota === null
        && prevBucket.completeFromStart
        && !prevBucket.hasLogGap
        && prevBucket.endTotalUsedQuota !== null
        && prevBucket.endTotalUsedQuota >= prevBucket.quota
      ) {
        prevBucket.startTotalUsedQuota = prevBucket.endTotalUsedQuota - prevBucket.quota;
      }
      cursorKey = prevKey;
    }

    ledger.lastTotalUsedQuota = currentTotalUsedQuota;
  }

  ledger.lastPollAt = nowSec;

  const cutoffDateKey = shiftDateKey(todayKey, -LEDGER_RETENTION_DAYS);
  for (const dateKey of Object.keys(ledger.days)) {
    if (dateKey < cutoffDateKey) {
      delete ledger.days[dateKey];
    }
  }

  return ledger;
}

function buildPeriodUsage({ ledger, todayKey, windowDays, display, currentTotalUsedQuota }) {
  const windowDates = Array.from({ length: windowDays }, (_, idx) =>
    shiftDateKey(todayKey, -(windowDays - 1 - idx)),
  );

  let logQuotaSum = 0;
  let calls = 0;
  let totalTokens = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  const mergedModels = new Map();

  for (const dateKey of windowDates) {
    const bucket = ledger.days[dateKey];
    if (!bucket) continue;
    logQuotaSum += bucket.quota;
    calls += bucket.calls;
    totalTokens += bucket.totalTokens;
    promptTokens += bucket.promptTokens;
    completionTokens += bucket.completionTokens;
    cacheReadTokens += bucket.cacheReadTokens;
    cacheWriteTokens += bucket.cacheWriteTokens;
    for (const [model, entry] of Object.entries(bucket.models || {})) {
      const existing = mergedModels.get(model) || {
        calls: 0,
        quota: 0,
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      existing.calls += entry.calls;
      existing.quota += entry.quota;
      existing.totalTokens += entry.totalTokens;
      existing.promptTokens += entry.promptTokens;
      existing.completionTokens += entry.completionTokens;
      existing.cacheReadTokens += entry.cacheReadTokens;
      existing.cacheWriteTokens += entry.cacheWriteTokens;
      mergedModels.set(model, existing);
    }
  }

  const models = Array.from(mergedModels.entries())
    .map(([model, entry]) => ({
      model,
      calls: entry.calls,
      spend: quotaToDisplay(entry.quota, display) ?? 0,
      totalTokens: entry.totalTokens,
      promptTokens: entry.promptTokens,
      completionTokens: entry.completionTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
    }))
    .sort((left, right) => right.spend - left.spend || right.totalTokens - left.totalTokens);

  const coveredDays = windowDates.filter((dateKey) => {
    if (ledger.allHistoryComplete) return true;
    if (ledger.firstObservedDate && dateKey >= ledger.firstObservedDate) return true;
    return Boolean(ledger.days[dateKey]);
  }).length;

  const hasLogGap = windowDates.some((dateKey) => Boolean(ledger.days[dateKey]?.hasLogGap));
  const allDaysComplete = windowDates.every((dateKey) => {
    const bucket = ledger.days[dateKey];
    if (bucket?.hasLogGap) return false;
    if (ledger.allHistoryComplete) return true;
    if (bucket) return bucket.completeFromStart;
    return Boolean(ledger.firstCompleteDate && dateKey >= ledger.firstCompleteDate);
  });

  if (allDaysComplete && !hasLogGap) {
    return {
      spend: quotaToDisplay(logQuotaSum, display),
      spendSource: 'logs',
      calls,
      totalTokens,
      promptTokens,
      completionTokens,
      cacheReadTokens,
      cacheWriteTokens,
      models,
      windowDays,
      coveredDays,
      isComplete: true,
      hasLogGap: false,
    };
  }

  const windowStart = windowDates[0];
  const baselineQuota = ledger.days[windowStart]?.startTotalUsedQuota
    ?? ledger.days[shiftDateKey(windowStart, -1)]?.endTotalUsedQuota
    ?? null;

  if (baselineQuota !== null && currentTotalUsedQuota !== null && currentTotalUsedQuota >= baselineQuota) {
    const effectiveQuota = Math.max(logQuotaSum, currentTotalUsedQuota - baselineQuota);
    return {
      spend: quotaToDisplay(effectiveQuota, display),
      spendSource: 'checkpoint',
      calls,
      totalTokens,
      promptTokens,
      completionTokens,
      cacheReadTokens,
      cacheWriteTokens,
      models,
      windowDays,
      coveredDays,
      isComplete: true,
      hasLogGap,
    };
  }

  return {
    spend: quotaToDisplay(logQuotaSum, display),
    spendSource: 'logs_partial',
    calls,
    totalTokens,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    models,
    windowDays,
    coveredDays,
    isComplete: false,
    hasLogGap,
  };
}

function subscriptionFromLog(row, display) {
  const other = parseLogOther(row?.other);
  if (!other) return null;
  const total = quotaToDisplay(other.subscription_total, display);
  let used = quotaToDisplay(other.subscription_used, display);
  const remaining = quotaToDisplay(other.subscription_remain, display);
  if (total === null && used === null && remaining === null) return null;
  if (used === null && total !== null && remaining !== null) used = Math.max(0, total - remaining);
  const usedPercent = total !== null && total > 0 && used !== null
    ? (used / total) * 100
    : null;
  const createdAt = finiteNumber(row?.created_at);
  return {
    title: String(other.subscription_plan_title || '').trim(),
    total,
    used,
    remaining,
    usedPercent,
    billingSource: String(other.billing_source || '').trim(),
    observedAt: createdAt === null ? null : new Date(createdAt * 1000).toISOString(),
  };
}

function latestSubscription(logs, display) {
  const rows = (Array.isArray(logs) ? logs : [])
    .filter((row) => row && typeof row === 'object')
    .slice()
    .sort((left, right) => (finiteNumber(right.created_at) || 0) - (finiteNumber(left.created_at) || 0));
  for (const row of rows) {
    const subscription = subscriptionFromLog(row, display);
    if (subscription) return subscription;
  }
  return null;
}

function buildApirouterUsagePayload(config, now, statusBody, tokenBody, logBody, options = {}) {
  const statusData = statusBody?.data;
  if (!statusData || typeof statusData !== 'object') throw new Error('APIRouter status response is invalid');
  const tokenData = tokenBody?.data;
  if (!tokenData || typeof tokenData !== 'object' || tokenData.object !== 'token_usage') {
    throw new Error('APIRouter token usage response is invalid');
  }
  const display = buildQuotaDisplay(statusData);
  const unlimitedQuota = tokenData.unlimited_quota === true;
  const expiresAt = finiteNumber(tokenData.expires_at);
  const userQuota = tokenData.user_quota && typeof tokenData.user_quota === 'object'
    ? tokenData.user_quota
    : null;
  const walletAvailable = quotaToDisplay(userQuota?.total_available, display);
  const walletUsed = quotaToDisplay(userQuota?.total_used, display);
  const currentTotalUsedQuota = finiteNumber(tokenData.total_used);

  const ledger = updateApirouterLedger({
    prevLedger: options.ledger ?? null,
    now,
    timeZone: config.timezone,
    currentTotalUsedQuota,
    logs: logBody?.data,
    logsOk: options.logsOk !== false,
    logBatchCap: options.logBatchCap,
  });
  const todayKey = dateKeyInTimeZone(now.getTime(), config.timezone);

  const today = buildPeriodUsage({
    ledger,
    todayKey,
    windowDays: 1,
    display,
    currentTotalUsedQuota,
  });
  const last3Days = buildPeriodUsage({
    ledger,
    todayKey,
    windowDays: 3,
    display,
    currentTotalUsedQuota,
  });
  const last7Days = buildPeriodUsage({
    ledger,
    todayKey,
    windowDays: 7,
    display,
    currentTotalUsedQuota,
  });

  const payload = {
    type: 'apirouter_usage',
    ok: true,
    key: {
      name: String(tokenData.name || '').trim(),
      unlimitedQuota,
      available: unlimitedQuota ? null : quotaToDisplay(tokenData.total_available, display),
      granted: quotaToDisplay(tokenData.total_granted, display),
      used: quotaToDisplay(tokenData.total_used, display),
      expiresAt: expiresAt && expiresAt > 0
        ? new Date(expiresAt > 1e12 ? expiresAt : expiresAt * 1000).toISOString()
        : null,
    },
    wallet: walletAvailable === null && walletUsed === null
      ? null
      : { available: walletAvailable, used: walletUsed },
    subscription: options.logsOk === false
      ? (options.previousSubscription ?? null)
      : latestSubscription(logBody?.data, display),
    today,
    last3Days,
    last7Days,
    ledgerSince: ledger.firstObservedDate,
    currency: display.type,
    currencySymbol: display.symbol,
    timezone: config.timezone,
    updatedAt: now.toISOString(),
  };

  return { payload, ledger };
}

function createApirouterUsageCollector({
  fetchImpl = globalThis.fetch,
  cacheTtlMs = 3 * 60 * 1000,
  failureCacheTtlMs = 60 * 1000,
  snapshotPath = '',
  nowProvider = () => new Date(),
  logBatchCap,
} = {}) {
  let activeCacheTtlMs = cacheTtlMs;
  let cache = null;
  let cachedAt = 0;
  let cacheIdentity = null;
  let ledger = null;
  let refreshedInMemory = false;
  let failure = null;
  let failedAt = 0;
  let failureRetryAfterMs = 0;
  let pending = null;

  function readSnapshot() {
    if (!snapshotPath) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
      return (parsed?.version === SNAPSHOT_VERSION || parsed?.version === 1) && parsed?.payload
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  function writeSnapshot(nextSnapshot) {
    if (!snapshotPath) return;
    const tempPath = `${snapshotPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
      fs.writeFileSync(tempPath, `${JSON.stringify(nextSnapshot, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tempPath, snapshotPath);
    } catch {
      try { fs.rmSync(tempPath, { force: true }); } catch {}
    }
  }

  const snapshot = readSnapshot();
  cache = buildSnapshotCachedPayload(snapshot);
  cachedAt = snapshot?.version === SNAPSHOT_VERSION
    ? (Date.parse(snapshot?.payload?.updatedAt || '') || 0)
    : 0;
  cacheIdentity = snapshot?.identity || null;
  ledger = snapshot?.version === SNAPSHOT_VERSION && snapshot?.ledger ? snapshot.ledger : null;

  async function fetchJson(config, reqPath, signal, withAuth) {
    const headers = { Accept: 'application/json' };
    if (withAuth) headers.Authorization = `Bearer ${config.authToken}`;
    const res = await fetchImpl(`${config.baseUrl}${reqPath}`, { headers, signal });
    if (!res.ok) {
      const error = new Error(`APIRouter ${reqPath} HTTP ${res.status}`);
      error.status = res.status;
      error.retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      throw error;
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new Error(`APIRouter ${reqPath} returned invalid JSON`);
    }
    if (body?.success === false || body?.code === false) {
      throw new Error(`APIRouter ${reqPath}: ${body.message || 'request failed'}`);
    }
    return body;
  }

  async function refresh(rawConfig, { timeoutMs = 120000, force = false, cacheTtlMs: overrideCacheTtlMs } = {}) {
    if (typeof overrideCacheTtlMs === 'number' && overrideCacheTtlMs >= 0) {
      activeCacheTtlMs = overrideCacheTtlMs;
    }
    const config = normalizeConfig(rawConfig);
    if (!config.enabled) {
      return { status: 'disabled', message: 'APIRouter 用量统计已关闭' };
    }
    if (!config.baseUrl) throw new Error('APIROUTER_BASE_URL is not configured');
    if (!config.authToken) throw new Error('APIROUTER_API_KEY is not configured');
    const identity = usageIdentity(config);
    const nowMs = nowProvider().getTime();
    if (!force && cache && sameUsageIdentity(cacheIdentity, identity) && nowMs - cachedAt < activeCacheTtlMs) {
      return cache;
    }
    const failureDelayMs = Math.max(failureCacheTtlMs, failureRetryAfterMs);
    if (failure && Date.now() - failedAt < failureDelayMs) {
      if (cache && sameUsageIdentity(cacheIdentity, identity)) {
        return { ...cache, stale: true, warning: 'APIRouter 刷新失败，显示上次成功数据' };
      }
      throw failure;
    }
    if (pending) return pending;
    pending = (async () => {
      const now = nowProvider();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let logsOk = true;
        const logsPromise = fetchJson(config, '/api/log/token', controller.signal, true).catch(() => {
          logsOk = false;
          return { data: [] };
        });
        const [statusBody, tokenBody, logBody] = await Promise.all([
          fetchJson(config, '/api/status', controller.signal, false),
          fetchJson(config, '/api/usage/token/', controller.signal, true),
          logsPromise,
        ]);
        const sameId = sameUsageIdentity(cacheIdentity, identity);
        const baseLedger = sameId ? ledger : null;
        const built = buildApirouterUsagePayload(config, now, statusBody, tokenBody, logBody, {
          ledger: baseLedger,
          logsOk,
          logBatchCap,
          previousSubscription: sameId ? (cache?.subscription ?? null) : null,
        });
        cache = built.payload;
        ledger = built.ledger;
        cachedAt = now.getTime();
        cacheIdentity = identity;
        refreshedInMemory = true;
        writeSnapshot({ version: SNAPSHOT_VERSION, identity, ledger, payload: built.payload });
        failure = null;
        failedAt = 0;
        failureRetryAfterMs = 0;
        return built.payload;
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        failedAt = Date.now();
        failureRetryAfterMs = Number(error?.retryAfterMs) || 0;
        throw failure;
      } finally {
        clearTimeout(timer);
      }
    })();
    try {
      return await pending;
    } finally {
      pending = null;
    }
  }

  function getCached(rawConfig) {
    if (!rawConfig || !cacheIdentity) return cache;
    const config = normalizeConfig(rawConfig);
    return sameUsageIdentity(cacheIdentity, usageIdentity(config)) ? cache : null;
  }

  function isFresh() {
    return refreshedInMemory && !!cache && nowProvider().getTime() - cachedAt < activeCacheTtlMs;
  }

  return { refresh, getCached, isFresh };
}

module.exports = {
  normalizeConfig,
  buildQuotaDisplay,
  quotaToDisplay,
  parseRetryAfterMs,
  parseLogOther,
  parseConsumeLogRow,
  updateApirouterLedger,
  subscriptionFromLog,
  latestSubscription,
  buildApirouterUsagePayload,
  createApirouterUsageCollector,
};
