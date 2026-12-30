/**
 * cc-web 服务端主应用（约 3965 行）。
 *
 * 浏览器 UI → 本地 Claude Code / Codex CLI 会话的网关。文件级持久化（无 DB），
 * Claude/Codex detached 子进程 + JSONL tail 推回前端。
 *
 * 顶层组织（按行号近似）：
 *   1-44      模块导入 + 路径常量
 *   46-373    plog 工厂 + 通知系统（pushplus/telegram/serverchan/feishu/qqbot + AI 摘要）
 *   375-539   鉴权 + IP 封禁 + 白名单
 *   540-552   运行时 Map：pendingSlashCommands / pendingCompactRetries /
 *             activeProcesses / wsSessionMap
 *   553-1046  模型模板 / Codex runtime / Dev 配置 / Claude settings 同步
 *   1062-1196 附件系统 + TTL 清理 + wsSend
 *   1198-1311 normalizeSession / loadSession / saveSession
 *   1313-1799 进程生命周期：FileTailer / handleProcessComplete / recoverProcesses
 *   1801-1911 HTTP（仅 3 个端点：附件上传/删除/静态）
 *   1914-2076 WS 握手 + 客户端消息 switch
 *   2078-3760 WS handler 函数群（handleSlashCommand 2444 / handleMessage 3024 等）
 *   3762-3854 shutdown / killPortOccupant / listen
 *
 * 详细架构、运行时模型、契约、配置见 docs/。
 */

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { spawn, spawnSync, execFile } = require('child_process');
const { WebSocketServer } = require('ws');
const { createAgentRuntime } = require('./lib/agent-runtime');
const {
  createAgyAcpClient,
  getAgyConversationDbStamp,
  readProcessEnvVar,
} = require('./lib/agy-acp');
const {
  BYTES_PER_TOKEN_CONSERVATIVE,
  buildContextUsagePayload,
  canSyncClaudeSnapshot,
  estimateClaudeContextUsage,
  inspectClaudeTranscriptContext,
  inspectCodexRolloutContext,
  isOneMillionContext,
  resolveAgyEffectiveWindowTokens,
  resolveClaudeWindowTokens,
  shouldPreemptiveCompact,
} = require('./lib/context-usage');
const { createAuthStore } = require('./lib/auth');
const { createCodexRolloutStore, CODEX_EMPTY_FINAL_RETRY_MARKER } = require('./lib/codex-rollouts');
const { createClientIpResolver } = require('./lib/client-ip');
const { createSessionBodySearch } = require('./lib/session-body-search');
const { createUsageCollector } = require('./lib/llmproxy-usage');
const { createApirouterUsageCollector } = require('./lib/apirouter-usage');
const { createGatewayEnvResolver } = require('./lib/gateway-env');
const { createGatewayRouterClient } = require('./lib/gateway-router-client');
const {
  normalizeGateway,
  normalizeGatewayForAgent,
  gatewayParts,
  gatewayLabel,
  defaultNewSessionGateway,
  CLI_DEFAULT_GATEWAY,
} = require('./lib/gateway-routing');
const {
  mergeCodexHistoryByUserTurn,
  needsCodexToolLayoutMigration,
} = require('./lib/codex-history-migration');
const { createTurnStats, normalizeTurnUsage, turnUsageToRaw } = require('./lib/turn-stats');
const { createFilePreviewReader } = require('./lib/file-preview');

// Load .env
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([^#=]+)=(.*)$/);
    if (m && !process.env[m[1].trim()]) process.env[m[1].trim()] = m[2].trim();
  }
}

const PORT = parseInt(process.env.PORT) || 8002;
const HOST = process.env.HOST || '127.0.0.1';
const CLAUDE_PATH = process.env.CLAUDE_PATH || 'claude';
const CODEX_PATH = process.env.CODEX_PATH || 'codex';
const AGY_PATH = process.env.AGY_PATH || (fs.existsSync('/opt/antigravity/bin/agy') ? '/opt/antigravity/bin/agy' : 'agy');
const AGY_ADMIN_SETTINGS_PATH = process.env.CC_WEB_AGY_ADMIN_SETTINGS_PATH || '/etc/antigravity/admin_settings.json';
const USER_HOME = process.env.HOME || process.env.USERPROFILE || '';
const CONFIG_DIR = process.env.CC_WEB_CONFIG_DIR || path.join(__dirname, 'config');
const SESSIONS_DIR = process.env.CC_WEB_SESSIONS_DIR || path.join(__dirname, 'sessions');
const PUBLIC_DIR = process.env.CC_WEB_PUBLIC_DIR || path.join(__dirname, 'public');
const LOGS_DIR = process.env.CC_WEB_LOGS_DIR || path.join(__dirname, 'logs');
const ATTACHMENTS_DIR = path.join(SESSIONS_DIR, '_attachments');
const ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const MAX_MESSAGE_ATTACHMENTS = 4;
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const NOTIFY_CONFIG_PATH = path.join(CONFIG_DIR, 'notify.json');
const AUTH_CONFIG_PATH = path.join(CONFIG_DIR, 'auth.json');
const TOKENS_PATH = path.join(CONFIG_DIR, 'tokens.json');
const MODEL_CONFIG_PATH = path.join(CONFIG_DIR, 'model.json');
const CODEX_CONFIG_PATH = path.join(CONFIG_DIR, 'codex.json');
const LLMPROXY_USAGE_CONFIG_PATH = path.join(CONFIG_DIR, 'llmproxy-usage.json');
const APIROUTER_USAGE_CONFIG_PATH = path.join(CONFIG_DIR, 'apirouter-usage.json');
const LLMPROXY_USAGE_SNAPSHOT_PATH = path.join(CONFIG_DIR, 'llmproxy-usage-snapshot.json');
const APIROUTER_USAGE_SNAPSHOT_PATH = path.join(CONFIG_DIR, 'apirouter-usage-snapshot.json');
const BANNED_IPS_PATH = path.join(CONFIG_DIR, 'banned_ips.json');
const GROUPS_CONFIG_PATH = path.join(CONFIG_DIR, 'groups.json');
const JIRA_BASE_URL = (process.env.JIRA_BASE_URL || 'https://jira.aixin-chip.com').replace(/\/+$/, '');
const JIRA_TOKEN_FILE = process.env.JIRA_TOKEN_FILE || path.join(process.env.HOME || process.env.USERPROFILE || '', '.jira-cli', 'token');
const JIRA_TITLE_CACHE_TTL_MS = 10 * 60 * 1000;
// WS 心跳间隔（毫秒）：每轮 ping 全部客户端，连续两轮无 pong 判定死连接 terminate
const WS_PING_INTERVAL_MS = parseInt(process.env.CC_WEB_WS_PING_INTERVAL_MS, 10) || 25000;
const PID_MONITOR_INTERVAL_MS = Math.max(20, parseInt(process.env.CC_WEB_PID_MONITOR_INTERVAL_MS, 10) || 2000);

const LLMPROXY_USAGE_REFRESH_MS = 3 * 60 * 1000;
const APIROUTER_USAGE_REFRESH_MS = 3 * 60 * 1000;
const LLMPROXY_USAGE_DEFAULT = {
  enabled: true,
  baseUrl: '',
  endUser: 'huxiaojie',
  monthlyQuotaUsd: 2000,
  timezone: 'Asia/Shanghai',
  historyStart: '2000-01-01',
};
const APIROUTER_USAGE_DEFAULT = {
  enabled: true,
  baseUrl: '',
  timezone: 'Asia/Shanghai',
};

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(CONFIG_DIR, { recursive: true });
fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });

const filePreviewReader = createFilePreviewReader({
  configDir: CONFIG_DIR,
  repoRoot: __dirname,
});

// 首次启动落盘默认配置；token 只从环境读取，不写入 config/。
if (!fs.existsSync(LLMPROXY_USAGE_CONFIG_PATH)) {
  atomicWriteJson(LLMPROXY_USAGE_CONFIG_PATH, JSON.stringify(LLMPROXY_USAGE_DEFAULT, null, 2), 0o600);
}
if (!fs.existsSync(APIROUTER_USAGE_CONFIG_PATH)) {
  atomicWriteJson(APIROUTER_USAGE_CONFIG_PATH, JSON.stringify(APIROUTER_USAGE_DEFAULT, null, 2), 0o600);
}

// === Process Lifecycle Logger ===
const LOG_FILE = path.join(LOGS_DIR, 'process.log');
const LOG_MAX_SIZE = 2 * 1024 * 1024; // 2MB per file

/**
 * 进程生命周期日志写入器。JSONL 格式，自动轮转（>2MB 重命名为 .old.log）。
 *
 * 事件类型：process_spawn / process_complete / ws_connect / ws_disconnect /
 * recovery_alive / recovery_dead / heartbeat（活跃进程每 60s 一次）。
 *
 * @param {'INFO'|'WARN'|'ERROR'} level
 * @param {string} event - 事件名（如 'process_spawn'）
 * @param {object} [data={}] - 事件数据
 */
function plog(level, event, data = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...data,
  };
  const line = JSON.stringify(entry) + '\n';
  try {
    // Simple rotation: if file > 2MB, rename to .old and start fresh
    try {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size > LOG_MAX_SIZE) {
        const oldFile = LOG_FILE.replace('.log', '.old.log');
        try { fs.unlinkSync(oldFile); } catch {}
        fs.renameSync(LOG_FILE, oldFile);
      }
    } catch {}
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

// === Notification System ===
const DEFAULT_SUMMARY_CONFIG = {
  enabled: false,
  trigger: 'background', // 'background' | 'always'
  apiSource: 'claude',   // 'claude' | 'codex' | 'custom'
  apiBase: '',
  apiKey: '',
  model: '',
  autoTitle: false,
};

function loadNotifyConfig() {
  try {
    if (fs.existsSync(NOTIFY_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(NOTIFY_CONFIG_PATH, 'utf8'));
      // Ensure summary field exists for older configs
      if (!raw.summary) raw.summary = { ...DEFAULT_SUMMARY_CONFIG };
      return raw;
    }
  } catch {}
  // First run: migrate from .env PUSHPLUS_TOKEN
  const token = process.env.PUSHPLUS_TOKEN || '';
  const config = {
    provider: token ? 'pushplus' : 'off',
    pushplus: { token },
    telegram: { botToken: '', chatId: '' },
    serverchan: { sendKey: '' },
    feishu: { webhook: '' },
    dingtalk: { webhook: '' },
    qqbot: { qmsgKey: '' },
    summary: { ...DEFAULT_SUMMARY_CONFIG },
  };
  saveNotifyConfig(config);
  return config;
}

function saveNotifyConfig(config) {
  // notify.json 可能含推送通道 token（pushplus/telegram/serverchan/feishu/qq），强制 0600
  atomicWriteJson(NOTIFY_CONFIG_PATH, JSON.stringify(config, null, 2), 0o600);
}

function maskToken(str) {
  if (!str || str.length <= 8) return str ? '****' : '';
  return str.slice(0, 4) + '****' + str.slice(-4);
}

function getNotifyConfigMasked() {
  const config = loadNotifyConfig();
  const s = config.summary || {};
  return {
    provider: config.provider,
    pushplus: { token: maskToken(config.pushplus?.token) },
    telegram: { botToken: maskToken(config.telegram?.botToken), chatId: config.telegram?.chatId || '' },
    serverchan: { sendKey: maskToken(config.serverchan?.sendKey) },
    feishu: { webhook: maskToken(config.feishu?.webhook) },
    dingtalk: { webhook: maskToken(config.dingtalk?.webhook) },
    qqbot: { qmsgKey: maskToken(config.qqbot?.qmsgKey) },
    summary: {
      enabled: !!s.enabled,
      trigger: s.trigger || 'background',
      apiSource: s.apiSource || 'claude',
      apiBase: s.apiBase || '',
      apiKey: maskToken(s.apiKey),
      model: s.model || '',
      autoTitle: !!s.autoTitle,
    },
  };
}

// === Notification Summary ===

// Per-channel content length limits (chars)
const NOTIFY_CONTENT_LIMITS = {
  telegram: 3800,
  qqbot: 3800,
  serverchan: 30000,
  pushplus: 18000,
  feishu: 18000,
  dingtalk: 5000,
};

function truncateForChannel(text, provider) {
  const limit = NOTIFY_CONTENT_LIMITS[provider] || 18000;
  if (text.length <= limit) return text;
  return text.slice(0, limit - 20) + '\n\n[内容已截断]';
}

function getSummaryApiCredentials(summaryConfig) {
  // Returns { apiBase, apiKey, model } or null
  const src = summaryConfig.apiSource || 'claude';
  if (src === 'claude') {
    const modelCfg = loadModelConfig();
    if (modelCfg.mode === 'custom' && modelCfg.activeTemplate) {
      const tpl = (modelCfg.templates || []).find(t => t.name === modelCfg.activeTemplate);
      if (tpl && tpl.apiKey && tpl.apiBase) {
        return { apiBase: tpl.apiBase, apiKey: tpl.apiKey, model: tpl.defaultModel || tpl.opusModel || '' };
      }
    }
    return null; // local mode — no API credentials available
  }
  if (src === 'codex') {
    const codexCfg = loadCodexConfig();
    if (codexCfg.mode === 'custom' && codexCfg.activeProfile) {
      const profile = (codexCfg.profiles || []).find(p => p.name === codexCfg.activeProfile);
      if (profile && profile.apiKey && profile.apiBase) {
        const resolvedModel = splitCodexModelSpec(summaryConfig.model || profile.model || DEFAULT_CODEX_MODEL).base || DEFAULT_CODEX_MODEL;
        return { apiBase: profile.apiBase, apiKey: profile.apiKey, model: resolvedModel };
      }
    }
    return null;
  }
  if (src === 'custom') {
    if (summaryConfig.apiBase && summaryConfig.apiKey) {
      return { apiBase: summaryConfig.apiBase, apiKey: summaryConfig.apiKey, model: summaryConfig.model || '' };
    }
    return null;
  }
  return null;
}

function summaryApiIdentity() {
  return String(
    process.env.CODEX_LITELLM_END_USER_ID
    || process.env.LOGNAME
    || process.env.USER
    || '',
  ).trim();
}

function extractSummaryApiText(json) {
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (
      typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')
    )).join('');
  }
  if (Array.isArray(json?.content)) {
    return json.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

const summaryReasoningUnsupported = new Set();

function postSummaryApiRequest(creds, prompt, options = {}, reasoningEffort = '') {
  return new Promise((resolve) => {
    try {
      const base = creds.apiBase.replace(/\/+$/, '');
      const url = new URL(base + '/v1/chat/completions');
      const mod = url.protocol === 'https:' ? require('https') : require('http');
      const model = creds.model || 'claude-opus-4-6';
      const outputTokenLimit = options.maxTokens || 1024;
      const payload = {
        model,
        max_tokens: outputTokenLimit,
        messages: [{ role: 'user', content: prompt }],
      };
      if (reasoningEffort) {
        payload.reasoning_effort = reasoningEffort;
        if (reasoningEffort === 'none') payload.thinking = { type: 'disabled' };
      }
      const body = JSON.stringify(payload);
      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${creds.apiKey}`,
        'Content-Length': Buffer.byteLength(body),
      };
      const endUser = summaryApiIdentity();
      if (endUser) headers['X-LiteLLM-End-User-Id'] = endUser;
      if (options.sessionId) headers['X-Session-Id'] = String(options.sessionId);
      const req = mod.request(url, {
        method: 'POST',
        headers,
        timeout: options.timeoutMs || 20000,
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', c => data += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const rawText = extractSummaryApiText(json);
            const text = rawText.trim();
            const finishReason = json.choices?.[0]?.finish_reason || '';
            const usage = json.usage && typeof json.usage === 'object' ? json.usage : {};
            const completionDetails = usage.completion_tokens_details || usage.output_tokens_details || {};
            const reasoningTokens = Number.isFinite(completionDetails.reasoning_tokens)
              ? completionDetails.reasoning_tokens
              : null;
            const textTokens = Number.isFinite(completionDetails.text_tokens)
              ? completionDetails.text_tokens
              : null;
            const truncated = finishReason === 'length';
            const error = text
              ? ''
              : (json.error?.message || (truncated
                ? `HTTP ${res.statusCode}：摘要 API 输出达到 ${outputTokenLimit} token 上限被截断`
                : `HTTP ${res.statusCode}：摘要 API 未返回文本`));
            resolve({
              ok: !!text,
              text,
              statusCode: res.statusCode,
              error,
              finishReason,
              truncated,
              reasoningTokens,
              textTokens,
              contentLength: rawText.length,
              outputTokenLimit,
              responseLength: data.length,
            });
          } catch {
            resolve({ ok: false, text: '', statusCode: res.statusCode, error: `HTTP ${res.statusCode}：摘要 API 返回了无效 JSON` });
          }
        });
      });
      req.on('error', (error) => resolve({ ok: false, text: '', error: error.message }));
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, text: '', error: '摘要 API 请求超时' }); });
      req.write(body);
      req.end();
    } catch (error) {
      resolve({ ok: false, text: '', error: error.message });
    }
  });
}

async function callSummaryApi(creds, prompt, options = {}) {
  const requestedEffort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort.trim() : '';
  const base = String(creds?.apiBase || '').replace(/\/+$/, '');
  const model = creds?.model || 'claude-opus-4-6';
  const effortCacheKey = requestedEffort ? `${base}|${model}|${requestedEffort}` : '';
  const useEffort = requestedEffort && !summaryReasoningUnsupported.has(effortCacheKey) ? requestedEffort : '';
  const first = await postSummaryApiRequest(creds, prompt, options, useEffort);
  if (useEffort && !first.ok && (first.statusCode === 400 || first.statusCode === 422)) {
    const retry = await postSummaryApiRequest(creds, prompt, options, '');
    if (retry.ok || (retry.statusCode && retry.statusCode !== 400 && retry.statusCode !== 422)) {
      summaryReasoningUnsupported.add(effortCacheKey);
    }
    return retry;
  }
  return first;
}

function buildSummaryPrompt(sessionTitle, lastUserMsg, fullText, isError, errorDesc) {
  const userSnip = (lastUserMsg || '').slice(0, 300);
  const outputSnip = (fullText || '').slice(0, 15000);
  const base = `会话：${sessionTitle}\n用户请求：${userSnip}\n\n以下是助手的输出内容：\n${outputSnip}`;
  if (isError) {
    return base + `\n\n错误信息：${(errorDesc || '').slice(0, 300)}\n\n` +
      `请用纯文本简要说明本次任务做了什么、遇到了什么问题。` +
      `要求：1. 不超过 200 字  2. 可以有序号和适当分段  3. 不要罗列具体代码、函数名、文件路径等细节  4. 不使用 markdown 格式（无星号、井号、横线等符号）`;
  }
  return base + `\n\n请用纯文本简要说明本次任务做了什么、结论是否成功。` +
    `要求：1. 不超过 200 字  2. 可以有序号和适当分段  3. 不要罗列具体代码、函数名、文件路径等细节  4. 不使用 markdown 格式（无星号、井号、横线等符号）`;
}

async function buildNotifyContent(entry, session, completionError, contextLimitExceeded, autoCompacted = false) {
  const title = session?.title || 'Untitled';
  const agent = entry.agent || 'claude';
  const agentLabel = getAgentLabel(agent);
  const hasTools = (entry.toolCalls || []).length > 0;

  // Determine notify title
  let notifyTitle;
  if (autoCompacted) {
    notifyTitle = `⚠ ${title} 上下文已压缩`;
  } else if (contextLimitExceeded) {
    notifyTitle = `⚠ ${title} 上下文已达上限`;
  } else if (completionError) {
    notifyTitle = `✗ ${title} 任务异常`;
  } else if (hasTools) {
    notifyTitle = `✓ ${title} 任务完成`;
  } else {
    notifyTitle = `✓ ${title} 回复就绪`;
  }

  // Context limit: fixed message, no AI
  if (autoCompacted) {
    return { title: notifyTitle, content: `${agentLabel} 会话上下文已达上限，已自动触发压缩。\n会话: ${title}` };
  }
  if (contextLimitExceeded) {
    const lines = [`${agentLabel} 会话上下文已达上限，请新建会话或执行 /clear。`, `会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    return { title: notifyTitle, content: lines.join('\n') };
  }

  // Check if summary is enabled and applicable
  const notifyCfg = loadNotifyConfig();
  const summaryCfg = notifyCfg.summary || {};
  const summaryEnabled = !!summaryCfg.enabled;

  if (!summaryEnabled) {
    // Fallback: simple content
    const lines = [`会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    return { title: notifyTitle, content: lines.join('\n') };
  }

  const creds = getSummaryApiCredentials(summaryCfg);
  if (!creds) {
    // No credentials — fallback
    const lines = [`会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    return { title: notifyTitle, content: lines.join('\n') };
  }

  // Get last user message from session
  const messages = session?.messages || [];
  const lastUser = [...messages].reverse().find(m => m.role === 'user');
  const lastUserMsg = typeof lastUser?.content === 'string' ? lastUser.content : '';

  const prompt = buildSummaryPrompt(title, lastUserMsg, entry.fullText || '', !!completionError, completionError || '');
  const result = await callSummaryApi(creds, prompt);

  let bodyText;
  if (result.ok && result.text) {
    bodyText = result.text;
  } else {
    // Fallback on API failure
    const lines = [`会话: ${title}`];
    if (completionError) lines.push(`错误: ${completionError.slice(0, 200)}`);
    if (!result.ok) lines.push('（摘要生成失败，以上为原始信息）');
    bodyText = lines.join('\n');
  }

  return { title: notifyTitle, content: bodyText };
}

function sendNotification(title, content) {
  const config = loadNotifyConfig();
  if (!config.provider || config.provider === 'off') return Promise.resolve({ ok: true, skipped: true });
  const https = require('https');
  const truncated = truncateForChannel(content, config.provider);

  return new Promise((resolve) => {
    let url, data;
    let isFormData = false;
    switch (config.provider) {
      case 'pushplus': {
        if (!config.pushplus?.token) return resolve({ ok: false, error: 'PushPlus token 未配置' });
        url = 'https://www.pushplus.plus/send';
        data = JSON.stringify({ token: config.pushplus.token, title, content: truncated, template: 'txt' });
        break;
      }
      case 'telegram': {
        if (!config.telegram?.botToken || !config.telegram?.chatId) return resolve({ ok: false, error: 'Telegram botToken 或 chatId 未配置' });
        url = `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`;
        data = JSON.stringify({ chat_id: config.telegram.chatId, text: `${title}\n\n${truncated}` });
        break;
      }
      case 'serverchan': {
        if (!config.serverchan?.sendKey) return resolve({ ok: false, error: 'Server酱 sendKey 未配置' });
        url = `https://sctapi.ftqq.com/${config.serverchan.sendKey}.send`;
        data = JSON.stringify({ title, desp: truncated });
        break;
      }
      case 'feishu': {
        if (!config.feishu?.webhook) return resolve({ ok: false, error: '飞书 Webhook 未配置' });
        url = config.feishu.webhook;
        data = JSON.stringify({ msg_type: 'text', content: { text: `${title}\n\n${truncated}` } });
        break;
      }
      case 'dingtalk': {
        if (!config.dingtalk?.webhook) return resolve({ ok: false, error: '钉钉 Webhook 未配置' });
        url = config.dingtalk.webhook;
        let dingText = `${title}\n\n${truncated}`;
        // 钉钉自定义机器人安全设置为「自定义关键词」时，正文必须含该关键词
        if (!dingText.includes('通知')) dingText = `【通知】${dingText}`;
        data = JSON.stringify({
          msgtype: 'text',
          text: { content: dingText },
          at: { isAtAll: !!config.dingtalk?.atAll },
        });
        break;
      }
      case 'qqbot': {
        if (!config.qqbot?.qmsgKey) return resolve({ ok: false, error: 'Qmsg Key 未配置' });
        url = `https://qmsg.zendee.cn/send/${config.qqbot.qmsgKey}`;
        data = `msg=${encodeURIComponent(`${title}\n\n${truncated}`)}`;
        isFormData = true;
        break;
      }
      default:
        return resolve({ ok: false, error: `未知通知方式: ${config.provider}` });
    }

    const parsed = new URL(url);
    const contentType = isFormData ? 'application/x-www-form-urlencoded' : 'application/json';
    const reqOptions = {
      method: 'POST',
      headers: { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(data) },
    };
    const req = https.request(parsed, reqOptions, (res) => {
      let body = '';
      res.on('data', (c) => body += c);
      res.on('end', () => {
        plog('INFO', 'notify_response', { provider: config.provider, status: res.statusCode, body: body.slice(0, 200) });
        let ok = res.statusCode >= 200 && res.statusCode < 300;
        let error;
        // 钉钉失败时仍返回 HTTP 200，需按 errcode 判定
        if (ok && config.provider === 'dingtalk') {
          try {
            const j = JSON.parse(body);
            if (j.errcode !== 0) {
              ok = false;
              error = j.errcode === 450103
                ? '钉钉机器人无 @所有人 权限（需群主放开限制）'
                : `钉钉返回 errcode=${j.errcode}: ${j.errmsg || ''}`;
            }
          } catch { ok = false; error = '钉钉响应解析失败'; }
        }
        resolve({ ok, status: res.statusCode, error, body: body.slice(0, 200) });
      });
    });
    req.on('error', (e) => {
      plog('WARN', 'notify_error', { provider: config.provider, error: e.message });
      resolve({ ok: false, error: e.message });
    });
    req.write(data);
    req.end();
  });
}

// Load config on startup (ensures migration)
loadNotifyConfig();

// === Auth Config ===
function generateRandomPassword(length = 12) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

const authStore = createAuthStore({ AUTH_CONFIG_PATH, TOKENS_PATH });

function saveAuthConfigAtomic(config) {
  // 原子写 auth.json（tmp + fsync + rename, 0600）
  const tmp = AUTH_CONFIG_PATH + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  try {
    const fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch {}
  fs.renameSync(tmp, AUTH_CONFIG_PATH);
  try { fs.chmodSync(AUTH_CONFIG_PATH, 0o600); } catch {}
}

function loadAuthConfig() {
  // Priority 1: config/auth.json exists
  try {
    if (fs.existsSync(AUTH_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(AUTH_CONFIG_PATH, 'utf8'));
      // 新 schema（alg=scrypt）：直接用
      if (raw && raw.alg === 'scrypt' && raw.hash) return raw;
      // 旧 schema（含明文 password）：自动迁移为哈希
      const migrated = authStore.migrateFromPlaintext(raw);
      if (migrated) {
        migrated.mustChange = !!raw.mustChange;
        saveAuthConfigAtomic(migrated);
        plog('INFO', 'auth_migrated', { from: 'plaintext', to: 'scrypt' });
        return migrated;
      }
    }
  } catch (e) {
    plog('WARN', 'auth_load_failed', { error: String(e && e.message) });
  }

  // Priority 2: .env has CC_WEB_PASSWORD → migrate
  const envPw = process.env.CC_WEB_PASSWORD;
  if (envPw && envPw !== 'changeme') {
    const config = { ...authStore.hashPassword(envPw), mustChange: false, version: 2 };
    saveAuthConfigAtomic(config);
    return config;
  }

  // Priority 3: Generate random password
  const pw = generateRandomPassword(12);
  const config = { ...authStore.hashPassword(pw), mustChange: true, version: 2 };
  saveAuthConfigAtomic(config);
  console.log('========================================');
  console.log('  自动生成初始密码: ' + pw);
  console.log('  首次登录后将要求修改密码');
  console.log('========================================');
  return config;
}

function validatePasswordStrength(pw) {
  if (!pw || pw.length < 8) {
    return { valid: false, message: '密码长度至少 8 位' };
  }
  let types = 0;
  if (/[a-z]/.test(pw)) types++;
  if (/[A-Z]/.test(pw)) types++;
  if (/[0-9]/.test(pw)) types++;
  if (/[^a-zA-Z0-9]/.test(pw)) types++;
  if (types < 2) {
    return { valid: false, message: '密码需包含至少 2 种字符类型（大写/小写/数字/特殊字符）' };
  }
  return { valid: true, message: '' };
}

let authConfig = null;

function ensureAuthLoaded() {
  if (!authConfig) {
    authConfig = loadAuthConfig();
    // 启动时加载持久化 token（清过期）
    const { map, dirty } = authStore.loadTokens();
    // 转换为统一内存结构：digest -> { record, lastActive }
    tokenMemory = new Map();
    for (const [digest, rec] of map) {
      tokenMemory.set(digest, { record: rec, lastActive: Date.now() });
    }
    if (dirty) persistTokens();
  }
  return authConfig;
}

// 活跃 token：digest（sha256）-> { record, lastActive }
// record 含 issuedAt/expiresAt，lastActive 用于内存活跃续期
let tokenMemory = new Map();
const TOKEN_TTL = authStore.TOKEN_TTL_MS;
const TOKEN_PERSIST_MIN_INTERVAL_MS = 60 * 1000;
let lastTokenPersistAt = 0;

function persistTokens() {
  lastTokenPersistAt = Date.now();
  const records = Array.from(tokenMemory.values()).map((entry) => entry.record);
  authStore.saveTokens(records);
}

// 每次鉴权/API 校验都会续期，写盘按最小间隔节流；磁盘最多滞后一个间隔，
// 24h 窗口远大于该滞后，服务重启后仍能读到续期后的过期时间。
function persistTokensAfterRenewal() {
  if (Date.now() - lastTokenPersistAt < TOKEN_PERSIST_MIN_INTERVAL_MS) return;
  persistTokens();
}

// 校验 token：内存命中优先（续期 lastActive + expiresAt），否则算 digest 比对磁盘
function isTokenValid(token) {
  if (!token || typeof token !== 'string') return false;
  const digest = authStore.digestOf(token);
  const now = Date.now();
  const hit = tokenMemory.get(digest);
  if (hit) {
    // 绝对过期（7d）：拒绝，不滚动续期
    const absExp = Date.parse(hit.record.absoluteExpiresAt || '');
    if (Number.isFinite(absExp) && absExp < now) {
      tokenMemory.delete(digest);
      persistTokens();
      return false;
    }
    const exp = Date.parse(hit.record.expiresAt || '');
    if (Number.isFinite(exp) && exp < now) {
      tokenMemory.delete(digest);
      persistTokens();
      return false;
    }
    // 续期：滚动 24h 活跃窗口（不动 absoluteExpiresAt）
    hit.lastActive = now;
    hit.record.expiresAt = new Date(now + TOKEN_TTL).toISOString();
    persistTokensAfterRenewal();
    return true;
  }
  // 磁盘兜底（服务重启后内存空，但 token 仍可能在有效期内）
  const { map, dirty } = authStore.loadTokens();
  if (dirty) {
    // 重新写一次清理后的磁盘
    const cleaned = Array.from(map.values());
    authStore.saveTokens(cleaned);
  }
  const rec = map.get(digest);
  if (!rec) return false;
  const absExp = Date.parse(rec.absoluteExpiresAt || '');
  if (Number.isFinite(absExp) && absExp < now) return false;
  const exp = Date.parse(rec.expiresAt || '');
  if (Number.isFinite(exp) && exp < now) return false;
  tokenMemory.set(digest, { record: rec, lastActive: now });
  return true;
}

setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [digest, entry] of tokenMemory) {
    const exp = Date.parse(entry.record.expiresAt || '');
    if (Number.isFinite(exp) && exp < now) {
      tokenMemory.delete(digest);
      changed = true;
    }
  }
  if (changed) persistTokens();
}, 6 * 60 * 60 * 1000).unref();

// === Anti-brute-force ===
const AUTH_FAIL_WINDOW = 5 * 60 * 1000; // 5 minutes
const AUTH_FAIL_MAX = 3;
const BAN_DURATION = 7 * 24 * 60 * 60 * 1000; // 7 days
const authFailures = new Map(); // ip -> [timestamp, ...]
let bannedIPs = new Map(); // ip -> expireTimestamp

// Tailscale / loopback whitelist — never ban these IPs.
// Extra whitelist can be provided via env var (comma/space separated):
//   CC_WEB_IP_WHITELIST="<ip1>,<ip2>"
const EXTRA_WHITELIST_IPS = new Set(
  String(process.env.CC_WEB_IP_WHITELIST || '')
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s.replace(/^::ffff:/, ''))
);

// 可信代理 CIDR/IP 列表（仅这些来源的 X-Forwarded-For 才被信任）：
//   CC_WEB_TRUSTED_PROXIES="127.0.0.1,10.0.0.0/8,::1,2001:db8::/32"
// 默认空 = 不信任任何 XFF（最严格，clientIP = socket.remoteAddress）
// 文档必须强调：反向代理需主动清洗客户端伪造的 XFF 头
// （Nginx: proxy_set_header X-Forwarded-For $remote_addr;）
// 实现与单测见 lib/client-ip.js。
const clientIpResolver = createClientIpResolver(process.env.CC_WEB_TRUSTED_PROXIES);
const isTrustedProxy = clientIpResolver.isTrustedProxy;
const resolveClientIP = clientIpResolver.resolveClientIP;

function isWhitelistedIP(ip) {
  if (!ip) return false;
  const cleaned = ip.replace(/^::ffff:/, '');
  return cleaned === '127.0.0.1'
    || cleaned === '::1'
    || cleaned.startsWith('100.')
    || EXTRA_WHITELIST_IPS.has(cleaned);
}

function loadBannedIPs() {
  try {
    if (fs.existsSync(BANNED_IPS_PATH)) {
      const data = JSON.parse(fs.readFileSync(BANNED_IPS_PATH, 'utf8'));
      if (Array.isArray(data)) {
        const exp = Date.now() + BAN_DURATION;
        bannedIPs = new Map(data.map(ip => [ip, exp]));
      } else {
        bannedIPs = new Map(Object.entries(data).map(([ip, t]) => [ip, Number(t)]));
      }
    }
  } catch { bannedIPs = new Map(); }
}
function saveBannedIPs() {
  const obj = Object.fromEntries(bannedIPs);
  atomicWriteJson(BANNED_IPS_PATH, JSON.stringify(obj, null, 2));
}
loadBannedIPs();

function isBanned(ip) {
  if (!ip || !bannedIPs.has(ip)) return false;
  const exp = bannedIPs.get(ip);
  if (exp !== -1 && Date.now() > exp) {
    bannedIPs.delete(ip);
    saveBannedIPs();
    return false;
  }
  return true;
}

function recordAuthFailure(ip) {
  if (!ip || isWhitelistedIP(ip)) return false;
  const now = Date.now();
  let list = authFailures.get(ip) || [];
  list.push(now);
  list = list.filter(t => now - t < AUTH_FAIL_WINDOW);
  authFailures.set(ip, list);
  if (list.length >= AUTH_FAIL_MAX) {
    bannedIPs.set(ip, Date.now() + BAN_DURATION);
    saveBannedIPs();
    authFailures.delete(ip);
    plog('WARN', 'ip_banned', { ip, reason: `${AUTH_FAIL_MAX} failed auth in ${AUTH_FAIL_WINDOW / 1000}s` });
    return true;
  }
  return false;
}

// Pending slash command metadata: sessionId -> { kind: string }
const pendingSlashCommands = new Map();

// Pending compact retry metadata: sessionId -> { text: string, mode: string, reason: string }
const pendingCompactRetries = new Map();

// Claude transcript 缺失时暂存本轮用户消息：recoveryToken -> {
//   sessionId, text, attachments, mode, hideInHistory, expiresAt
// }
// 消息在用户选择恢复方式前不落 history，也不会启动 CLI。token 与 session 双向绑定，
// 避免多标签页之间拿错恢复动作。
const pendingClaudeRecoveries = new Map();
const CLAUDE_RECOVERY_TTL_MS = 10 * 60 * 1000;

// P2 预防性水位压缩阈值（%）：Claude resume 前读 transcript jsonl 水位，
// 达到 窗口大小 × 该比例 则先自动 /compact 再重放原消息（CC_WEB_AUTOCOMPACT_PCT 可调，收敛到 10-99）
const HAS_EXPLICIT_AUTOCOMPACT_PCT = !!String(process.env.CC_WEB_AUTOCOMPACT_PCT || '').trim();
const AUTOCOMPACT_PCT = Math.min(99, Math.max(10, parseInt(process.env.CC_WEB_AUTOCOMPACT_PCT, 10) || 80));

// P2 防循环护栏：已对本会话做过预防压缩、且尚未观察到一次正常完成前，不再重复预防压缩。
// 非压缩进程正常退出 / 手动 /compact / 删除会话 时解除。
const preemptCompactGuard = new Set();

// 第 2 层运行中上下文守护配置（均带开箱即用默认值，可通过环境变量覆盖）
function parsePositiveIntEnv(name, fallback, minValue = 1) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return fallback;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= minValue ? parsed : fallback;
}

const MIDRUN_GUARD_ENABLED = process.env.CC_WEB_MIDRUN_GUARD !== '0';
const MIDRUN_CLAUDE_LIVE_OVERRIDE = parsePositiveIntEnv('CC_WEB_MIDRUN_CLAUDE_LIVE_LIMIT', parsePositiveIntEnv('CC_WEB_MIDRUN_LIVE_LIMIT', null));
const MIDRUN_CODEX_LIVE_LIMIT = parsePositiveIntEnv('CC_WEB_MIDRUN_CODEX_LIVE_LIMIT', 800000);
const MIDRUN_PERSISTED_OVERRIDE = parsePositiveIntEnv('CC_WEB_MIDRUN_PERSISTED_LIMIT', null);
const MIDRUN_EMERGENCY_OVERRIDE = parsePositiveIntEnv('CC_WEB_MIDRUN_EMERGENCY_LIMIT', null);
const MIDRUN_EMERGENCY_LIMIT = MIDRUN_EMERGENCY_OVERRIDE ?? 780000;
const MIDRUN_GRACE_MS = parsePositiveIntEnv('CC_WEB_MIDRUN_GRACE_MS', 15000, 0);
const MIDRUN_MAX_CONTINUATIONS = parsePositiveIntEnv('CC_WEB_MIDRUN_MAX_CONTINUATIONS', 3);
const MIDRUN_MONITOR_INTERVAL_MS = parsePositiveIntEnv('CC_WEB_MIDRUN_MONITOR_INTERVAL_MS', 15000, 100);
const MIDRUN_CLAUDE_DISK_SYNC_MS = 30000;

// 单次用户请求连续触发运行中熔断续跑计数：sessionId -> count
const midRunCompactCounts = new Map();
// 单次用户请求连续触发 P0 自动 compact-replay 计数：sessionId -> count
const autoCompactReplayCounts = new Map();
const AUTO_COMPACT_MAX_RETRIES = MIDRUN_MAX_CONTINUATIONS;

// Per-session loop timers. Schedule data itself is persisted on session.loop.
const activeLoops = new Map();
const LOOP_MIN_INTERVAL_MS = 1000;
const LOOP_MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Active processes: sessionId -> { pid, ws, fullText, toolCalls, lastCost, tailer }
const activeProcesses = new Map();

const sessionBodySearch = createSessionBodySearch({ sessionsDir: SESSIONS_DIR });

// Track which session each ws is viewing: ws -> sessionId
const wsSessionMap = new Map();

// 消息已收到、但子进程尚未拉起的窗口（等待默认模型 / 网关校验等）。
// 前端在这段时间已经显示「停止」，abort 必须能取消这次还没开始的运行。
// 每个 ws 只保留最近一次登记的 token，避免旧请求误取消新请求。
const pendingRuns = new Map();
// 同一会话可能有多个待启动请求（不同标签页），按 sessionId 汇总占用。
// pendingRuns 对每个 ws 只留最近一个 token，单看它会漏掉被覆盖但仍在等待的请求。
const pendingRunSessions = new Map();
let pendingRunSeq = 0;

// pendingCompactRetries / pendingSlashCommands 的归属 id：一次会写这些状态的
// 请求（用户消息、/compact 等斜杠命令、自动压缩续跑）持有唯一 id，取消时只清理
// 自己写的那份，不能按 sessionId 无条件删除——同一会话可能有另一个标签页
// 正在推进自己的压缩/重放链。
function nextPendingRunOwnerId() {
  return ++pendingRunSeq;
}

function trackPendingRunSession(token) {
  if (!token || !token.sessionId) return;
  let tokens = pendingRunSessions.get(token.sessionId);
  if (!tokens) {
    tokens = new Map();
    pendingRunSessions.set(token.sessionId, tokens);
  }
  tokens.set(token.id, token);
  return token;
}

function untrackPendingRunSession(token) {
  if (!token || !token.sessionId) return;
  const tokens = pendingRunSessions.get(token.sessionId);
  if (!tokens) return;
  tokens.delete(token.id);
  if (tokens.size === 0) pendingRunSessions.delete(token.sessionId);
}

function beginPendingRun(ws, sessionId) {
  // 没有 WS（后台 /loop、断线续跑）也按 sessionId 登记占用，否则另一轮会同时
  // 拉起第二个 CLI，共用同一份 output.jsonl。pendingRuns 只放有 WS 的请求：
  // abort 需要能通过页面定位到该停的那一个。
  if (!ws && !sessionId) return null;
  const token = { id: nextPendingRunOwnerId(), cancelled: false, sessionId: sessionId || '' };
  trackPendingRunSession(token);
  return token;
}

// 取消入口挂在 ws 上，必须等本次请求通过占用检查后再登记：同一 ws 上另一条
// 消息被“正在处理中”拒绝时，它不能把仍在等待的前一条挤出 pendingRuns，
// 否则用户点停止时找不到该取消的那一轮。
function attachPendingRunWs(ws, token) {
  if (!ws || !token || token.cancelled) return;
  pendingRuns.set(ws, token);
}

// 会话创建出来后才能确定 sessionId：从 session_info 到 activeProcesses 登记之间
// 还有 await（例如 Codex 代理就绪），这个窗口也要算作同一会话的占用。
function attachPendingRunSession(token, sessionId) {
  if (!token || !sessionId || token.sessionId) return;
  token.sessionId = sessionId;
  trackPendingRunSession(token);
}

// 同一会话的手动消息可能还在等模型目录/网关校验（尚未 activeProcesses），
// 此时 /loop 到点或另一个标签页再发消息都必须视为“忙”，否则会在同一会话上
// 叠加启动第二轮。已取消的请求不会再拉起 CLI（每个 await 检查点都会拦住），
// 不占用会话，用户 abort 后可以立即重发。excludeTokens 用于放行同一个请求
// 内部的续跑（如预防压缩）。
//
// 后台 /loop 到点时没有页面挂载，getSessionSocket 取不到 WS。占用是“会话正在跑
// 一轮”，不是“这个 WS 正在跑一轮”，所以 handleMessage 在没有 WS 时也生成一份
// 按 sessionId 的 token（不登记 pendingRuns，abort 定位仍只认挂载中的 WS）。
function hasPendingRunForSession(sessionId, excludeTokens = null) {
  if (!sessionId) return false;
  const tokens = pendingRunSessions.get(sessionId);
  if (!tokens || tokens.size === 0) return false;
  const excluded = excludeTokens
    ? (Array.isArray(excludeTokens) ? excludeTokens : [excludeTokens])
    : [];
  for (const token of tokens.values()) {
    if (token.cancelled) continue;
    if (!excluded.includes(token)) return true;
  }
  return false;
}

function endPendingRun(ws, token) {
  if (!token) return;
  if (ws && pendingRuns.get(ws) === token) pendingRuns.delete(ws);
  untrackPendingRunSession(token);
}

// 压缩/斜杠状态由发起请求登记：取消、被拒绝、收尾时都只清自己写的那一份，
// 同一会话里另一个标签页的压缩链不受影响。
function clearPendingStateOwnedBy(sessionId, ownerId) {
  if (!sessionId || !ownerId) return;
  if (pendingCompactRetries.get(sessionId)?.ownerId === ownerId) {
    pendingCompactRetries.delete(sessionId);
  }
  if (pendingSlashCommands.get(sessionId)?.ownerId === ownerId) {
    pendingSlashCommands.delete(sessionId);
  }
}

function isPendingRunCancelled(token) {
  // 取消状态跟着请求自己的 token：Map 只负责定位「当前该停哪个请求」。
  // 若拿 Map 里的当前 token 做身份比对，abort 后用户又发了新请求时，
  // 旧请求已记下的取消会被新 token 遮掉，旧请求仍会拉起 CLI。
  return Boolean(token && token.cancelled);
}

function cancelPendingRun(ws) {
  const token = ws ? pendingRuns.get(ws) : null;
  if (!token) return false;
  token.cancelled = true;
  return true;
}

// /clear 会清空会话上下文，此刻还在等模型目录/代理就绪的请求必须一起取消；
// 否则就绪后仍会拉起 CLI，并把清空前的消息重新写回历史。
function cancelPendingRunsForSession(sessionId) {
  if (!sessionId) return;
  const tokens = pendingRunSessions.get(sessionId);
  if (!tokens) return;
  for (const token of tokens.values()) token.cancelled = true;
}

function bumpWsViewSeq(ws) {
  if (!ws) return 0;
  ws._ccwebViewSeq = (ws._ccwebViewSeq || 0) + 1;
  return ws._ccwebViewSeq;
}

function isWsViewCurrent(ws, viewSeq) {
  return Boolean(ws && ws.readyState === 1 && ws._ccwebViewSeq === viewSeq);
}

function runAsyncWsHandler(ws, action, promise) {
  Promise.resolve(promise).catch((err) => {
    plog('ERROR', 'ws_handler_error', { action, error: err?.message || String(err) });
    wsSend(ws, { type: 'error', message: '请求处理失败，请查看服务端日志。' });
  });
}

// Default fallback MODEL_MAP (overridden by model config at runtime)
// opus/sonnet use [1m] suffix to enable 1M context window by default
let MODEL_MAP = {
  opus: 'claude-opus-4-6[1m]',
  sonnet: 'claude-sonnet-4-6[1m]',
  haiku: 'claude-haiku-4-5-20251001',
};

// claude CLI 的 --effort 合法取值（来源：claude --help，传错值时 CLI 也会回显这份列表）
const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
// agy 的档位必须落在模型 ID 后缀里（gemini-<family>-<effort>，如 gemini-4-neon-medium、
// gemini-helium-medium），它没有 claude 的 max，也不接受 --model 与 --effort 同时传。
const AGY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'];
const AGY_TIERED_FAMILY_RE = /^gemini-(?:[0-9][a-z0-9.]*-)?[a-z][a-z0-9]*$/i;
const AGY_TIERED_MODEL_RE = /^(gemini-(?:[0-9][a-z0-9.]*-)?[a-z][a-z0-9]*)-(low|medium|high|xhigh)$/i;

function formatAgyFamilyName(base) {
  return String(base || '').split('-').filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

// 网关模型列表缓存按上游分开。同一模型不一定同时存在于 APIRouter 和
// llmproxy；不能用 ~/.claude/settings.json 当前指向的网关替代会话实际路由。
const GATEWAY_MODELS_TTL_MS = 5 * 60 * 1000;
const gatewayModelsCache = {
  apirouter: { models: null, ts: 0 },
  llmproxy: { models: null, ts: 0 },
  mm_magpie: { models: null, ts: 0 },
};
// 多个标签页同时首次查询同一网关时只发一次 /v1/models
const gatewayModelsInFlight = {
  apirouter: null,
  llmproxy: null,
  mm_magpie: null,
};

// 非对话模型（向量/重排/OCR）不能用于 -p 会话，从候选列表里剔除
const NON_CHAT_MODEL_RE = /(embedding|reranker|rerank|ocr)/i;

const VALID_AGENTS = new Set(['claude', 'codex', 'agy']);

// Final fallback only. New Codex sessions prefer:
// 1) active custom profile model
// 2) ~/.codex/config.toml top-level model
// 3) this constant
const DEFAULT_CODEX_MODEL = 'gpt-5.5';
const AGY_MODELS_TTL_MS = 5 * 60 * 1000;
const AGY_MODELS_FAIL_TTL_MS = 60 * 1000;
let agyModelsCache = { models: null, ts: 0, ok: false };
let agyModelsInFlight = null;

function formatAgyModelLabel(modelId) {
  const id = String(modelId || '').trim();
  if (!id) return '';
  if (id === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)';
  if (id === 'gemini-pro-orchestrator-neon') return 'Orchestrator (Neon)';
  if (id === 'gemini-pro-orchestrator-argon') return 'Orchestrator (Argon)';
  const m = id.match(AGY_TIERED_MODEL_RE);
  if (m) {
    const effort = m[2].toLowerCase() === 'xhigh'
      ? 'XHigh'
      : m[2].charAt(0).toUpperCase() + m[2].slice(1).toLowerCase();
    return `${formatAgyFamilyName(m[1])} (${effort})`;
  }
  return id;
}

function splitAgyModelSpec(model) {
  const raw = String(model || '').trim();
  if (!raw) return { base: '', effort: '' };
  const m = raw.match(AGY_TIERED_MODEL_RE);
  if (!m) return { base: raw, effort: '' };
  return { base: m[1].toLowerCase(), effort: m[2].toLowerCase() };
}

function formatAgyFamilyLabel(modelId) {
  const id = String(modelId || '').trim();
  if (!id) return '';
  if (id === 'gemini-pro-orchestrator') return 'Orchestrator (Carbon)';
  if (id === 'gemini-pro-orchestrator-neon') return 'Orchestrator (Neon)';
  if (id === 'gemini-pro-orchestrator-argon') return 'Orchestrator (Argon)';
  if (AGY_TIERED_FAMILY_RE.test(id)) return formatAgyFamilyName(id);
  return id;
}

// 给前端下发「基础模型 + 该模型实际存在的档位」，避免在 UI 上拼出不存在的组合。
function buildAgyFamilies(models) {
  const families = new Map();
  for (const item of Array.isArray(models) ? models : []) {
    const value = String(item?.value || '').trim();
    if (!value) continue;
    const { base, effort } = splitAgyModelSpec(value);
    if (!families.has(base)) {
      const label = String(item?.label || '')
        .replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '')
        .trim() || formatAgyFamilyLabel(base);
      families.set(base, {
        value: base,
        label,
        desc: item?.desc || 'Antigravity 托管模型',
        efforts: [],
      });
    }
    if (effort) {
      const family = families.get(base);
      if (!family.efforts.includes(effort)) family.efforts.push(effort);
    }
  }
  for (const family of families.values()) {
    family.efforts = AGY_EFFORT_LEVELS.filter((level) => family.efforts.includes(level));
  }
  return [...families.values()];
}

function readAgyAdminSettingsModels() {
  try {
    if (!fs.existsSync(AGY_ADMIN_SETTINGS_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(AGY_ADMIN_SETTINGS_PATH, 'utf8'));
    const list = parsed?.models?.list;
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => {
        const value = String(item?.modelId || item?.id || '').trim();
        if (!value) return null;
        return {
          value,
          label: String(item?.displayName || '').trim() || formatAgyModelLabel(value),
          desc: 'Antigravity 托管模型',
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseAgyModelsStdout(stdout) {
  const parsed = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^Fetching\s+/i.test(trimmed)) continue;
    const [idPart, ...rest] = trimmed.split('\t');
    const value = String(idPart || '').trim();
    if (!value || /\s/.test(value)) continue;
    const label = rest.join('\t').trim() || formatAgyModelLabel(value);
    parsed.push({ value, label, desc: 'Antigravity CLI 模型' });
  }
  return parsed;
}

function getCachedAgyCatalogModels() {
  const staticModels = readAgyAdminSettingsModels();
  if (staticModels.length > 0) return staticModels;
  if (agyModelsCache.ok && Array.isArray(agyModelsCache.models)) {
    return agyModelsCache.models;
  }
  return [];
}

function resolveDefaultAgyModel() {
  return getCachedAgyCatalogModels()[0]?.value || '';
}

async function loadAgyModelOptions() {
  const staticModels = readAgyAdminSettingsModels();
  if (staticModels.length > 0) return staticModels;
  const now = Date.now();
  if (agyModelsCache.models !== null) {
    const ttl = agyModelsCache.ok ? AGY_MODELS_TTL_MS : AGY_MODELS_FAIL_TTL_MS;
    if (now - agyModelsCache.ts < ttl) return agyModelsCache.models;
  }
  if (agyModelsInFlight) return agyModelsInFlight;

  agyModelsInFlight = new Promise((resolve) => {
    execFile(AGY_PATH, ['models'], {
      encoding: 'utf8',
      timeout: 8000,
      // 与正常对话子进程同一套清理：目录查询同样不能继承 CC_WEB_PASSWORD。
      env: sanitizeAgentChildEnv(process.env),
    }, (err, stdout) => {
      const parsed = err ? [] : parseAgyModelsStdout(stdout);
      const ok = !err && parsed.length > 0;
      agyModelsCache = { models: ok ? parsed : [], ts: Date.now(), ok };
      resolve(agyModelsCache.models);
    });
  }).finally(() => {
    agyModelsInFlight = null;
  });

  return agyModelsInFlight;
}

async function resolveDefaultAgyModelAsync() {
  const models = await loadAgyModelOptions();
  return models[0]?.value || '';
}

// === Model Config ===
const DEFAULT_MODEL_CONFIG = {
  mode: 'local',      // 'local' | 'custom'
  templates: [],      // array of { name, apiKey, apiBase, defaultModel, opusModel, sonnetModel, haikuModel }
  activeTemplate: '', // name of active template (for 'custom' mode)
  localSnapshot: {},  // saved snapshot of local ~/.claude/settings.json API config
};

const DEFAULT_CODEX_CONFIG = {
  mode: 'local',
  activeProfile: '',
  profiles: [],
  gateway: 'direct-apirouter',
  enableSearch: false,
  supportsSearch: false,
  localSnapshot: {},  // saved snapshot of local ~/.codex config (archive-only, no restore)
};

function splitCodexModelSpec(model) {
  const raw = String(model || '').trim();
  if (!raw) return { raw: '', base: '', reasoning: '' };
  const match = raw.match(/^(.*)\((low|medium|high|xhigh|max|ultra)\)\s*$/i);
  if (!match) return { raw, base: raw, reasoning: '' };
  return {
    raw,
    base: String(match[1] || '').trim(),
    reasoning: String(match[2] || '').trim().toLowerCase(),
  };
}

function normalizeCodexModelList(models, defaultModel = '') {
  const seen = new Set();
  const list = [];

  function addModel(value) {
    const model = String(value || '').trim();
    if (!model || seen.has(model)) return;
    seen.add(model);
    list.push(model);
  }

  if (Array.isArray(models)) {
    models.forEach(addModel);
  }
  addModel(defaultModel);
  return list;
}

function readCodexLocalConfigSnapshot() {
  const homeDir = process.env.HOME || process.env.USERPROFILE || '';
  const config = { apiKey: '', apiBase: '', model: '' };
  let sourceFound = false;
  let hasApiKey = false;

  const codexConfigToml = path.join(homeDir, '.codex', 'config.toml');
  try {
    if (fs.existsSync(codexConfigToml)) {
      sourceFound = true;
      const toml = fs.readFileSync(codexConfigToml, 'utf8');
      const baseMatch = toml.match(/base_url\s*=\s*"([^"]+)"/);
      const modelMatch = toml.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (baseMatch) config.apiBase = baseMatch[1];
      if (modelMatch) config.model = modelMatch[1];
    }
  } catch {}

  const codexAuthJson = path.join(homeDir, '.codex', 'auth.json');
  try {
    if (fs.existsSync(codexAuthJson)) {
      sourceFound = true;
      const auth = JSON.parse(fs.readFileSync(codexAuthJson, 'utf8'));
      if (auth.OPENAI_API_KEY) {
        config.apiKey = auth.OPENAI_API_KEY;
        hasApiKey = true;
      }
    }
  } catch {}

  return { config, sourceFound, hasApiKey };
}

function resolveDefaultCodexModel() {
  const codexConfig = loadCodexConfig();
  if (codexConfig.mode === 'custom' && codexConfig.activeProfile) {
    const activeProfile = (codexConfig.profiles || []).find((profile) => profile.name === codexConfig.activeProfile);
    const profileModel = String(activeProfile?.model || '').trim();
    return profileModel || DEFAULT_CODEX_MODEL;
  }
  const localModel = String(readCodexLocalConfigSnapshot().config.model || '').trim();
  return localModel || DEFAULT_CODEX_MODEL;
}

// 终端 codex 的 /model 列表就是这个 catalog，路径由 ~/.codex/config.toml 的
// model_catalog_json 给出。返回 [] 表示没配或读不出，调用方需回落。
function readCodexModelCatalog() {
  try {
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    const toml = fs.readFileSync(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    const match = toml.match(/^\s*model_catalog_json\s*=\s*"([^"]+)"/m);
    if (!match) return [];
    const catalogPath = match[1].startsWith('~') ? path.join(homeDir, match[1].slice(1)) : match[1];
    const entries = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))?.models || [];
    return entries
      .filter((e) => e?.slug && e.visibility === 'list' && e.supported_in_api !== false)
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
      .map((e) => ({
        value: e.slug,
        label: e.display_name || e.slug,
        desc: e.description || 'Codex 模型',
        // 每个模型支持的 reasoning 档位不一定相同，交给前端按所选模型渲染
        efforts: (e.supported_reasoning_levels || [])
          .filter((l) => l?.effort)
          .map((l) => ({ value: l.effort, desc: l.description || 'thinking 强度' })),
        defaultEffort: e.default_reasoning_level || '',
      }));
  } catch {
    return [];
  }
}

// Codex 的 /model 候选，与终端 codex 同源：优先用 catalog。
// catalog 没配时回落到 ~/.codex/config.toml 的当前模型 + 网关里 Codex 能用的 gpt 系列，
// 两者都不可用时至少还剩 config.toml 那一个，选择器不会空着。
// gatewayModels 传入当前网关的模型列表（null 表示查询失败或不过滤）时，
// catalog 只保留该网关支持的项。
async function loadCodexModelOptions(gatewayModels) {
  const catalog = readCodexModelCatalog();
  if (catalog.length > 0) {
    if (!gatewayModels) return catalog;
    return catalog.filter((item) => gatewayModelMatches(item.value, gatewayModels));
  }
  const localModel = String(readCodexLocalConfigSnapshot().config.model || '').trim();
  const gateway = gatewayModels === undefined ? await fetchGatewayModels('llmproxy') : gatewayModels;
  // Codex CLI 走 OpenAI Responses 协议，网关里只有 gpt 系列能直接用
  const usable = (gateway || []).filter((id) => /^gpt-/i.test(id));
  return normalizeCodexModelList([localModel, ...usable]).map((id) => ({
    value: id,
    label: id,
    desc: id === localModel ? '~/.codex/config.toml 当前模型' : '网关可用模型',
  }));
}

function loadModelConfig() {
  try {
    if (fs.existsSync(MODEL_CONFIG_PATH)) {
      const config = JSON.parse(fs.readFileSync(MODEL_CONFIG_PATH, 'utf8'));
      if (!config.localSnapshot) config.localSnapshot = {};
      return config;
    }
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_MODEL_CONFIG));
}

function saveModelConfig(config) {
  atomicWriteJson(MODEL_CONFIG_PATH, JSON.stringify(config, null, 2));
}

function loadCodexConfig() {
  try {
    if (fs.existsSync(CODEX_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CODEX_CONFIG_PATH, 'utf8'));
      return {
        mode: raw.mode === 'custom' ? 'custom' : 'local',
        activeProfile: raw.activeProfile || '',
        gateway: normalizeGateway(raw.gateway),
        profiles: Array.isArray(raw.profiles) ? raw.profiles.map((profile) => ({
          name: String(profile?.name || '').trim(),
          apiKey: String(profile?.apiKey || ''),
          apiBase: String(profile?.apiBase || '').trim(),
          model: String(profile?.model || '').trim(),
          models: normalizeCodexModelList(profile?.models, profile?.model),
        })).filter((profile) => profile.name) : [],
        enableSearch: false,
        supportsSearch: false,
        storedEnableSearch: !!raw.enableSearch,
        localSnapshot: raw.localSnapshot || {},
      };
    }
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_CODEX_CONFIG));
}

function saveCodexConfig(config) {
  atomicWriteJson(CODEX_CONFIG_PATH, JSON.stringify({
    mode: config.mode === 'custom' ? 'custom' : 'local',
    activeProfile: config.activeProfile || '',
    gateway: normalizeGateway(config.gateway),
    profiles: Array.isArray(config.profiles) ? config.profiles.map((profile) => ({
      name: String(profile?.name || '').trim(),
      apiKey: String(profile?.apiKey || ''),
      apiBase: String(profile?.apiBase || '').trim(),
      model: String(profile?.model || '').trim(),
      models: normalizeCodexModelList(profile?.models, profile?.model),
    })).filter((profile) => profile.name) : [],
    enableSearch: false,
  }, null, 2), 0o600);
}

function getCodexConfigMasked() {
  const config = loadCodexConfig();
  return {
    mode: config.mode === 'custom' ? 'custom' : 'local',
    activeProfile: config.activeProfile || '',
    gateway: normalizeGateway(config.gateway),
    profiles: (config.profiles || []).map((profile) => ({
      name: profile.name,
      apiKey: maskSecret(profile.apiKey),
      apiBase: profile.apiBase || '',
      model: profile.model || '',
      models: normalizeCodexModelList(profile.models, profile.model),
    })),
    enableSearch: false,
    supportsSearch: false,
    storedEnableSearch: !!config.storedEnableSearch,
    localSnapshot: config.localSnapshot || {},
  };
}

function maskSecret(str) {
  if (!str || str.length <= 8) return str ? '****' : '';
  return str.slice(0, 4) + '****' + str.slice(-4);
}

function getModelConfigMasked() {
  const config = loadModelConfig();
  return {
    mode: config.mode,
    activeTemplate: config.activeTemplate,
    templates: (config.templates || []).map(t => ({
      name: t.name,
      apiKey: maskSecret(t.apiKey),
      apiBase: t.apiBase || '',
      defaultModel: t.defaultModel || '',
      opusModel: t.opusModel || '',
      sonnetModel: t.sonnetModel || '',
      haikuModel: t.haikuModel || '',
    })),
    localSnapshot: config.localSnapshot || {},
  };
}

// === Dev Config (GitHub / SSH) ===
const DEV_CONFIG_PATH = path.join(CONFIG_DIR, 'dev.json');
const DEFAULT_DEV_CONFIG = { github: { token: '', repos: [] }, ssh: { hosts: [] }, cloudflare: { apiToken: '', zones: [] } };

function loadDevConfig() {
  try {
    if (fs.existsSync(DEV_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(DEV_CONFIG_PATH, 'utf8'));
      return {
        github: {
          token: raw.github?.token || '',
          repos: Array.isArray(raw.github?.repos) ? raw.github.repos : [],
        },
        ssh: {
          hosts: Array.isArray(raw.ssh?.hosts) ? raw.ssh.hosts : [],
        },
        cloudflare: {
          apiToken: raw.cloudflare?.apiToken || '',
          zones: Array.isArray(raw.cloudflare?.zones) ? raw.cloudflare.zones : [],
        },
      };
    }
  } catch {}
  return JSON.parse(JSON.stringify(DEFAULT_DEV_CONFIG));
}

function saveDevConfig(config) {
  atomicWriteJson(DEV_CONFIG_PATH, JSON.stringify(config, null, 2), 0o600);
}

function getDevConfigMasked() {
  const config = loadDevConfig();
  return {
    github: {
      token: maskSecret(config.github.token),
      repos: config.github.repos || [],
    },
    ssh: {
      hosts: (config.ssh.hosts || []).map(h => ({
        id: h.id || '',
        name: h.name || '',
        host: h.host || '',
        port: h.port || 22,
        user: h.user || '',
        authType: h.authType || 'key',
        identityFile: h.identityFile || '',
        password: maskSecret(h.password || ''),
        description: h.description || '',
      })),
    },
    cloudflare: {
      apiToken: maskSecret(config.cloudflare.apiToken),
      zones: (config.cloudflare.zones || []).map(z => ({
        id: z.id || '',
        name: z.name || '',
        notes: z.notes || '',
      })),
    },
  };
}

function handleSaveDevConfig(ws, msg) {
  if (!msg.config || typeof msg.config !== 'object') {
    return wsSend(ws, { type: 'error', message: '无效的开发者配置' });
  }
  const current = loadDevConfig();
  let token = String(msg.config.github?.token || '');
  // Mask merge: keep existing if masked
  if (token.includes('****')) token = current.github.token;
  const repos = Array.isArray(msg.config.github?.repos) ? msg.config.github.repos.map(r => ({
    id: r.id || ('r_' + crypto.randomBytes(4).toString('hex')),
    name: String(r.name || '').trim(),
    url: String(r.url || '').trim(),
    branch: String(r.branch || 'main').trim(),
    notes: String(r.notes || '').trim(),
  })).filter(r => r.name && r.url) : [];
  const oldHosts = Array.isArray(current.ssh?.hosts) ? current.ssh.hosts : [];
  const hosts = Array.isArray(msg.config.ssh?.hosts) ? msg.config.ssh.hosts.map(h => {
    const old = oldHosts.find(oh => oh.id === h.id || oh.name === h.name);
    const authType = h.authType === 'password' ? 'password' : 'key';
    let password = String(h.password || '');
    if (password.includes('****')) password = old?.password || '';
    return {
      id: h.id || ('h_' + crypto.randomBytes(4).toString('hex')),
      name: String(h.name || '').trim(),
      host: String(h.host || '').trim(),
      port: parseInt(h.port) || 22,
      user: String(h.user || '').trim(),
      authType,
      identityFile: authType === 'key' ? String(h.identityFile || '').trim() : '',
      password: authType === 'password' ? password : '',
      description: String(h.description || '').trim(),
    };
  }).filter(h => h.name && h.host) : [];
  const cfToken = String(msg.config.cloudflare?.apiToken || '');
  // Mask merge: keep existing if masked (aligned with github token)
  const resolvedCfToken = cfToken.includes('****') ? (current.cloudflare?.apiToken || '') : cfToken;
  const zones = Array.isArray(msg.config.cloudflare?.zones) ? msg.config.cloudflare.zones.map(z => ({
    id: z.id || ('z_' + crypto.randomBytes(4).toString('hex')),
    name: String(z.name || '').trim(),
    notes: String(z.notes || '').trim(),
  })).filter(z => z.name) : [];
  const merged = { github: { token, repos }, ssh: { hosts }, cloudflare: { apiToken: resolvedCfToken, zones } };
  saveDevConfig(merged);
  plog('INFO', 'dev_config_saved', { repoCount: repos.length, hostCount: hosts.length, zoneCount: zones.length });
  wsSend(ws, { type: 'dev_config', config: getDevConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '开发者配置已保存' });
}

const CODEX_RUNTIME_HOME = path.join(CONFIG_DIR, 'codex-runtime-home');

function tomlString(value) {
  return JSON.stringify(String(value || ''));
}

function normalizeCodexRuntimeApiBase(apiBase) {
  const raw = String(apiBase || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!url.pathname || url.pathname === '/') {
      url.pathname = '/v1';
      return url.toString().replace(/\/+$/, '');
    }
    return url.toString().replace(/\/+$/, '');
  } catch {
    return raw;
  }
}

function codexSessionHomeDir(sessionId) {
  return path.join(CONFIG_DIR, 'codex-session-home', sanitizeId(sessionId || 'default'));
}

function walkJsonlFiles(dir, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonlFiles(fullPath, files);
    else if (entry.isFile() && fullPath.endsWith('.jsonl')) files.push(fullPath);
  }
  return files;
}

function copyCodexThreadRollouts(threadId, targetHomeDir) {
  if (!threadId || !targetHomeDir) return;
  const targetSessionsDir = path.join(targetHomeDir, 'sessions');
  fs.mkdirSync(targetSessionsDir, { recursive: true });
  const sourceDirs = [CODEX_SESSIONS_DIR, path.join(CODEX_RUNTIME_HOME, 'sessions')];
  for (const sourceDir of sourceDirs) {
    try {
      for (const filePath of walkJsonlFiles(sourceDir)) {
        if (!filePath.includes(threadId)) continue;
        const rel = path.relative(sourceDir, filePath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        const target = path.join(targetSessionsDir, rel);
        if (fs.existsSync(target)) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(filePath, target);
      }
    } catch {}
  }
}

function resolveCodexThreadProvider(threadId, extraSessionsDirs = []) {
  if (!threadId) return '';
  const sourceDirs = [CODEX_SESSIONS_DIR, path.join(CODEX_RUNTIME_HOME, 'sessions'), ...extraSessionsDirs];
  for (const sourceDir of sourceDirs) {
    for (const filePath of walkJsonlFiles(sourceDir)) {
      const fileName = path.basename(filePath);
      if (!fileName.includes(threadId) && !filePath.includes(threadId)) continue;
      const owner = readCodexRolloutOwner(filePath);
      if (owner?.threadId === threadId && owner.modelProvider) return owner.modelProvider;
    }
  }
  return '';
}

function prepareCodexThreadProvider(session, extraSessionsDirs = []) {
  if (!session) return '';
  if (session.codexProvider) return session.codexProvider;
  const provider = resolveCodexThreadProvider(session.codexThreadId, [
    session.codexHomeDir ? path.join(session.codexHomeDir, 'sessions') : '',
    ...extraSessionsDirs,
  ]);
  if (provider) session.codexProvider = provider;
  return provider;
}

function ensureCodexSessionHome(session) {
  if (!session?.id) return CODEX_RUNTIME_HOME;
  if (!session.codexHomeDir) session.codexHomeDir = codexSessionHomeDir(session.id);
  if (session.codexThreadId) copyCodexThreadRollouts(session.codexThreadId, session.codexHomeDir);
  fs.mkdirSync(session.codexHomeDir, { recursive: true });
  return session.codexHomeDir;
}

function prepareCodexCustomRuntime(config, session = null) {
  if (!config || config.mode !== 'custom') {
    // local 模式复用本机 ~/.codex，不做 per-session 隔离：浏览器下发的轮次直接落进
    // 原生历史，与 Claude 共享 ~/.claude 的模型对称——codex CLI 能直接看到，重开时
    // syncImportedSession 读到的也是最新历史，不再被陈旧 rollout 覆盖丢失。
    // 不返回 homeDir，buildCodexSpawnSpec 便不设 CODEX_HOME，交由 CLI 使用默认 ~/.codex。
    if (session) {
      session.codexHomeDir = '';
      session.codexRuntimeKey = 'local';
    }
    return { mode: 'local', runtimeKey: 'local' };
  }
  const homeDir = ensureCodexSessionHome(session);
  const profiles = Array.isArray(config.profiles) ? config.profiles : [];
  const activeProfile = profiles.find((profile) => profile.name === config.activeProfile) || null;
  if (!activeProfile) {
    return { error: 'Codex 自定义配置缺少已激活的 profile。请先在设置中创建并激活一个 API 配置。' };
  }
  if (!activeProfile.apiKey || !activeProfile.apiBase) {
    return { error: `Codex profile「${activeProfile.name}」缺少 API Key 或 API Base URL。` };
  }

  fs.mkdirSync(homeDir, { recursive: true });
  const modelSpec = splitCodexModelSpec(activeProfile.model || DEFAULT_CODEX_MODEL);
  const runtimeApiBase = normalizeCodexRuntimeApiBase(activeProfile.apiBase);
  const configToml = [
    'preferred_auth_method = "apikey"',
    'model_provider = "openai_compat"',
    ...(modelSpec.base ? [`model = ${tomlString(modelSpec.base)}`] : []),
    ...(modelSpec.reasoning ? [`model_reasoning_effort = ${tomlString(modelSpec.reasoning)}`] : []),
    '',
    '[model_providers.openai_compat]',
    `name = ${tomlString(activeProfile.name || 'OpenAI Compat')}`,
    `base_url = ${tomlString(runtimeApiBase)}`,
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "responses"',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(homeDir, 'config.toml'), configToml);
  if (session) {
    session.codexHomeDir = homeDir;
    session.codexRuntimeKey = `custom:${activeProfile.name}`;
  }

  return {
    mode: 'custom',
    homeDir,
    apiKey: activeProfile.apiKey,
    apiBase: runtimeApiBase,
    model: activeProfile.model || '',
    runtimeKey: `custom:${activeProfile.name}`,
    profileName: activeProfile.name,
  };
}

// 槽位模型名要不要补 [1m]：只有 Claude 原生模型、且没禁用 1M 上下文时才补。
// 第三方模型经网关转换，不认这个后缀；CLAUDE_CODE_DISABLE_1M_CONTEXT 与终端口径保持一致。
function withContextSuffix(model, settingsEnv = {}) {
  const id = String(model || '').trim();
  if (!id || id.endsWith('[1m]') || !id.startsWith('claude-')) return id;
  const disabled = settingsEnv.CLAUDE_CODE_DISABLE_1M_CONTEXT || process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  return disabled === '1' ? id : id + '[1m]';
}

// Read ~/.claude/settings.json (fallback ~/.claude.json) for model name overrides
function loadClaudeJsonModelMap() {
  try {
    let env = {};
    // 新版 claude CLI 的配置在 ~/.claude/settings.json 的 env 块；老位置 ~/.claude.json 作为回落
    try { env = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')).env || {}; } catch {}
    if (!env.ANTHROPIC_DEFAULT_OPUS_MODEL && !env.ANTHROPIC_DEFAULT_SONNET_MODEL
        && !env.ANTHROPIC_DEFAULT_HAIKU_MODEL && !env.ANTHROPIC_MODEL) {
      const p = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude.json');
      if (!fs.existsSync(p)) return null;
      env = JSON.parse(fs.readFileSync(p, 'utf8'))?.env || {};
    }
    const map = {};
    if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) map.opus = withContextSuffix(env.ANTHROPIC_DEFAULT_OPUS_MODEL, env);
    if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) map.sonnet = withContextSuffix(env.ANTHROPIC_DEFAULT_SONNET_MODEL, env);
    if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) map.haiku = env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    // Fallback: ANTHROPIC_MODEL maps to opus slot
    if (!map.opus && env.ANTHROPIC_MODEL) map.opus = withContextSuffix(env.ANTHROPIC_MODEL, env);
    return Object.keys(map).length > 0 ? map : null;
  } catch {
    return null;
  }
}

// Apply model config to runtime MODEL_MAP only (env vars are injected per-spawn, not here)
const CLAUDE_SETTINGS_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'settings.json');
function resolveClaudeContextSettings(session, env = process.env) {
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')); } catch {}
  const modelConfig = loadModelConfig();
  const template = modelConfig.mode === 'custom'
    ? (modelConfig.templates || []).find((item) => item.name === modelConfig.activeTemplate)
    : null;
  const model = session?.model || template?.defaultModel || env.ANTHROPIC_MODEL
    || settings.env?.ANTHROPIC_MODEL || settings.model || '';
  const canonicalModel = MODEL_MAP[String(model).toLowerCase()] || model;
  const disableValues = [env.CLAUDE_CODE_DISABLE_1M_CONTEXT, settings.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT];
  const disabled = disableValues.some((value) => ['1', 'true'].includes(String(value || '').toLowerCase()));
  const rawWindow = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    ?? settings.modelSettings?.[canonicalModel]?.autoCompactWindow
    ?? settings.modelSettings?.[model]?.autoCompactWindow
    ?? settings.autoCompactWindow;
  const parsedWindow = Number(rawWindow);
  const validWindow = Number.isFinite(parsedWindow) && parsedWindow >= 100000
    ? (disabled ? Math.min(parsedWindow, 200000) : Math.min(parsedWindow, 1000000))
    : null;
  return { model: canonicalModel, disable1m: disabled ? '1' : '', autoCompactWindow: validWindow };
}

const SETTINGS_API_KEYS = ['ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL','ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_REASONING_MODEL'];

function applyCustomTemplateToSettings(tpl) {
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8')); } catch {}
  const cleanedEnv = {};
  for (const [k, v] of Object.entries(settings.env || {})) {
    if (!SETTINGS_API_KEYS.includes(k)) cleanedEnv[k] = v;
  }
  if (tpl.apiKey)       { cleanedEnv.ANTHROPIC_AUTH_TOKEN = tpl.apiKey; }
  if (tpl.apiBase)      cleanedEnv.ANTHROPIC_BASE_URL = tpl.apiBase;
  if (tpl.defaultModel) cleanedEnv.ANTHROPIC_MODEL = tpl.defaultModel;
  if (tpl.opusModel)    cleanedEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = tpl.opusModel;
  if (tpl.sonnetModel)  cleanedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = tpl.sonnetModel;
  if (tpl.haikuModel)   cleanedEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = tpl.haikuModel;
  settings.env = cleanedEnv;
  // 原子写入：先写临时文件再 rename，避免 Claude 子进程读到写了一半的文件
  const tmpPath = CLAUDE_SETTINGS_PATH + '.tmp';
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2));
    fs.renameSync(tmpPath, CLAUDE_SETTINGS_PATH);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

const gatewayEnv = createGatewayEnvResolver({ env: process.env });
const gatewayRouterClient = createGatewayRouterClient({ env: process.env, log: plog });

function loadLlmproxyUsageConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(LLMPROXY_USAGE_CONFIG_PATH, 'utf8'));
    return gatewayEnv.loadUsageConfig(raw, 'LLMPROXY', LLMPROXY_USAGE_DEFAULT);
  } catch {
    return gatewayEnv.loadUsageConfig({}, 'LLMPROXY', LLMPROXY_USAGE_DEFAULT);
  }
}

const llmproxyUsageCollector = createUsageCollector({
  cacheTtlMs: LLMPROXY_USAGE_REFRESH_MS,
  snapshotPath: LLMPROXY_USAGE_SNAPSHOT_PATH,
  log: (message) => plog('INFO', 'llmproxy_usage_sync', { message }),
});

function loadApirouterUsageConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(APIROUTER_USAGE_CONFIG_PATH, 'utf8'));
    return gatewayEnv.loadUsageConfig(raw, 'APIROUTER', APIROUTER_USAGE_DEFAULT);
  } catch {
    return gatewayEnv.loadUsageConfig({}, 'APIROUTER', APIROUTER_USAGE_DEFAULT);
  }
}

const apirouterUsageCollector = createApirouterUsageCollector({
  cacheTtlMs: APIROUTER_USAGE_REFRESH_MS,
  snapshotPath: APIROUTER_USAGE_SNAPSHOT_PATH,
});

function resolveCodexGatewayEnv(gateway) {
  return gatewayEnv.resolveGateway(gateway);
}

function resolveAnthropicGateway(gateway) {
  return gatewayEnv.resolveAnthropicGateway(gateway);
}

function resolveAgyDefaultGateway() {
  return gatewayEnv.resolveAgyDefaultGateway();
}

async function refreshLlmproxyUsage(force = false, onProgress = null) {
  try {
    const payload = await llmproxyUsageCollector.refresh(loadLlmproxyUsageConfig(), {
      force,
      ...(typeof onProgress === 'function' ? { onProgress } : {}),
    });
    return payload?.status === 'disabled'
      ? { ...payload, type: 'llmproxy_usage', ok: false }
      : { ...payload, type: 'llmproxy_usage' };
  } catch (error) {
    plog('WARN', 'llmproxy_usage_failed', { error: error?.message || String(error) });
    const cached = llmproxyUsageCollector.getCached(loadLlmproxyUsageConfig());
    if (cached) {
      return {
        ...cached,
        type: 'llmproxy_usage',
        ok: true,
        stale: true,
        warning: 'llmproxy 刷新失败，显示上次成功数据',
      };
    }
    return {
      type: 'llmproxy_usage',
      ok: false,
      message: 'llmproxy 用量暂不可用',
      updatedAt: new Date().toISOString(),
    };
  }
}

async function refreshApirouterUsage(force = false) {
  try {
    const payload = await apirouterUsageCollector.refresh(loadApirouterUsageConfig(), { force });
    return payload?.status === 'disabled'
      ? { ...payload, type: 'apirouter_usage', ok: false }
      : { ...payload, type: 'apirouter_usage' };
  } catch (error) {
    const detail = error?.message || String(error);
    plog('WARN', 'apirouter_usage_failed', { error: detail });
    const cached = apirouterUsageCollector.getCached(loadApirouterUsageConfig());
    if (cached) {
      return {
        ...cached,
        type: 'apirouter_usage',
        ok: true,
        stale: true,
        warning: 'APIRouter 刷新失败，显示上次成功数据',
      };
    }
    return {
      type: 'apirouter_usage',
      ok: false,
      message: `APIRouter 用量暂不可用：${detail}`,
      updatedAt: new Date().toISOString(),
    };
  }
}

// 读 settings.json 的 modelPicker.options 与 ANTHROPIC_CUSTOM_MODEL_OPTION，
// 即终端 claude CLI 的 /model 选择器里那几行自定义模型。返回 [] 表示没登记。
function loadClaudePickerModels() {
  try {
    const raw = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8'));
    const env = raw?.env || {};
    const out = [];
    const seen = new Set();
    const push = (model, label, desc) => {
      const id = String(model || '').trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ value: id, label: label || id, desc: desc || '终端 /model 同款' });
    };
    for (const o of (raw?.modelPicker?.options || [])) push(o?.model, o?.label, o?.description);
    // ANTHROPIC_CUSTOM_MODEL_OPTION 在 CLI 里自带一行 picker 条目，这里补齐
    push(env.ANTHROPIC_CUSTOM_MODEL_OPTION || process.env.ANTHROPIC_CUSTOM_MODEL_OPTION, '',
      env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION || process.env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION);
    return out;
  } catch {
    return [];
  }
}

// 从指定上游拉取可用模型列表。返回 null 表示不可用；未知结果不能当作
// “模型不存在”，调用方应放行，并在 spawn 时继续使用该上游的配置。
async function fetchGatewayModels(upstream, { force = false } = {}) {
  const target = ['llmproxy', 'mm_magpie'].includes(upstream) ? upstream : 'apirouter';
  const now = Date.now();
  const cache = gatewayModelsCache[target];
  if (!force && cache.models && now - cache.ts < GATEWAY_MODELS_TTL_MS) {
    return cache.models;
  }
  if (gatewayModelsInFlight[target]) return gatewayModelsInFlight[target];
  const request = (async () => {
    try {
      const sharedRouter = await gatewayRouterClient.probe();
      const sharedModelsUrl = sharedRouter?.available
        ? gatewayRouterClient.buildRouteUrl(target, 'codex', '/v1/models')
        : '';
      const { baseUrl, apiKey: token } = gatewayEnv.resolveGateway(target);
      const base = baseUrl.replace(/\/v1$/i, '').replace(/\/+$/, '');
      let modelsUrl = '';
      let reqHeaders = null;
      if (sharedModelsUrl) {
        modelsUrl = sharedModelsUrl;
        reqHeaders = {
          Authorization: `Bearer ${sharedRouter.dataToken || 'ccweb-router-token'}`,
          'X-Gateway-Client': 'cc-web',
          'anthropic-version': '2023-06-01',
        };
      } else if (base && token) {
        modelsUrl = `${base}/v1/models`;
        reqHeaders = { Authorization: `Bearer ${token}`, 'x-api-key': token, 'anthropic-version': '2023-06-01' };
      } else {
        return null;
      }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 8000);
      let res;
      try {
        res = await fetch(modelsUrl, {
          headers: reqHeaders,
          signal: ac.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      let ids = (Array.isArray(body?.data) ? body.data : [])
        .map((m) => String(m?.id || '').trim())
        .filter((id) => id && !NON_CHAT_MODEL_RE.test(id));
      if (ids.length === 0) throw new Error('empty model list');
      if (target === 'mm_magpie') {
        // MM lists Codex entries as provider/model while Codex CLI and the
        // local model catalog address the same model by its bare slug.
        ids = Array.from(new Set(ids.flatMap((id) => {
          const match = id.match(/^[^/]+\/(.+)$/);
          return match ? [id, match[1]] : [id];
        })));
      }
      // Claude 系列排前面：cc-web 的 claude agent 走 Anthropic 协议，原生模型最稳
      ids.sort((a, b) => {
        const ca = a.startsWith('claude-') ? 0 : 1;
        const cb = b.startsWith('claude-') ? 0 : 1;
        return ca !== cb ? ca - cb : a.localeCompare(b);
      });
      gatewayModelsCache[target] = { models: ids, ts: now };
      plog('INFO', 'gateway_models_fetched', { upstream: target, count: ids.length });
      return ids;
    } catch (e) {
      // 不缓存失败结果，下次调用可重试
      plog('WARN', 'gateway_models_failed', { upstream: target, error: e.message });
      return null;
    }
  })();
  gatewayModelsInFlight[target] = request;
  try {
    return await request;
  } finally {
    gatewayModelsInFlight[target] = null;
  }
}

function resolveClaudeRoute(session) {
  return gatewayParts(session?.codexGateway || loadCodexConfig().gateway);
}

function gatewayModelMatches(model, models) {
  if (!models) return false;
  const candidates = [model, model.replace(/\[1m\]$/i, '')];
  return candidates.some((candidate) => models.includes(candidate));
}

function isClaudePickerModel(model) {
  const baseModel = model.replace(/\[1m\]$/i, '');
  return loadClaudePickerModels().some((option) => (
    option.value === model || option.value.replace(/\[1m\]$/i, '') === baseModel
  ));
}

function claudeRouteSwitchHint(upstream) {
  return `请把本会话网关切换为“${upstream}”。`;
}

// Claude Code sends session.model unchanged.  Reject only when the selected
// upstream returned a real model list and the model is absent from it; a
// failed lookup must not block an otherwise working request.
async function validateClaudeModelForRoute(session, model = session?.model, gateway = session?.codexGateway) {
  if (!isClaudeSession(session) || !model) return { ok: true };
  // 网关由调用方固定传入：校验期间磁盘上的会话可能已被切走，不能回头再读。
  const route = gatewayParts(gateway || loadCodexConfig().gateway);
  const models = await fetchGatewayModels(route.upstream);
  if (!models) return { ok: true, route, models, unknown: true };
  if (gatewayModelMatches(model, models) || isClaudePickerModel(model)) {
    return { ok: true, route, models };
  }
  const alternateUpstreams = ['apirouter', 'llmproxy', 'mm_magpie']
    .filter((upstream) => upstream !== route.upstream);
  let alternateHint = '请检查模型名，或先切换模型。';
  for (const alternateUpstream of alternateUpstreams) {
    const alternateModels = await fetchGatewayModels(alternateUpstream);
    if (gatewayModelMatches(model, alternateModels)) {
      alternateHint = `该模型在 ${alternateUpstream} 中可用；${claudeRouteSwitchHint(alternateUpstream)}`;
      break;
    }
  }
  return {
    ok: false,
    route,
    models,
    message: `模型 ${model} 不在当前路由“${gatewayLabel(route.gateway)}”的 ${route.upstream} 模型列表中。\n`
      + alternateHint,
  };
}

function applyModelConfig() {
  const config = loadModelConfig();
  if (config.mode === 'custom' && config.activeTemplate) {
    const tpl = (config.templates || []).find(t => t.name === config.activeTemplate);
    if (tpl) {
      if (tpl.opusModel) MODEL_MAP.opus = withContextSuffix(tpl.opusModel);
      if (tpl.sonnetModel) MODEL_MAP.sonnet = withContextSuffix(tpl.sonnetModel);
      if (tpl.haikuModel) MODEL_MAP.haiku = tpl.haikuModel;
      return;
    }
  }
  // mode === 'local': read model names from ~/.claude/settings.json (fallback ~/.claude.json)
  const localMap = loadClaudeJsonModelMap();
  if (localMap) {
    if (localMap.opus) MODEL_MAP.opus = localMap.opus;
    if (localMap.sonnet) MODEL_MAP.sonnet = localMap.sonnet;
    if (localMap.haiku) MODEL_MAP.haiku = localMap.haiku;
  }
}

// Apply on startup
applyModelConfig();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// === Utility Functions ===

const WS_BACKLOG_LIMIT = 4 * 1024 * 1024; // 4MB per socket

function wsSend(ws, data, dropIfBacklogged = false) {
  if (!ws || ws.readyState !== 1) return;
  if (dropIfBacklogged && ws.bufferedAmount > WS_BACKLOG_LIMIT) return;
  ws.send(JSON.stringify(data));
}

function sanitizeId(id) {
  return String(id).replace(/[^a-zA-Z0-9\-]/g, '');
}

function sessionPath(id) {
  return path.join(SESSIONS_DIR, `${sanitizeId(id)}.json`);
}

function runDir(sessionId) {
  return path.join(SESSIONS_DIR, `${sanitizeId(sessionId)}-run`);
}

function attachmentDataPath(id, ext = '') {
  return path.join(ATTACHMENTS_DIR, `${sanitizeId(id)}${ext}`);
}

function attachmentMetaPath(id) {
  return path.join(ATTACHMENTS_DIR, `${sanitizeId(id)}.json`);
}

function safeFilename(name) {
  return String(name || 'image')
    .replace(/[\/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'image';
}

// 展开开头的 ~ / ~/xxx。在「新建会话」的目录框里手写 ~ 是自然输入，但 spawn 不认
// 波浪号，而 Node 在 cwd 不存在时抛的同样是 `spawn <command> ENOENT`（path 字段填的
// 还是 command），前端会翻成「找不到 CLI」，把排查方向带偏。~user/xxx 需要查 passwd，
// 不在这里处理，交给调用方的存在性校验报错。
function expandUserPath(p) {
  const raw = String(p || '').trim();
  if (raw !== '~' && !raw.startsWith('~/')) return raw;
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return raw;
  return raw === '~' ? home : path.join(home, raw.slice(2));
}

function extFromMime(mime) {
  switch (mime) {
    case 'image/png': return '.png';
    case 'image/jpeg': return '.jpg';
    case 'image/webp': return '.webp';
    case 'image/gif': return '.gif';
    default: return '';
  }
}

function loadAttachmentMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(attachmentMetaPath(id), 'utf8'));
  } catch {
    return null;
  }
}

function saveAttachmentMeta(meta) {
  atomicWriteJson(attachmentMetaPath(meta.id), JSON.stringify(meta, null, 2));
}

function removeAttachmentById(id) {
  const meta = loadAttachmentMeta(id);
  const paths = new Set([attachmentMetaPath(id)]);
  if (meta?.path) paths.add(meta.path);
  for (const filePath of paths) {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }
}

function currentAttachmentState(meta) {
  if (!meta) return 'missing';
  const expiresAtMs = new Date(meta.expiresAt || 0).getTime();
  if (expiresAtMs && Date.now() > expiresAtMs) return 'expired';
  if (!meta.path || !fs.existsSync(meta.path)) return 'missing';
  return 'available';
}

function normalizeMessageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const normalized = [];
  for (const attachment of attachments) {
    const id = sanitizeId(attachment?.id || '');
    if (!id) continue;
    const meta = loadAttachmentMeta(id);
    const state = currentAttachmentState(meta);
    if (state === 'expired') removeAttachmentById(id);
    normalized.push({
      id,
      kind: 'image',
      filename: meta?.filename || attachment?.filename || 'image',
      mime: meta?.mime || attachment?.mime || 'image/png',
      size: meta?.size || attachment?.size || 0,
      createdAt: meta?.createdAt || attachment?.createdAt || null,
      expiresAt: meta?.expiresAt || attachment?.expiresAt || null,
      storageState: state === 'available' ? 'available' : 'expired',
    });
  }
  return normalized;
}

function resolveMessageAttachments(attachments) {
  const resolved = [];
  for (const attachment of normalizeMessageAttachments(attachments)) {
    if (attachment.storageState !== 'available') continue;
    const meta = loadAttachmentMeta(attachment.id);
    if (!meta?.path || !fs.existsSync(meta.path)) continue;
    resolved.push({
      ...attachment,
      path: meta.path,
    });
  }
  return resolved;
}

function cleanupExpiredAttachments() {
  try {
    const files = fs.readdirSync(ATTACHMENTS_DIR).filter((name) => name.endsWith('.json'));
    for (const file of files) {
      const id = file.replace(/\.json$/, '');
      const meta = loadAttachmentMeta(id);
      if (!meta || currentAttachmentState(meta) === 'expired') {
        removeAttachmentById(id);
      }
    }
  } catch {}
}

function collectSessionAttachmentIds(session) {
  const ids = new Set();
  for (const message of Array.isArray(session?.messages) ? session.messages : []) {
    for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
      const id = sanitizeId(attachment?.id || '');
      if (id) ids.add(id);
    }
  }
  return Array.from(ids);
}

function extractBearerToken(req) {
  const authHeader = String(req.headers.authorization || '');
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : '';
}

function jsonResponse(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  res.end(JSON.stringify(payload));
}

const INITIAL_HISTORY_COUNT = 12;
const HISTORY_CHUNK_SIZE = 24;

function normalizeAgent(agent) {
  return VALID_AGENTS.has(agent) ? agent : 'claude';
}

/**
 * 会话对象加载时归一化字段默认值（前向兼容）。
 *
 * **新增字段必须在此设默认值**，否则旧 session 加载时会是 undefined。
 *
 * 当前在此设默认值的字段：agent / claudeSessionId / codexThreadId / agyConversationId /
 * agyCountedRunIds / codexHomeDir / codexRuntimeKey / codexProvider / totalCost / totalUsage /
 * taskMode / sshHostId / remoteCwd / messages。
 *
 * 注意：permissionMode / hasUnread / updated **不**在此设默认值：
 *   - permissionMode 由 handleNewSession / handleMessage 创建时显式赋值（默认 'yolo'）
 *   - hasUnread 由消息处理路径动态置位
 *   - updated 由各业务路径写入
 *
 * 详见 docs/RUNTIME.md "Session 对象关键字段"。
 *
 * @param {object} session - 原始 session 对象
 * @returns {object} 归一化后的 session（原地修改）
 */
function normalizeSession(session) {
  if (!session || typeof session !== 'object') return session;
  session.agent = normalizeAgent(session.agent);
  // 空值表示旧会话没有会话级选择，运行时继续跟随全局 gateway。
  session.codexGateway = session.codexGateway
    ? normalizeGatewayForAgent(session.agent, session.codexGateway)
    : '';
  if (!Object.prototype.hasOwnProperty.call(session, 'claudeSessionId')) session.claudeSessionId = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'codexThreadId')) session.codexThreadId = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'agyConversationId')) session.agyConversationId = null;
  if (!Array.isArray(session.agyCountedRunIds)) session.agyCountedRunIds = [];
  if (!Object.prototype.hasOwnProperty.call(session, 'agyContextUsage')) session.agyContextUsage = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'codexHomeDir')) session.codexHomeDir = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'codexRuntimeKey')) session.codexRuntimeKey = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'codexProvider')) session.codexProvider = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'totalCost')) session.totalCost = 0;
  if (!Object.prototype.hasOwnProperty.call(session, 'totalUsage') || !session.totalUsage) {
    session.totalUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  }
  if (!Object.prototype.hasOwnProperty.call(session, 'lastTurnStats')) session.lastTurnStats = null;
  if (!Object.prototype.hasOwnProperty.call(session, 'claudeApiDurationBaselineMs')) {
    session.claudeApiDurationBaselineMs = null;
  }
  if (!Object.prototype.hasOwnProperty.call(session, 'taskMode')) session.taskMode = 'local';
  if (!Object.prototype.hasOwnProperty.call(session, 'sshHostId')) session.sshHostId = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'remoteCwd')) session.remoteCwd = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'group')) session.group = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'titleSource')) session.titleSource = '';
  if (!Object.prototype.hasOwnProperty.call(session, 'loop')) session.loop = null;
  if (session.loop) {
    const intervalMs = Number(session.loop.intervalMs);
    const prompt = typeof session.loop.prompt === 'string' ? session.loop.prompt.trim() : '';
    if (!Number.isFinite(intervalMs) || intervalMs < LOOP_MIN_INTERVAL_MS || intervalMs > LOOP_MAX_INTERVAL_MS || !prompt) {
      session.loop = null;
    } else {
      session.loop = {
        intervalMs,
        prompt,
        nextRunAt: typeof session.loop.nextRunAt === 'string' ? session.loop.nextRunAt : new Date().toISOString(),
      };
    }
  }
  if (!Object.prototype.hasOwnProperty.call(session, 'messages')) session.messages = [];
  if (Array.isArray(session.messages)) {
    session.messages = session.messages.map((message) => {
      if (!message || typeof message !== 'object') return message;
      if (message.attachments) {
        return { ...message, attachments: normalizeMessageAttachments(message.attachments) };
      }
      return message;
    });
  }
  return session;
}

function getAgentLabel(agent) {
  const normalized = normalizeAgent(agent);
  if (normalized === 'codex') return 'Codex';
  if (normalized === 'agy') return 'Antigravity';
  return 'Claude';
}

function getSessionAgent(session) {
  return normalizeAgent(session?.agent);
}

function isClaudeSession(session) {
  return getSessionAgent(session) === 'claude';
}

function isCodexSession(session) {
  return getSessionAgent(session) === 'codex';
}

function isAgySession(session) {
  return getSessionAgent(session) === 'agy';
}

function usesTokenUsageAccounting(agent) {
  const normalized = normalizeAgent(agent);
  return normalized === 'codex' || normalized === 'agy';
}

function supportsNativeSlashCompact(agent) {
  const normalized = normalizeAgent(agent);
  return normalized === 'claude' || normalized === 'codex';
}

function getRuntimeSessionId(session) {
  if (!session) return null;
  const agent = getSessionAgent(session);
  if (agent === 'codex') return session.codexThreadId || null;
  if (agent === 'agy') return session.agyConversationId || null;
  return session.claudeSessionId || null;
}

function setRuntimeSessionId(session, runtimeId) {
  if (!session) return;
  const agent = getSessionAgent(session);
  if (agent === 'codex') {
    session.codexThreadId = runtimeId || null;
  } else if (agent === 'agy') {
    session.agyConversationId = runtimeId || null;
  } else {
    session.claudeSessionId = runtimeId || null;
  }
}

function clearRuntimeSessionId(session) {
  setRuntimeSessionId(session, null);
}

function loadSession(id) {
  try {
    return normalizeSession(JSON.parse(fs.readFileSync(sessionPath(id), 'utf8')));
  } catch {
    return null;
  }
}

// 原子写 JSON（tmp + rename）：防止崩溃导致 JSON 文件半写状态损坏。
// 不 fsync（session 数据非高敏感，重启丢失可接受；敏感数据如 tokens.json 由 auth.js 自己原子写）。
// mode 可选：含密钥的配置（dev.json/codex.json）必须传 0o600 防止 umask 漏洞让同机用户读到。
function atomicWriteJson(filePath, data, mode) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const writeOpts = mode != null ? { mode } : {};
  fs.writeFileSync(tmp, data, writeOpts);
  if (mode != null) {
    try { fs.chmodSync(tmp, mode); } catch {}
  }
  fs.renameSync(tmp, filePath);
}

function saveSession(session) {
  normalizeSession(session);
  atomicWriteJson(sessionPath(session.id), JSON.stringify(session, null, 2));
}

function modelShortName(fullModel) {
  if (!fullModel) return null;
  const entry = Object.entries(MODEL_MAP).find(([, v]) => v === fullModel);
  return entry ? entry[0] : null;
}

function sessionModelLabel(session) {
  if (!session?.model) return null;
  return isClaudeSession(session) ? (modelShortName(session.model) || session.model) : session.model;
}

function splitHistoryMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length <= INITIAL_HISTORY_COUNT) {
    return { recentMessages: list, olderChunks: [] };
  }
  const recentMessages = list.slice(-INITIAL_HISTORY_COUNT);
  const older = list.slice(0, -INITIAL_HISTORY_COUNT);
  const olderChunks = [];
  for (let end = older.length; end > 0; end -= HISTORY_CHUNK_SIZE) {
    const start = Math.max(0, end - HISTORY_CHUNK_SIZE);
    olderChunks.push(older.slice(start, end));
  }
  return { recentMessages, olderChunks };
}

function appendAssistantSegment(segments, segment) {
  if (!segment) return;
  const previous = segments[segments.length - 1];
  if (segment.type === 'tools') {
    const toolCalls = Array.isArray(segment.toolCalls) ? segment.toolCalls : [];
    if (toolCalls.length === 0) return;
    if (previous?.type === 'tools') {
      previous.toolCalls.push(...toolCalls);
    } else {
      segments.push({ type: 'tools', toolCalls: [...toolCalls] });
    }
    return;
  }
  const content = String(segment.content || '');
  if (!content.trim()) return;
  if (previous?.type === 'text') previous.content += content;
  else segments.push({ type: 'text', content });
}

function collectMessageSegments(message) {
  if (Array.isArray(message?.segments) && message.segments.length > 0) return message.segments;
  const segments = [];
  appendAssistantSegment(segments, { type: 'text', content: message?.content || '' });
  appendAssistantSegment(segments, { type: 'tools', toolCalls: message?.toolCalls || [] });
  return segments;
}

// Keep one assistant container per user turn, but preserve text/tool boundaries.
// Adjacent tool entries become one segment; any text segment closes that group.
function mergeAssistantSegmentsByTurn(messages) {
  const merged = [];
  let turn = null;
  const flushTurn = () => {
    if (!turn) return;
    const segments = [];
    const toolCalls = [];
    for (const message of turn) {
      for (const segment of collectMessageSegments(message)) {
        if (segment.type === 'text' && segments[segments.length - 1]?.type === 'text') {
          appendAssistantSegment(segments, { type: 'text', content: `\n\n${segment.content}` });
        } else {
          appendAssistantSegment(segments, segment);
        }
      }
      toolCalls.push(...(message.toolCalls || []));
    }
    const texts = segments
      .filter((segment) => segment.type === 'text')
      .map((segment) => segment.content);
    merged.push({
      role: 'assistant',
      content: texts.join('\n\n'),
      toolCalls,
      timestamp: turn[0]?.timestamp || null,
      segments,
    });
    turn = null;
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'assistant') {
      if (!turn) turn = [];
      turn.push(message);
      continue;
    }
    // Text, user messages and system summaries are hard segment boundaries.
    flushTurn();
    merged.push(message);
  }
  flushTurn();
  return merged;
}

const IS_WIN = process.platform === 'win32';

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcess(pid, force = false, signal = force ? 'SIGKILL' : 'SIGTERM') {
  if (!pid) return;
  try {
    if (IS_WIN) {
      // taskkill /T 递归杀整棵进程树
      const args = ['/T', '/PID', String(pid)];
      if (force) args.unshift('/F');
      spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
    } else {
      // detached spawn 时子进程是 pgid leader，杀整个进程组（避免孙子进程成孤儿继续烧 token）
      // 先尝试 -pid（进程组），失败回退到单 pid
      try {
        process.kill(-pid, signal);
      } catch {
        process.kill(pid, signal);
      }
    }
  } catch {}
}

function cleanRunDir(sessionId) {
  const dir = runDir(sessionId);
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true });
  } catch {}
}

// 侧栏列表只用到下面这几个字段，但整个会话文件里 messages 占了体积的 99%，
// 每次 list_sessions 都全量 JSON.parse 一遍在长会话下是几十毫秒的同步阻塞。
// 按 mtime+size 缓存静态字段，文件没变就复用解析结果。
// isRunning 只存在于内存（activeProcesses），不进缓存，每次实时计算。
const sessionSummaryCache = new Map(); // filename -> { mtimeMs, size, summary }

function getSessionMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      return typeof part.text === 'string' ? part.text : '';
    }).filter(Boolean).join(' ');
  } else if (typeof message.text === 'string') {
    text = message.text;
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 160);
  const toolNames = Array.isArray(message.toolCalls)
    ? [...new Set(message.toolCalls.map((call) => call?.name).filter(Boolean))].slice(0, 3)
    : [];
  return toolNames.length > 0 ? `调用工具 ${toolNames.join(', ')}` : '';
}

function getSessionLastMessageSummary(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const role = message?.role === 'user' ? 'user' : (message?.role === 'assistant' ? 'assistant' : '');
    if (!role) continue;
    const text = getSessionMessageText(message);
    if (text) return { lastMessage: text, lastMessageRole: role };
  }
  return { lastMessage: '', lastMessageRole: '' };
}

// 会话标题整理：只把“标题是首条用户消息前缀”的情况当作候选，是否修改仍由前端逐条确认。
function getSessionTitleMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content.replace(/\r/g, '').trim();
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      return typeof part.content === 'string' ? part.content : '';
    }).filter(Boolean).join('\n').replace(/\r/g, '').trim();
  }
  if (typeof content?.text === 'string') return content.text.replace(/\r/g, '').trim();
  if (typeof message.text === 'string') return message.text.replace(/\r/g, '').trim();
  return '';
}

// 标题来源用于区分自动生成的标题和用户手工命名：只有 prompt 派生或此前自动生成的
// 标题允许后台整理，manual 标题永不覆盖。旧会话没有该字段时按 prompt 派生判断。
function getSessionTitleSource(session) {
  const source = session?.titleSource;
  if (source === 'manual' || source === 'auto' || source === 'prompt') return source;
  return classifyPromptDerivedSessionTitle(session) ? 'prompt' : '';
}

function canAutoManageSessionTitle(session) {
  const source = getSessionTitleSource(session);
  return source === 'prompt' || source === 'auto';
}

function normalizeSessionTitleText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

const SESSION_TITLE_MAX_LENGTH = 80;

function validateSessionTitleSuggestion(title, candidate) {
  const value = normalizeSessionTitleText(title);
  if (!value) return 'empty';
  if (value.length > SESSION_TITLE_MAX_LENGTH) return 'too-long';
  if (/(?:…|\.{3})\s*$/.test(value)) return 'trailing-ellipsis';
  if (/[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/.test(value)) return 'japanese-kana';
  if (value.includes('\ufffd')) return 'invalid-unicode';
  const jiraIdPattern = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/gi;
  if (jiraIdPattern.test(value) && !/\p{L}|\p{N}/u.test(value.replace(jiraIdPattern, ''))) return 'jira-id-only';
  if (/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.test(value)) return 'session-id';
  if (/记录\s*[0-9a-f]{8}\s*会话/i.test(value)) return 'session-id-fragment';
  const ids = new Set();
  for (const context of getSessionTitleCandidateContextTexts(candidate)) {
    for (const match of String(context || '').matchAll(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi)) {
      ids.add(match[0].toLowerCase());
      ids.add(match[0].slice(0, 8).toLowerCase());
    }
  }
  const lower = value.toLowerCase();
  for (const id of ids) {
    if (new RegExp(`(^|[^0-9a-z])${id}(?=$|[^0-9a-z])`, 'i').test(lower)) return 'session-id';
  }
  return '';
}

function classifyPromptDerivedSessionTitle(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const firstUser = messages.find((message) => message?.role === 'user' && getSessionTitleMessageText(message));
  if (!firstUser) return null;
  const rawPrompt = getSessionTitleMessageText(firstUser);
  const firstLine = (rawPrompt.split('\n').find((line) => line.trim()) || '').trim();
  const titleNorm = normalizeSessionTitleText(session?.title);
  const firstLineNorm = normalizeSessionTitleText(firstLine);
  const promptNorm = normalizeSessionTitleText(rawPrompt);
  if (titleNorm.length < 8) return null;
  const sameFirstLine = titleNorm === firstLineNorm;
  const firstLinePrefix = firstLineNorm.startsWith(titleNorm);
  const promptPrefix = promptNorm.startsWith(titleNorm);
  if (!sameFirstLine && !firstLinePrefix && !promptPrefix) return null;
  return {
    matchType: sameFirstLine ? 'exact-first-line' : (firstLinePrefix ? 'truncated-first-line' : 'prompt-prefix-across-lines'),
    firstLine: firstLine.slice(0, 240),
  };
}

function truncateSessionTitleContext(text, limit) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

const SESSION_TITLE_MAX_PHASES = 20;
const SESSION_TITLE_PHASE_REQUEST_LIMIT = 220;
const SESSION_TITLE_PHASE_RESULT_LIMIT = 260;

function getSessionTitleUserText(message) {
  if (message?.role !== 'user') return '';
  if (message.kind === 'local-command' || message.kind === 'compact-summary') return '';
  const text = getSessionTitleMessageText(message);
  return text && !text.startsWith('[系统上下文]') ? text : '';
}

function getSessionTitleAssistantText(message) {
  if (message?.role !== 'assistant') return '';
  if (message.kind === 'local-command' || message.kind === 'compact-summary') return '';
  return getSessionTitleMessageText(message);
}

// 按用户轮次建立全过程时间线。超长会话按时间均匀分段，每段保留首尾需求
// 和最后一个有效结论，确保标题上下文不会退化成只包含最后几轮。
function buildSessionTitlePhases(messages) {
  const turns = [];
  for (const message of messages) {
    const userText = getSessionTitleUserText(message);
    if (userText) {
      turns.push({ request: userText, result: '' });
      continue;
    }
    const assistantText = getSessionTitleAssistantText(message);
    if (assistantText && turns.length > 0) turns[turns.length - 1].result = assistantText;
  }
  if (turns.length === 0) return [];

  const phaseCount = Math.min(turns.length, SESSION_TITLE_MAX_PHASES);
  const phases = [];
  for (let index = 0; index < phaseCount; index++) {
    const start = Math.floor(index * turns.length / phaseCount);
    const end = Math.max(start, Math.floor((index + 1) * turns.length / phaseCount) - 1);
    const bucket = turns.slice(start, end + 1);
    const requestTurns = bucket.length <= 3
      ? bucket
      : [bucket[0], bucket[Math.floor((bucket.length - 1) / 2)], bucket[bucket.length - 1]];
    const requests = [];
    for (const turn of requestTurns) {
      const request = truncateSessionTitleContext(turn.request, SESSION_TITLE_PHASE_REQUEST_LIMIT);
      if (request && !requests.includes(request)) requests.push(request);
    }
    let result = '';
    for (let turnIndex = bucket.length - 1; turnIndex >= 0; turnIndex--) {
      if (!bucket[turnIndex].result) continue;
      result = truncateSessionTitleContext(bucket[turnIndex].result, SESSION_TITLE_PHASE_RESULT_LIMIT);
      break;
    }
    phases.push({
      range: start === end ? String(start + 1) : `${start + 1}-${end + 1}`,
      requests,
      result,
    });
  }
  return phases;
}

function collectJiraIdsFromText(text) {
  return (String(text || '').match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/gi) || [])
    .filter((key) => /^[A-Z]+-\d+$/.test(key))
    .map((key) => key.toUpperCase());
}

function buildSessionTitleContext(messages) {
  const phases = buildSessionTitlePhases(messages);
  const jiraStats = new Map();
  let totalTurns = 0;
  for (const message of messages) {
    const text = getSessionTitleUserText(message);
    if (!text) continue;
    totalTurns += 1;
    const keys = [...new Set(collectJiraIdsFromText(text))];
    const inList = keys.length >= 3;
    for (const key of keys) {
      if (!jiraStats.has(key)) {
        jiraStats.set(key, { firstTurn: totalTurns, turns: 0, inListTurns: 0 });
      }
      const stat = jiraStats.get(key);
      stat.turns += 1;
      if (inList) stat.inListTurns += 1;
    }
  }
  // 长会话中仅在后期多工单列表（如贴出的日报/周报样例）里顺带出现的 Jira ID 视为噪声，不查工单也不注入标题上下文。
  const filtered = [...jiraStats.entries()]
    .filter(([, stat]) => !(totalTurns >= 6 && stat.firstTurn > 3 && stat.inListTurns === stat.turns))
    .slice(0, 5);
  const jiraMeta = Object.fromEntries(filtered.map(([key, stat]) => [key, {
    firstTurn: stat.firstTurn,
    turns: stat.turns,
  }]));
  return {
    phases,
    totalTurns,
    users: phases.flatMap((phase) => phase.requests),
    assistantTail: phases.map((phase) => phase.result).filter(Boolean),
    jiraIds: filtered.map(([key]) => key),
    jiraMeta,
  };
}

function getSessionTitleCandidateContextTexts(candidate) {
  const phaseTexts = (candidate?.phases || []).flatMap((phase) => [
    ...(phase?.requests || []),
    phase?.result || '',
  ]);
  return [
    candidate?.id,
    candidate?.title,
    candidate?.firstLine,
    ...(candidate?.jiraIds || []),
    ...phaseTexts,
    ...(candidate?.users || []),
    ...(candidate?.assistantTail || []),
  ];
}

const jiraTitleCache = new Map();

function getJiraApiToken() {
  if (process.env.JIRA_API_TOKEN) return process.env.JIRA_API_TOKEN.trim();
  try {
    return fs.readFileSync(JIRA_TOKEN_FILE, 'utf8').replace(/\s+/g, '');
  } catch {
    return '';
  }
}

function extractJiraIds(candidate) {
  if (Array.isArray(candidate?.jiraIds)) {
    return [...new Set(candidate.jiraIds)].slice(0, 5);
  }
  const keys = new Set();
  for (const context of candidate?.users || []) {
    for (const key of collectJiraIdsFromText(context)) keys.add(key);
  }
  return [...keys].slice(0, 5);
}

async function fetchJiraIssueSummary(key) {
  const cached = jiraTitleCache.get(key);
  if (cached && Date.now() - cached.ts < JIRA_TITLE_CACHE_TTL_MS) return cached.summary;
  const token = getJiraApiToken();
  if (!token) return '';
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 5000);
    let res;
    try {
      res = await fetch(`${JIRA_BASE_URL}/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: ac.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return '';
    const body = await res.json();
    const summary = normalizeSessionTitleText(body?.fields?.summary).slice(0, 240);
    if (!summary) return '';
    jiraTitleCache.set(key, { summary, ts: Date.now() });
    return summary;
  } catch {
    return '';
  }
}

async function attachJiraIssues(candidate) {
  const keys = extractJiraIds(candidate);
  if (keys.length === 0) return candidate;
  const summaries = await Promise.all(keys.map((key) => fetchJiraIssueSummary(key)));
  const jiraIssues = keys
    .map((key, index) => {
      const summary = summaries[index];
      if (!summary) return null;
      const meta = candidate?.jiraMeta?.[key];
      return meta
        ? { key, summary, firstTurn: meta.firstTurn, turns: meta.turns }
        : { key, summary };
    })
    .filter(Boolean);
  return jiraIssues.length > 0 ? { ...candidate, jiraIssues } : candidate;
}

function cleanJiraSummaryForTitle(summary) {
  return normalizeSessionTitleText(summary)
    .replace(/^(?:【[^】]*】\s*)+/, '')
    .trim();
}

function singleJiraSummaryIncluded(compactTitle, issue) {
  const cleaned = cleanJiraSummaryForTitle(issue?.summary);
  if (!cleaned) return true;
  const matchBase = cleaned.replace(/^(?:\[[^\]]*\]\s*)+/, '').trim() || cleaned;
  const compactSummary = matchBase
    .replace(/[\s，,。.:：;；/\\|()（）\[\]【】_-]+/g, '')
    .toLowerCase();
  if (!compactSummary || compactTitle.includes(compactSummary)) return true;
  let totalUnits = 0;
  let hits = 0;
  const asciiTerms = [...new Set((matchBase.toLowerCase().match(/[a-z]{2,}|\d+/g) || []))];
  for (const term of asciiTerms) {
    totalUnits += 1;
    if (compactTitle.includes(term)) hits += 1;
  }
  const zhSegments = matchBase.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seg of zhSegments) {
    if (seg.length === 2) {
      totalUnits += 1;
      if (compactTitle.includes(seg)) hits += 1;
      continue;
    }
    totalUnits += 2;
    if (compactTitle.includes(seg)) {
      hits += 2;
      continue;
    }
    const bigrams = new Set();
    for (let i = 0; i < seg.length - 1; i++) bigrams.add(seg.slice(i, i + 2));
    let matchedBigrams = 0;
    for (const bg of bigrams) {
      if (compactTitle.includes(bg)) matchedBigrams += 1;
    }
    if (matchedBigrams >= 2) hits += 2;
    else if (matchedBigrams === 1) hits += 1;
  }
  return totalUnits > 0 && hits >= Math.min(2, totalUnits);
}

function titleIncludesJiraSummary(title, candidate) {
  const value = normalizeSessionTitleText(title).toLowerCase();
  const titleJiraIds = collectJiraIdsFromText(title);
  if (titleJiraIds.length === 0) return true;
  const compactTitle = value.replace(/[\s，,。.:：;；/\\|()（）\[\]【】_-]+/g, '');
  return titleJiraIds.every((key) => {
    const issue = (candidate?.jiraIssues || []).find((entry) => entry.key === key);
    // 未查到该工单摘要时无法核对，直接信任模型生成的标题，避免误判或错配到其他工单。
    if (!issue) return true;
    return singleJiraSummaryIncluded(compactTitle, issue);
  });
}

// 仅在模型明确输出某个 Jira ID 且漏掉对应工单主题时，针对标题中实际出现的该 ID 补齐摘要，
// 不做省略号硬截断，也不在 API 失败时借无关 Jira ID 覆盖原标题。
function augmentTitleWithJiraSummary(suggestedTitle, candidate) {
  const titleJiraIds = collectJiraIdsFromText(suggestedTitle);
  const compactTitle = normalizeSessionTitleText(suggestedTitle)
    .toLowerCase()
    .replace(/[\s，,。.:：;；/\\|()（）\[\]【】_-]+/g, '');
  for (const key of titleJiraIds) {
    const issue = (candidate?.jiraIssues || []).find((entry) => entry.key === key);
    if (!issue || singleJiraSummaryIncluded(compactTitle, issue)) continue;
    const summary = cleanJiraSummaryForTitle(issue.summary);
    if (!summary) continue;
    const issueTitle = `${issue.key} ${summary}`;
    const rest = normalizeSessionTitleText(suggestedTitle)
      .replace(new RegExp(`\\b${issue.key}\\b`, 'gi'), '')
      .replace(/^[\s，,。.:：;；/\\|()（）\[\]【】_-]+|[\s，,。.:：;；/\\|()（）\[\]【】_-]+$/g, '')
      .trim();
    const combined = rest ? `${issueTitle}；${rest}` : issueTitle;
    const reason = validateSessionTitleSuggestion(combined, candidate);
    if (!reason) return { title: combined, issue };
    return { title: '', reason, draft: combined, issue };
  }
  return { title: suggestedTitle, issue: null };
}

function expandBareJiraTitle(rawTitle, candidate) {
  const keys = collectJiraIdsFromText(rawTitle);
  for (const key of keys) {
    const issue = (candidate?.jiraIssues || []).find((entry) => entry.key === key);
    if (!issue) continue;
    const summary = cleanJiraSummaryForTitle(issue.summary);
    if (!summary) continue;
    const combined = `${issue.key} ${summary}`;
    const reason = validateSessionTitleSuggestion(combined, candidate);
    if (!reason) return { title: combined, issue };
    return { title: '', reason, draft: combined, issue };
  }
  return { title: '', reason: 'jira-id-only', draft: rawTitle, issue: null };
}

function auditSessionTitles() {
  const candidates = [];
  const files = fs.readdirSync(SESSIONS_DIR).filter((file) => file.endsWith('.json'));
  for (const file of files) {
    try {
      const session = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8'));
      const detected = classifyPromptDerivedSessionTitle(session);
      if (!detected) continue;
      const messages = Array.isArray(session.messages) ? session.messages : [];
      const titleContext = buildSessionTitleContext(messages);
      const id = path.basename(file, '.json');
      candidates.push({
        id,
        title: String(session.title || 'Untitled'),
        titleSource: 'prompt',
        agent: getSessionAgent(session),
        updated: session.updated || null,
        messageCount: messages.length,
        active: activeProcesses.has(id),
        matchType: detected.matchType,
        firstLine: detected.firstLine,
        ...titleContext,
      });
    } catch {}
  }
  return candidates.sort((a, b) => new Date(b.updated || 0) - new Date(a.updated || 0));
}

function canKeepExistingAutoTitle(candidate) {
  return candidate?.titleSource === 'auto'
    && !validateSessionTitleSuggestion(candidate.title, candidate);
}

function buildSessionTitleSuggestionPrompt(candidates) {
  const hasAutoCandidate = candidates.some((candidate) => canKeepExistingAutoTitle(candidate));
  const input = candidates.map((candidate) => ({
    id: candidate.id,
    oldTitle: candidate.title,
    titleSource: canKeepExistingAutoTitle(candidate) ? 'auto' : 'prompt',
    agent: candidate.agent,
    totalTurns: candidate.totalTurns || (candidate.phases || []).length,
    phases: candidate.phases,
    jiraIssues: candidate.jiraIssues || [],
  }));
  const intro = hasAutoCandidate
    ? '为 cc-web 会话生成简洁的简体中文标题。titleSource 为 "prompt" 时旧标题是首问派生，必须重写；为 "auto" 时旧标题已是摘要标题，若已涵盖全部主要事务且无新增独立事务，请直接原样返回 oldTitle。'
    : '为 cc-web 会话生成简洁的简体中文标题。旧标题由首条用户提问派生，不能直接沿用。';
  return `${intro}

要求：
1. 按 phases 全程概括主要事务，后段事务不能覆盖或替代前段事务；同一主题的多轮微调、规则增补或调试合并概括，不要平铺细节。
2. 长度控制在 15-45 字（多主题不超过 60 字），只保留 1-2 个最核心的标识词，不必塞满所有编号和寄存器名；语义完整，末尾严禁写 … 或 ...。
3. jiraIssues 仅作参考（含 firstTurn/turns 与 totalTurns）。只有 Jira 工单本身是核心主线时才写 Jira ID；长会话中后期贴样例、日报/周报或顺带提及的零散工单不要写入。若写了 Jira ID，须包含对应工单核心主题，不能只写后续操作而丢掉工单主题，也不能只输出 ID。
4. 去掉“帮我、请、为什么”等提问外壳；无证据支持时用“分析、排查、核查、评审”等中性词；不要含日文假名、UUID、会话 ID、路径、日志或 Markdown。
5. 直接给出一版最准结果，不要反复拟定多版草稿。只输出 JSON 数组 [{"id":"原 id","title":"新标题"}]。

候选：
${JSON.stringify(input)}`;
}

function buildSessionTitleCondensePrompt(candidate, draftTitle, reason, requiredIssue) {
  const input = [{
    id: candidate.id,
    draftTitle,
    reason,
    requiredIssue: requiredIssue ? { key: requiredIssue.key, summary: cleanJiraSummaryForTitle(requiredIssue.summary) } : null,
    phases: candidate.phases,
  }];
  const issueRule = requiredIssue
    ? `必须保留 ${requiredIssue.key} 及该工单标题的核心主题，不可省略。`
    : '不要凭空添加 Jira ID。';
  return `刚才生成的 cc-web 会话标题过长或包含末尾省略号，请重写为一条语义完整、简洁凝练的中文标题。

要求：
1. 严格控制在 12-45 个字，最多不超过 60 个字；合并同类迭代，保留前后端主要事务。
2. 语义必须完整，严禁在末尾写 … 或 ...。
3. ${issueRule}
4. 只输出 JSON 数组，格式为 [{"id":"原 id","title":"精简后的标题"}]，不要解释。

输入：
${JSON.stringify(input)}`;
}

// 当首轮主提示词触发思考模型输出截断且无正文时，改用极简直出提示词单次重试，避免再次在多条细则间反复拟草稿。
function buildSessionTitleMinimalPrompt(candidate) {
  const input = [{
    id: candidate.id,
    phases: candidate.phases,
    jiraIssues: candidate.jiraIssues || [],
  }];
  return `为下面 cc-web 会话写一条 15-45 字的简体中文标题（不超过 60 字，末尾不要写省略号，合并同类迭代，仅在 Jira 工单是核心主线时写 Jira ID 及主题）。直接输出 JSON 数组 [{"id":"原 id","title":"标题"}]，不要解释或反复拟草稿：
${JSON.stringify(input)}`;
}

function parseSessionTitleOutcomes(text, candidates) {
  const empty = { suggestions: new Map(), unchanged: new Set(), rejected: new Map() };
  const source = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = source.indexOf('[');
  const end = source.lastIndexOf(']');
  if (start < 0 || end <= start) return empty;
  let parsed;
  try { parsed = JSON.parse(source.slice(start, end + 1)); } catch { return empty; }
  if (!Array.isArray(parsed)) return empty;
  const candidateMap = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const suggestions = new Map();
  const unchanged = new Set();
  const rejected = new Map();
  for (const item of parsed) {
    const id = typeof item?.id === 'string' ? item.id : '';
    const candidate = candidateMap.get(id);
    if (!candidate || suggestions.has(id) || unchanged.has(id) || rejected.has(id)) continue;
    const rawTitle = normalizeSessionTitleText(item?.title).replace(/^["'“”]+|["'“”]+$/g, '');
    if (!rawTitle) {
      rejected.set(id, { rawTitle: '', reason: 'empty' });
      continue;
    }
    if (rawTitle === candidate.title) {
      if (canKeepExistingAutoTitle(candidate)) {
        unchanged.add(id);
      } else {
        rejected.set(id, { rawTitle, reason: 'unchanged' });
      }
      continue;
    }
    const invalidReason = validateSessionTitleSuggestion(rawTitle, candidate);
    if (invalidReason) {
      rejected.set(id, { rawTitle, reason: invalidReason });
      continue;
    }
    if (classifyPromptDerivedSessionTitle({
      title: rawTitle,
      messages: candidate?.firstLine ? [{ role: 'user', content: candidate.firstLine }] : [],
    })) {
      rejected.set(id, { rawTitle, reason: 'prompt-derived' });
      continue;
    }
    suggestions.set(id, rawTitle);
  }
  return { suggestions, unchanged, rejected };
}

function parseSessionTitleSuggestions(text, candidates) {
  return parseSessionTitleOutcomes(text, candidates).suggestions;
}

function getSessionTitleSuggestionCredentials() {
  const summaryConfig = loadNotifyConfig().summary || {};
  for (const source of [summaryConfig.apiSource, 'claude', 'codex']) {
    if (!source) continue;
    const creds = getSummaryApiCredentials({ ...summaryConfig, apiSource: source });
    if (creds) return creds;
  }
  return null;
}

const SESSION_TITLE_BATCH_SIZE = 8;
const SESSION_TITLE_RETRY_BATCH_SIZE = 4;
const SESSION_TITLE_MAX_TOKENS = 4096;
const SESSION_TITLE_TIMEOUT_MS = 45000;
const SESSION_TITLE_REASONING_EFFORT = 'none';

const TRIVIAL_FOLLOWUP_TOKENS = new Set([
  '好', '好的', '好吧', '好嘞', '行', '行的', '中', '嗯', '嗯嗯', '哦', '噢', '收到', '明白', '了解', '知道了', '懂了',
  '可以', '可以的', '没问题', '没有问题', '效果没问题', '看起来没问题', '同意', '同意你的建议', '赞同', '认可',
  '确认', '确认可以', '确定', '是的', '对', '对的', '没错', '正确', '不错', '很好', '太好了', '谢谢', '感谢', '辛苦了',
  '继续', '继续吧', '继续做', '接着做', '按你的建议做', '按这个做', '按这个来', '就这样', '就这样吧', '照做', '照此执行',
  '全做', '全部做', '都做', '一起做', '开始', '开始吧', '执行', '执行吧', '做吧', '改吧', '修吧', '弄吧', '来吧',
  '跑吧', '测吧', '试吧', '试试', '重试', '重跑', '重发', '重发吧', '再试一次', '再跑一次', '再看下', '再看看',
  '需要', '不需要', '不用', '不用了', '不必', '算了', '跳过', '取消',
  '提交', '提交吧', '推送', '推送吧', '提交推送', '提交并推送', '推吧', '合并', '合并吧',
  '现在呢', '好了吗', '怎么样了', '进度呢', '结果呢', '然后呢',
  'ok', 'okay', 'yes', 'yep', 'yeah', 'sure', 'fine', 'good', 'great', 'nice', 'thanks', 'thx', 'lgtm',
  'go', 'go ahead', 'continue', 'proceed', 'do it', 'push', 'commit', 'commit and push', 'retry', 'rerun', 'done',
]);

function isTrivialAutoTitleFollowup(text) {
  const raw = normalizeSessionTitleText(text);
  if (!raw || raw.length > 24) return false;
  if (/https?:\/\/|[\/\\]|\b[A-Z][A-Z0-9]{1,9}-\d+\b/i.test(raw)) return false;
  const cleaned = raw
    .replace(/^[，,。.!！?？、~～；;：:\s]+|[，,。.!！?？、~～；;：:\s]+$/g, '')
    .toLowerCase();
  if (!cleaned || cleaned.length > 18) return false;
  if (TRIVIAL_FOLLOWUP_TOKENS.has(cleaned)) return true;
  const parts = cleaned.split(/[，,。.!！?？、~～；;：:\s]+/).filter(Boolean);
  return parts.length >= 2 && parts.length <= 3 && parts.every((part) => TRIVIAL_FOLLOWUP_TOKENS.has(part));
}

function getLastSessionTitleUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index--) {
    const text = getSessionTitleUserText(messages[index]);
    if (text) return text;
  }
  return '';
}

function summarizeTitleApiResult(result) {
  return {
    statusCode: result.statusCode || null,
    finishReason: result.finishReason || null,
    truncated: !!result.truncated,
    reasoningTokens: result.reasoningTokens,
    textTokens: result.textTokens,
    contentLength: result.contentLength ?? 0,
    outputTokenLimit: result.outputTokenLimit || null,
    responseLength: result.responseLength || 0,
  };
}

function isRetryableTitleBatchFailure(result) {
  if (!result.statusCode) return true;
  if ([401, 403, 429].includes(result.statusCode)) return false;
  return result.statusCode >= 500 || result.statusCode === 200;
}

function describeTitleBatchFailure(result, candidateCount) {
  if (result.error) return result.error;
  if (result.truncated) {
    return `HTTP ${result.statusCode}：摘要 API 输出达到 ${result.outputTokenLimit} token 上限被截断`;
  }
  return `摘要 API 未返回全部 ${candidateCount} 个候选的标题`;
}

async function requestSessionTitleBatch(creds, candidates, sessionId, attempt) {
  const result = await callSummaryApi(creds, buildSessionTitleSuggestionPrompt(candidates), {
    maxTokens: SESSION_TITLE_MAX_TOKENS,
    timeoutMs: SESSION_TITLE_TIMEOUT_MS,
    reasoningEffort: SESSION_TITLE_REASONING_EFFORT,
    sessionId,
  });
  const suggestions = result.ok ? parseSessionTitleSuggestions(result.text, candidates) : new Map();
  const missing = candidates.filter((candidate) => !suggestions.has(candidate.id));
  const failed = missing.length > 0;
  const diagnostics = {
    attempt,
    requested: candidates.length,
    suggested: suggestions.size,
    missing: missing.length,
    ...summarizeTitleApiResult(result),
  };
  plog(failed ? 'WARN' : 'INFO', failed
    ? 'session_title_api_batch_failed'
    : 'session_title_api_batch_completed', diagnostics);
  return { suggestions, missing, result, diagnostics };
}

async function retrySessionTitleBatchTree(
  creds,
  candidates,
  maxBatchSize,
  sessionIdPrefix,
  nextRetryNumber,
) {
  const retryResults = [];
  for (let start = 0; start < candidates.length; start += maxBatchSize) {
    const retryBatch = candidates.slice(start, start + maxBatchSize);
    const retry = await requestSessionTitleBatch(
      creds,
      retryBatch,
      `${sessionIdPrefix}r${nextRetryNumber()}`,
      'retry',
    );
    retryResults.push(retry);
    if (!isRetryableTitleBatchFailure(retry.result)) {
      return { retryResults, stopFailure: retry };
    }
    if (retry.missing.length === 0 || retryBatch.length === 1) continue;

    const nextBatchSize = Math.max(1, Math.floor(maxBatchSize / 2));
    const nested = await retrySessionTitleBatchTree(
      creds,
      retry.missing,
      nextBatchSize,
      sessionIdPrefix,
      nextRetryNumber,
    );
    retryResults.push(...nested.retryResults);
    if (nested.stopFailure) return { retryResults, stopFailure: nested.stopFailure };
  }
  return { retryResults, stopFailure: null };
}

async function requestSessionTitleSuggestions(creds, candidates, sessionIdPrefix) {
  const suggestions = new Map();
  const failedBatches = [];
  const batchCount = Math.ceil(candidates.length / SESSION_TITLE_BATCH_SIZE);
  let processedBatchCount = 0;
  let stopInfo = null;
  for (let start = 0; start < candidates.length; start += SESSION_TITLE_BATCH_SIZE) {
    const batchIndex = start / SESSION_TITLE_BATCH_SIZE + 1;
    const batch = candidates.slice(start, start + SESSION_TITLE_BATCH_SIZE);
    processedBatchCount += 1;
    const primary = await requestSessionTitleBatch(
      creds,
      batch,
      `${sessionIdPrefix}-${batchIndex}`,
      'primary',
    );
    for (const [id, title] of primary.suggestions) suggestions.set(id, title);

    const retryResults = [];
    let stopFailure = !isRetryableTitleBatchFailure(primary.result) ? primary : null;
    if (isRetryableTitleBatchFailure(primary.result)) {
      let retryNumber = 0;
      const retried = await retrySessionTitleBatchTree(
        creds,
        primary.missing,
        SESSION_TITLE_RETRY_BATCH_SIZE,
        `${sessionIdPrefix}-${batchIndex}`,
        () => { retryNumber += 1; return retryNumber; },
      );
      retryResults.push(...retried.retryResults);
      for (const retry of retried.retryResults) {
        for (const [id, title] of retry.suggestions) suggestions.set(id, title);
      }
      stopFailure = retried.stopFailure;
    }

    if (stopFailure) {
      stopInfo = {
        batchIndex,
        error: describeTitleBatchFailure(stopFailure.result, stopFailure.diagnostics.requested),
        diagnostics: stopFailure.diagnostics,
      };
    }
    const suggestedInBatch = batch.filter((candidate) => suggestions.has(candidate.id)).length;
    if (suggestedInBatch === batch.length) {
      if (stopInfo) break;
      continue;
    }
    const lastFailure = stopFailure
      || [...retryResults].reverse().find((retry) => retry.missing.length > 0)
      || primary;
    failedBatches.push({
      index: batchIndex,
      requested: batch.length,
      suggested: suggestedInBatch,
      missing: batch.length - suggestedInBatch,
      stopped: !!stopInfo,
      error: describeTitleBatchFailure(lastFailure.result, lastFailure.diagnostics.requested),
      attempts: [primary.diagnostics, ...retryResults.map((retry) => retry.diagnostics)],
    });
    if (stopInfo) break;
  }
  const failureCount = candidates.length - suggestions.size;
  return {
    suggestions,
    failedBatches,
    failureCount,
    batchCount,
    processedBatchCount,
    stopInfo,
  };
}

async function handleAuditSessionTitles(ws) {
  let candidates = [];
  try {
    candidates = auditSessionTitles();
  } catch (error) {
    return wsSend(ws, {
      type: 'session_title_audit',
      candidates: [],
      aiStatus: 'error',
      aiMessage: `扫描会话标题失败：${error.message}`,
    });
  }
  if (candidates.length === 0) {
    return wsSend(ws, {
      type: 'session_title_audit',
      candidates: [],
      aiStatus: 'empty',
      aiMessage: '没有发现从首条用户提问派生的标题。',
    });
  }

  const creds = getSessionTitleSuggestionCredentials();
  if (!creds) {
    return wsSend(ws, {
      type: 'session_title_audit',
      candidates,
      aiStatus: 'unavailable',
      aiMessage: '未找到可用的 Claude/Codex 自定义 API，候选已列出，可手工填写新标题。',
    });
  }

  const enriched = await Promise.all(candidates.map(attachJiraIssues));
  const request = await requestSessionTitleSuggestions(
    creds,
    enriched,
    `cc-web-title-audit-${Date.now()}`,
  );
  const { suggestions, failedBatches, failureCount, batchCount, processedBatchCount, stopInfo } = request;
  const reportedFailure = failedBatches.find((batch) => batch.stopped) || failedBatches[0];
  const failureError = reportedFailure?.error || stopInfo?.error || '';
  const failedBatchText = failedBatches.length > 0 ? `，其中 ${failedBatches.length} 批未完成` : '';
  const stoppedText = stopInfo && processedBatchCount < batchCount ? '，后续请求已停止' : '';
  const failureSummary = failureCount > 0
    ? `仍有 ${failureCount} 个候选未生成标题；已处理 ${processedBatchCount}/${batchCount} 批${failedBatchText}${stoppedText}${failureError ? `：${failureError}` : ''}`
    : '';
  wsSend(ws, {
    type: 'session_title_audit',
    candidates: enriched.map((candidate) => ({
      ...candidate,
      suggestion: suggestions.get(candidate.id) || '',
    })),
    aiStatus: suggestions.size > 0 ? (failureCount > 0 ? 'partial' : 'ready') : 'failed',
    aiMessage: suggestions.size > 0
      ? (failedBatches.length > 0
        ? `已根据完整对话生成 ${suggestions.size} 条建议；${failureSummary}。可手工补填未生成项后再应用。`
        : `已根据完整对话生成 ${suggestions.size} 条建议，请确认后应用。`)
      : `标题建议生成失败${failureSummary ? `：${failureSummary}` : ''}，候选已列出，可手工填写。`,
  });
}

// 自动标题整理是每轮完成后的后台任务，不阻塞 done。同一会话最多保留一个在途请求；
// 新一轮开始时通过 generation 失效旧请求，写回前还会重新读取磁盘校验标题和消息快照。
const autoTitleState = new Map();
const autoTitleInFlight = new Set();
const autoTitlePending = new Set();

function buildAutoTitleCandidate(session) {
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const titleContext = buildSessionTitleContext(messages);
  return {
    id: session.id,
    title: String(session.title || 'Untitled'),
    titleSource: getSessionTitleSource(session),
    agent: getSessionAgent(session),
    firstLine: classifyPromptDerivedSessionTitle(session)?.firstLine || '',
    ...titleContext,
  };
}

function cancelAutoSessionTitle(sessionId) {
  autoTitlePending.delete(sessionId);
  const state = autoTitleState.get(sessionId);
  if (!state) return;
  state.generation += 1;
  autoTitleState.delete(sessionId);
}

function beginSessionTitleRequest(sessionId) {
  if (autoTitleInFlight.has(sessionId)) return false;
  autoTitleInFlight.add(sessionId);
  return true;
}

async function requestCondensedSessionTitle(creds, candidate, draftTitle, reason, requiredIssue, sessionId) {
  const retryResult = await callSummaryApi(
    creds,
    buildSessionTitleCondensePrompt(candidate, draftTitle, reason, requiredIssue),
    {
      maxTokens: SESSION_TITLE_MAX_TOKENS,
      timeoutMs: SESSION_TITLE_TIMEOUT_MS,
      reasoningEffort: SESSION_TITLE_REASONING_EFFORT,
      sessionId: `${sessionId}-condense`,
    },
  );
  if (!retryResult.ok) return { title: '', result: retryResult };
  const retryOutcome = parseSessionTitleOutcomes(retryResult.text, [candidate]);
  const condensed = retryOutcome.suggestions.get(candidate.id) || '';
  if (!condensed) return { title: '', result: retryResult };
  if (titleIncludesJiraSummary(condensed, candidate)) return { title: condensed, result: retryResult };
  const aug = augmentTitleWithJiraSummary(condensed, candidate);
  return { title: aug.title || '', result: retryResult };
}

function scheduleAutoSessionTitle(sessionId) {
  const config = loadNotifyConfig().summary || {};
  if (!config.autoTitle) return;
  const session = loadSession(sessionId);
  if (!session || !canAutoManageSessionTitle(session)) return;
  const candidate = buildAutoTitleCandidate(session);
  if (canKeepExistingAutoTitle(candidate) && isTrivialAutoTitleFollowup(getLastSessionTitleUserText(session.messages))) {
    plog('INFO', 'auto_title_skipped', { sessionId: sessionId.slice(0, 8), reason: 'trivial_turn' });
    return;
  }
  if (!beginSessionTitleRequest(sessionId)) {
    autoTitlePending.add(sessionId);
    return;
  }
  const creds = getSessionTitleSuggestionCredentials();
  if (!creds) {
    autoTitleInFlight.delete(sessionId);
    plog('WARN', 'auto_title_skipped', { sessionId: sessionId.slice(0, 8), reason: 'no_api' });
    return;
  }

  const previous = autoTitleState.get(sessionId);
  if (previous) cancelAutoSessionTitle(sessionId);
  const state = { generation: 1, running: null };
  autoTitleState.set(sessionId, state);
  const expectedTitle = candidate.title;
  const expectedMessageCount = session.messages.length;

  state.running = (async () => {
    const enrichedCandidate = await attachJiraIssues(candidate);
    const titlePrompt = buildSessionTitleSuggestionPrompt([enrichedCandidate]);
    let result = await callSummaryApi(creds, titlePrompt, {
      maxTokens: SESSION_TITLE_MAX_TOKENS,
      timeoutMs: SESSION_TITLE_TIMEOUT_MS,
      reasoningEffort: SESSION_TITLE_REASONING_EFFORT,
      sessionId,
    });
    if (result.truncated && !result.ok) {
      result = await callSummaryApi(creds, buildSessionTitleMinimalPrompt(enrichedCandidate), {
        maxTokens: SESSION_TITLE_MAX_TOKENS,
        timeoutMs: SESSION_TITLE_TIMEOUT_MS,
        reasoningEffort: SESSION_TITLE_REASONING_EFFORT,
        sessionId: `${sessionId}-retry`,
      });
    }
    const outcome = result.ok
      ? parseSessionTitleOutcomes(result.text, [enrichedCandidate])
      : { suggestions: new Map(), unchanged: new Set(), rejected: new Map() };
    const apiDiagnostics = {
      sessionId: sessionId.slice(0, 8),
      ...summarizeTitleApiResult(result),
    };
    if (outcome.unchanged.has(sessionId)) {
      plog('INFO', 'auto_title_unchanged', {
        sessionId: sessionId.slice(0, 8),
        title: expectedTitle,
      });
      return;
    }

    let newTitle = '';
    let rejectReason = '';
    let condenseAttempt = null;
    const suggestedTitle = outcome.suggestions.get(sessionId) || '';
    if (suggestedTitle) {
      if (titleIncludesJiraSummary(suggestedTitle, enrichedCandidate)) {
        newTitle = suggestedTitle;
      } else {
        const aug = augmentTitleWithJiraSummary(suggestedTitle, enrichedCandidate);
        if (aug.title) {
          newTitle = aug.title;
        } else if (aug.reason === 'too-long' || aug.reason === 'trailing-ellipsis') {
          condenseAttempt = { draft: aug.draft, reason: aug.reason, issue: aug.issue };
        } else {
          rejectReason = aug.reason || 'jira-augment-failed';
        }
      }
    } else {
      const rejected = outcome.rejected.get(sessionId);
      rejectReason = rejected?.reason || '';
      if (rejected?.reason === 'jira-id-only' && enrichedCandidate.titleSource !== 'auto') {
        const expanded = expandBareJiraTitle(rejected.rawTitle, enrichedCandidate);
        if (expanded.title) {
          newTitle = expanded.title;
        } else if (expanded.reason === 'too-long' || expanded.reason === 'trailing-ellipsis') {
          condenseAttempt = { draft: expanded.draft, reason: expanded.reason, issue: expanded.issue };
        } else {
          rejectReason = expanded.reason || 'jira-id-only';
        }
      } else if (rejected?.reason === 'too-long' || rejected?.reason === 'trailing-ellipsis') {
        condenseAttempt = { draft: rejected.rawTitle, reason: rejected.reason, issue: null };
      }
    }

    if (!newTitle && condenseAttempt) {
      const condensed = await requestCondensedSessionTitle(
        creds,
        enrichedCandidate,
        condenseAttempt.draft,
        condenseAttempt.reason,
        condenseAttempt.issue,
        sessionId,
      );
      if (condensed.title) {
        newTitle = condensed.title;
      } else {
        rejectReason = `${condenseAttempt.reason}-retry-failed`;
      }
    }

    if (!newTitle) {
      plog('WARN', 'auto_title_api_failed', {
        ...apiDiagnostics,
        ...(rejectReason ? { rejectReason } : {}),
        error: describeTitleBatchFailure(result, 1),
      });
      return;
    }
    if (result.truncated) {
      plog('WARN', 'auto_title_api_truncated', {
        ...apiDiagnostics,
        error: describeTitleBatchFailure(result, 1),
      });
    }
    if (newTitle === expectedTitle && enrichedCandidate.titleSource === 'auto') {
      plog('INFO', 'auto_title_unchanged', {
        sessionId: sessionId.slice(0, 8),
        title: expectedTitle,
      });
      return;
    }

    // 请求期间若有新一轮、手工改名、会话删除或开关关闭，丢弃这个旧结果。
    if (autoTitleState.get(sessionId) !== state || state.generation !== 1) return;
    const current = loadSession(sessionId);
    if (!current || !canAutoManageSessionTitle(current)) return;
    if (current.title !== expectedTitle || current.messages.length !== expectedMessageCount) return;
    if (!loadNotifyConfig().summary?.autoTitle) return;

    current.title = newTitle;
    current.titleSource = 'auto';
    saveSession(current);
    sessionSummaryCache.delete(`${sessionId}.json`);
    for (const client of wss.clients) {
      if (client._ccwebAuthed && client.readyState === 1) sendSessionList(client);
    }
    for (const client of wss.clients) {
      if (client._ccwebAuthed && client.readyState === 1) {
        wsSend(client, { type: 'session_renamed', sessionId, title: current.title, source: 'auto' });
      }
    }
    plog('INFO', 'auto_title_applied', {
      sessionId: sessionId.slice(0, 8),
      oldTitle: expectedTitle,
      title: current.title,
    });
  })().catch((error) => {
    plog('WARN', 'auto_title_failed', { sessionId: sessionId.slice(0, 8), error: error.message });
  }).finally(() => {
    autoTitleInFlight.delete(sessionId);
    if (autoTitleState.get(sessionId) === state) autoTitleState.delete(sessionId);
    if (autoTitlePending.delete(sessionId)) scheduleAutoSessionTitle(sessionId);
  });
}

function titleAuditBackupRoot() {
  const now = new Date();
  const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const home = process.env.HOME || process.env.USERPROFILE || __dirname;
  return path.join(home, 'work_dir', 'tmp', `${day}-cc-web-session-titles`);
}

function atomicReplaceSessionTitleFile(filePath, oldTitle, newTitle) {
  const source = fs.readFileSync(filePath, 'utf8');
  const needle = `"title": ${JSON.stringify(oldTitle)}`;
  const position = source.indexOf(needle);
  if (position < 0) throw new Error('找不到会话顶层 title 字段');
  if (source.indexOf(needle, position + needle.length) >= 0) throw new Error('会话 title 字段不唯一');
  const next = source.slice(0, position) + `"title": ${JSON.stringify(newTitle)}` + source.slice(position + needle.length);
  const tempPath = `${filePath}.title-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const mode = fs.statSync(filePath).mode & 0o777;
  const fd = fs.openSync(tempPath, 'wx', mode);
  try {
    fs.writeFileSync(fd, next, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tempPath, filePath);
}

function handleApplySessionTitles(ws, changes) {
  if (!Array.isArray(changes) || changes.length === 0) {
    return wsSend(ws, { type: 'session_titles_applied', success: false, message: '没有选择要修改的标题。' });
  }
  if (changes.length > 50) {
    return wsSend(ws, { type: 'session_titles_applied', success: false, message: '一次最多整理 50 个会话标题。' });
  }

  const prepared = [];
  const seen = new Set();
  try {
    for (const change of changes) {
      const id = path.basename(String(change?.id || ''), '.json');
      const oldTitle = typeof change?.oldTitle === 'string' ? change.oldTitle : '';
      const newTitle = normalizeSessionTitleText(change?.newTitle);
      if (!id || seen.has(id)) throw new Error('会话 ID 缺失或重复');
      seen.add(id);
      if (!newTitle) throw new Error(`会话 ${id.slice(0, 8)} 的新标题为空`);
      if (newTitle.length > 100) throw new Error(`会话 ${id.slice(0, 8)} 的新标题超过 100 字`);
      if (newTitle === oldTitle) throw new Error(`会话 ${id.slice(0, 8)} 的标题没有变化`);
      if (activeProcesses.has(id)) throw new Error(`会话 ${id.slice(0, 8)} 正在运行，请完成后再整理`);
      const filePath = sessionPath(id);
      if (!fs.existsSync(filePath)) throw new Error(`会话 ${id.slice(0, 8)} 不存在`);
      const before = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (before.title !== oldTitle) throw new Error(`会话 ${id.slice(0, 8)} 的标题已变化，请重新体检`);
      if (classifyPromptDerivedSessionTitle({ ...before, title: newTitle })) {
        throw new Error(`会话 ${id.slice(0, 8)} 的新标题仍沿用了首问`);
      }
      prepared.push({ id, filePath, oldTitle, newTitle, before });
    }
  } catch (error) {
    return wsSend(ws, { type: 'session_titles_applied', success: false, message: error.message });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(titleAuditBackupRoot(), `backup-${stamp}`);
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    for (const item of prepared) fs.copyFileSync(item.filePath, path.join(backupDir, `${item.id}.json`));
    fs.writeFileSync(path.join(backupDir, 'changes.json'), `${JSON.stringify(prepared.map(({ id, oldTitle, newTitle }) => ({ id, oldTitle, newTitle })), null, 2)}\n`, 'utf8');
    for (const item of prepared) atomicReplaceSessionTitleFile(item.filePath, item.oldTitle, item.newTitle);
    for (const item of prepared) {
      const after = JSON.parse(fs.readFileSync(item.filePath, 'utf8'));
      if (after.title !== item.newTitle) throw new Error(`会话 ${item.id.slice(0, 8)} 写后标题不一致`);
      after.title = item.before.title;
      if (Object.prototype.hasOwnProperty.call(item.before, 'titleSource')) {
        after.titleSource = item.before.titleSource;
      } else {
        delete after.titleSource;
      }
      if (JSON.stringify(after) !== JSON.stringify(item.before)) {
        throw new Error(`会话 ${item.id.slice(0, 8)} 的非标题数据发生变化`);
      }
    }
  } catch (error) {
    plog('WARN', 'session_titles_apply_failed', { error: error.message, backupDir });
    return wsSend(ws, { type: 'session_titles_applied', success: false, message: `标题写入失败：${error.message}` });
  }

  for (const item of prepared) sessionSummaryCache.delete(`${item.id}.json`);
  for (const item of prepared) {
    const updated = JSON.parse(fs.readFileSync(item.filePath, 'utf8'));
    updated.titleSource = 'manual';
    atomicWriteJson(item.filePath, JSON.stringify(updated, null, 2));
    sessionSummaryCache.delete(`${item.id}.json`);
  }
  for (const client of wss.clients) {
    if (client._ccwebAuthed && client.readyState === 1) sendSessionList(client);
  }
  plog('INFO', 'session_titles_applied', { count: prepared.length, backupDir });
  wsSend(ws, {
    type: 'session_titles_applied',
    success: true,
    count: prepared.length,
    backupDir,
    message: `已更新 ${prepared.length} 个会话标题。`,
  });
}

function sendSessionList(ws) {
  try {
    const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'));
    const sessions = [];
    const present = new Set();
    for (const f of files) {
      present.add(f);
      try {
        const filePath = path.join(SESSIONS_DIR, f);
        const stat = fs.statSync(filePath);
        const cached = sessionSummaryCache.get(f);
        let summary;
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          summary = cached.summary;
        } else {
          const s = normalizeSession(JSON.parse(fs.readFileSync(filePath, 'utf8')));
          const lastMessage = getSessionLastMessageSummary(s);
          summary = {
            id: s.id,
            title: s.title || 'Untitled',
            updated: s.updated,
            hasUnread: !!s.hasUnread,
            agent: getSessionAgent(s),
            group: s.group || '',
            cwd: s.cwd || '',
            lastMessage: lastMessage.lastMessage,
            lastMessageRole: lastMessage.lastMessageRole,
            // CLI 侧的真实 session id（侧栏每个会话项的标题下方展示）。每轮任务 done 后
            // 本函数都会重推，所以 resume 换了 id 前端也能跟上。
            claudeSessionId: s.claudeSessionId || '',
            // Codex 侧同理：~/.codex/sessions 下 rollout jsonl 的文件名（codex thread id），
            // 侧栏 Codex 会话项的标题下方展示这一行。
            codexThreadId: s.codexThreadId || '',
            agyConversationId: s.agyConversationId || '',
            model: sessionModelLabel(s) || '',
            effort: s.effort || '',
            codexGateway: s.codexGateway || '',
          };
          sessionSummaryCache.set(f, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
        }
        // 等待模型目录/代理就绪的请求还没登记 activeProcesses，但会话确实在跑一轮；
        // 列表不反映它，切走再打开时前端会把待启动会话显示成空闲、没有停止按钮。
        sessions.push({
          ...summary,
          isRunning: activeProcesses.has(summary.id) || hasPendingRunForSession(summary.id),
        });
      } catch {}
    }
    // 会话删除后同步丢掉缓存条目，避免 Map 随删除次数无限增长
    for (const key of sessionSummaryCache.keys()) {
      if (!present.has(key)) sessionSummaryCache.delete(key);
    }
    sessions.sort((a, b) => new Date(b.updated) - new Date(a.updated));
    wsSend(ws, { type: 'session_list', sessions, homeDir: USER_HOME });
  } catch {
    wsSend(ws, { type: 'session_list', sessions: [], homeDir: USER_HOME });
  }
}

function handleSearchSessionBodies(ws, msg) {
  const query = typeof msg.query === 'string' ? msg.query.trim() : '';
  const result = sessionBodySearch.search(query, msg.regex === true);
  wsSend(ws, {
    type: 'session_body_search_result',
    requestId: typeof msg.requestId === 'string' ? msg.requestId : '',
    query,
    regex: msg.regex === true,
    ok: result.ok,
    error: result.error || '',
    results: result.results,
  });
}

// === 会话分组（groups.json） ===
// 损坏文件容错：解析失败回退空分组（会话侧仅丢失归组信息，不阻塞启动）
function loadGroups() {
  try {
    const raw = JSON.parse(fs.readFileSync(GROUPS_CONFIG_PATH, 'utf8'));
    if (!raw || !Array.isArray(raw.groups)) return [];
    return raw.groups
      .filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string' && g.id && g.name)
      .map((g) => ({ id: g.id, name: g.name, created: typeof g.created === 'string' ? g.created : new Date().toISOString() }));
  } catch {
    return [];
  }
}

const groups = loadGroups();

function saveGroups() {
  atomicWriteJson(GROUPS_CONFIG_PATH, JSON.stringify({ groups }, null, 2));
}

function sendGroupList(ws) {
  wsSend(ws, { type: 'group_list', groups: groups.map((g) => ({ id: g.id, name: g.name })) });
}

// 分组/归组变更后向所有已认证连接广播 group_list + session_list（多设备同步，
// 遍历写法对齐 handleChangePassword 的踢人遍历，但不 close 连接）
function broadcastGroupUpdate() {
  for (const client of wss.clients) {
    if (client._ccwebAuthed && client.readyState === 1) {
      sendGroupList(client);
      sendSessionList(client);
    }
  }
}

function getSessionIdsInGroup(groupId) {
  const ids = [];
  try {
    for (const f of fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'))) {
      try {
        const s = normalizeSession(JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8')));
        if ((s.group || '') === groupId) ids.push(s.id);
      } catch {}
    }
  } catch {}
  return ids;
}

function handleGroupCreate(ws, msg) {
  const name = typeof msg?.name === 'string' ? msg.name.trim() : '';
  if (!name) return wsSend(ws, { type: 'error', message: '分组名不能为空' });
  if (groups.some((g) => g.name === name)) {
    return wsSend(ws, { type: 'error', message: `分组「${name}」已存在` });
  }
  groups.push({ id: 'g_' + crypto.randomBytes(4).toString('hex'), name: name.slice(0, 50), created: new Date().toISOString() });
  saveGroups();
  plog('INFO', 'group_create', {});
  broadcastGroupUpdate();
}

function handleGroupRename(ws, msg) {
  const group = groups.find((g) => g.id === msg?.groupId);
  if (!group) return wsSend(ws, { type: 'error', message: '分组不存在' });
  const name = typeof msg?.name === 'string' ? msg.name.trim() : '';
  if (!name) return wsSend(ws, { type: 'error', message: '分组名不能为空' });
  if (groups.some((g) => g.name === name && g.id !== group.id)) {
    return wsSend(ws, { type: 'error', message: `分组「${name}」已存在` });
  }
  group.name = name.slice(0, 50);
  saveGroups();
  plog('INFO', 'group_rename', {});
  broadcastGroupUpdate();
}

function handleGroupDelete(ws, msg) {
  const group = groups.find((g) => g.id === msg?.groupId);
  if (!group) return wsSend(ws, { type: 'error', message: '分组不存在' });
  // 语义：先删组内全部会话（复用单删清理逻辑），再移除分组
  const sessionIds = getSessionIdsInGroup(group.id);
  groups.splice(groups.indexOf(group), 1);
  saveGroups();
  for (const sessionId of sessionIds) {
    try { stopImportedSync(ws, sessionId); deleteSessionCleanup(sessionId); } catch {}
  }
  plog('INFO', 'group_delete', { deletedSessions: sessionIds.length });
  broadcastGroupUpdate();
}

function handleSessionMove(ws, msg) {
  const sessionId = msg?.sessionId;
  const groupId = msg?.groupId == null ? '' : String(msg.groupId);
  if (!sessionId) return wsSend(ws, { type: 'error', message: '缺少 sessionId' });
  if (groupId && !groups.some((g) => g.id === groupId)) {
    return wsSend(ws, { type: 'error', message: '分组不存在' });
  }
  const session = loadSession(sessionId);
  if (!session) return wsSend(ws, { type: 'error', message: '会话不存在' });
  if ((session.group || '') === groupId) return; // no-op：归组未变化直接忽略
  session.group = groupId;
  // 注意：不改 session.updated —— 归组不算会话活动，避免列表时间戳跳动
  saveSession(session);
  plog('INFO', 'session_move', { sessionId: sessionId.slice(0, 8) });
  broadcastGroupUpdate();
}

function parseLoopInterval(value) {
  const match = String(value || '').trim().match(/^(\d+)(s|m|h)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit === 'h' ? 60 * 60 * 1000 : unit === 'm' ? 60 * 1000 : 1000;
  const intervalMs = amount * multiplier;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < LOOP_MIN_INTERVAL_MS || intervalMs > LOOP_MAX_INTERVAL_MS) return null;
  return intervalMs;
}

function formatLoopInterval(intervalMs) {
  if (intervalMs % (60 * 60 * 1000) === 0) return `${intervalMs / (60 * 60 * 1000)}h`;
  if (intervalMs % (60 * 1000) === 0) return `${intervalMs / (60 * 1000)}m`;
  return `${intervalMs / 1000}s`;
}

function getSessionSocket(sessionId) {
  for (const [ws, viewedSessionId] of wsSessionMap) {
    if (viewedSessionId === sessionId && ws.readyState === 1) return ws;
  }
  return null;
}

function stopSessionLoop(sessionId) {
  const timer = activeLoops.get(sessionId);
  if (timer) clearTimeout(timer);
  activeLoops.delete(sessionId);
}

function scheduleSessionLoop(sessionId) {
  stopSessionLoop(sessionId);
  const session = loadSession(sessionId);
  if (!session?.loop) return;
  const dueAt = Date.parse(session.loop.nextRunAt);
  const delay = Math.max(0, (Number.isFinite(dueAt) ? dueAt : Date.now()) - Date.now());
  activeLoops.set(sessionId, setTimeout(() => runSessionLoop(sessionId), delay));
}

function runSessionLoop(sessionId) {
  activeLoops.delete(sessionId);
  const session = loadSession(sessionId);
  if (!session?.loop) return;

  const { intervalMs, prompt } = session.loop;
  session.loop.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
  session.updated = new Date().toISOString();
  saveSession(session);
  scheduleSessionLoop(sessionId);

  const ws = getSessionSocket(sessionId);
  if (activeProcesses.has(sessionId) || hasPendingRunForSession(sessionId)) {
    wsSend(ws, { type: 'system_message', message: `◎ Loop · 当前任务仍在运行，已跳过本轮；下次 ${formatLoopInterval(intervalMs)} 后重试。` });
    return;
  }

  wsSend(ws, { type: 'system_message', message: `◎ Loop · 正在执行周期提示：${prompt}` });
  runAsyncWsHandler(ws, 'loop_run', handleMessage(ws, {
    text: prompt,
    sessionId,
    mode: session.permissionMode || 'yolo',
    agent: getSessionAgent(session),
  }, { hideInHistory: true, preserveViewSeq: true }));
}

function restoreSessionLoops() {
  try {
    for (const file of fs.readdirSync(SESSIONS_DIR)) {
      if (!file.endsWith('.json')) continue;
      const session = loadSession(path.basename(file, '.json'));
      if (session?.loop) scheduleSessionLoop(session.id);
    }
  } catch (err) {
    plog('WARN', 'loop_restore_failed', { error: err.message });
  }
}

// === File Tailer ===
/**
 * 增量 tail 文件，遇到完整行回调 onLine。
 *
 * 双保险机制：fs.watch() 监听 + 备份轮询（500ms；watcher 建不起来时 100ms）。
 * 按字节偏移只读新内容，缓冲半截 JSON 行直到 newline。
 *
 * 主要用途：tail sessions/<id>-run/output.jsonl 把 Claude/Codex 流式输出
 * 推回前端。详见 docs/RUNTIME.md "FileTailer"。
 */
class FileTailer {
  constructor(filePath, onLine) {
    this.filePath = filePath;
    this.onLine = onLine;
    this.offset = 0;
    this.buffer = '';
    this.fileKey = null;
    this.watcher = null;
    this.interval = null;
    this.stopped = false;
  }

  start() {
    this.readNew();
    try {
      this.watcher = fs.watch(this.filePath, () => {
        if (!this.stopped) this.readNew();
      });
      this.watcher.on('error', () => {});
    } catch {}
    // Backup poll: fs.watch not always reliable on all systems. When the watcher
    // cannot be created at all (e.g. inotify watch limit reached), poll faster so
    // events still arrive in order instead of landing in one batched read.
    this.interval = setInterval(() => {
      if (!this.stopped) this.readNew();
    }, this.watcher ? 500 : 100);
  }

  readNew() {
    try {
      const stat = fs.statSync(this.filePath);
      const fileKey = `${stat.dev}:${stat.ino}`;
      if (this.fileKey !== fileKey || stat.size < this.offset) {
        this.fileKey = fileKey;
        this.offset = 0;
        this.buffer = '';
      }
      if (stat.size <= this.offset) return;
      const buf = Buffer.alloc(stat.size - this.offset);
      const fd = fs.openSync(this.filePath, 'r');
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      fs.closeSync(fd);
      this.offset = stat.size;
      this.buffer += buf.toString();
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop();
      for (const line of lines) {
        if (line.trim()) this.onLine(line);
      }
    } catch {}
  }

  stop() {
    this.stopped = true;
    if (this.watcher) { this.watcher.close(); this.watcher = null; }
    if (this.interval) { clearInterval(this.interval); this.interval = null; }
  }
}

// === Imported Session Sync ===
// Imported Claude and Codex sessions are backed by their native CLI JSONL files.
// Keep the cc-web snapshot in sync while a browser is viewing an imported session.

const importedSyncWatchers = new Map(); // sessionId -> { tailer, timer, subscribers:Set<ws> }
const IMPORTED_SYNC_DEBOUNCE_MS = 400;

function resolveImportedSessionSource(session) {
  if (!session) return null;
  const agent = getSessionAgent(session);

  if (agent === 'codex') {
    if (!session.codexThreadId || !session.importedRolloutPath) return null;
    const filePath = path.resolve(session.importedRolloutPath);
    const sessionsRoot = path.resolve(CODEX_SESSIONS_DIR);
    if (filePath !== sessionsRoot && !filePath.startsWith(`${sessionsRoot}${path.sep}`)) return null;
    if (!fs.existsSync(filePath)) return null;
    return {
      agent,
      runtimeId: session.codexThreadId,
      filePath,
      projectDir: 'codex',
      cwd: session.cwd || null,
    };
  }

  if (!session.claudeSessionId) return null;
  const localMeta = resolveClaudeSessionLocalMeta(session.claudeSessionId);
  if (!localMeta?.filePath) return null;
  return {
    agent,
    runtimeId: session.claudeSessionId,
    filePath: localMeta.filePath,
    projectDir: localMeta.projectDir || '',
    cwd: localMeta.cwd || null,
  };
}

function parseImportedSessionSource(source) {
  if (!source) return null;
  if (source.agent === 'codex') {
    const parsed = parseCodexRolloutFile(source.filePath);
    if (!parsed || parsed.meta?.threadId !== source.runtimeId) return null;
    return parsed;
  }

  let content;
  try { content = fs.readFileSync(source.filePath, 'utf8'); } catch { return null; }
  return {
    messages: mergeAssistantSegmentsByTurn(parseJsonlToMessages(content.split('\n'))),
    totalUsage: null,
    meta: { cwd: source.cwd, updatedAt: null },
  };
}

function normalizeUsageTotals(usage) {
  return {
    inputTokens: Number(usage?.inputTokens) || 0,
    cachedInputTokens: Number(usage?.cachedInputTokens) || 0,
    outputTokens: Number(usage?.outputTokens) || 0,
  };
}

// Codex 的 turn.completed.usage 是线程累计值，求本轮增量必须先有上一轮结束时的
// 累计基线。新线程（还没 thread id）从 0 起算；已有线程但没有可用累计值的旧
// 会话返回 null，宁可留空等 rollout 用量，也不拿整条线程的累计值当本轮。
function codexThreadUsageBaseline(session) {
  const hasThread = !!(session?.codexThreadId || session?.importedRolloutPath);
  if (!hasThread) return turnUsageToRaw(normalizeUsageTotals(null));
  const totals = normalizeUsageTotals(session?.totalUsage);
  if (!(totals.inputTokens > 0 || totals.cachedInputTokens > 0 || totals.outputTokens > 0)) return null;
  return turnUsageToRaw(totals);
}

function recoveredSessionUsage(session, entry) {
  const previous = normalizeUsageTotals(session?.totalUsage);
  if (entry?.agent === 'codex' && entry.codexCumulativeUsage) {
    return normalizeUsageTotals({
      inputTokens: entry.codexCumulativeUsage.input_tokens,
      cachedInputTokens: entry.codexCumulativeUsage.cached_input_tokens,
      outputTokens: entry.codexCumulativeUsage.output_tokens,
    });
  }
  if (!entry?.lastUsage) return previous;
  return {
    inputTokens: previous.inputTokens + (Number(entry.lastUsage.input_tokens) || 0),
    cachedInputTokens: previous.cachedInputTokens + (Number(entry.lastUsage.cached_input_tokens) || 0),
    outputTokens: previous.outputTokens + (Number(entry.lastUsage.output_tokens) || 0),
  };
}

function usageTotalsEqual(left, right) {
  return left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.outputTokens === right.outputTokens;
}

function completedTurnStats(entry, completedAtMs) {
  if (!entry?.lastUsage) return null;
  const agent = normalizeAgent(entry.agent);
  // null/'' 不能进 Number()：Number(null) === 0 会被当成 1970 年起点，
  // 4 秒的进程就能算出几十年的时长。
  const toFiniteMs = (value) => (
    value === null || value === undefined || value === '' ? NaN : Number(value)
  );
  const startMs = toFiniteMs(entry.startedAtMs);
  const completedMs = toFiniteMs(completedAtMs);
  const turnStartMs = toFiniteMs(entry.turnStartedAtMs);
  const turnEndMs = Number.isFinite(completedMs) ? completedMs : toFiniteMs(entry.turnEndedAtMs);
  // 事件同批读取时 turn.started 与 turn.completed 会落在同一时刻，窗口为 0ms；
  // 0 不能当测速依据，回退到进程时长（来源改成 process_wall_time）。
  const hasTurnWindow = Number.isFinite(turnStartMs) && Number.isFinite(turnEndMs) && turnEndMs > turnStartMs;
  const processEndMs = Number.isFinite(completedMs) ? completedMs : Number(entry.turnEndedAtMs);
  const hasProcessWindow = Number.isFinite(startMs) && Number.isFinite(processEndMs) && processEndMs >= startMs;

  let durationMs = hasTurnWindow ? turnEndMs - turnStartMs : (hasProcessWindow ? processEndMs - startMs : null);
  let durationSource = 'process_wall_time';
  let durationIncludesToolWait = true;
  if (agent === 'claude' && Number(entry.turnApiDurationMs) > 0) {
    durationMs = Number(entry.turnApiDurationMs);
    durationSource = 'claude_api_duration';
    durationIncludesToolWait = false;
  } else if (agent === 'codex' && Number(entry.turnDurationMs) > 0) {
    durationMs = Number(entry.turnDurationMs);
    durationSource = 'codex_turn_duration';
    durationIncludesToolWait = false;
  } else if (agent === 'codex' && hasTurnWindow) {
    durationSource = 'codex_turn_started_to_completed';
  }

  return createTurnStats({
    agent,
    usage: entry.lastUsage,
    durationMs,
    durationSource,
    durationIncludesToolWait,
    usageSource: entry.usageSource || (agent === 'claude'
      ? (entry.claudeUsageFromResult ? 'claude_result' : 'claude_assistant')
      : (agent === 'agy' ? 'agy_step_usage' : 'codex_turn_completed')),
    completedAt: Number.isFinite(turnEndMs) ? new Date(turnEndMs).toISOString() : new Date().toISOString(),
  });
}

function firstChangedMessageIndex(previous, next) {
  const commonLength = Math.min(previous.length, next.length);
  for (let i = 0; i < commonLength; i++) {
    if (JSON.stringify(previous[i]) !== JSON.stringify(next[i])) return i;
  }
  return previous.length === next.length ? -1 : commonLength;
}

// A native sync may regroup assistant messages without changing the visible
// conversation. Compare the ordered non-assistant entries, assistant text and
// tool IDs as prefixes so old snapshots can adopt the segmented layout while a
// shorter, unrelated rollout still cannot truncate cc-web-only history.
function isClaudeToolLayoutMigration(previous, next) {
  if (!Array.isArray(previous) || !Array.isArray(next) || previous.length === 0) return false;
  const normalizedText = (value) => String(value || '').replace(/\s+/g, '').trim();
  const boundaries = (messages) => (messages || []).filter((message) => message?.role !== 'assistant').map((message) => ({
    role: message?.role || '',
    kind: message?.kind || '',
    content: normalizedText(message?.content),
    localCommand: message?.localCommand || null,
  }));
  const assistantText = (messages) => normalizedText((messages || [])
    .filter((message) => message?.role === 'assistant')
    .map((message) => (message.segments || []).length > 0
      ? message.segments.filter((segment) => segment.type === 'text').map((segment) => segment.content || '').join('')
      : message.content || '')
    .join(''));
  const toolIds = (messages) => (messages || [])
    .filter((message) => message?.role === 'assistant')
    .flatMap((message) => (message.toolCalls || []).map((tool) => tool?.id || ''));
  const isPrefix = (oldItems, newItems) => oldItems.length <= newItems.length
    && oldItems.every((item, index) => JSON.stringify(item) === JSON.stringify(newItems[index]));

  const oldText = assistantText(previous);
  const newText = assistantText(next);
  const oldTools = toolIds(previous);
  const newTools = toolIds(next);
  if (!oldText && oldTools.length === 0) return false;
  return isPrefix(boundaries(previous), boundaries(next))
    && newText.startsWith(oldText)
    && isPrefix(oldTools, newTools);
}

function normalizeAttachmentMatchText(text) {
  return String(text || '').trim();
}

function isRealUserAttachmentMessage(message) {
  if (message?.role !== 'user' || message?.kind) return false;
  if (Array.isArray(message.attachments) && message.attachments.length > 0) return true;
  return normalizeAttachmentMatchText(message.content) !== '[Request interrupted by user]';
}

function canMatchUserAttachmentMessage(srcMsg, dstMsg) {
  const srcText = normalizeAttachmentMatchText(srcMsg?.content);
  const dstText = normalizeAttachmentMatchText(dstMsg?.content);
  const dstImageCount = Number(dstMsg?._nativeImageCount) || 0;
  const srcTime = srcMsg?.timestamp ? Date.parse(srcMsg.timestamp) : NaN;
  const dstTime = dstMsg?.timestamp ? Date.parse(dstMsg.timestamp) : NaN;
  if (Number.isFinite(srcTime) && Number.isFinite(dstTime) && Math.abs(srcTime - dstTime) > 5 * 60 * 1000) {
    return false;
  }
  if (dstText === '' && dstImageCount > 0) {
    const fallbackLabel = dstImageCount > 1 ? `[图片 ×${dstImageCount}]` : '[图片]';
    if (Array.isArray(srcMsg?.attachments) && srcMsg.attachments.length > 0) {
      return (srcText === '' || srcText === fallbackLabel) && dstImageCount === srcMsg.attachments.length;
    }
    return srcText === fallbackLabel;
  }
  if (srcText !== dstText || srcText === '') return false;
  if (dstImageCount > 0 && Array.isArray(srcMsg?.attachments) && srcMsg.attachments.length > 0) {
    return dstImageCount === srcMsg.attachments.length;
  }
  return true;
}

function nextAssistantTextAfter(messages, userIndex) {
  for (let i = userIndex + 1; i < (messages || []).length; i++) {
    const m = messages[i];
    if (m?.role === 'user' && !m?.kind) break;
    if (m?.role === 'assistant') {
      const normalized = String(m.content || '').replace(/\s+/g, '').trim();
      if (normalized) return normalized.slice(0, 120);
    }
  }
  return '';
}

function preserveUserMessageAttachments(sourceMessages, nextMessages) {
  const srcUsers = [];
  for (let i = 0; i < (sourceMessages || []).length; i++) {
    if (isRealUserAttachmentMessage(sourceMessages[i])) {
      srcUsers.push({ msg: sourceMessages[i], index: i });
    }
  }
  const dstUsers = [];
  for (let j = 0; j < (nextMessages || []).length; j++) {
    if (isRealUserAttachmentMessage(nextMessages[j])) {
      dstUsers.push({ msg: nextMessages[j], index: j });
    }
  }
  const commonLen = Math.min(srcUsers.length, dstUsers.length);
  if (commonLen === 0) return;
  for (let i = 0; i < commonLen; i++) {
    if (!canMatchUserAttachmentMessage(srcUsers[i].msg, dstUsers[i].msg)) return;
  }

  const dstTextCounts = new Map();
  for (const entry of dstUsers) {
    const key = normalizeAttachmentMatchText(entry.msg.content);
    dstTextCounts.set(key, (dstTextCounts.get(key) || 0) + 1);
  }

  for (let i = 0; i < commonLen; i++) {
    const src = srcUsers[i].msg;
    const dst = dstUsers[i].msg;
    if (!src.attachments?.length || dst.attachments) continue;
    const key = normalizeAttachmentMatchText(dst.content);
    if (srcUsers.length < dstUsers.length && (dstTextCounts.get(key) || 0) > 1) {
      const srcReply = nextAssistantTextAfter(sourceMessages, srcUsers[i].index);
      const dstReply = nextAssistantTextAfter(nextMessages, dstUsers[i].index);
      if (srcReply && dstReply && !dstReply.startsWith(srcReply) && !srcReply.startsWith(dstReply)) {
        continue;
      }
    }
    dst.attachments = src.attachments;
  }
}

function finalizeImportedNativeMessages(messages) {
  for (const message of messages || []) {
    if (!message || typeof message !== 'object') continue;
    const imgCount = Number(message._nativeImageCount) || 0;
    if (imgCount > 0) {
      if (!message.attachments?.length && !String(message.content || '').trim()) {
        message.content = imgCount > 1 ? `[图片 ×${imgCount}]` : '[图片]';
      }
      delete message._nativeImageCount;
    }
  }
}

function syncImportedSession(sessionId, { diffChanged = false } = {}) {
  const session = loadSession(sessionId);
  const source = resolveImportedSessionSource(session);
  if (!source) return { session, change: null };

  const parsed = parseImportedSessionSource(source);
  if (!parsed || !Array.isArray(parsed.messages)) return { session, change: null };

  const previous = Array.isArray(session.messages) ? session.messages : [];
  const next = parsed.messages;
  const previousTotal = previous.length;

  const hasLeakedMidRunPrompt = source.agent === 'claude'
    && previous.some((message) => message?.role === 'user' && !message?.kind && isMidRunContinuationText(message.content));
  const cleanedPrevious = hasLeakedMidRunPrompt ? stripMidRunNoiseFromSavedMessages(previous) : previous;
  const claudeMidRunNoiseCleanup = hasLeakedMidRunPrompt
    && cleanedPrevious.length < previousTotal
    && (next.length >= cleanedPrevious.length || isClaudeToolLayoutMigration(cleanedPrevious, next));
  const claudeToolLayoutMigration = source.agent === 'claude'
    && isClaudeToolLayoutMigration(previous, next);
  const codexToolLayoutMigration = source.agent === 'codex'
    && needsCodexToolLayoutMigration(previous, next);

  // Preserve cc-web-only fields that native history does not contain.
  const attachmentSource = claudeMidRunNoiseCleanup ? cleanedPrevious : previous;
  preserveUserMessageAttachments(attachmentSource, next);
  finalizeImportedNativeMessages(next);
  const exactNativePrefix = next.length >= previousTotal
    && previous.every((message, index) => JSON.stringify(message) === JSON.stringify(next[index]));

  let fromIndex = -1;
  let messagesToSave = next;
  if (codexToolLayoutMigration) {
    messagesToSave = mergeCodexHistoryByUserTurn(previous, next);
    fromIndex = 0;
  }
  if (source.agent === 'claude' && !diffChanged) {
    // Claude history is append-only in the existing sync contract.
    if (claudeMidRunNoiseCleanup) {
      fromIndex = firstChangedMessageIndex(previous, next);
    } else if (claudeToolLayoutMigration && exactNativePrefix) {
      if (next.length > previousTotal) fromIndex = previousTotal;
    } else if (claudeToolLayoutMigration) {
      // Only container/segment boundaries changed: rebuild the visible history
      // from the first message instead of treating it as an unsafe stale rollout.
      fromIndex = 0;
    }
    else if (next.length > previousTotal) fromIndex = previousTotal;
  } else if (codexToolLayoutMigration) {
    // Codex 历史可能因分段重建或压缩而少于旧快照；逐轮匹配后只替换能确认
    // 属于同一用户输入的助手轮次，cc-web-only 轮次和尾部消息继续保留。
    fromIndex = 0;
  } else if (next.length >= previousTotal || claudeToolLayoutMigration || claudeMidRunNoiseCleanup) {
    // Codex 会在不增加条数的情况下更新当前 assistant/工具消息，故同长度也需 diff；
    // claude 带 diffChanged 时（刚落盘过合并版轮次，快照已不是原生历史的前缀）同理。
    // 但当解析出的原生历史比已落盘的更短时（例如浏览器下发的轮次经隔离 CODEX_HOME
    // 运行、尚未回落到原生 rollout），绝不能用更短历史覆盖，否则会截断掉 cc-web 已通过
    // handleProcessComplete 持久化的轮次；此时保持 fromIndex = -1，跳过覆盖。
    fromIndex = firstChangedMessageIndex(previous, next);
  }

  const previousUsage = normalizeUsageTotals(session.totalUsage);
  const nextUsage = source.agent === 'codex'
    ? normalizeUsageTotals(parsed.totalUsage)
    : previousUsage;
  const usageChanged = !usageTotalsEqual(previousUsage, nextUsage);
  if (fromIndex < 0 && !usageChanged) return { session, change: null };

  if (fromIndex >= 0) session.messages = messagesToSave;
  if (source.agent === 'codex') session.totalUsage = nextUsage;
  if (!session.cwd && (parsed.meta?.cwd || source.cwd)) session.cwd = parsed.meta?.cwd || source.cwd;
  if (!session.importedFrom && source.projectDir) session.importedFrom = source.projectDir;
  session.updated = parsed.meta?.updatedAt || new Date().toISOString();
  saveSession(session);

  const effectiveMessageCount = messagesToSave.length;
  const effectiveFromIndex = fromIndex >= 0 ? fromIndex : effectiveMessageCount;
  const changedMessages = fromIndex >= 0 ? messagesToSave.slice(fromIndex) : [];
  const added = Math.max(0, effectiveMessageCount - previousTotal);

  plog('INFO', 'imported_session_synced', {
    sessionId: sessionId.slice(0, 8),
    agent: source.agent,
    prevCount: previousTotal,
    newCount: next.length,
    fromIndex: effectiveFromIndex,
    added,
    usageChanged,
    claudeToolLayoutMigration,
    codexToolLayoutMigration,
  });

  return {
    session,
    change: {
      previousTotal,
      fromIndex: effectiveFromIndex,
      messages: changedMessages,
      added,
      usageChanged,
    },
  };
}

function sendImportedSessionChange(client, sessionId, synced, change) {
  const payload = {
    sessionId,
    messages: change.messages,
    updated: synced.updated,
    historyTotal: synced.messages.length,
    totalUsage: getSessionAgent(synced) === 'codex' ? (synced.totalUsage || null) : null,
  };

  if (change.fromIndex === change.previousTotal && change.messages.length > 0) {
    wsSend(client, { type: 'imported_messages_appended', ...payload });
    wsSend(client, { type: 'context_usage', sessionId, contextUsage: getSessionContextUsage(synced, null) });
    return;
  }

  wsSend(client, {
    type: 'imported_messages_replaced',
    ...payload,
    fromIndex: change.fromIndex,
    previousTotal: change.previousTotal,
  });
  wsSend(client, { type: 'context_usage', sessionId, contextUsage: getSessionContextUsage(synced, null) });
}

// 一轮跑完后把气泡重排回原生历史里的真实顺序。
// 实时通道已按 text/tools 段保存原生事件顺序；Claude 原生 jsonl 还会把同一段文本和
// 工具拆成独立 assistant 条目，合并边界与工具完成状态仍以解析结果为准。运行期间
// startImportedSync 的 onChange 被 activeProcesses 挡掉，收尾后又没人补一次，
// 于是这个顺序只能靠手动刷新页面才回得来。
function resyncNativeHistoryAfterRun(sessionId, ws) {
  if (!ws || ws.readyState !== 1 || wsSessionMap.get(ws) !== sessionId) return;
  const { session: synced, change } = syncImportedSession(sessionId, { diffChanged: true });
  if (!synced || !change) return;
  sendImportedSessionChange(ws, sessionId, synced, change);
}

// Subscribe one WebSocket to a native history file. Subscribers share one tailer.
function startImportedSync(ws, sessionId) {
  const session = loadSession(sessionId);
  const source = resolveImportedSessionSource(session);
  if (!source) return;

  const existing = importedSyncWatchers.get(sessionId);
  if (existing) {
    existing.subscribers.add(ws);
    return;
  }

  const state = { tailer: null, timer: null, subscribers: new Set([ws]) };

  const onChange = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      // Streaming events own the snapshot while cc-web is running this session.
      if (activeProcesses.has(sessionId)) return;

      const { session: synced, change } = syncImportedSession(sessionId);
      if (!synced || !change) return;

      for (const client of state.subscribers) {
        if (client.readyState !== 1) continue;
        if (wsSessionMap.get(client) !== sessionId) continue;
        sendImportedSessionChange(client, sessionId, synced, change);
      }
    }, IMPORTED_SYNC_DEBOUNCE_MS);
  };

  // FileTailer reports complete lines; parsing remains centralized above.
  state.tailer = new FileTailer(source.filePath, onChange);
  state.tailer.start();
  importedSyncWatchers.set(sessionId, state);

  plog('INFO', 'imported_sync_started', {
    sessionId: sessionId.slice(0, 8),
    agent: source.agent,
    runtimeId: String(source.runtimeId).slice(0, 8),
  });
}

// Remove a subscription and release the tailer after the last subscriber leaves.
function stopImportedSync(ws, sessionId = null) {
  const targets = sessionId ? [sessionId] : [...importedSyncWatchers.keys()];
  for (const id of targets) {
    const state = importedSyncWatchers.get(id);
    if (!state) continue;
    state.subscribers.delete(ws);
    if (state.subscribers.size > 0) continue;
    if (state.timer) clearTimeout(state.timer);
    state.tailer?.stop();
    importedSyncWatchers.delete(id);
    plog('INFO', 'imported_sync_stopped', { sessionId: id.slice(0, 8) });
  }
}

// === Process Lifecycle ===

function firstMeaningfulLine(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) || '';
}

function condenseRuntimeError(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const usageIndex = lines.findIndex((line) => /^Usage:/i.test(line));
  if (usageIndex >= 0) return lines.slice(0, usageIndex).join(' ');
  return lines.slice(0, 3).join(' ');
}

function stripBenignRuntimeDiagnostics(raw) {
  return String(raw || '')
    .split('\n')
    .filter((line) => !/^\S+\s+ERROR\s+codex_memories_write::phase2:\s+Phase 2 no changes\s*$/.test(line.trim()))
    .join('\n')
    .trim();
}

const CODEX_EMPTY_FINAL_RETRY_PROMPT = `${CODEX_EMPTY_FINAL_RETRY_MARKER}\n上一轮已经执行了工具，但没有生成最终回答。请基于当前对话和已完成的工具结果，直接向用户给出完整、简洁的最终总结；不要重复执行已经完成的命令或修改。`;

function hasCodexActionTool(toolCalls) {
  return Array.isArray(toolCalls) && toolCalls.some((call) => (
    call
    && call.kind !== 'reasoning'
    && call.meta?.kind !== 'reasoning'
    && call.name !== 'Reasoning'
  ));
}

function markCodexEmptyFinalMessage(sessionId) {
  const session = loadSession(sessionId);
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'assistant') continue;
    if (message.kind === 'codex-empty-final' || !String(message.content || '').trim()) {
      message.kind = 'codex-empty-final';
      session.updated = new Date().toISOString();
      saveSession(session);
    }
    return;
  }
}

function classifyAgyRuntimeError(condensed, gateway = '') {
  const gatewayText = gateway ? `当前网关“${gatewayLabel(gateway)}”` : '当前网关';
  if (/Google has disabled this account'?s access to Antigravity|service has been disabled in this account for violating Terms of Service/i.test(condensed)) {
    return `Antigravity 上游账号不可用：${gatewayText}的 Antigravity 后端账号已被 Google 禁用。请让网关管理员恢复或更换上游账号，这不是 cc-web 的 API Key 配置问题。`;
  }
  if (/rate limit|too many requests|\b429\b|quota|billing|credits/i.test(condensed)) {
    return `Antigravity 请求被额度或速率限制拦截（${gatewayText}）。请检查网关配额或稍后重试。`;
  }
  if (/\b401\b|authentication|unauthorized|invalid api key|incorrect api key|api key.*(?:invalid|expired)|credential/i.test(condensed)) {
    const hint = gateway
      ? '请检查该网关对应的 API Key 配置是否有效。'
      : '请检查网关 API Key，或 `~/.agents/antigravity.env`（仅 CLI / 默认配置路由）是否有效。';
    return `Antigravity 网关鉴权失败（${gatewayText}）。${hint}`;
  }
  if (/forbidden|\b403\b|permission_error/i.test(condensed)) {
    return `Antigravity 请求被上游拒绝（HTTP 403，${gatewayText}）。网关地址和 API Key 可以正常使用；请检查该网关的模型权限或上游账号状态。`;
  }
  if (/invalid_cli_envelope|"stage"\s*:\s*"cli_envelope"|expected a supported (?:text )?conversation with/i.test(condensed)) {
    return `Antigravity 请求被上游 CLI 信封校验拒绝（HTTP 400，${gatewayText}）。请确认本机共享网关路由服务正在运行，或切回其他兼容网关后重试。`;
  }
  return '';
}

function formatRuntimeError(agent, raw, context = {}) {
  const condensed = condenseRuntimeError(raw);
  const exitInfo = typeof context.exitCode === 'number' ? `（退出码 ${context.exitCode}）` : '';
  if (!condensed) {
    if (agent === 'codex') return `Codex 任务异常结束${exitInfo}，但 CLI 没有返回更多错误信息。`;
    if (agent === 'agy') return `Antigravity 任务异常结束${exitInfo}，但 CLI 没有返回更多错误信息。`;
    return `Claude 任务异常结束${exitInfo}，但 CLI 没有返回更多错误信息。`;
  }

  if (agent === 'agy') {
    if (/ENOENT|not found|No such file/i.test(condensed)) {
      return '找不到 Antigravity CLI。请检查 AGY_PATH 配置，或确认 `/opt/antigravity/bin/agy` 与系统 PATH 中可直接运行 `agy`。';
    }
    if (/unexpected argument|unknown flag|flag provided but not defined|Usage:\s*agy/i.test(raw || '')) {
      return `Antigravity CLI 参数不兼容：${firstMeaningfulLine(condensed)}。建议检查当前 agy 版本与 cc-web 的参数约定是否匹配。`;
    }
    if (/permission denied|EACCES|EPERM/i.test(condensed)) {
      return 'Antigravity CLI 启动失败：当前环境没有足够权限执行该命令或访问目标目录。';
    }
    const classified = classifyAgyRuntimeError(condensed, context.gateway);
    if (classified) return classified;
    if (/network|timed out|timeout|ECONNRESET|ENOTFOUND|TLS|certificate|fetch failed/i.test(condensed)) {
      return 'Antigravity 运行时网络请求失败。请检查当前网络、网关地址或证书环境后重试。';
    }
    return `Antigravity 任务失败${exitInfo}：${condensed}`;
  }

  if (agent === 'codex') {
    if (/encrypted_content|encrypted history cannot be verified|invalid_encrypted_content/i.test(condensed)) {
      return 'Codex 跨网关切换后历史加密推理项无法在当前网关验证（HTTP 400）。请确认本机共享网关路由服务正在运行以自动剥离并重试，或切回原网关 / 新建会话。';
    }
    if (/stream disconnected before completion|stream closed before response\.completed|response\.completed/i.test(condensed)) {
      return 'Codex 上游响应流提前中断：当前自定义 API 的 Responses 流式协议没有完整发送 response.completed。请检查该 API 端点是否完整兼容 OpenAI Responses SSE，或切回确认兼容的 API 模板。';
    }
    if (/ENOENT|not found|No such file/i.test(condensed)) {
      return '找不到 Codex CLI。请检查 Codex 设置里的 CLI 路径，或确认系统 PATH 中可直接运行 `codex`。';
    }
    if (/unexpected argument|unexpected option|Usage:\s*codex/i.test(raw || '')) {
      return `Codex CLI 参数不兼容：${firstMeaningfulLine(condensed)}。建议检查当前 CLI 版本与 cc-web 的参数约定是否匹配。`;
    }
    if (/permission denied|EACCES|EPERM/i.test(condensed)) {
      return 'Codex CLI 启动失败：当前环境没有足够权限执行该命令或访问目标目录。';
    }
    if (/authentication|unauthorized|forbidden|login|api key|credential/i.test(condensed)) {
      return 'Codex 鉴权失败。请确认本机 Codex CLI 已完成登录，且当前凭据仍然有效。';
    }
    if (/rate limit|too many requests|retry limit|\b429\b|quota|billing|credits/i.test(condensed)) {
      return 'Codex 请求被额度或速率限制拦截。请检查账号配额、计费状态或稍后重试。';
    }
    if (/network|timed out|timeout|ECONNRESET|ENOTFOUND|TLS|certificate|fetch failed/i.test(condensed)) {
      return 'Codex 运行时网络请求失败。请检查当前网络、代理或证书环境后重试。';
    }
    if (/sandbox|approval|read-only|bypass-approvals/i.test(condensed)) {
      return `Codex 当前的审批或沙箱设置阻止了这次执行：${firstMeaningfulLine(condensed)}`;
    }
    return `Codex 任务失败${exitInfo}：${condensed}`;
  }

  if (/ENOENT|not found|No such file/i.test(condensed)) {
    return '找不到 Claude CLI。请检查当前环境是否能直接运行 `claude`。';
  }
  if (/signature/i.test(condensed) && /(?:thinking|redacted_thinking)/i.test(condensed)) {
    return 'Claude 跨网关切换后历史思考签名校验不通过（HTTP 400）。请确认本机共享网关路由服务正在运行以自动剥离并重试，或切回原网关 / 新建会话。';
  }
  if (/authentication|unauthorized|forbidden|api key|credential/i.test(condensed)) {
    return 'Claude 鉴权失败。请确认本机 Claude CLI 已完成登录，且凭据仍然有效。';
  }
  return `Claude 任务失败${exitInfo}：${condensed}`;
}

function compactStartMessage(agent) {
  return agent === 'codex'
    ? '正在执行 Codex /compact 压缩上下文，请稍候…'
    : '正在执行 Claude 原生 /compact 压缩上下文，请稍候…';
}

function compactDoneMessage(agent) {
  return agent === 'codex'
    ? '上下文压缩完成。已执行 Codex /compact，下次继续在同一会话发送即可。'
    : '上下文压缩完成。已按 Claude Code 原生策略执行 /compact，下次继续在同一会话发送即可。';
}

function initStartMessage(agent) {
  if (agent === 'codex' || agent === 'agy') return '正在分析项目并生成 AGENTS.md ...';
  return '正在分析项目并生成 CLAUDE.md ...';
}

function buildCodexInitPrompt(cwd, agent = 'codex') {
  const targetPath = path.join(cwd || process.cwd(), 'AGENTS.md');
  const agentName = agent === 'agy' ? 'Antigravity' : 'Codex';
  return [
    `You are running cc-web's /init for a ${agentName} session.`,
    'Analyze the current workspace and create or update AGENTS.md at the repository root.',
    `The file path to write is: ${targetPath}`,
    'Requirements:',
    '- Actually write the file; do not stop after summarizing in chat.',
    '- If AGENTS.md already exists, update it in place instead of creating a duplicate.',
    '- Keep the document concise and practical for future coding agents working in this repo.',
    '- Include the project purpose, key entry points, dev/test commands, important workflows, and repo-specific safety constraints.',
    '- Prefer facts from the actual codebase over README claims when they differ.',
    '- After editing the file, reply with a brief summary of what you wrote.',
  ].join('\n');
}

function compactAutoStartMessage(agent) {
  return agent === 'codex'
    ? '检测到上下文达到上限，正在按 Codex /compact 自动压缩，然后继续当前任务…'
    : '检测到上下文达到上限，正在按 Claude Code 原版策略自动执行 /compact，然后继续当前任务…';
}

function compactAutoResumeMessage(agent, trigger = 'error') {
  if (trigger === 'midrun') {
    return agent === 'codex'
      ? '运行中上下文压缩已完成，现已自动继续当前任务。'
      : '◎ 运行中上下文压缩已完成，现已自动继续执行当前任务。';
  }
  if (trigger === 'preemptive') {
    return agent === 'codex'
      ? '前置上下文压缩已完成，现已自动按压缩计划继续执行您的消息。'
      : '◎ 前置上下文压缩已完成，现已自动按压缩计划继续执行您的消息。';
  }
  return agent === 'codex'
    ? '检测到上一条请求因上下文过大失败，现已按 Codex 压缩计划继续执行。'
    : '检测到上一条请求因上下文过大失败，现已自动按压缩计划继续执行。';
}

function isContextLimitError(agent, raw) {
  const text = String(raw || '');
  if (!text) return false;
  if (agent === 'claude') {
    // P0：Claude 超限识别。原版只匹配 `Request too large (max 20MB)`（请求体大小限制，
    // 不是 token 超限），导致 Claude 侧自动 compact 兜底长期失效。
    // 现补全 token 超限短语（均短语级匹配，禁止裸词宽匹配避免误判模型正文）：
    //   - "prompt is too long"           ← API Error: Prompt is too long: N tokens > M maximum
    //   - "context window / length"
    //   - "exceed(s|ed) the maximum/context/token (limit/length)"
    //   - "token limit" / "too many input tokens" / "maximum context length"
    return /Request too large \(max 20MB\)|prompt is too long|context (window|length)|exceed(?:ed|s)?\s*(?:the\s*)?(?:maximum|context|token)|token limit|too many (?:input\s+)?tokens|maximum(?:\s+context)?\s+length/i.test(text);
  }
  return /context\s+(window|length)|maximum context length|context limit|token limit|too many tokens|input.*too long|prompt.*too long|request too large|please use\s*\/compact|use\s*\/compact|reduce (the )?(input|prompt|message)|exceed(?:ed|s).*(token|context)/i.test(text);
}

// 任务完成后把结果广播给其他已连接的客户端（多标签页 / 多设备）。
// 前端收到 background_done 时：当前正看该会话则 forceSync 重载，否则刷新会话列表。
function broadcastBackgroundDone(sessionId, entry, exceptWs = null) {
  const sess = loadSession(sessionId);
  const title = sess?.title || 'Untitled';
  for (const client of wss.clients) {
    if (client === exceptWs) continue;
    if (client.readyState !== 1) continue;
    wsSend(client, {
      type: 'background_done',
      sessionId,
      title,
      costUsd: entry.lastCost || null,
      responseLen: (entry.fullText || '').length,
    });
  }
  return sess;
}

function formatGuardTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function buildMidRunContinuationPrompt(rootTaskText, count) {
  return [
    `[系统提示：上一轮执行过程中因上下文接近窗口安全上限，cc-web 已在第 ${count} 次安全边界暂停并完成了 /compact 上下文压缩。]`,
    '请基于压缩摘要与当前工作区已落盘的真实状态，直接接着完成先前尚未收尾的工作，不要从头重复已经完成的步骤。',
    rootTaskText ? `原始任务要求：\n${rootTaskText}` : '',
  ].filter(Boolean).join('\n\n');
}

function recoverMidRunInput(inputText) {
  const text = String(inputText || '');
  if (text.trim() === '/compact') return { isCompact: true, rootTaskText: null };
  const match = text.match(/^\[系统提示：上一轮执行过程中因上下文接近窗口安全上限，cc-web 已在第 (\d+) 次安全边界暂停/);
  if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) < 1) return { isCompact: false, rootTaskText: text };
  const rootMarker = '\n\n原始任务要求：\n';
  const rootOffset = text.indexOf(rootMarker, match[0].length);
  return { isCompact: false, hideInHistory: true, count: Number(match[1]), rootTaskText: rootOffset < 0 ? '' : text.slice(rootOffset + rootMarker.length) };
}

function isMidRunContinuationText(inputText) {
  return /^\[系统提示：上一轮执行过程中因上下文接近窗口安全上限，cc-web 已在第 \d+ 次安全边界暂停并完成了 \/compact 上下文压缩。\]\n\n请基于压缩摘要与当前工作区已落盘的真实状态，直接接着完成先前尚未收尾的工作，不要从头重复已经完成的步骤。/.test(String(inputText || '').trimStart());
}

function clearMidRunGraceTimer(guard) {
  if (guard?.graceTimer) {
    clearTimeout(guard.graceTimer);
    guard.graceTimer = null;
  }
}

function createContextGuard(session, startedAtMs, initialSnap = null, isRecoveryAttach = false) {
  const isClaude = isClaudeSession(session);
  const claudeJsonlPath = isClaude && session?.claudeSessionId
    ? locateClaudeSessionJsonl(session.claudeSessionId)
    : null;
  const snap = initialSnap || (claudeJsonlPath ? inspectClaudeTranscriptContext(claudeJsonlPath) : null);
  const codexRolloutPath = !isClaude && session?.codexThreadId
    ? locateCodexThreadJsonl(session)
    : null;
  let codexRolloutOffset = 0;
  if (codexRolloutPath) {
    try { codexRolloutOffset = fs.statSync(codexRolloutPath).size; } catch {}
  }
  const now = Date.now();
  const claudeContext = isClaude ? resolveClaudeContextSettings(session) : null;
  return {
    claudeJsonlPath,
    isOneMillionModel: isClaude && isOneMillionContext(claudeContext.model, claudeContext.disable1m),
    claudeAutoCompactWindow: claudeContext?.autoCompactWindow ?? null,
    lastDiskBoundaryOffset: snap?.lastCompactLineOffset ?? null,
    codexRolloutPath,
    codexRolloutOffset,
    codexWindowTokens: null,
    agyModelWindowTokens: isAgySession(session) ? resolveKnownAgyModelWindowTokens(session) : null,
    agyAutoCompactOverride: isAgySession(session) ? resolveKnownAgyAutoCompactOverride(session) : null,
    agyAutoCompactOverrideChecked: false,
    liveUsageTokens: 0,
    baseSegmentBytes: isRecoveryAttach ? 0 : (snap?.segmentBytes || 0),
    deltaSegmentBytes: 0,
    diskSyncedSegmentBytes: snap?.segmentBytes || 0,
    diskSyncedUsageTokens: snap?.usageTokens || 0,
    inFlightToolIds: new Set(),
    lastCheckAtMs: startedAtMs || now,
    lastDiskSyncAtMs: now,
    lastContextBroadcastAtMs: 0,
    lastContextBroadcastKey: '',
    pendingTrigger: null,
    graceTimer: null,
    abortedForCompact: false,
  };
}

const agyModelWindowCache = new Map();
const agyAcpProbeFailureAt = new Map();
const AGY_ACP_SESSION_BACKOFF_MS = 30_000;
let lastObservedAgyAutoCompactOverride = { checked: false, value: null };
let agyAcpClient = null;

function getAgyAcpClient() {
  if (!agyAcpClient) {
    agyAcpClient = createAgyAcpClient({
      agyPath: AGY_PATH,
      getEnv: () => sanitizeAgentChildEnv(process.env),
      onLog: plog,
    });
  }
  return agyAcpClient;
}

function hasCustomAgyGateway(session) {
  return Boolean(String(session?.gateway || session?.codexGateway || '').trim());
}

function cacheAgyModelWindow(model, windowTokens) {
  const key = String(model || '').trim();
  const win = Number(windowTokens);
  if (!key || !Number.isFinite(win) || win <= 0) return;
  agyModelWindowCache.set(key, Math.round(win));
}

function resolveKnownAgyModelWindowTokens(session) {
  const cached = session?.agyContextUsage && typeof session.agyContextUsage === 'object'
    ? session.agyContextUsage
    : null;
  const cachedModelWin = Number(cached?.modelWindowTokens) > 0
    ? Math.round(Number(cached.modelWindowTokens))
    : (cached?.windowTokens > 0 && !cached?.autoCompactOverride && cached?.autoCompactOverrideChecked === true
      ? Math.round(Number(cached.windowTokens))
      : null);
  if (cachedModelWin && cached?.model) {
    cacheAgyModelWindow(cached.model, cachedModelWin);
  }
  const targetModel = String(session?.model || '').trim() || resolveDefaultAgyModel() || '';
  if (targetModel && agyModelWindowCache.has(targetModel)) {
    return agyModelWindowCache.get(targetModel);
  }
  if (targetModel) {
    const targetBase = splitAgyModelSpec(targetModel).base;
    if (targetBase) {
      for (const [knownModel, win] of agyModelWindowCache) {
        if (splitAgyModelSpec(knownModel).base === targetBase) return win;
      }
    }
  }
  if (cachedModelWin) {
    const cachedModel = String(cached.model || '').trim();
    if (!targetModel || !cachedModel || cachedModel === targetModel) {
      return cachedModelWin;
    }
  }
  if (cached?.windowTokens > 0 && cached?.autoCompactOverrideChecked !== true) {
    const cachedModel = String(cached.model || '').trim();
    if (!targetModel || !cachedModel || cachedModel === targetModel) {
      return Math.round(Number(cached.windowTokens));
    }
  }
  return null;
}

function resolveKnownAgyAutoCompactOverride(session) {
  const cached = session?.agyContextUsage && typeof session.agyContextUsage === 'object'
    ? session.agyContextUsage
    : null;
  if (cached?.autoCompactOverrideChecked === true) {
    if (!hasCustomAgyGateway(session) && lastObservedAgyAutoCompactOverride.checked) {
      return lastObservedAgyAutoCompactOverride.value;
    }
    return String(cached.autoCompactOverride || '').trim() || null;
  }
  if (!hasCustomAgyGateway(session) && lastObservedAgyAutoCompactOverride.checked) {
    return lastObservedAgyAutoCompactOverride.value;
  }
  return null;
}

function refreshAgyGuardEnvOverride(entry, session = null) {
  const guard = entry?.contextGuard;
  if (!guard || guard.agyAutoCompactOverrideChecked || !(entry?.pid > 0)) return;
  const procRes = readProcessEnvVar(entry.pid, 'AGY_CLI_AUTO_COMPACT_OVERRIDE');
  // 进程可能已在 FileTailer 追上之前退出（或非 Linux 无 /proc）；仅在确实读到 /proc/<pid>/environ 时采信
  if (procRes === null) return;
  const effective = String(procRes.value || '').trim() || null;
  guard.agyAutoCompactOverride = effective;
  guard.agyAutoCompactOverrideChecked = true;
  if (!hasCustomAgyGateway(session)) {
    lastObservedAgyAutoCompactOverride = { checked: true, value: effective };
  }
}

function broadcastContextUsageToSessionViewers(sessionId, contextUsage) {
  if (!sessionId || !contextUsage) return;
  for (const [client, viewedId] of wsSessionMap) {
    if (viewedId === sessionId && client.readyState === 1) {
      wsSend(client, { type: 'context_usage', sessionId, contextUsage });
    }
  }
}

function maybeRefreshAgyContextUsage(session, { force = false } = {}) {
  if (!session || getSessionAgent(session) !== 'agy') return;
  const sessionId = session.id;
  const convId = String(session.agyConversationId || '').trim();
  if (!sessionId || !convId) return;
  if (activeProcesses.has(sessionId)) return;

  const dbStamp = getAgyConversationDbStamp(convId);
  if (!dbStamp) return;

  const targetModel = String(session.model || '').trim();
  const cached = session.agyContextUsage && typeof session.agyContextUsage === 'object'
    ? session.agyContextUsage
    : null;
  const cachedSessionModel = cached
    ? (Object.prototype.hasOwnProperty.call(cached, 'sessionModel')
      ? String(cached.sessionModel || '')
      : String(cached.model || ''))
    : '';
  const overrideMatchesObserved = hasCustomAgyGateway(session)
    || !lastObservedAgyAutoCompactOverride.checked
    || (String(cached?.autoCompactOverride || '').trim() || null) === lastObservedAgyAutoCompactOverride.value;
  if (
    !force
    && cached
    && cached.autoCompactOverrideChecked === true
    && overrideMatchesObserved
    && Number(cached.usedTokens) > 0
    && Number(cached.windowTokens) > 0
    && cached.dbStamp === dbStamp
    && cachedSessionModel === targetModel
  ) {
    const rawModelWin = Number(cached.modelWindowTokens) > 0
      ? Number(cached.modelWindowTokens)
      : (!cached.autoCompactOverride ? Number(cached.windowTokens) : 0);
    if (rawModelWin > 0) cacheAgyModelWindow(cached.model || targetModel, rawModelWin);
    return;
  }

  const lastFailAt = agyAcpProbeFailureAt.get(sessionId) || 0;
  if (!force && lastFailAt && Date.now() - lastFailAt < AGY_ACP_SESSION_BACKOFF_MS) return;

  getAgyAcpClient()
    .probeContextUsage({
      conversationId: convId,
      model: targetModel,
      cwd: session.cwd || '',
    })
    .then((res) => {
      if (!res || !(res.windowTokens > 0)) {
        agyAcpProbeFailureAt.set(sessionId, Date.now());
        return;
      }
      agyAcpProbeFailureAt.delete(sessionId);
      const rawModelWin = Math.round(Number(res.windowTokens));
      cacheAgyModelWindow(targetModel, rawModelWin);
      cacheAgyModelWindow(res.model, rawModelWin);
      const acpOverride = String(res.autoCompactOverride || '').trim() || null;
      lastObservedAgyAutoCompactOverride = { checked: true, value: acpOverride };

      const activeEntry = activeProcesses.get(sessionId);
      if (activeEntry) {
        if (activeEntry.contextGuard) {
          activeEntry.contextGuard.agyModelWindowTokens = rawModelWin;
          if (!activeEntry.contextGuard.agyAutoCompactOverrideChecked && !hasCustomAgyGateway(session)) {
            activeEntry.contextGuard.agyAutoCompactOverride = acpOverride;
          }
        }
        broadcastSessionContextUsage(sessionId, activeEntry, { force: true });
        return;
      }

      const latest = loadSession(sessionId);
      if (!latest || String(latest.agyConversationId || '').trim() !== convId) return;
      const freshStamp = getAgyConversationDbStamp(convId) || dbStamp;
      const latestModel = String(latest.model || '').trim();
      const preserveCustomLiveOverride = hasCustomAgyGateway(latest)
        && latest.agyContextUsage?.autoCompactOverrideChecked === true
        && latest.agyContextUsage?.source === 'agy_live';
      const effectiveOverride = preserveCustomLiveOverride
        ? (String(latest.agyContextUsage.autoCompactOverride || '').trim() || null)
        : acpOverride;
      const resolved = resolveAgyEffectiveWindowTokens({
        modelWindowTokens: rawModelWin,
        autoCompactOverride: effectiveOverride,
      });
      latest.agyContextUsage = {
        usedTokens: res.usedTokens,
        windowTokens: resolved.windowTokens,
        modelWindowTokens: resolved.modelWindowTokens,
        autoCompactOverride: effectiveOverride,
        autoCompactOverrideTokens: resolved.autoCompactOverrideTokens,
        autoCompactOverrideChecked: true,
        model: res.model || latestModel,
        sessionModel: latestModel,
        dbStamp: freshStamp,
        source: 'agy_acp',
        updatedAt: new Date().toISOString(),
      };
      saveSession(latest);
      broadcastContextUsageToSessionViewers(sessionId, getSessionContextUsage(latest, null));
    })
    .catch(() => {
      agyAcpProbeFailureAt.set(sessionId, Date.now());
    });
}

function getSessionContextUsage(session, entry = null) {
  if (!session || typeof session !== 'object') {
    return buildContextUsagePayload({ agent: '', source: 'unavailable' });
  }
  const agent = getSessionAgent(session);
  const nowIso = new Date().toISOString();
  if (agent === 'claude') {
    const ctx = resolveClaudeContextSettings(session);
    const windowTokens = resolveClaudeWindowTokens(ctx.model, ctx.disable1m, ctx.autoCompactWindow);
    const guard = entry?.contextGuard;
    if (guard) {
      const liveTokens = guard.liveUsageTokens || guard.diskSyncedUsageTokens || 0;
      const totalBytes = Math.max(
        (guard.baseSegmentBytes || 0) + (guard.deltaSegmentBytes || 0),
        guard.diskSyncedSegmentBytes || 0,
      );
      const estTokens = totalBytes > 0 ? Math.ceil(totalBytes / BYTES_PER_TOKEN_CONSERVATIVE) : 0;
      const usedTokens = (liveTokens > 0 || estTokens > 0) ? Math.max(liveTokens, estTokens) : null;
      return buildContextUsagePayload({
        agent,
        usedTokens,
        windowTokens,
        usageTokens: liveTokens > 0 ? liveTokens : null,
        estimatedSegmentTokens: estTokens > 0 ? estTokens : null,
        segmentBytes: totalBytes > 0 ? totalBytes : null,
        source: usedTokens !== null ? 'claude_live' : 'claude_transcript',
        updatedAt: nowIso,
      });
    }
    const jsonlPath = session.claudeSessionId ? locateClaudeSessionJsonl(session.claudeSessionId) : null;
    const snap = jsonlPath ? inspectClaudeTranscriptContext(jsonlPath) : null;
    return buildContextUsagePayload({
      agent,
      usedTokens: snap?.effectiveTokens ?? null,
      windowTokens,
      usageTokens: snap?.usageTokens ?? snap?.postCompactTokens ?? null,
      estimatedSegmentTokens: snap?.estimatedSegmentTokens ?? null,
      segmentBytes: snap?.segmentBytes ?? null,
      source: snap ? 'claude_transcript' : 'unavailable',
      updatedAt: nowIso,
    });
  }
  if (agent === 'codex') {
    const guard = entry?.contextGuard;
    if (guard && guard.liveUsageTokens > 0 && guard.codexWindowTokens > 0) {
      return buildContextUsagePayload({
        agent,
        usedTokens: guard.liveUsageTokens,
        windowTokens: guard.codexWindowTokens,
        usageTokens: guard.liveUsageTokens,
        source: 'codex_live',
        updatedAt: nowIso,
      });
    }
    const rolloutPath = guard?.codexRolloutPath || (session.codexThreadId ? locateCodexThreadJsonl(session) : null);
    const snap = rolloutPath ? inspectCodexRolloutContext(rolloutPath) : null;
    if (guard && snap?.windowTokens && !guard.codexWindowTokens) {
      guard.codexWindowTokens = snap.windowTokens;
    }
    const usedTokens = (guard?.liveUsageTokens > 0 ? guard.liveUsageTokens : null) ?? snap?.usageTokens ?? null;
    const windowTokens = guard?.codexWindowTokens ?? snap?.windowTokens ?? null;
    return buildContextUsagePayload({
      agent,
      usedTokens,
      windowTokens,
      usageTokens: usedTokens,
      source: snap || usedTokens !== null ? (guard ? 'codex_live' : 'codex_rollout') : 'unavailable',
      updatedAt: nowIso,
    });
  }
  if (agent === 'agy') {
    const guard = entry?.contextGuard;
    const cached = session.agyContextUsage && typeof session.agyContextUsage === 'object'
      ? session.agyContextUsage
      : null;
    const modelWindowTokens = guard?.agyModelWindowTokens || resolveKnownAgyModelWindowTokens(session);
    const autoCompactOverride = guard?.agyAutoCompactOverrideChecked
      ? guard.agyAutoCompactOverride
      : (guard?.agyAutoCompactOverride ?? resolveKnownAgyAutoCompactOverride(session));
    const resolved = resolveAgyEffectiveWindowTokens({
      modelWindowTokens,
      autoCompactOverride,
    });
    if (guard && guard.liveUsageTokens > 0) {
      return buildContextUsagePayload({
        agent,
        usedTokens: guard.liveUsageTokens,
        windowTokens: resolved.windowTokens,
        modelWindowTokens: resolved.modelWindowTokens,
        autoCompactOverride: resolved.isOverridden ? autoCompactOverride : null,
        autoCompactOverrideTokens: resolved.autoCompactOverrideTokens,
        usageTokens: guard.liveUsageTokens,
        source: 'agy_live',
        updatedAt: nowIso,
      });
    }
    if (cached && Number(cached.usedTokens) > 0) {
      return buildContextUsagePayload({
        agent,
        usedTokens: cached.usedTokens,
        windowTokens: resolved.windowTokens,
        modelWindowTokens: resolved.modelWindowTokens,
        autoCompactOverride: resolved.isOverridden ? autoCompactOverride : null,
        autoCompactOverrideTokens: resolved.autoCompactOverrideTokens,
        usageTokens: cached.usedTokens,
        source: cached.source || 'agy_acp',
        updatedAt: cached.updatedAt || nowIso,
      });
    }
    return buildContextUsagePayload({
      agent,
      usedTokens: null,
      windowTokens: resolved.windowTokens,
      modelWindowTokens: resolved.modelWindowTokens,
      autoCompactOverride: resolved.isOverridden ? autoCompactOverride : null,
      autoCompactOverrideTokens: resolved.autoCompactOverrideTokens,
      source: 'unavailable',
      updatedAt: nowIso,
    });
  }
  return buildContextUsagePayload({ agent, source: 'unavailable', updatedAt: nowIso });
}

function broadcastSessionContextUsage(sessionId, entry, { force = false } = {}) {
  const owningWs = entry?.ws && entry.ws.readyState === 1 ? entry.ws : null;
  if (!owningWs) return;
  const guard = entry.contextGuard;
  const now = Date.now();
  if (!force && guard && now - (guard.lastContextBroadcastAtMs || 0) < 2000) return;
  const session = loadSession(sessionId);
  if (!session) return;
  const contextUsage = getSessionContextUsage(session, entry);
  const key = `${contextUsage.usedTokens ?? ''}|${contextUsage.windowTokens ?? ''}|${contextUsage.percent ?? ''}|${contextUsage.autoCompactOverride ?? ''}`;
  if (!force && guard && key === guard.lastContextBroadcastKey) return;
  if (guard) {
    guard.lastContextBroadcastAtMs = now;
    guard.lastContextBroadcastKey = key;
  }
  wsSend(owningWs, { type: 'context_usage', sessionId, contextUsage });
}

function sendGracefulSignalLadder(sessionId, entry) {
  // SIGINT gives CLI a chance to cancel and persist in-flight tool output;
  // SIGTERM/SIGKILL are escalation only.
  killProcess(entry.pid, false, 'SIGINT');
  const termTimer = setTimeout(() => {
    if (activeProcesses.get(sessionId) !== entry) return;
    killProcess(entry.pid, false, 'SIGTERM');
    const killTimer = setTimeout(() => {
      if (activeProcesses.get(sessionId) !== entry) return;
      killProcess(entry.pid, true);
    }, 1000);
    killTimer.unref?.();
  }, 2000);
  termTimer.unref?.();
}

function triggerMidRunCompactAbort(sessionId, entry, info = {}) {
  const guard = entry?.contextGuard;
  if (!guard || guard.abortedForCompact || entry.abortedByUser) return;
  if (activeProcesses.get(sessionId) !== entry) return;
  clearMidRunGraceTimer(guard);
  guard.pendingTrigger = null;
  guard.abortedForCompact = true;
  guard.abortedDetails = info;
  plog('WARN', 'midrun_context_abort', {
    sessionId: sessionId.slice(0, 8),
    pid: entry.pid,
    agent: entry.agent || 'claude',
    source: info.source || 'unknown',
    liveTokens: info.liveTokens || 0,
    persistedEstTokens: info.persistedEstTokens || 0,
    inFlightTools: guard.inFlightToolIds?.size || 0,
    emergency: !!info.exceededEmergency,
  });
  sendGracefulSignalLadder(sessionId, entry);
}

function getClaudeMidRunLimits(oneMillion, autoCompactWindow) {
  const customWin = Number(autoCompactWindow);
  if (Number.isFinite(customWin) && customWin >= 100000) {
    // 留出空间让 Claude 原生自动压缩（customWin - 33K）先触发，未压住再由 cc-web 熔断兜底
    return {
      live: MIDRUN_CLAUDE_LIVE_OVERRIDE ?? (customWin - 25000),
      persisted: MIDRUN_PERSISTED_OVERRIDE ?? (customWin - 25000),
      emergency: MIDRUN_EMERGENCY_OVERRIDE ?? (customWin - 10000),
    };
  }
  return {
    live: MIDRUN_CLAUDE_LIVE_OVERRIDE ?? (oneMillion ? 820000 : 170000),
    persisted: MIDRUN_PERSISTED_OVERRIDE ?? (oneMillion ? 800000 : 170000),
    emergency: MIDRUN_EMERGENCY_OVERRIDE ?? (oneMillion ? 900000 : 180000),
  };
}

function evaluateMidRunContextGuard(sessionId, entry, source = 'event') {
  if (entry?.agent === 'agy') {
    if (!entry.recoveryReplay && !entry.guardReplay && activeProcesses.get(sessionId) === entry) {
      const agySession = !entry.contextGuard?.agyAutoCompactOverrideChecked ? loadSession(sessionId) : null;
      refreshAgyGuardEnvOverride(entry, agySession);
      broadcastSessionContextUsage(sessionId, entry);
    }
    return;
  }
  if (!MIDRUN_GUARD_ENABLED) return;
  const guard = entry?.contextGuard;
  if (!guard || entry.recoveryReplay || entry.guardReplay || entry.abortedByUser || guard.abortedForCompact) return;
  if (activeProcesses.get(sessionId) !== entry) return;
  if (pendingSlashCommands.get(sessionId)?.kind === 'compact') return;

  if (entry.agent === 'claude' && !guard.claudeJsonlPath) {
    const s = loadSession(sessionId);
    if (s?.claudeSessionId) guard.claudeJsonlPath = locateClaudeSessionJsonl(s.claudeSessionId);
  }

  guard.lastCheckAtMs = Date.now();
  const isCodex = entry.agent === 'codex';
  const oneMillion = !isCodex && guard.isOneMillionModel;
  const claudeLimits = getClaudeMidRunLimits(oneMillion, guard.claudeAutoCompactWindow);
  const liveLimit = isCodex ? MIDRUN_CODEX_LIVE_LIMIT : claudeLimits.live;
  const liveTokens = guard.liveUsageTokens || guard.diskSyncedUsageTokens || 0;
  const totalBytes = Math.max(
    (guard.baseSegmentBytes || 0) + (guard.deltaSegmentBytes || 0),
    guard.diskSyncedSegmentBytes || 0,
  );
  const persistedEstTokens = totalBytes > 0 ? Math.ceil(totalBytes / BYTES_PER_TOKEN_CONSERVATIVE) : 0;

  const exceededLive = liveTokens >= liveLimit;
  const exceededPersisted = isCodex
    ? persistedEstTokens >= MIDRUN_CODEX_LIVE_LIMIT
    : persistedEstTokens >= claudeLimits.persisted;
  const emergencyLimit = isCodex
    ? Math.max(MIDRUN_EMERGENCY_LIMIT, MIDRUN_CODEX_LIVE_LIMIT)
    : claudeLimits.emergency;
  const exceededEmergency = persistedEstTokens >= emergencyLimit || liveTokens >= emergencyLimit;

  if (!exceededLive && !exceededPersisted && !exceededEmergency) {
    clearMidRunGraceTimer(guard);
    guard.pendingTrigger = null;
    broadcastSessionContextUsage(sessionId, entry);
    return;
  }
  broadcastSessionContextUsage(sessionId, entry);

  if (guard.inFlightToolIds.size === 0 || exceededEmergency || source === 'grace_timeout') {
    triggerMidRunCompactAbort(sessionId, entry, {
      source,
      liveTokens,
      persistedEstTokens,
      exceededEmergency,
    });
    return;
  }

  if (!guard.pendingTrigger) {
    guard.pendingTrigger = {
      source,
      liveTokens,
      persistedEstTokens,
      detectedAtMs: Date.now(),
    };
    guard.graceTimer = setTimeout(() => {
      guard.graceTimer = null;
      if (activeProcesses.get(sessionId) !== entry) return;
      if (entry.abortedByUser || guard.abortedForCompact) return;
      evaluateMidRunContextGuard(sessionId, entry, 'grace_timeout');
    }, MIDRUN_GRACE_MS);
    guard.graceTimer.unref?.();
  }
}

function syncCodexRolloutGuardIncremental(sessionId, entry) {
  const guard = entry?.contextGuard;
  if (!guard) return;
  if (!guard.codexRolloutPath) {
    const session = loadSession(sessionId);
    if (session?.codexThreadId) {
      guard.codexRolloutPath = locateCodexThreadJsonl(session);
      if (guard.codexRolloutPath) guard.codexRolloutOffset = 0;
    }
  }
  if (!guard.codexRolloutPath) return;
  let stat;
  try { stat = fs.statSync(guard.codexRolloutPath); } catch { return; }
  if (stat.size <= guard.codexRolloutOffset) return;
  let fd;
  try {
    fd = fs.openSync(guard.codexRolloutPath, 'r');
    const bytesToRead = stat.size - guard.codexRolloutOffset;
    const buf = Buffer.allocUnsafe(bytesToRead);
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, guard.codexRolloutOffset);
    if (bytesRead <= 0) return;
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const lastNewline = chunk.lastIndexOf('\n');
    if (lastNewline < 0) return;
    const complete = chunk.slice(0, lastNewline + 1);
    guard.codexRolloutOffset += Buffer.byteLength(complete, 'utf8');
    for (const line of complete.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec;
      try { rec = JSON.parse(trimmed); } catch { continue; }
      if (rec?.type === 'compacted') {
        guard.liveUsageTokens = 0;
        guard.baseSegmentBytes = 0;
        guard.deltaSegmentBytes = 0;
        clearMidRunGraceTimer(guard);
        guard.pendingTrigger = null;
      } else if (rec?.type === 'event_msg' && rec.payload?.type === 'token_count') {
        const inputTokens = Number(rec.payload?.info?.last_token_usage?.input_tokens);
        if (Number.isFinite(inputTokens) && inputTokens > 0) {
          guard.liveUsageTokens = inputTokens;
        }
        const winTokens = Number(rec.payload?.info?.model_context_window);
        if (Number.isFinite(winTokens) && winTokens > 0) {
          guard.codexWindowTokens = winTokens;
        }
      } else if (rec?.type === 'token_usage_record' && rec.payload?.usage) {
        const inputTokens = Number(rec.payload.usage.input_tokens);
        if (Number.isFinite(inputTokens) && inputTokens > 0) {
          guard.liveUsageTokens = inputTokens;
        }
      }
    }
  } catch {
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * 子进程退出后的统一处理（约 193 行，server.js 最复杂的函数）。
 *
 * 职责混合：
 *   1. 累计 cost / usage 到 session
 *   2. 检测 context limit → 自动注入 /compact + 重放原 prompt（pendingCompactRetries）
 *   3. 驱动 /goal 多轮自治（pendingSlashCommands）
 *   4. 触发 background_done 通知（仅 WS 断开期间完成时）
 *   5. 清理 activeProcesses Map
 *
 * 详见 docs/RUNTIME.md "Detached 进程生命周期" 与 "自动 compact 重试"。
 *
 * @param {string} sessionId
 * @param {number} exitCode
 * @param {string|null} signal
 */
function handleProcessComplete(sessionId, exitCode, signal) {
  const entry = activeProcesses.get(sessionId);
  if (!entry) return;
  clearMidRunGraceTimer(entry.contextGuard);
  clearPendingInteractions(sessionId, entry, 'finished');
  if (typeof entry.closeClaudeStdin === 'function') entry.closeClaudeStdin();

  const completeTime = new Date().toISOString();
  const wsConnected = !!entry.ws && entry.ws.readyState === 1;
  const disconnectGap = entry.wsDisconnectTime
    ? ((new Date(completeTime) - new Date(entry.wsDisconnectTime)) / 1000).toFixed(1) + 's'
    : null;

  const pendingRetry = pendingCompactRetries.get(sessionId) || null;
  const pendingSlash = pendingSlashCommands.get(sessionId) || null;
  // Drain the final output before reading the session. thread.started and
  // turn.failed are persisted by this pass; calculations below and the later
  // save must observe those events rather than overwrite them with stale state.
  if (entry.tailer) {
    entry.tailer.readNew();
    entry.tailer.stop();
  }
  let session = loadSession(sessionId);
  if (entry.agent === 'codex' && session) {
    const turnUsage = readCodexTurnUsageForEntry(session, entry);
    if (turnUsage) {
      entry.lastUsage = turnUsageToRaw(normalizeTurnUsage(turnUsage));
      entry.usageSource = 'codex_rollout_turn';
    }
  }
  let contextLimitExceeded = false;

  // Read stderr for error clues
  let stderrSnippet = '';
  try {
    const errPath = path.join(runDir(sessionId), 'error.log');
    if (fs.existsSync(errPath)) {
      const content = fs.readFileSync(errPath, 'utf8').trim();
      if (content) stderrSnippet = content.slice(-500);
    }
  } catch {}

  const midRunCompactAbort = !!entry.contextGuard?.abortedForCompact && !entry.abortedByUser;
  const userAbort = !!entry.abortedByUser || (!midRunCompactAbort && (signal === 'SIGINT' || signal === 'SIGTERM'));
  const intentionalAbort = userAbort || midRunCompactAbort;
  const actionableStderr = stripBenignRuntimeDiagnostics(stderrSnippet);
  const rawCompletionError = intentionalAbort ? null : entry.lastError || (
    ((typeof exitCode === 'number' && exitCode !== 0) || !!signal)
      ? (actionableStderr || null)
      : null
  );
  const sessionAgent = entry.agent || 'claude';
  const hasProcessFailure = !!(
    rawCompletionError
    || entry.claudeResultIsError
    || (typeof exitCode === 'number' && exitCode !== 0)
    || signal
  );
  const contextLimitSource = sessionAgent === 'agy'
    ? (rawCompletionError ? `${stderrSnippet || ''}\n${rawCompletionError}` : '')
    : `${entry.fullText || ''}\n${stderrSnippet || ''}\n${rawCompletionError || ''}`;
  contextLimitExceeded = (!intentionalAbort && hasProcessFailure)
    ? isContextLimitError(sessionAgent, contextLimitSource)
    : false;
  let completionError = rawCompletionError ? formatRuntimeError(entry.agent || 'claude', rawCompletionError, {
    exitCode,
    signal,
    gateway: entry.fixedRoute?.gateway || '',
  }) : null;
  if (!entry.lastError && rawCompletionError) entry.lastError = rawCompletionError;

  // Codex can finish a tool-driven turn without emitting an agent_message. Treat
  // that specific shape as recoverable once: resume the same thread and ask for
  // the conclusion from work already done. Empty prose replies and injected turns
  // are excluded so this cannot become a general auto-retry loop.
  const codexEmptyFinal = !!(
    entry.agent === 'codex'
    && !completionError
    && !intentionalAbort
    && !contextLimitExceeded
    && !pendingSlash
    && entry.codexLastOutputWasText === false
    && hasCodexActionTool(entry.toolCalls)
  );
  const shouldRetryCodexEmptyFinal = codexEmptyFinal
    && !entry.hideInHistory
    && !entry.codexEmptyFinalRetry
    && !!session
    && !!getRuntimeSessionId(session)
    && !!entry.ws
    && entry.ws.readyState === 1;
  const codexEmptyFinalFailed = codexEmptyFinal && entry.codexEmptyFinalRetry;

  plog(exitCode === 0 || exitCode === null ? 'INFO' : 'WARN', 'process_complete', {
    sessionId: sessionId.slice(0, 8),
    pid: entry.pid,
    agent: entry.agent || 'claude',
    exitCode,
    signal,
    wsConnected,
    wsDisconnectTime: entry.wsDisconnectTime || null,
    disconnectToDeathGap: disconnectGap,
    responseLen: (entry.fullText || '').length,
    toolCallCount: (entry.toolCalls || []).length,
    cost: entry.lastCost,
    usage: entry.lastUsage || null,
    error: rawCompletionError,
    stderr: stderrSnippet || null,
    requestTooLarge: contextLimitExceeded,
    codexLastOutputWasText: entry.codexLastOutputWasText,
    codexEmptyFinalAction: shouldRetryCodexEmptyFinal ? 'retry' : (codexEmptyFinalFailed ? 'failed' : 'none'),
  });

  if (pendingSlash) pendingSlashCommands.delete(sessionId);
  // P2 护栏解除：一次正常（非 slash 注入）运行完成 = 预防压缩 → 重放 的完整闭环走通，
  // 后续消息可再次按水位触发预防压缩；压缩运行本身不清除（防 compact→重放→再预防死循环）
  else preemptCompactGuard.delete(sessionId);

  // resumed rollout 可能留下历史宿主导出工具 output 缺失的 stderr，即使当前轮已正常结束。
  // 只有本轮没有最终文本时才重建上下文；否则保留原 thread 和有效回答。
  const retryCodexWithoutResume = !!(
    session
    && entry.agent === 'codex'
    && entry.codexResumed
    && !entry.codexResumeFallbackAttempted
    && !String(entry.fullText || '').trim()
    && /custom tool call output is missing/i.test(`${stderrSnippet}\n${rawCompletionError || ''}`)
  );
  if (retryCodexWithoutResume) {
    clearRuntimeSessionId(session);
    session.updated = new Date().toISOString();
    saveSession(session);
    completionError = null;
  }
  let savedAssistantMessage = false;
  if (session && (entry.fullText || shouldRetryCodexEmptyFinal || (midRunCompactAbort && (entry.toolCalls?.length > 0 || entry.segments?.length > 0)))) {
    const msg = {
      role: 'assistant',
      content: entry.fullText,
      toolCalls: entry.toolCalls || [],
      segments: entry.segments || [],
      timestamp: new Date().toISOString(),
    };
    if (entry.fullTextTruncated) msg.truncated = true;
    if (entry.toolCallsTruncated) msg.toolCallsTruncated = true;
    session.messages.push(msg);
    session.updated = new Date().toISOString();
    savedAssistantMessage = true;
    saveSession(session);
  }

  if (session && entry.agent === 'codex' && entry.codexCumulativeUsage) {
    // Codex turn.completed.usage is thread-cumulative. Runtime preserves that
    // total here while keeping entry.lastUsage strictly turn-local.
    session.totalUsage = normalizeUsageTotals({
      inputTokens: entry.codexCumulativeUsage.input_tokens,
      cachedInputTokens: entry.codexCumulativeUsage.cached_input_tokens,
      outputTokens: entry.codexCumulativeUsage.output_tokens,
    });
    session.updated = new Date().toISOString();
    saveSession(session);
  }

  if (session && entry.agent === 'agy' && entry.contextGuard?.liveUsageTokens > 0) {
    const rawModelWin = entry.contextGuard.agyModelWindowTokens || resolveKnownAgyModelWindowTokens(session) || null;
    const autoCompactOverride = entry.contextGuard.agyAutoCompactOverrideChecked
      ? entry.contextGuard.agyAutoCompactOverride
      : (entry.contextGuard.agyAutoCompactOverride ?? resolveKnownAgyAutoCompactOverride(session));
    const resolved = resolveAgyEffectiveWindowTokens({
      modelWindowTokens: rawModelWin,
      autoCompactOverride,
    });
    const dbStamp = session.agyConversationId ? getAgyConversationDbStamp(session.agyConversationId) : null;
    const currentModel = String(session.model || '').trim();
    session.agyContextUsage = {
      usedTokens: entry.contextGuard.liveUsageTokens,
      windowTokens: resolved.windowTokens,
      modelWindowTokens: resolved.modelWindowTokens,
      autoCompactOverride: autoCompactOverride || null,
      autoCompactOverrideTokens: resolved.autoCompactOverrideTokens,
      autoCompactOverrideChecked: !!entry.contextGuard.agyAutoCompactOverrideChecked,
      model: currentModel,
      sessionModel: currentModel,
      dbStamp,
      source: 'agy_live',
      updatedAt: new Date().toISOString(),
    };
    session.updated = new Date().toISOString();
    saveSession(session);
  }

  if (pendingSlash?.kind === 'compact' && session) {
    if (entry.lastCost) {
      session.totalCost = Math.max(0, (session.totalCost || 0) - entry.lastCost);
    }
    session.updated = new Date().toISOString();
    saveSession(session);
  }

  let shouldReturnForFollowup = false;
  let shouldAutoCompact = false;
  let compactAutoRetryRequested = false;
  let compactAutoTrigger = 'error';
  let midRunLimitReached = false;
  let autoCompactLimitReached = false;
  // 自动续跑链（compact 重试 / 运行中熔断续跑）随后会拉起新的 handleMessage；
  // 状态归属 id 在这里统一分配，写状态和发起续跑用同一个，取消时才能精确清理。
  let continuationOwnerId = null;
  const takeContinuationOwnerId = () => {
    if (!continuationOwnerId) continuationOwnerId = nextPendingRunOwnerId();
    return continuationOwnerId;
  };

  // Compact/replay is a logical continuation of the failed turn, not a UI-only
  // action. Decide it before checking WebSocket state so a detached task can
  // recover without an open browser.
  if (pendingSlash?.kind === 'compact') {
    const retry = pendingCompactRetries.get(sessionId);
    compactAutoRetryRequested = !!(retry?.text && retry?.reason === 'auto');
    if (compactAutoRetryRequested) {
      compactAutoTrigger = retry?.trigger || 'error';
      if (contextLimitExceeded || completionError || userAbort || (typeof exitCode === 'number' && exitCode !== 0)) {
        pendingCompactRetries.delete(sessionId);
      } else {
        shouldReturnForFollowup = true;
      }
    }
  }
  if (contextLimitExceeded && !pendingSlash && !midRunCompactAbort && !userAbort && session && getRuntimeSessionId(session) && supportsNativeSlashCompact(entry.agent)) {
    // A hidden mid-run continuation can itself hit P0 repeatedly. Count those
    // compactions against the same budget as proactive mid-run interruptions.
    const isMidRunContinuation = !!entry.midRunContinuation;
    if (isMidRunContinuation) {
      const nextCount = (midRunCompactCounts.get(sessionId) || 0) + 1;
      if (nextCount > MIDRUN_MAX_CONTINUATIONS) {
        midRunLimitReached = true;
      } else {
        midRunCompactCounts.set(sessionId, nextCount);
        pendingCompactRetries.set(sessionId, {
          text: pendingRetry?.text || entry.inputText || '',
          mode: pendingRetry?.mode || entry.mode || session.permissionMode || 'yolo',
          reason: 'auto',
          trigger: 'midrun',
          hideInHistory: true,
          skipUserHistory: true,
          rootTaskText: pendingRetry?.rootTaskText || entry.rootTaskText,
          ownerId: takeContinuationOwnerId(),
          fixedRoute: pendingRetry?.fixedRoute || entry.fixedRoute || null,
        });
        shouldAutoCompact = true;
      }
    } else {
      const nextAutoCount = (autoCompactReplayCounts.get(sessionId) || 0) + 1;
      if (nextAutoCount > AUTO_COMPACT_MAX_RETRIES) {
        autoCompactLimitReached = true;
      } else {
        autoCompactReplayCounts.set(sessionId, nextAutoCount);
        pendingCompactRetries.set(sessionId, {
          text: pendingRetry?.text || entry.inputText || '',
          mode: pendingRetry?.mode || entry.mode || session.permissionMode || 'yolo',
          reason: 'auto',
          trigger: 'error',
          hideInHistory: pendingRetry?.hideInHistory || entry.hideInHistory,
          skipUserHistory: true,
          rootTaskText: pendingRetry?.rootTaskText || entry.rootTaskText,
          ownerId: takeContinuationOwnerId(),
          fixedRoute: pendingRetry?.fixedRoute || entry.fixedRoute || null,
        });
        shouldAutoCompact = true;
      }
    }
  }

  let midRunCodexPaused = false;
  if (midRunCompactAbort && session) {
    if (entry.agent === 'codex') {
      midRunCodexPaused = true;
    } else {
      const nextCount = (midRunCompactCounts.get(sessionId) || 0) + 1;
      if (nextCount > MIDRUN_MAX_CONTINUATIONS) {
        midRunLimitReached = true;
      } else if (session.claudeSessionId) {
        midRunCompactCounts.set(sessionId, nextCount);
        const rootTaskText = entry.rootTaskText || pendingRetry?.rootTaskText || pendingRetry?.text || entry.inputText || '';
        pendingCompactRetries.set(sessionId, {
          text: buildMidRunContinuationPrompt(rootTaskText, nextCount),
          rootTaskText,
          mode: entry.mode || session.permissionMode || 'yolo',
          reason: 'auto',
          trigger: 'midrun',
          hideInHistory: true,
          ownerId: takeContinuationOwnerId(),
          // 运行中熔断后的重放同样沿用本轮实际启动的网关/模型；缺了这份快照，
          // 默认模型或 agy 空网关会在重放时退回磁盘上下一轮的配置。
          fixedRoute: entry.fixedRoute || null,
          skipUserHistory: true,
        });
        shouldAutoCompact = true;
      }
    }
  }

  const willContinue = !!((retryCodexWithoutResume && wsConnected)
    || (shouldRetryCodexEmptyFinal && wsConnected)
    || shouldReturnForFollowup || shouldAutoCompact);

  // 只有真正收尾的这一轮才算「后台任务已完成」：压缩轮 / 重放轮 / codex 重试 /
  // goal 续跑各自是一次独立子进程退出，若在这里打未读，切走期间发生一次压缩就会
  // 留下红点，回到会话时再弹一次，与 broadcastBackgroundDone 的误报同源。
  // 未读要在 willContinue 算定之后才判定，所以上面的保存先记录，这里补标记再存一次。
  if (savedAssistantMessage && !entry.ws && !willContinue) {
    session.hasUnread = true;
    saveSession(session);
  }
  if (!midRunCompactAbort && !willContinue && pendingSlash?.kind !== 'compact' && !contextLimitExceeded) {
    midRunCompactCounts.delete(sessionId);
    autoCompactReplayCounts.delete(sessionId);
  }
  const shouldFinalizeTurnStats = !willContinue
    && !intentionalAbort
    && !completionError
    && !contextLimitExceeded
    && !codexEmptyFinalFailed;
  let finalTurnStats = null;
  if (shouldFinalizeTurnStats) {
    finalTurnStats = completedTurnStats(entry);
    if (session) {
      session.lastTurnStats = finalTurnStats;
      if (entry.agent === 'claude' && Number.isFinite(entry.apiDurationMs)) {
        session.claudeApiDurationBaselineMs = entry.apiDurationMs;
      }
      session.updated = new Date().toISOString();
      saveSession(session);
    }
  }

  if (session && entry.agent === 'codex' && shouldFinalizeTurnStats && finalTurnStats) {
    // The rollout writer can finish just after the CLI exits. Retry once after
    // responding with `done`; stale records before process start are ignored.
    const refreshTimer = setTimeout(() => {
      const turnUsage = readCodexTurnUsageForEntry(session, entry, entry.startedAtMs);
      if (!turnUsage) return;
      const latestSession = loadSession(sessionId);
      if (!latestSession || latestSession.lastTurnStats?.completedAt !== finalTurnStats.completedAt) return;
      const refreshedStats = completedTurnStats({
        ...entry,
        lastUsage: turnUsageToRaw(normalizeTurnUsage(turnUsage)),
        usageSource: 'codex_rollout_turn',
      });
      latestSession.lastTurnStats = refreshedStats;
      latestSession.updated = new Date().toISOString();
      saveSession(latestSession);
      const owningWs = entry.ws && entry.ws.readyState === 1 ? entry.ws : null;
      if (owningWs) {
        wsSend(owningWs, { type: 'turn_stats', sessionId, stats: refreshedStats });
        wsSend(owningWs, { type: 'context_usage', sessionId, contextUsage: getSessionContextUsage(latestSession, null) });
      }
    }, 700);
    refreshTimer.unref?.();
  }

  activeProcesses.delete(sessionId);
  cleanRunDir(sessionId);
  pendingSlashCommands.delete(sessionId);

  if (session && entry.agent === 'agy' && session.agyConversationId) {
    const missingWindow = !(session.agyContextUsage?.windowTokens > 0);
    const missingModelWindow = !(session.agyContextUsage?.modelWindowTokens > 0);
    const missingOverrideCheck = session.agyContextUsage?.autoCompactOverrideChecked !== true;
    const missingLive = !(entry.contextGuard?.liveUsageTokens > 0);
    if (missingWindow || missingModelWindow || missingOverrideCheck || missingLive) {
      maybeRefreshAgyContextUsage(session, { force: true });
    }
  }

  // Notify client
  if (wsConnected) {
    if (pendingSlash?.kind === 'compact') {
      if (compactAutoRetryRequested) {
        if (!shouldReturnForFollowup) {
          wsSend(entry.ws, { type: 'system_message', message: '自动 /compact 未成功，已暂停续跑，请检查错误后手动处理。' });
        } else {
          const compactAgent = entry.agent || 'claude';
          if (compactAutoTrigger === 'error' && compactAgent === 'codex') {
            wsSend(entry.ws, { type: 'system_message', message: compactDoneMessage(compactAgent) });
          }
          wsSend(entry.ws, {
            type: 'system_message',
            kind: 'compact',
            message: compactAutoResumeMessage(compactAgent, compactAutoTrigger),
          });
        }
      } else if (contextLimitExceeded) {
        wsSend(entry.ws, { type: 'system_message', message: '已尝试执行 /compact，但仍未成功解除上下文超限。请手动缩小输入范围后重试。' });
      } else {
        wsSend(entry.ws, { type: 'system_message', message: compactDoneMessage(entry.agent || 'claude') });
      }
    }

    if (contextLimitExceeded && !pendingSlash && shouldAutoCompact) {
      wsSend(entry.ws, { type: 'system_message', message: compactAutoStartMessage(entry.agent || 'claude') });
    }
    if (midRunLimitReached && !midRunCompactAbort) {
      wsSend(entry.ws, {
        type: 'system_message',
        kind: 'compact',
        message: `◎ 本次任务已连续 ${MIDRUN_MAX_CONTINUATIONS} 次自动压缩，续跑仍然超出上下文限制，已暂停，请手动处理。`,
      });
    } else if (autoCompactLimitReached) {
      wsSend(entry.ws, {
        type: 'system_message',
        kind: 'compact',
        message: `◎ 本次请求已连续 ${AUTO_COMPACT_MAX_RETRIES} 次自动压缩并重放仍超出上下文限制，已停止自动重放，请手动处理。`,
      });
    }

    if (midRunCompactAbort) {
      if (shouldAutoCompact) {
        wsSend(entry.ws, {
          type: 'system_message',
          kind: 'compact',
          message: '◎ 运行中上下文接近安全上限，已保存当前进展并自动压缩后继续执行',
        });
      } else if (midRunLimitReached) {
        wsSend(entry.ws, {
          type: 'system_message',
          kind: 'compact',
          message: `◎ 本次任务已连续 ${MIDRUN_MAX_CONTINUATIONS} 次触发运行中上下文保护上限，已保存当前进展并暂停，请检查是否存在超大输出循环后手动继续。`,
        });
      } else if (midRunCodexPaused) {
        const approxNum = Math.max(
          entry.contextGuard?.abortedDetails?.liveTokens || 0,
          entry.contextGuard?.abortedDetails?.persistedEstTokens || 0,
        );
        const approxStr = formatGuardTokenCount(approxNum) || '800,000';
        wsSend(entry.ws, {
          type: 'system_message',
          kind: 'compact',
          message: `◎ Codex 运行中上下文已超过安全阈值（约 ${approxStr} tokens），为避免线程超限损坏已自动暂停，请精简后续指令或新建会话继续。`,
        });
      }
    }

    if (shouldRetryCodexEmptyFinal) {
      wsSend(entry.ws, { type: 'system_message', message: '◎ Codex 已执行工具但没有返回最终回答，正在基于已完成结果自动重试一次。' });
    } else if (codexEmptyFinalFailed && !entry.errorSent) {
      entry.errorSent = true;
      wsSend(entry.ws, { type: 'error', message: 'Codex 执行完工具后仍未返回最终回答；本轮结果可能不完整。请直接发送“请总结以上结果”后重试。' });
    }

    if (completionError && !entry.errorSent && !shouldAutoCompact) {
      entry.errorSent = true;
      wsSend(entry.ws, { type: 'error', message: completionError });
    }

    if (finalTurnStats) {
      wsSend(entry.ws, { type: 'turn_stats', sessionId, stats: finalTurnStats });
    }
    if (session) {
      wsSend(entry.ws, { type: 'context_usage', sessionId, contextUsage: getSessionContextUsage(session, null) });
    }
    wsSend(entry.ws, { type: 'done', sessionId, costUsd: entry.lastCost || null, willContinue });
    sendSessionList(entry.ws);
    // 同步给其他客户端，避免只有发起的那个标签页知道任务完成。
    // 紧接着还要再起一轮的（compact 压缩 / compact 重放 / codex 重试 / goal 续跑）
    // 不算任务完成：它们每个都是一次独立子进程退出，若不排除，一次压缩+重放会让
    // 其他标签页连弹两次「任务完成」。detached 分支（下面 willContinue 那处）同理。
    if (!willContinue) broadcastBackgroundDone(sessionId, entry, entry.ws);
    // 必须排在 done 之后：前端要先 finishGenerating 把流式气泡封口成普通 .msg，
    // DOM 里的条数才对得上 previousTotal。紧接着还要再起一轮的（codex 重试 /
    // compact 重放 / goal 续跑）跳过，等那一轮自己收尾时再重排。
    if (!retryCodexWithoutResume && !shouldReturnForFollowup && !shouldAutoCompact && !shouldRetryCodexEmptyFinal) {
      resyncNativeHistoryAfterRun(sessionId, entry.ws);
    }
    // Push notification when trigger='always' (user online but still wants notification)
    (() => {
      const notifyCfg = loadNotifyConfig();
      if (!notifyCfg.provider || notifyCfg.provider === 'off') return;
      if ((notifyCfg.summary?.trigger || 'background') !== 'always') return;
      const sess = loadSession(sessionId);
      buildNotifyContent(entry, sess, completionError, contextLimitExceeded, shouldAutoCompact).then(({ title: ntitle, content }) => {
        sendNotification(ntitle, content);
      });
    })();
  } else {
    if (willContinue) {
      plog('INFO', 'detached_auto_continue', {
        sessionId: sessionId.slice(0, 8),
        action: shouldAutoCompact ? 'compact' : (shouldReturnForFollowup ? 'compact-replay' : 'retry'),
      });
    } else {
      // Process completed while browser was disconnected — notify all connected clients
      const sess = broadcastBackgroundDone(sessionId, entry);
      // Push notification (background task)
      buildNotifyContent(entry, sess, completionError, contextLimitExceeded, shouldAutoCompact).then(({ title: ntitle, content }) => {
        sendNotification(ntitle, content);
      });
    }
  }

  if (retryCodexWithoutResume && entry.ws && entry.ws.readyState === 1 && session) {
    wsSend(entry.ws, { type: 'system_message', message: '当前 Codex 线程包含无法由 cc-web 回放的宿主工具调用，已自动新建上下文并重试本次请求。' });
    runAsyncWsHandler(entry.ws, 'codex_resume_fallback', handleMessage(entry.ws, {
      text: entry.inputText,
      sessionId,
      mode: entry.mode || session.permissionMode || 'yolo',
      agent: 'codex',
    }, {
      hideInHistory: true,
      codexResumeFallbackAttempted: true,
      preserveViewSeq: true,
      fixedRoute: entry.fixedRoute || null,
    }));
    return;
  }

  if (shouldRetryCodexEmptyFinal && entry.ws && entry.ws.readyState === 1 && session) {
    runAsyncWsHandler(entry.ws, 'codex_empty_final_retry', handleMessage(entry.ws, {
      text: CODEX_EMPTY_FINAL_RETRY_PROMPT,
      sessionId,
      mode: entry.mode || session.permissionMode || 'yolo',
      agent: 'codex',
    }, {
      hideInHistory: true,
      codexEmptyFinalRetry: true,
      preserveViewSeq: true,
      fixedRoute: entry.fixedRoute || null,
    }));
    return;
  }

  if (codexEmptyFinalFailed) {
    markCodexEmptyFinalMessage(sessionId);
    resyncNativeHistoryAfterRun(sessionId, entry.ws);
  }

  if (!shouldReturnForFollowup && !shouldAutoCompact && !contextLimitExceeded && pendingRetry && pendingRetry.text === (entry.fullText || '').trim()) {
    pendingCompactRetries.delete(sessionId);
  }

  const continuationWs = wsConnected ? entry.ws : null;
  if (shouldReturnForFollowup && session) {
    if (pendingSlash?.kind === 'compact') {
      const retry = pendingCompactRetries.get(sessionId);
      if (retry?.text) {
        pendingCompactRetries.delete(sessionId);
        runAsyncWsHandler(continuationWs, 'compact_retry_replay', handleMessage(
          continuationWs,
          { text: retry.text, sessionId, mode: retry.mode || session.permissionMode || 'yolo' },
          {
            hideInHistory: !!retry.hideInHistory,
            skipUserHistory: !!retry.skipUserHistory,
            isCompactReplay: true,
            midRunContinuation: !!retry.hideInHistory,
            rootTaskText: retry.rootTaskText || null,
            preserveViewSeq: true,
            // 原消息重放沿用本轮压缩时已校验的网关/模型。
            fixedRoute: retry.fixedRoute || null,
          },
        ));
      }
      return;
    }
  }

  if (shouldAutoCompact && session) {
    // 续跑状态归属 id 跟随上面写入重试条目时分配的那个；这里只发 /compact，
    // 万一同会话另一标签页取消自己的请求，不能顺手清掉这条链。
    const ownerId = pendingCompactRetries.get(sessionId)?.ownerId || takeContinuationOwnerId();
    pendingSlashCommands.set(sessionId, { kind: 'compact', ownerId });
    runAsyncWsHandler(continuationWs, 'auto_compact', handleMessage(
      continuationWs,
      { text: '/compact', sessionId, mode: session.permissionMode || 'yolo' },
      {
        hideInHistory: true,
        preserveViewSeq: true,
        pendingStateOwnerId: ownerId,
        fixedRoute: pendingCompactRetries.get(sessionId)?.fixedRoute || entry.fixedRoute || null,
      },
    ));
    return;
  }

  // 仅最终成功的一轮触发；compact 重放、Codex 重试、自动目标和中止轮都已有
  // 后续进程或不是稳定结论，不在这里基于半成品自动命名。
  if (!intentionalAbort && pendingSlash?.kind !== 'compact' && !contextLimitExceeded && !retryCodexWithoutResume && !shouldReturnForFollowup && !shouldAutoCompact && session && entry.fullText) {
    scheduleAutoSessionTitle(sessionId);
  }
}

// Global PID monitor: detect process completion (especially after server restart)
setInterval(() => {
  for (const [sessionId, entry] of activeProcesses) {
    if (entry.pid && !isProcessRunning(entry.pid)) {
      const hasObservedExit = Object.prototype.hasOwnProperty.call(entry, 'exitCode');
      plog('INFO', 'pid_monitor_detected_exit', {
        sessionId: sessionId.slice(0, 8),
        pid: entry.pid,
        wsConnected: !!entry.ws,
        hasObservedExit,
      });
      handleProcessComplete(
        sessionId,
        hasObservedExit ? entry.exitCode : null,
        hasObservedExit ? entry.signal : 'unknown (detected by monitor)',
      );
    }
  }
}, PID_MONITOR_INTERVAL_MS);

// Global mid-run context patrol (15s interval): syncs Claude transcript / Codex rollout
// on disk for long-running processes and triggers safe boundary abort before hitting 1M limit.
if (MIDRUN_GUARD_ENABLED) {
  setInterval(() => {
    const now = Date.now();
    for (const [sessionId, entry] of activeProcesses) {
      const guard = entry?.contextGuard;
      if (!guard || entry.recoveryReplay || entry.guardReplay || entry.abortedByUser || guard.abortedForCompact) continue;
      if (!entry.pid || !isProcessRunning(entry.pid)) continue;
      if (pendingSlashCommands.get(sessionId)?.kind === 'compact') continue;
      if (entry.agent === 'codex') {
        syncCodexRolloutGuardIncremental(sessionId, entry);
        evaluateMidRunContextGuard(sessionId, entry, 'timer');
        continue;
      }
      if (entry.agent === 'claude') {
        if (!guard.claudeJsonlPath) {
          const s = loadSession(sessionId);
          if (s?.claudeSessionId) guard.claudeJsonlPath = locateClaudeSessionJsonl(s.claudeSessionId);
        }
        const runAgeMs = now - (entry.startedAtMs || now);
        if (guard.claudeJsonlPath && runAgeMs >= 15000 && now - (guard.lastDiskSyncAtMs || 0) >= MIDRUN_CLAUDE_DISK_SYNC_MS) {
          guard.lastDiskSyncAtMs = now;
          const snap = inspectClaudeTranscriptContext(guard.claudeJsonlPath);
          if (canSyncClaudeSnapshot(guard.diskSyncAfterBoundary, snap)) {
            guard.diskSyncAfterBoundary = null;
            guard.lastDiskBoundaryOffset = snap.lastCompactLineOffset;
            guard.diskSyncedSegmentBytes = snap.segmentBytes;
            if (!guard.liveUsageTokens && snap.usageTokens !== null) guard.diskSyncedUsageTokens = snap.usageTokens;
          }
        }
        evaluateMidRunContextGuard(sessionId, entry, 'timer');
      }
    }
  }, MIDRUN_MONITOR_INTERVAL_MS).unref?.();
}

cleanupExpiredAttachments();
setInterval(cleanupExpiredAttachments, 6 * 60 * 60 * 1000);

/**
 * 启动时扫描所有残留 sessions/*-run/ 目录，恢复 detached 子进程。
 *
 * - PID 仍存活 → 重新 attach（继续 tail output.jsonl），plog recovery_alive
 * - PID 已死 → finalize 输出到 session JSON，plog recovery_dead
 *
 * 关键含义：服务重启不会终止进行中的 Claude/Codex 工作。
 * 详见 docs/RUNTIME.md "recoverProcesses"。
 */
function recoverProcesses() {
  try {
    const entries = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('-run') && fs.statSync(path.join(SESSIONS_DIR, f)).isDirectory());
    if (entries.length === 0) return;
    plog('INFO', 'recovery_start', { runDirs: entries.length });
    for (const dirName of entries) {
      const sessionId = dirName.replace('-run', '');
      const dir = path.join(SESSIONS_DIR, dirName);
      const pidPath = path.join(dir, 'pid');
      const outputPath = path.join(dir, 'output.jsonl');
      const session = loadSession(sessionId);
      const agent = getSessionAgent(session);

      if (!fs.existsSync(pidPath)) {
        cleanRunDir(sessionId);
        continue;
      }

      const pid = parseInt(fs.readFileSync(pidPath, 'utf8'));
      const runIdPath = path.join(dir, 'run-id');
      let runStartedAtMs = null;
      let outputCompletedAtMs = null;
      try { runStartedAtMs = fs.statSync(pidPath).mtimeMs; } catch {}
      try { outputCompletedAtMs = fs.statSync(outputPath).mtimeMs; } catch {}
      let runId = '';
      try {
        if (fs.existsSync(runIdPath)) runId = fs.readFileSync(runIdPath, 'utf8').trim();
      } catch {}
      if (!runId) {
        runId = runStartedAtMs ? `pid_${pid}_${Math.round(runStartedAtMs)}` : `pid_${pid}`;
      }

      if (isProcessRunning(pid)) {
        console.log(`[recovery] Re-attaching to session ${sessionId} (PID ${pid})`);
        plog('INFO', 'recovery_alive', { sessionId: sessionId.slice(0, 8), pid, agent });
        const entry = {
          pid,
          runId,
          ws: null,
          agent,
          fullText: '',
          toolCalls: [],
          lastCost: null,
          lastUsage: null,
          startedAtMs: runStartedAtMs,
          turnStartedAtMs: null,
          turnEndedAtMs: null,
          apiDurationMs: null,
          turnApiDurationMs: null,
          claudeApiDurationBaselineMs: Number.isFinite(session?.claudeApiDurationBaselineMs)
            ? session.claudeApiDurationBaselineMs
            : null,
          turnDurationMs: null,
          codexThreadUsageBaseline: agent === 'codex'
            ? codexThreadUsageBaseline(session)
            : null,
          claudeUsageByMessageId: new Map(),
          claudeUsageFromResult: false,
          lastError: null,
          errorSent: false,
          tailer: null,
          // 回放期间置 true：跳过逐事件的 loadSession/saveSession。一个长回合的
          // output.jsonl 可达十几万行，每行重读重写 1MB+ 的 session JSON 会把启动
          // 卡在恢复阶段几十分钟（此时 server.listen 还没执行）。与死进程分支一致。
          recoveryReplay: true,
          contextGuard: createContextGuard(session, runStartedAtMs, null, true),
          guardReplay: true,
        };
        try {
          const input = fs.readFileSync(path.join(dir, 'input.txt'), 'utf8');
          try {
            const parsed = JSON.parse(input);
            entry.inputText = parsed.message?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') || '';
          } catch { entry.inputText = input; }
          const recovered = recoverMidRunInput(entry.inputText);
          entry.rootTaskText = recovered.rootTaskText;
          entry.hideInHistory = !!recovered.hideInHistory;
          entry.midRunContinuation = !!recovered.hideInHistory;
          if (recovered.isCompact) pendingSlashCommands.set(sessionId, { kind: 'compact' });
          if (recovered.hideInHistory) midRunCompactCounts.set(sessionId, recovered.count);
          entry.mode = session?.permissionMode || 'yolo';
        } catch {}
        activeProcesses.set(sessionId, entry);

        if (fs.existsSync(outputPath)) {
          entry.tailer = new FileTailer(outputPath, (line) => {
            try {
              const event = JSON.parse(line);
              processRuntimeEvent(entry, event, sessionId);
            } catch {}
          });
          entry.tailer.start();
        }
        // 回放是同步的，start() 返回时历史事件已全部喂完；从这里开始走正常持久化路径。
        // 回放中跳过的 runtime 句柄写入在这里补一次，避免后续 resume 拿到旧句柄。
        entry.recoveryReplay = false;
        if (entry.lastUsage && !entry.turnEndedAtMs) {
          entry.turnEndedAtMs = outputCompletedAtMs || Date.now();
        }
        const recoveredRuntimeId = entry.recoveredRuntimeSessionId;
        if (recoveredRuntimeId && session) {
          const currentRuntimeId = agent === 'codex' ? session.codexThreadId : session.claudeSessionId;
          if (currentRuntimeId !== recoveredRuntimeId) {
            setRuntimeSessionId(session, recoveredRuntimeId);
            saveSession(session);
          }
        }
        entry.guardReplay = false;
        evaluateMidRunContextGuard(sessionId, entry, 'recovery');
      } else {
        // Process finished while server was down — read all output and save
        console.log(`[recovery] Processing completed output for session ${sessionId}`);
        plog('INFO', 'recovery_dead', { sessionId: sessionId.slice(0, 8), pid, agent });
        if (fs.existsSync(outputPath)) {
          const tempEntry = {
            pid: 0,
            runId,
            ws: null,
            agent,
            fullText: '',
            toolCalls: [],
            lastCost: null,
            lastUsage: null,
            startedAtMs: runStartedAtMs,
            turnStartedAtMs: null,
            turnEndedAtMs: outputCompletedAtMs,
            apiDurationMs: null,
            turnApiDurationMs: null,
            claudeApiDurationBaselineMs: Number.isFinite(session?.claudeApiDurationBaselineMs)
              ? session.claudeApiDurationBaselineMs
              : null,
            turnDurationMs: null,
            codexThreadUsageBaseline: agent === 'codex'
              ? codexThreadUsageBaseline(session)
              : null,
            claudeUsageByMessageId: new Map(),
            claudeUsageFromResult: false,
            lastError: null,
            errorSent: false,
            tailer: null,
            recoveryReplay: true,
          };
          // A detached Claude process can leave thousands of system events in
          // output.jsonl. Decode complete lines incrementally so recovery stays
          // bounded and cannot stall startup before listen().
          const fd = fs.openSync(outputPath, 'r');
          let carry = '';
          const decoder = new StringDecoder('utf8');
          const chunk = Buffer.alloc(64 * 1024);
          try {
            while (true) {
              const bytes = fs.readSync(fd, chunk, 0, chunk.length, null);
              if (!bytes) break;
              const lines = (carry + decoder.write(chunk.subarray(0, bytes))).split('\n');
              carry = lines.pop() || '';
              for (const line of lines) {
                if (!line.trim()) continue;
                try {
                  const event = JSON.parse(line);
                  processRuntimeEvent(tempEntry, event, sessionId);
                } catch {}
              }
            }
            carry += decoder.end();
            if (carry.trim()) {
              try { processRuntimeEvent(tempEntry, JSON.parse(carry), sessionId); } catch {}
            }
          } finally {
            fs.closeSync(fd);
          }
          if (session && (tempEntry.fullText || tempEntry.recoveredRuntimeSessionId || tempEntry.lastCost || tempEntry.lastUsage)) {
            if (tempEntry.fullText) {
              session.messages.push({
                role: 'assistant',
                content: tempEntry.fullText,
                toolCalls: tempEntry.toolCalls || [],
                timestamp: new Date().toISOString(),
              });
            }
            const recoveredRuntimeId = tempEntry.recoveredRuntimeSessionId;
            if (recoveredRuntimeId) setRuntimeSessionId(session, recoveredRuntimeId);
            if (session.agent === 'codex') {
              const rolloutUsage = readCodexTurnUsageForEntry(session, tempEntry, runStartedAtMs);
              if (rolloutUsage) {
                tempEntry.lastUsage = turnUsageToRaw(normalizeTurnUsage(rolloutUsage));
                tempEntry.usageSource = 'codex_rollout_turn';
              }
            }
            if (tempEntry.lastCost) session.totalCost = (session.totalCost || 0) + tempEntry.lastCost;
            if (tempEntry.lastUsage) {
              if (session.agent === 'agy') {
                const countedIds = Array.isArray(session.agyCountedRunIds) ? session.agyCountedRunIds : [];
                if (!tempEntry.runId || !countedIds.includes(tempEntry.runId)) {
                  session.totalUsage = recoveredSessionUsage(session, tempEntry);
                  if (tempEntry.runId) {
                    session.agyCountedRunIds = [...countedIds.slice(-31), tempEntry.runId];
                  }
                }
              } else {
                session.totalUsage = recoveredSessionUsage(session, tempEntry);
              }
            }
            if (!tempEntry.lastError) {
              session.lastTurnStats = completedTurnStats(tempEntry, outputCompletedAtMs);
            }
            if (session.agent === 'claude' && Number.isFinite(tempEntry.apiDurationMs)) {
              session.claudeApiDurationBaselineMs = tempEntry.apiDurationMs;
            }
            session.updated = new Date().toISOString();
            saveSession(session);
          }
        }
        cleanRunDir(sessionId);
      }
    }
  } catch (err) {
    console.error('[recovery] Error:', err.message);
  }
}

// === HTTP Static File Server ===
// CSP 头作为 XSS 纵深防御：renderMarkdown 已用 DOMPurify sanitize 用户/LLM 内容，
// CSP 在 sanitize 失效或第三方库被污染时兜底拦截内联脚本执行。
// - script-src 限 'self' + cdnjs.cloudflare.com（marked/highlight.js/DOMPurify CDN）
// - style-src 加 'unsafe-inline'（marked/highlight.js 输出含 style 属性，应用自身也用内联 style）
// - frame-src 'self' 允许 sandbox srcdoc iframe 预览
const CSP_HEADER = "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";

const server = http.createServer((req, res) => {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  const url = new URL(req.url, `http://${req.headers.host}`);

  // 统一 /api/* 前置封禁检查：IP 被封后任何 API 调用都直接 403
  if (url.pathname.startsWith('/api/')) {
    const ip = resolveClientIP(req);
    if (ip && isBanned(ip)) {
      plog('WARN', 'banned_ip_rejected_http', { ip, path: url.pathname });
      return jsonResponse(res, 403, { ok: false, message: 'IP banned', banned: true });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/attachments') {
    const token = extractBearerToken(req);
    if (!isTokenValid(token)) {
      return jsonResponse(res, 401, { ok: false, message: 'Not authenticated' });
    }
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const rawName = decodeURIComponent(String(req.headers['x-filename'] || 'image'));
    const filename = safeFilename(rawName);
    if (!IMAGE_MIME_TYPES.has(mime)) {
      return jsonResponse(res, 400, { ok: false, message: '仅支持 PNG/JPG/WEBP/GIF 图片' });
    }

    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_ATTACHMENT_SIZE) {
        aborted = true;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) {
        return jsonResponse(res, 413, { ok: false, message: '图片大小不能超过 10MB' });
      }
      const buffer = Buffer.concat(chunks);
      if (buffer.length === 0) {
        return jsonResponse(res, 400, { ok: false, message: '图片内容为空' });
      }
      const id = crypto.randomUUID();
      const ext = extFromMime(mime) || path.extname(filename) || '';
      const dataPath = attachmentDataPath(id, ext);
      const now = new Date();
      const meta = {
        id,
        kind: 'image',
        filename,
        mime,
        size: buffer.length,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ATTACHMENT_TTL_MS).toISOString(),
        path: dataPath,
      };
      try {
        fs.writeFileSync(dataPath, buffer);
        saveAttachmentMeta(meta);
        return jsonResponse(res, 200, {
          ok: true,
          attachment: {
            id,
            kind: 'image',
            filename,
            mime,
            size: buffer.length,
            createdAt: meta.createdAt,
            expiresAt: meta.expiresAt,
            storageState: 'available',
          },
        });
      } catch (err) {
        try { if (fs.existsSync(dataPath)) fs.unlinkSync(dataPath); } catch {}
        try { if (fs.existsSync(attachmentMetaPath(id))) fs.unlinkSync(attachmentMetaPath(id)); } catch {}
        return jsonResponse(res, 500, { ok: false, message: `保存附件失败: ${err.message}` });
      }
    });
    req.on('error', () => {
      if (!res.headersSent) jsonResponse(res, 500, { ok: false, message: '上传过程中断' });
    });
    return;
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/attachments/')) {
    const token = extractBearerToken(req);
    if (!isTokenValid(token)) {
      return jsonResponse(res, 401, { ok: false, message: 'Not authenticated' });
    }
    const id = sanitizeId(url.pathname.split('/').pop() || '');
    if (!id) {
      return jsonResponse(res, 400, { ok: false, message: '缺少附件 ID' });
    }
    removeAttachmentById(id);
    return jsonResponse(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/file-preview') {
    const token = extractBearerToken(req);
    if (!isTokenValid(token)) {
      res.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'Not authenticated' }));
    }
    const rawPath = url.searchParams.get('path') || '';
    const sessionId = sanitizeId(url.searchParams.get('sessionId') || '');
    const lineStart = url.searchParams.get('lineStart') || url.searchParams.get('line') || '';
    const lineEnd = url.searchParams.get('lineEnd') || '';
    const session = sessionId ? loadSession(sessionId) : null;
    filePreviewReader.read({
      path: rawPath,
      lineStart,
      lineEnd,
      session: session ? {
        cwd: session.cwd || '',
        taskMode: session.taskMode || 'local',
        sshHostId: session.sshHostId || '',
      } : null,
    }).then((result) => {
      if (res.writableEnded) return;
      const status = result.status || (result.ok ? 200 : 400);
      const { status: _ignoredStatus, ...body } = result;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(body));
    }).catch((err) => {
      if (res.writableEnded) return;
      res.writeHead(500, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        ok: false,
        code: 'INTERNAL_ERROR',
        message: `读取文件预览失败: ${err?.message || '未知错误'}`,
      }));
    });
    return;
  }

  let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  filePath = path.resolve(filePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// === WebSocket Server ===
const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
  // WS 心跳状态初始化：pong 回应会刷新 isAlive；连续两轮无 pong 由启动区定时器 terminate
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const clientIP = resolveClientIP(req);

  // Check if IP is banned
  if (clientIP && isBanned(clientIP)) {
    plog('WARN', 'banned_ip_rejected', { ip: clientIP });
    wsSend(ws, { type: 'auth_result', success: false, banned: true });
    ws.close();
    return;
  }

  let authenticated = false;
  let authToken = null;
  const wsId = crypto.randomBytes(4).toString('hex'); // short id for log correlation
  const wsConnectTime = new Date().toISOString();
  plog('INFO', 'ws_connect', { wsId });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return wsSend(ws, { type: 'error', message: 'Invalid JSON' });
    }

    if (msg.type === 'auth') {
      ensureAuthLoaded();
      // Check ban before processing auth
      if (clientIP && isBanned(clientIP)) {
        wsSend(ws, { type: 'auth_result', success: false, banned: true });
        ws.close();
        return;
      }
      const tokenValid = msg.token ? isTokenValid(msg.token) : false;
      const passwordProvided = typeof msg.password === 'string' && msg.password.length > 0;
      const passwordOk = passwordProvided && authStore.verifyPassword(msg.password, authConfig);
      if (passwordOk || tokenValid) {
        // 命中即签发/复用 token：token 命中则复用原值（保持持久），否则签发新 token
        let token;
        if (tokenValid) {
          token = msg.token;
        } else {
          const issued = authStore.issueToken();
          token = issued.token;
          tokenMemory.set(issued.digest, { record: issued, lastActive: Date.now() });
          persistTokens();
        }
        authToken = token;
        authenticated = true;
        ws._ccwebAuthed = true;
        wsSend(ws, { type: 'auth_result', success: true, token: authToken, mustChangePassword: !!authConfig.mustChange });
        sendGroupList(ws);
        sendSessionList(ws);
        const cachedUsage = llmproxyUsageCollector.getCached(loadLlmproxyUsageConfig());
        if (cachedUsage) {
          wsSend(ws, { ...cachedUsage, type: 'llmproxy_usage' });
        }
        if (!cachedUsage || !llmproxyUsageCollector.isFresh()) {
          refreshLlmproxyUsage(false, (partial) => wsSend(ws, { ...partial, type: 'llmproxy_usage' }))
            .then((usage) => wsSend(ws, usage));
        }
        const cachedApirouterUsage = apirouterUsageCollector.getCached(loadApirouterUsageConfig());
        if (cachedApirouterUsage) {
          wsSend(ws, { ...cachedApirouterUsage, type: 'apirouter_usage' });
        }
        if (!cachedApirouterUsage || !apirouterUsageCollector.isFresh()) {
          refreshApirouterUsage().then((usage) => wsSend(ws, usage));
        }
      } else {
        // 失败原因细分：token 提供但无效 → session_expired；密码错 → invalid_password；兜底 auth_failed
        let reason;
        if (msg.token && !tokenValid) {
          reason = 'session_expired';
        } else if (passwordProvided) {
          reason = 'invalid_password';
        } else {
          reason = 'auth_failed';
        }
        const justBanned = passwordProvided ? recordAuthFailure(clientIP) : false;
        wsSend(ws, { type: 'auth_result', success: false, banned: justBanned, reason });
        if (justBanned) ws.close();
      }
      return;
    }

    if (!authenticated || ws._ccwebAuthed === false) {
      // _ccwebAuthed=false 拦截 close race：handleChangePassword 已标记 client 失效，
      // 即使 close 前事件队列里还有业务消息，也拒绝处理
      return wsSend(ws, { type: 'error', message: 'Not authenticated' });
    }

    // WS 客户端→服务端消息分发（auth 单独分支 + 34 个 switch case）。
    // 完整清单与契约见 docs/PROTOCOL.md "客户端 → 服务端"。
    // /goal 通过正则排除走 handleMessage 独立路径，详见 docs/RUNTIME.md "/goal 多轮自治"。
    switch (msg.type) {
      case 'message':
        if (msg.text && msg.text.trim().startsWith('/') && !/^\/goal(?:\s|$)/i.test(msg.text.trim())) {
          runAsyncWsHandler(ws, 'slash_command', handleSlashCommand(ws, msg.text.trim(), msg.sessionId, msg.agent));
        } else {
          runAsyncWsHandler(ws, 'message', handleMessage(ws, msg));
        }
        break;
      case 'claude_recovery_choice':
        handleClaudeRecoveryChoice(ws, msg);
        break;
      case 'abort':
        handleAbort(ws);
        break;
      case 'interactive_response':
        handleInteractiveResponse(ws, msg);
        break;
      case 'new_session':
        runAsyncWsHandler(ws, 'new_session', handleNewSession(ws, msg));
        break;
      case 'load_session':
        handleLoadSession(ws, msg.sessionId);
        break;
      case 'delete_session':
        handleDeleteSession(ws, msg.sessionId);
        break;
      case 'rename_session':
        handleRenameSession(ws, msg.sessionId, msg.title);
        break;
      case 'audit_session_titles':
        runAsyncWsHandler(ws, 'audit_session_titles', handleAuditSessionTitles(ws));
        break;
      case 'apply_session_titles':
        handleApplySessionTitles(ws, msg.changes);
        break;
      case 'set_mode':
        handleSetMode(ws, msg.sessionId, msg.mode);
        break;
      case 'set_session_gateway':
        runAsyncWsHandler(ws, 'set_session_gateway', handleSetSessionGateway(ws, msg.sessionId, msg.gateway));
        break;
      case 'list_models':
        runAsyncWsHandler(ws, 'list_models', handleListModels(ws, msg));
        break;
      case 'list_sessions':
        sendSessionList(ws);
        break;
      case 'search_session_bodies':
        handleSearchSessionBodies(ws, msg);
        break;
      case 'detach_view':
        handleDetachView(ws);
        break;
      case 'get_notify_config':
        wsSend(ws, { type: 'notify_config', config: getNotifyConfigMasked() });
        break;
      case 'save_notify_config':
        handleSaveNotifyConfig(ws, msg.config);
        break;
      case 'test_notify':
        handleTestNotify(ws);
        break;
      case 'change_password':
        handleChangePassword(ws, msg, authToken);
        break;
      case 'get_model_config':
        wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
        break;
      case 'save_model_config':
        handleSaveModelConfig(ws, msg.config);
        break;
      case 'get_codex_config':
        wsSend(ws, { type: 'codex_config', config: getCodexConfigMasked() });
        break;
      case 'get_llmproxy_usage':
        refreshLlmproxyUsage(
          msg.force === true,
          (partial) => wsSend(ws, { ...partial, type: 'llmproxy_usage' }),
        ).then((usage) => wsSend(ws, usage));
        break;
      case 'get_apirouter_usage':
        refreshApirouterUsage(msg.force === true).then((usage) => wsSend(ws, usage));
        break;
      case 'save_codex_config':
        handleSaveCodexConfig(ws, msg.config);
        break;
      case 'fetch_models':
        handleFetchModels(ws, msg);
        break;
      case 'check_update':
        handleCheckUpdate(ws);
        break;
      case 'read_claude_local_config':
        handleReadClaudeLocalConfig(ws);
        break;
      case 'read_codex_local_config':
        handleReadCodexLocalConfig(ws);
        break;
      case 'save_local_snapshot':
        handleSaveLocalSnapshot(ws, msg);
        break;
      case 'restore_claude_local_snapshot':
        handleRestoreClaudeLocalSnapshot(ws);
        break;
      case 'get_dev_config':
        wsSend(ws, { type: 'dev_config', config: getDevConfigMasked() });
        break;
      case 'save_dev_config':
        handleSaveDevConfig(ws, msg);
        break;
      case 'list_native_sessions':
        handleListNativeSessions(ws);
        break;
      case 'import_native_session':
        handleImportNativeSession(ws, msg);
        break;
      case 'list_codex_sessions':
        handleListCodexSessions(ws);
        break;
      case 'import_codex_session':
        handleImportCodexSession(ws, msg);
        break;
      case 'list_cwd_suggestions':
        handleListCwdSuggestions(ws);
        break;
      case 'group_create':
        handleGroupCreate(ws, msg);
        break;
      case 'group_rename':
        handleGroupRename(ws, msg);
        break;
      case 'group_delete':
        handleGroupDelete(ws, msg);
        break;
      case 'session_move':
        handleSessionMove(ws, msg);
        break;
      default:
        wsSend(ws, { type: 'error', message: `Unknown type: ${msg.type}` });
    }
  });

  ws.on('close', () => handleDisconnect(ws, wsId));
  ws.on('error', (err) => {
    plog('WARN', 'ws_error', { wsId, error: err.message });
    handleDisconnect(ws, wsId);
  });
});

// === Notify Config Handlers ===
function handleSaveNotifyConfig(ws, newConfig) {
  if (!newConfig || !newConfig.provider) {
    return wsSend(ws, { type: 'error', message: '无效的通知配置' });
  }
  const current = loadNotifyConfig();
  // Merge: only update fields that are not masked (contain ****)
  const merged = { provider: newConfig.provider };
  // pushplus
  merged.pushplus = { token: (newConfig.pushplus?.token && !newConfig.pushplus.token.includes('****')) ? newConfig.pushplus.token : current.pushplus?.token || '' };
  // telegram
  merged.telegram = {
    botToken: (newConfig.telegram?.botToken && !newConfig.telegram.botToken.includes('****')) ? newConfig.telegram.botToken : current.telegram?.botToken || '',
    chatId: newConfig.telegram?.chatId !== undefined ? newConfig.telegram.chatId : current.telegram?.chatId || '',
  };
  // serverchan
  merged.serverchan = { sendKey: (newConfig.serverchan?.sendKey && !newConfig.serverchan.sendKey.includes('****')) ? newConfig.serverchan.sendKey : current.serverchan?.sendKey || '' };
  // feishu
  merged.feishu = { webhook: (newConfig.feishu?.webhook && !newConfig.feishu.webhook.includes('****')) ? newConfig.feishu.webhook : current.feishu?.webhook || '' };
  // dingtalk
  merged.dingtalk = {
    webhook: (newConfig.dingtalk?.webhook && !newConfig.dingtalk.webhook.includes('****')) ? newConfig.dingtalk.webhook : current.dingtalk?.webhook || '',
    atAll: newConfig.dingtalk?.atAll !== undefined ? !!newConfig.dingtalk.atAll : !!current.dingtalk?.atAll,
  };
  // qqbot
  merged.qqbot = { qmsgKey: (newConfig.qqbot?.qmsgKey && !newConfig.qqbot.qmsgKey.includes('****')) ? newConfig.qqbot.qmsgKey : current.qqbot?.qmsgKey || '' };
  // summary
  const ns = newConfig.summary || {};
  const cs = current.summary || {};
  merged.summary = {
    enabled: !!ns.enabled,
    trigger: ['background', 'always'].includes(ns.trigger) ? ns.trigger : (cs.trigger || 'background'),
    apiSource: ['claude', 'codex', 'custom'].includes(ns.apiSource) ? ns.apiSource : (cs.apiSource || 'claude'),
    apiBase: ns.apiBase !== undefined ? ns.apiBase : (cs.apiBase || ''),
    apiKey: (ns.apiKey && !ns.apiKey.includes('****')) ? ns.apiKey : (cs.apiKey || ''),
    model: ns.model !== undefined ? ns.model : (cs.model || ''),
    autoTitle: ns.autoTitle !== undefined ? !!ns.autoTitle : !!cs.autoTitle,
  };

  saveNotifyConfig(merged);
  plog('INFO', 'notify_config_saved', { provider: merged.provider });
  wsSend(ws, { type: 'notify_config', config: getNotifyConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '通知配置已保存' });
}

function handleTestNotify(ws) {
  const config = loadNotifyConfig();
  if (!config.provider || config.provider === 'off') {
    return wsSend(ws, { type: 'notify_test_result', success: false, message: '通知已关闭，无法测试' });
  }
  sendNotification('CC-Web 测试通知', '这是一条测试消息，如果你收到了说明通知配置正确！').then((result) => {
    wsSend(ws, { type: 'notify_test_result', success: result.ok, message: result.ok ? '测试消息已发送，请检查是否收到' : `发送失败: ${result.error || result.body || '未知错误'}` });
  });
}

function handleChangePassword(ws, msg, currentToken) {
  const { currentPassword, newPassword } = msg;

  // Validate current password（用 verifyPassword 常量时间比较）
  if (!authStore.verifyPassword(currentPassword || '', authConfig)) {
    return wsSend(ws, { type: 'password_changed', success: false, message: '当前密码错误' });
  }

  // Validate new password strength
  const strength = validatePasswordStrength(newPassword);
  if (!strength.valid) {
    return wsSend(ws, { type: 'password_changed', success: false, message: strength.message });
  }

  // 原子封装（revokeAllTokens 内部顺序：先写空 tokens.json → 再写新 hash → 签新 token 落盘）
  // 任意点崩溃都不会出现"密码已改但旧 token 仍可用"
  const newHash = { ...authStore.hashPassword(newPassword), mustChange: false, version: 2 };
  const { tokenMap, newToken } = authStore.revokeAllTokens({
    newHashConfig: newHash,
    issueNewForConnection: true,
  });
  // revokeAllTokens 返回 Map<digest, tokenRecord>；tokenMemory 期望 Map<digest, { record, lastActive }>
  tokenMemory = new Map();
  for (const [digest, rec] of tokenMap) {
    tokenMemory.set(digest, { record: rec, lastActive: Date.now() });
  }
  authConfig = newHash;
  // 踢掉所有其他已认证连接：已建立的 WS 即使 token 失效，认证位仍开着，必须主动 close
  // 客户端会自动重连，重连时旧 token 已失效 → session_expired → 跳登录页
  // 先置 _ccwebAuthed=false 拦截 close race：close 前已入队的事件不再处理
  for (const client of wss.clients) {
    if (client !== ws && client._ccwebAuthed && client.readyState === 1) {
      client._ccwebAuthed = false;
      try { client.close(); } catch {}
    }
  }
  plog('INFO', 'password_changed', {});

  wsSend(ws, { type: 'password_changed', success: true, token: newToken.token, message: '密码修改成功' });
}

// === Model Config Handler ===
function handleSaveModelConfig(ws, newConfig) {
  if (!newConfig || !['local', 'custom'].includes(newConfig.mode)) {
    return wsSend(ws, { type: 'error', message: '无效的模型配置' });
  }
  const current = loadModelConfig();
  const merged = {
    mode: newConfig.mode,
    activeTemplate: newConfig.activeTemplate || '',
    templates: [],
    localSnapshot: newConfig.localSnapshot || current.localSnapshot || {},
  };

  // Merge templates: keep existing secrets if masked
  const newTemplates = Array.isArray(newConfig.templates) ? newConfig.templates : [];
  const oldTemplates = Array.isArray(current.templates) ? current.templates : [];
  for (const nt of newTemplates) {
    if (!nt.name || !nt.name.trim()) continue;
    const old = oldTemplates.find(t => t.name === nt.name);
    merged.templates.push({
      name: nt.name.trim(),
      apiKey: (nt.apiKey && !nt.apiKey.includes('****')) ? nt.apiKey : (old?.apiKey || ''),
      apiBase: nt.apiBase || '',
      defaultModel: nt.defaultModel || '',
      opusModel: nt.opusModel || '',
      sonnetModel: nt.sonnetModel || '',
      haikuModel: nt.haikuModel || '',
    });
  }

  saveModelConfig(merged);

  // Re-apply at runtime (mutate in-place to preserve agent-runtime closure reference)
  MODEL_MAP.opus = 'claude-opus-4-6';
  MODEL_MAP.sonnet = 'claude-sonnet-4-6';
  MODEL_MAP.haiku = 'claude-haiku-4-5-20251001';
  applyModelConfig();
  // custom mode: write to ~/.claude/settings.json immediately on save
  if (merged.mode === 'custom' && merged.activeTemplate) {
    const tpl = merged.templates.find(t => t.name === merged.activeTemplate);
    if (tpl) applyCustomTemplateToSettings(tpl);
  }

  // Remap ALL Claude sessions' model to current runtime MODEL_MAP values.
  // Build reverse map from BOTH pre-save and post-save template model names:
  // - current.templates: identifies sessions created under old model names (including edited/renamed)
  // - merged.templates: keeps post-save model names in the lookup as well
  // Include both raw and [1m]-suffixed keys: applyModelConfig() appends [1m] to
  // opus/sonnet when storing into session.model, so we need both forms to match.
  const modelToTier = new Map();
  const lookupTemplates = [
    ...(Array.isArray(current.templates) ? current.templates : []),
    ...(Array.isArray(merged.templates) ? merged.templates : []),
  ];
  for (const tpl of lookupTemplates) {
    if (tpl.opusModel) {
      modelToTier.set(tpl.opusModel, 'opus');
      if (!tpl.opusModel.endsWith('[1m]')) modelToTier.set(tpl.opusModel + '[1m]', 'opus');
    }
    if (tpl.sonnetModel) {
      modelToTier.set(tpl.sonnetModel, 'sonnet');
      if (!tpl.sonnetModel.endsWith('[1m]')) modelToTier.set(tpl.sonnetModel + '[1m]', 'sonnet');
    }
    if (tpl.haikuModel) modelToTier.set(tpl.haikuModel, 'haiku');
  }
  try {
    for (const file of fs.readdirSync(SESSIONS_DIR)) {
      if (!file.endsWith('.json')) continue;
      const sessionId = file.slice(0, -5);
      try {
        const session = loadSession(sessionId);
        if (!session?.model || !isClaudeSession(session)) continue;
        const tier = modelToTier.get(session.model);
        if (tier && MODEL_MAP[tier] !== session.model) {
          session.model = MODEL_MAP[tier];
          // 不刷新 updated：模型配置变更不应改变会话"最后活跃"时间（避免批量污染会话列表时间戳）
          saveSession(session);
        }
      } catch {}
    }
  } catch {}

  plog('INFO', 'model_config_saved', { mode: merged.mode, activeTemplate: merged.activeTemplate });
  wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '模型配置已保存' });
}

function handleSaveCodexConfig(ws, newConfig) {
  if (!newConfig || typeof newConfig !== 'object') {
    return wsSend(ws, { type: 'error', message: '无效的 Codex 配置' });
  }
  const current = loadCodexConfig();
  const newProfiles = Array.isArray(newConfig.profiles) ? newConfig.profiles : [];
  const oldProfiles = Array.isArray(current.profiles) ? current.profiles : [];
  const mergedProfiles = [];
  for (const profile of newProfiles) {
    const name = String(profile?.name || '').trim();
    if (!name) continue;
    const old = oldProfiles.find((item) => item.name === name);
    const rawApiKey = String(profile?.apiKey || '');
    const rawModel = String(profile?.model || '').trim();
    const mergedModel = rawModel || String(old?.model || '').trim();
    const incomingModels = Array.isArray(profile?.models) ? profile.models : null;
    const mergedModelsSource = incomingModels && incomingModels.length > 0 ? incomingModels : old?.models;
    mergedProfiles.push({
      name,
      apiKey: rawApiKey && !rawApiKey.includes('****') ? rawApiKey : (old?.apiKey || ''),
      apiBase: String(profile?.apiBase || '').trim(),
      model: mergedModel,
      models: normalizeCodexModelList(
        mergedModelsSource,
        mergedModel,
      ),
    });
  }
  const requestedSearch = !!newConfig.enableSearch;
  const merged = {
    mode: newConfig.mode === 'custom' ? 'custom' : 'local',
    activeProfile: String(newConfig.activeProfile || '').trim(),
    gateway: normalizeGateway(newConfig.gateway),
    profiles: mergedProfiles,
    enableSearch: false,
    supportsSearch: false,
    storedEnableSearch: requestedSearch,
    localSnapshot: newConfig.localSnapshot || current.localSnapshot || {},
  };
  if (merged.mode === 'custom' && merged.profiles.length > 0 && !merged.profiles.some((profile) => profile.name === merged.activeProfile)) {
    merged.activeProfile = merged.profiles[0].name;
  }
  saveCodexConfig(merged);
  const nextDefaultModel = resolveDefaultCodexModel();
  if (nextDefaultModel) {
    try {
      for (const file of fs.readdirSync(SESSIONS_DIR)) {
        if (!file.endsWith('.json')) continue;
        const sessionId = file.slice(0, -5);
        try {
          const session = loadSession(sessionId);
          if (!session || getSessionAgent(session) !== 'codex') continue;
          session.model = nextDefaultModel;
          // 模型重映射不改 updated（保存配置不应刷新会话"最后活跃时间"，与 Claude 侧重映射一致）
          saveSession(session);
        } catch {}
      }
    } catch {}
  }
  plog('INFO', 'codex_config_saved', {
    mode: merged.mode,
    activeProfile: merged.activeProfile || null,
    gateway: merged.gateway,
    profileCount: merged.profiles.length,
    defaultModel: nextDefaultModel || null,
    enableSearchRequested: requestedSearch,
    enableSearchEffective: false,
  });
  wsSend(ws, { type: 'codex_config', config: getCodexConfigMasked() });
  wsSend(ws, {
    type: 'system_message',
    message: requestedSearch
      ? 'Codex 配置已保存。当前 cc-web 的 Codex exec 路径暂未接入 Web Search，已自动忽略该开关。'
      : 'Codex 配置已保存',
  });
}

// 模型选择器要按当前会话实际走的网关过滤：带 sessionId 时按该会话的会话级网关、
// 缺省回落全局配置；没带就按全局配置。custom 模板/Profile 不走内置网关，返回 null。
function resolveModelCatalogRoute(agent, msg = {}) {
  const session = msg?.sessionId ? loadSession(msg.sessionId) : null;
  const targetAgent = normalizeAgent(agent || (session ? getSessionAgent(session) : 'claude'));
  if (targetAgent === 'agy') return { agent: targetAgent, upstream: '' };
  if (targetAgent === 'claude' && loadModelConfig().mode === 'custom') {
    return { agent: targetAgent, upstream: '' };
  }
  if (targetAgent === 'codex' && loadCodexConfig().mode === 'custom') {
    return { agent: targetAgent, upstream: '' };
  }
  const gateway = String(msg?.gateway || '').trim()
    || (session ? (session.gateway || session.codexGateway) : '')
    || loadCodexConfig().gateway;
  return { agent: targetAgent, upstream: gatewayParts(gateway).upstream };
}

// 把可选模型推给前端，供 /model 选择器动态渲染。
// 全集仍是终端 /model 的同源列表（settings.json 登记项 + 三个别名槽位；Codex 是 catalog），
// 再用当前会话网关的 /v1/models 筛选，只显示该网关支持的模型。网关查询失败（null）时不过滤。
// codexModels 是 Codex agent 专用的候选，与 claude 的列表互不影响。
async function handleListModels(ws, msg = {}) {
  // ~/.claude/settings.json can change while the process is running. Refresh
  // slots on every request so /model never shows the startup snapshot.
  applyModelConfig();
  const requestedAgent = msg?.agent ? normalizeAgent(msg.agent) : '';
  const route = resolveModelCatalogRoute(requestedAgent, msg);
  const shouldQueryAgy = !requestedAgent || requestedAgent === 'agy';
  const picker = loadClaudePickerModels();
  const [gateway, agyModels] = await Promise.all([
    route.upstream ? fetchGatewayModels(route.upstream) : Promise.resolve(null),
    shouldQueryAgy ? loadAgyModelOptions() : Promise.resolve(getCachedAgyCatalogModels()),
  ]);
  const codexModels = await loadCodexModelOptions(gateway);
  const agyDefaultModel = agyModels[0]?.value || '';
  // 槽位对应的真实模型名（保留 [1m] 等完整变体后缀，避免去重失效与显示不一致）
  const allAliasModels = {};
  for (const [k, v] of Object.entries(MODEL_MAP)) allAliasModels[k] = String(v);
  const slotted = new Set(Object.values(allAliasModels));
  const supports = (model) => !gateway || gatewayModelMatches(model, gateway);
  // 网关不支持的槽位和登记项都不再显示，选择器里只留当前网关实际可用的；
  // aliasModels 仍给全量映射，徽标显示当前模型真实名时不受候选过滤影响。
  const visibleAliases = Object.keys(allAliasModels).filter((k) => supports(allAliasModels[k]));
  const models = picker.length > 0
    ? picker.filter((o) => !slotted.has(o.value) && supports(o.value))
    : [];
  wsSend(ws, {
    type: 'model_options',
    seq: msg?.seq,
    gateway: route.upstream || '',
    filtered: Boolean(gateway),
    models,
    codexModels,
    agyModels,
    agyFamilies: buildAgyFamilies(agyModels),
    agyDefaultModel,
    agyEfforts: AGY_EFFORT_LEVELS,
    agyModelsQueried: shouldQueryAgy,
    aliases: visibleAliases,
    aliasModels: allAliasModels,
    efforts: CLAUDE_EFFORT_LEVELS,
    source: picker.length > 0 ? 'settings' : (gateway ? 'gateway' : 'fallback'),
  });
}

// === Local Config Snapshot Handlers ===
function handleReadClaudeLocalConfig(ws) {
  let settings = {};
  let sourceFound = false;
  try {
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8'));
      sourceFound = true;
    }
  } catch {}
  const env = settings.env || {};
  const config = {
    apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '',
    apiBase: env.ANTHROPIC_BASE_URL || '',
    defaultModel: env.ANTHROPIC_MODEL || '',
    opusModel: env.ANTHROPIC_DEFAULT_OPUS_MODEL || '',
    sonnetModel: env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
    haikuModel: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
  };
  wsSend(ws, { type: 'claude_local_config', config, sourceFound });
}

function handleReadCodexLocalConfig(ws) {
  const { config, sourceFound, hasApiKey } = readCodexLocalConfigSnapshot();
  const result = { type: 'codex_local_config', config, sourceFound, hasApiKey };
  if (!hasApiKey) result.warning = '本机使用登录态认证，未检测到 API Key';
  wsSend(ws, result);
}

function handleSaveLocalSnapshot(ws, msg) {
  const config = loadModelConfig();
  config.localSnapshot = msg.snapshot || {};
  saveModelConfig(config);
  wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '本地配置快照已保存' });
}

function handleRestoreClaudeLocalSnapshot(ws) {
  const config = loadModelConfig();
  const snapshot = config.localSnapshot;
  if (!snapshot || Object.keys(snapshot).length === 0) {
    return wsSend(ws, { type: 'error', message: '没有已保存的本地配置快照' });
  }
  applyCustomTemplateToSettings(snapshot);
  // Switch to local mode after restore
  config.mode = 'local';
  config.activeTemplate = '';
  saveModelConfig(config);
  // Reset MODEL_MAP to local defaults
  MODEL_MAP.opus = 'claude-opus-4-6';
  MODEL_MAP.sonnet = 'claude-sonnet-4-6';
  MODEL_MAP.haiku = 'claude-haiku-4-5-20251001';
  applyModelConfig();
  wsSend(ws, { type: 'model_config', config: getModelConfigMasked() });
  wsSend(ws, { type: 'system_message', message: '已恢复本地配置快照到 ~/.claude/settings.json' });
}

// === Fetch Upstream Models ===
function handleFetchModels(ws, msg) {
  const { apiBase, apiKey, modelsEndpoint } = msg;
  if (!apiBase || !apiKey) {
    return wsSend(ws, { type: 'fetch_models_result', success: false, message: '需要填写 API Base 和 API Key' });
  }
  // Build URL: apiBase + modelsEndpoint (default /v1/models)
  let base = apiBase.replace(/\/+$/, '');
  const endpoint = modelsEndpoint || '/v1/models';
  const fullUrl = base + endpoint;

  let parsed;
  try { parsed = new URL(fullUrl); } catch {
    return wsSend(ws, { type: 'fetch_models_result', success: false, message: '无效的 URL: ' + fullUrl });
  }

  // Resolve real apiKey (if masked, look up saved config by template name or apiBase)
  let realKey = apiKey;
  if (apiKey.includes('****')) {
    const modelConfig = loadModelConfig();
    const codexConfig = loadCodexConfig();
    const savedTemplates = modelConfig.templates || [];
    const savedProfiles = codexConfig.profiles || [];
    const tpl = (msg.templateName && savedTemplates.find((t) => t.name === msg.templateName))
      || savedTemplates.find((t) => t.apiBase && t.apiBase.replace(/\/+$/, '') === base)
      || null;
    const profile = (msg.profileName && savedProfiles.find((p) => p.name === msg.profileName))
      || savedProfiles.find((p) => p.apiBase && p.apiBase.replace(/\/+$/, '') === base)
      || null;
    if (tpl?.apiKey && !tpl.apiKey.includes('****')) realKey = tpl.apiKey;
    else if (profile?.apiKey && !profile.apiKey.includes('****')) realKey = profile.apiKey;
    else return wsSend(ws, { type: 'fetch_models_result', success: false, message: 'API Key 已脱敏，请重新输入完整 Key' });
  }

  const mod = parsed.protocol === 'https:' ? require('https') : require('http');
  const reqOptions = {
    method: 'GET',
    headers: { 'Authorization': `Bearer ${realKey}` },
    timeout: 15000,
  };

  const req = mod.request(parsed, reqOptions, (res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      if (res.statusCode !== 200) {
        return wsSend(ws, { type: 'fetch_models_result', success: false, message: `HTTP ${res.statusCode}: ${body.slice(0, 200)}` });
      }
      try {
        const json = JSON.parse(body);
        const models = (json.data || json.models || []).map(m => typeof m === 'string' ? m : m.id || m.name || '').filter(Boolean).sort();
        wsSend(ws, { type: 'fetch_models_result', success: true, models });
      } catch (e) {
        wsSend(ws, { type: 'fetch_models_result', success: false, message: '解析响应失败: ' + e.message });
      }
    });
  });

  req.on('error', (e) => {
    wsSend(ws, { type: 'fetch_models_result', success: false, message: '请求失败: ' + e.message });
  });
  req.on('timeout', () => {
    req.destroy();
    wsSend(ws, { type: 'fetch_models_result', success: false, message: '请求超时 (15s)' });
  });
  req.end();
}

// === Slash Command Handler ===
/**
 * 斜杠命令分发器（/clear /mode /model /cost /compact /init /github /ssh /help）。
 *
 * 注意：/goal 不走此 switch，由 handleMessage 独立处理。
 * 各命令行号与行为见 docs/PROTOCOL.md "斜杠命令"。
 *
 * @param {object} ws
 * @param {string} text - 用户输入的完整命令字符串
 * @param {string} sessionId
 * @param {'claude'|'codex'} fallbackAgent - session 不存在时的回退 agent
 */
async function handleSlashCommand(ws, text, sessionId, fallbackAgent) {
  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  let session = sessionId ? loadSession(sessionId) : null;
  const agent = session ? getSessionAgent(session) : normalizeAgent(fallbackAgent);

  // 带任务指令的命令（/github /cf /ssh /loop）留痕到会话历史：命令后跟用户的具体任务，
  // 不显示会造成回看时无法理解。/goal 走普通消息路径已留痕；纯命令（/clear /compact 等）不留。
  if (session && /^(?:\/github|\/cf|\/ssh|\/loop)$/.test(cmd)) {
    session.messages.push({ role: 'user', content: text, timestamp: new Date().toISOString() });
    session.updated = new Date().toISOString();
    saveSession(session);
  }

  switch (cmd) {
    case '/clear': {
      if (session) {
        // 先取消还在等启动的请求，再清上下文：取消动作只标记 token，
        // 具体收尾由该请求自己的检查点完成。
        cancelPendingRunsForSession(session.id);
        // /clear 清空上下文，压缩/重放链里保存的仍是清空前的消息；留着的话，
        // 清空后新消息完成时会按旧标记把清空前的提示再发一遍。
        pendingCompactRetries.delete(session.id);
        pendingSlashCommands.delete(session.id);
        preemptCompactGuard.delete(session.id);
        autoCompactReplayCounts.delete(session.id);
        midRunCompactCounts.delete(session.id);
        stopSessionLoop(session.id);
        session.loop = null;
        if (activeProcesses.has(sessionId)) {
          const entry = activeProcesses.get(sessionId);
          killProcess(entry.pid);
          if (entry.tailer) entry.tailer.stop();
          activeProcesses.delete(sessionId);
          cleanRunDir(sessionId);
        }
        session.messages = [];
        clearRuntimeSessionId(session);
        session.claudeApiDurationBaselineMs = null;
        session.lastTurnStats = null;
        session.agyContextUsage = null;
        session.updated = new Date().toISOString();
        saveSession(session);
        wsSend(ws, {
          type: 'session_info',
          sessionId: session.id,
          messages: [],
          title: session.title,
          mode: session.permissionMode || 'yolo',
          model: sessionModelLabel(session),
          effort: session.effort || '',
          agent: getSessionAgent(session),
          // 会话级 Codex 网关（原始值，空表示该会话未单独指定，取值口径见前端 updateGatewayBadge）
          codexGateway: session.codexGateway || '',
          cwd: session.cwd || null,
          totalCost: session.totalCost || 0,
          totalUsage: session.totalUsage || null,
          lastTurnStats: session.lastTurnStats || null,
          contextUsage: getSessionContextUsage(session, null),
          taskMode: session.taskMode || 'local',
          sshHostId: session.sshHostId || '',
          remoteCwd: session.remoteCwd || '',
        });
      }
      wsSend(ws, { type: 'system_message', message: '会话已清除，上下文已重置。' });
      break;
    }

    case '/loop': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先创建或进入一个会话，再设置 /loop。' });
        break;
      }
      const loopArgument = String(parts[1] || '').toLowerCase();
      if (loopArgument === 'off' || loopArgument === 'clear') {
        const wasActive = !!session.loop;
        stopSessionLoop(session.id);
        session.loop = null;
        session.updated = new Date().toISOString();
        saveSession(session);
        wsSend(ws, { type: 'system_message', message: wasActive ? '已停止当前会话的 /loop。' : '当前会话没有运行中的 /loop。' });
        break;
      }
      const intervalMs = parseLoopInterval(parts[1]);
      const prompt = text.replace(/^\/loop\s+\S+\s*/i, '').trim();
      if (!intervalMs || !prompt) {
        wsSend(ws, { type: 'system_message', message: '用法: /loop <间隔> <提示>，间隔支持 s、m、h（1s–24h）。例如: /loop 10m 检查测试状态并继续完成剩余工作。\n用 /loop off 停止。' });
        break;
      }
      session.loop = {
        intervalMs,
        prompt,
        nextRunAt: new Date(Date.now() + intervalMs).toISOString(),
      };
      session.updated = new Date().toISOString();
      saveSession(session);
      scheduleSessionLoop(session.id);
      wsSend(ws, { type: 'system_message', message: `已设置 /loop：每 ${formatLoopInterval(intervalMs)} 执行一次“${prompt}”。任务运行中时会跳过本轮；用 /loop off 停止。` });
      break;
    }

    case '/model': {
      // Resolve aliases from the current settings/model config, not startup state.
      if (agent === 'claude') applyModelConfig();
      const modelInput = parts[1];
      if (agent === 'codex') {
        if (!modelInput) {
          const current = session?.model || resolveDefaultCodexModel() || '配置默认模型';
          wsSend(ws, { type: 'system_message', message: `当前 Codex 模型: ${current}\n用法: /model <模型名>` });
        } else {
          if (session) {
            session.model = modelInput;
            session.updated = new Date().toISOString();
            saveSession(session);
          }
          wsSend(ws, { type: 'model_changed', model: modelInput, sessionId: session?.id || '', agent });
          wsSend(ws, { type: 'system_message', message: `Codex 模型已切换为: ${modelInput}` });
        }
      } else if (agent === 'agy') {
        if (!modelInput) {
          // 只读展示：用已缓存的目录，不为一句提示阻塞 `agy models` 子进程。
          const current = session?.model || resolveDefaultAgyModel() || '默认模型';
          const currentEffort = splitAgyModelSpec(current).effort
            || (AGY_EFFORT_LEVELS.includes(String(session?.effort || '')) ? session.effort : '');
          wsSend(ws, {
            type: 'system_message',
            message: `当前 Antigravity 模型: ${current}（effort: ${currentEffort || '默认'}）\n`
              + `用法: /model <模型名> [effort]，可选: ${AGY_EFFORT_LEVELS.join(', ')}`,
          });
        } else {
          const effortArg = parts[2] ? parts[2].toLowerCase() : '';
          // 'default' 对 agy 没有"不传"的含义，归一到模型目录里每个模型都有的 medium 档。
          const normalizedEffort = effortArg === 'default' ? 'medium' : effortArg;
          if (normalizedEffort && !AGY_EFFORT_LEVELS.includes(normalizedEffort)) {
            wsSend(ws, {
              type: 'system_message',
              message: `无效 effort: ${parts[2]}\n可选: ${AGY_EFFORT_LEVELS.join(', ')}, default`,
            });
            break;
          }
          // 目录只用于校验和提示，且只读缓存，绝不能 await：session 是函数入口加载的旧对象，
          // 等待期间用户可能已完成一轮对话，返回后整份写回会把那一轮覆盖掉。
          const catalog = getCachedAgyCatalogModels();
          const spec = splitAgyModelSpec(modelInput);
          const familyTiers = catalog
            .map((m) => splitAgyModelSpec(m.value))
            .filter((s) => s.base === spec.base && s.effort)
            .map((s) => s.effort);
          const knownNonTiered = catalog.some((m) => m.value === modelInput && !splitAgyModelSpec(m.value).effort);
          const isTieredFamily = familyTiers.length > 0 || (!knownNonTiered && AGY_TIERED_FAMILY_RE.test(spec.base));
          let nextModel = modelInput;
          let nextEffort = '';
          if (isTieredFamily) {
            if (familyTiers.length > 0) {
              // 模型与 effort 分开配置，落盘前合成目录里实际存在的合法模型 ID。
              const desired = normalizedEffort
                || spec.effort
                || (AGY_EFFORT_LEVELS.includes(String(session?.effort || '')) ? session.effort : '')
                || (familyTiers.includes('medium') ? 'medium' : familyTiers[0]);
              const chosen = familyTiers.includes(desired)
                ? desired
                : (spec.effort && familyTiers.includes(spec.effort) ? spec.effort : familyTiers[0]);
              nextEffort = chosen;
              nextModel = `${spec.base}-${chosen}`;
              if (desired !== chosen) {
                wsSend(ws, {
                  type: 'system_message',
                  message: `${spec.base} 不支持 effort: ${desired}，已改用 ${chosen}\n可选: ${familyTiers.join(', ')}`,
                });
              }
            } else {
              // 目录里没有这个 family：按手动输入处理，不裁剪档位。
              nextEffort = normalizedEffort || spec.effort;
              nextModel = normalizedEffort ? `${spec.base}-${normalizedEffort}` : modelInput;
              if (catalog.length > 0) {
                const knownIds = catalog.map((m) => m.value).slice(0, 8).join(', ');
                wsSend(ws, {
                  type: 'system_message',
                  message: `提示：模型 "${modelInput}" 不在当前 Antigravity 可用列表（${knownIds}）中，仍按该模型设置；若执行失败请使用 /model 切换回可用模型。`,
                });
              }
            }
          } else {
            const known = catalog.some((m) => m.value === modelInput);
            // Orchestrator 这类模型没有档位后缀，不保留 effort；未知手动模型维持原行为。
            nextEffort = (catalog.length > 0 && known) ? '' : (normalizedEffort || spec.effort);
            if (catalog.length > 0 && !known) {
              const knownIds = catalog.map((m) => m.value).slice(0, 8).join(', ');
              wsSend(ws, {
                type: 'system_message',
                message: `提示：模型 "${modelInput}" 不在当前 Antigravity 可用列表（${knownIds}）中，仍按该模型设置；若执行失败请使用 /model 切换回可用模型。`,
              });
            }
          }
          if (session) {
            session.model = nextModel;
            session.effort = nextEffort;
            session.updated = new Date().toISOString();
            saveSession(session);
            wsSend(ws, {
              type: 'context_usage',
              sessionId: session.id,
              contextUsage: getSessionContextUsage(session, activeProcesses.get(session.id) || null),
            });
            maybeRefreshAgyContextUsage(session);
          }
          const effLabel = nextEffort || '默认';
          wsSend(ws, { type: 'model_changed', model: nextModel, effort: nextEffort, sessionId: session?.id || '', agent });
          wsSend(ws, {
            type: 'system_message',
            message: `Antigravity 模型已切换为: ${nextModel}（effort: ${effLabel}）`,
          });
        }
      } else if (!modelInput) {
        const current = session?.model ? modelShortName(session.model) || session.model : 'opus (默认)';
        wsSend(ws, {
          type: 'system_message',
          message: `当前模型: ${current}（effort: ${session?.effort || '默认'}）\n`
            + `别名: ${Object.keys(MODEL_MAP).join(', ')}\n`
            + `也可直接填网关模型名，或用 /model <模型> <effort> 一次设定`,
        });
      } else {
        const modelKey = modelInput.toLowerCase();
        const aliased = MODEL_MAP[modelKey];
        // 别名也要按解析后的真实模型校验，避免切换成功后才在上游报
        // model_not_found。网关列表不可用时放行，避免暂时不可达阻塞切换。
        const model = aliased || modelInput;
        let modelCheck = await validateClaudeModelForRoute(session, model);
        // validateClaudeModelForRoute 会 await 网关模型列表，入口加载的 session 可能已过期。
        // 重新加载后只更新 model / effort，避免把等待期间完成的轮次整份写回覆盖。
        let latestSession = sessionId ? loadSession(sessionId) : null;
        // 等待期间会话可能已被删除；目标不存在时不能回成功，否则前端会把
        // 当前页的模型徽标改成一个根本没保存的模型。
        if (sessionId && !latestSession) {
          wsSend(ws, { type: 'system_message', message: '目标会话已不存在，模型未切换。' });
          break;
        }
        // 校验用的是入口 session 的网关；等待期间网关被切换的话，旧网关的结论
        // （通过或拒绝都算）不能套到新网关，需要按新网关重新确认。
        // 典型场景：llmproxy 拒绝的模型在用户切到的 APIRouter 里可用。
        const validatedGateway = modelCheck.route?.gateway || '';
        if (latestSession && resolveClaudeRoute(latestSession).gateway !== validatedGateway) {
          modelCheck = await validateClaudeModelForRoute(latestSession, model);
          const confirmed = sessionId ? loadSession(sessionId) : null;
          if (sessionId && !confirmed) {
            wsSend(ws, { type: 'system_message', message: '目标会话已不存在，模型未切换。' });
            break;
          }
          if (confirmed && resolveClaudeRoute(confirmed).gateway !== (modelCheck.route?.gateway || '')) {
            wsSend(ws, { type: 'system_message', message: '会话网关刚刚发生变化，模型未切换，请重试。' });
            break;
          }
          latestSession = confirmed;
        }
        if (!modelCheck.ok) {
          const aliasPrefix = aliased ? `别名 ${modelKey} 对应模型 ${model}。\n` : '';
          wsSend(ws, { type: 'system_message', message: aliasPrefix + modelCheck.message });
          break;
        }
        if (modelCheck.unknown && !isClaudePickerModel(model)) {
          wsSend(ws, {
            type: 'system_message',
            message: `暂时无法从 ${modelCheck.route.upstream} 获取模型列表，无法确认 ${model} 是否可用。本次仍按该模型设置；若上游返回 model_not_found，请切换网关或模型。`,
          });
        }
        // 可选的第二个参数：effort，实现一次性设定模型与思考强度。
        // 'default' 是清除哨兵，表示不传 --effort、交回 CLI 默认。
        const effortInput = parts[2] ? parts[2].toLowerCase() : '';
        if (effortInput && effortInput !== 'default' && !CLAUDE_EFFORT_LEVELS.includes(effortInput)) {
          wsSend(ws, {
            type: 'system_message',
            message: `无效 effort: ${parts[2]}\n可选: ${CLAUDE_EFFORT_LEVELS.join(', ')}, default`,
          });
          break;
        }
        if (latestSession) {
          latestSession.model = model;
          if (effortInput === 'default') latestSession.effort = '';
          else if (effortInput) latestSession.effort = effortInput;
          latestSession.updated = new Date().toISOString();
          saveSession(latestSession);
          wsSend(ws, {
            type: 'context_usage',
            sessionId: latestSession.id,
            contextUsage: getSessionContextUsage(latestSession, activeProcesses.get(latestSession.id) || null),
          });
        }
        const label = aliased ? modelKey : model;
        // 保存后以 latestSession.effort 为准，'default' 已被归一化成空串
        const effLabel = latestSession?.effort || '默认';
        wsSend(ws, { type: 'model_changed', model: label, effort: latestSession?.effort || '', sessionId: latestSession?.id || '', agent });
        wsSend(ws, {
          type: 'system_message',
          message: `模型已切换为: ${label}（effort: ${effLabel}）`,
        });
      }
      break;
    }

    case '/effort': {
      // Codex 的思考强度编码在模型名后缀里（如 gpt-5.4(high)），由 /model 统一处理
      if (agent === 'codex') {
        const cur = splitCodexModelSpec(session?.model || '').reasoning || '默认';
        wsSend(ws, {
          type: 'system_message',
          message: `Codex 的思考强度随模型一起设定（形如 gpt-5.5(high)）。\n当前: ${cur}\n请使用 /model 选择。`,
        });
        break;
      }
      if (agent === 'agy') {
        // agy 的档位只能存在于模型 ID 后缀里，切换 effort 实际是换同 family 的模型。
        const currentModel = String(session?.model || '').trim() || resolveDefaultAgyModel() || '';
        const spec = splitAgyModelSpec(currentModel);
        const catalog = getCachedAgyCatalogModels();
        const tiers = catalog
          .map((m) => splitAgyModelSpec(m.value))
          .filter((s) => s.base === spec.base && s.effort)
          .map((s) => s.effort);
        const knownNonTiered = catalog.some((m) => m.value === currentModel && !splitAgyModelSpec(m.value).effort);
        const isTieredFamily = tiers.length > 0 || (!knownNonTiered && AGY_TIERED_FAMILY_RE.test(spec.base));
        const effortArg = parts[1] ? parts[1].toLowerCase() : '';
        if (!effortArg) {
          wsSend(ws, {
            type: 'system_message',
            message: `当前 effort: ${spec.effort || 'medium（模型默认）'}\n`
              + `可选: ${(tiers.length > 0 ? tiers : AGY_EFFORT_LEVELS).join(', ')}`,
          });
          break;
        }
        const normalizedEffort = effortArg === 'default' ? 'medium' : effortArg;
        if (!AGY_EFFORT_LEVELS.includes(normalizedEffort)) {
          wsSend(ws, {
            type: 'system_message',
            message: `无效 effort: ${parts[1]}\n可选: ${AGY_EFFORT_LEVELS.join(', ')}`,
          });
          break;
        }
        if (!isTieredFamily) {
          wsSend(ws, {
            type: 'system_message',
            message: '当前 Antigravity 模型不支持单独设置 effort，请用 /model 选择带档位的模型。',
          });
          break;
        }
        const chosen = tiers.length > 0 && !tiers.includes(normalizedEffort)
          ? (spec.effort && tiers.includes(spec.effort) ? spec.effort : tiers[0])
          : normalizedEffort;
        const nextModel = `${spec.base}-${chosen}`;
        if (session) {
          session.model = nextModel;
          session.effort = chosen;
          session.updated = new Date().toISOString();
          saveSession(session);
          wsSend(ws, {
            type: 'context_usage',
            sessionId: session.id,
            contextUsage: getSessionContextUsage(session, activeProcesses.get(session.id) || null),
          });
          maybeRefreshAgyContextUsage(session);
        }
        wsSend(ws, { type: 'model_changed', model: nextModel, effort: chosen, sessionId: session?.id || '', agent });
        wsSend(ws, {
          type: 'system_message',
          message: chosen === normalizedEffort
            ? `effort 已切换为: ${chosen}（模型 ${nextModel}）`
            : `${spec.base} 不支持 effort: ${normalizedEffort}，已保持 ${chosen}\n可选: ${tiers.join(', ')}`,
        });
        break;
      }
      const effortInput = parts[1] ? parts[1].toLowerCase() : '';
      if (!effortInput) {
        wsSend(ws, {
          type: 'system_message',
          message: `当前 effort: ${session?.effort || '默认（未指定，由 CLI 决定）'}\n可选: ${CLAUDE_EFFORT_LEVELS.join(', ')}, default（恢复默认）`,
        });
        break;
      }
      // 'default' 是清除哨兵：恢复成不传 --effort
      const isReset = effortInput === 'default';
      if (!isReset && !CLAUDE_EFFORT_LEVELS.includes(effortInput)) {
        wsSend(ws, {
          type: 'system_message',
          message: `无效 effort: ${parts[1]}\n可选: ${CLAUDE_EFFORT_LEVELS.join(', ')}, default`,
        });
        break;
      }
      if (session) {
        session.effort = isReset ? '' : effortInput;
        session.updated = new Date().toISOString();
        saveSession(session);
      }
      wsSend(ws, { type: 'effort_changed', effort: isReset ? '' : effortInput, sessionId: session?.id || '', agent });
      wsSend(ws, {
        type: 'system_message',
        message: isReset ? 'effort 已恢复默认（不传 --effort）' : `effort 已切换为: ${effortInput}`,
      });
      break;
    }

    case '/cost': {
      if (usesTokenUsageAccounting(agent)) {
        const usage = session?.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
        wsSend(ws, {
          type: 'system_message',
          message: `当前会话累计 Token: 输入 ${usage.inputTokens}，缓存 ${usage.cachedInputTokens}，输出 ${usage.outputTokens}`,
        });
      } else {
        const cost = session?.totalCost || 0;
        wsSend(ws, { type: 'system_message', message: `当前会话累计费用: $${cost.toFixed(4)}` });
      }
      break;
    }

    case '/compact': {
      if (!supportsNativeSlashCompact(agent)) {
        wsSend(ws, {
          type: 'system_message',
          message: 'Antigravity CLI 非交互模式暂不支持手动 `/compact`，其运行时会在内部自动管理上下文；若需彻底清空历史请新建会话或使用 `/clear`。',
        });
        break;
      }
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '当前没有可压缩的会话。请先进入一个已进行过对话的会话后再执行 /compact。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止，再执行 /compact。' });
        break;
      }
      const runtimeId = getRuntimeSessionId(session);
      if (!runtimeId) {
        wsSend(ws, {
          type: 'system_message',
          message: `当前会话尚未建立 ${getAgentLabel(agent)} 上下文，暂时无需压缩。`,
        });
        break;
      }

      const compactOwnerId = nextPendingRunOwnerId();
      // 待启动检查在 handleMessage 里，同一会话可能正等模型目录。先按会话占用
      // 挡一次，避免先报「正在执行 /compact」再被拒，也避免压缩标记提前写进去。
      if (hasPendingRunForSession(session.id)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止，再执行 /compact。' });
        break;
      }
      wsSend(ws, { type: 'system_message', message: compactStartMessage(agent) });
      preemptCompactGuard.delete(session.id); // 手动 /compact 会重置水位，解除预防压缩护栏
      midRunCompactCounts.delete(session.id);
      autoCompactReplayCounts.delete(session.id);
      runAsyncWsHandler(ws, 'compact', handleMessage(
        ws,
        { text: '/compact', sessionId: session.id, mode: session.permissionMode || 'yolo' },
        { hideInHistory: true, pendingStateOwnerId: compactOwnerId, pendingSlashKind: 'compact' },
      ));
      break;
    }

    case '/init': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /init。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      wsSend(ws, { type: 'system_message', message: initStartMessage(agent) });
      const initOwnerId = nextPendingRunOwnerId();
      runAsyncWsHandler(ws, 'init', handleMessage(ws, {
        text: (agent === 'codex' || agent === 'agy') ? buildCodexInitPrompt(session.cwd, agent) : '/init',
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true, pendingStateOwnerId: initOwnerId, pendingSlashKind: 'init' }));
      break;
    }

    case '/github': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /github。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      const ghArgs = parts.slice(1).join(' ').trim() || '列出所有可用仓库';
      const ghPrompt = [
        '[系统指令]',
        '用户请求执行 GitHub 相关操作。请按以下步骤执行：',
        `1. 使用 Read 工具读取 ${DEV_CONFIG_PATH} 获取 GitHub token 和仓库信息`,
        '2. 根据用户的自然语言指令匹配对应的仓库（按 name 或 notes 字段）',
        '3. 使用读取到的 token 进行 git 认证（可设置环境变量 GIT_TOKEN 或直接在 URL 中使用）',
        '4. 严格禁止在回复中打印、回显或引用 token 的完整内容',
        '5. 操作完成后简要报告结果',
        '',
        `用户指令：${ghArgs}`,
      ].join('\n');
      const ghOwnerId = nextPendingRunOwnerId();
      runAsyncWsHandler(ws, 'github', handleMessage(ws, {
        text: ghPrompt,
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true, pendingStateOwnerId: ghOwnerId, pendingSlashKind: 'github' }));
      break;
    }

    case '/ssh': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /ssh。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      const sshArgs = parts.slice(1).join(' ').trim() || '列出所有可用主机';
      const sshPrompt = [
        '[系统指令]',
        '用户请求执行 SSH 远程操作。请按以下步骤执行：',
        `1. 使用 Read 工具读取 ${DEV_CONFIG_PATH} 获取 SSH 主机信息`,
        '2. 根据用户的自然语言指令匹配对应的主机（按 name 或 description 字段）',
        '3. 根据主机的 authType 字段选择认证方式：',
        '   - authType 为 "key" 时：使用 ssh -i {identityFile} -p {port} {user}@{host} 连接',
        '   - authType 为 "password" 时：使用 sshpass -p {password} ssh -p {port} {user}@{host} 连接（如系统无 sshpass 可先安装）',
        '4. 严格禁止在回复中打印任何密钥或密码内容',
        '5. 操作完成后简要报告结果',
        '',
        `用户指令：${sshArgs}`,
      ].join('\n');
      const sshOwnerId = nextPendingRunOwnerId();
      runAsyncWsHandler(ws, 'ssh', handleMessage(ws, {
        text: sshPrompt,
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true, pendingStateOwnerId: sshOwnerId, pendingSlashKind: 'ssh' }));
      break;
    }

    case '/cf': {
      if (!sessionId || !session) {
        wsSend(ws, { type: 'system_message', message: '请先进入一个会话后再执行 /cf。' });
        break;
      }
      if (activeProcesses.has(sessionId)) {
        wsSend(ws, { type: 'system_message', message: '当前会话正在处理中，请先等待完成或点击停止。' });
        break;
      }
      const cfArgs = parts.slice(1).join(' ').trim();
      if (!cfArgs) {
        wsSend(ws, {
          type: 'system_message',
          message: '用法: /cf [指令]\n例如: /cf 查看 example.com 的 DNS 记录\n不带指令时将列出所有已配置的 Cloudflare 域名。',
        });
        break;
      }
      const devConfig = loadDevConfig();
      const cfToken = devConfig.cloudflare?.apiToken || '';
      if (!cfToken) {
        wsSend(ws, { type: 'system_message', message: '尚未配置 Cloudflare API Token，请先在 设置 > 开发者设置 中填写。' });
        break;
      }
      const zoneList = (devConfig.cloudflare?.zones || []).map(z => `- ${z.name}${z.notes ? `（${z.notes}）` : ''}`).join('\n') || '（未配置域名）';
      const cfPrompt = [
        '[系统指令]',
        '用户请求执行 Cloudflare 相关操作。请按以下配置与说明执行：',
        '1. API 端点: https://api.cloudflare.com/client/v4',
        `2. 认证方式: HTTP Header "Authorization: Bearer ${cfToken}"（可用 curl 调用）`,
        '3. 常用能力: zones 列表查询（GET /zones）、DNS 记录查询与增改（GET/POST/PUT /zones/{zone_id}/dns_records）、缓存清理、WAF/规则等',
        '4. 根据用户的自然语言指令匹配对应的域名（zones 配置见下方，可用 GET /zones 查询 zone_id）',
        '5. 严格禁止在回复中打印、回显或引用 API Token 的完整内容',
        '6. 操作完成后简要报告结果',
        '',
        '已配置域名:',
        zoneList,
        '',
        `用户指令：${cfArgs}`,
      ].join('\n');
      const cfOwnerId = nextPendingRunOwnerId();
      runAsyncWsHandler(ws, 'cf', handleMessage(ws, {
        text: cfPrompt,
        sessionId: session.id,
        mode: session.permissionMode || 'yolo',
      }, { hideInHistory: true, pendingStateOwnerId: cfOwnerId, pendingSlashKind: 'cf' }));
      break;
    }

		    case '/mode': {
		      const modeInput = parts[1];
		      const VALID_MODES = ['default', 'plan', 'yolo'];
		      const MODE_DESC = { default: '默认（需权限审批，受限操作）', plan: 'Plan（需确认计划后执行）', yolo: 'YOLO（跳过所有权限检查）' };
		      if (!modeInput) {
		        const cur = session?.permissionMode || 'yolo';
		        wsSend(ws, { type: 'system_message', message: `当前模式: ${MODE_DESC[cur] || cur}\n可选: default, plan, yolo` });
		      } else if (VALID_MODES.includes(modeInput.toLowerCase())) {
		        const mode = modeInput.toLowerCase();
		        if (session) {
		          session.permissionMode = mode;
		          // Mode switching should not reset runtime context (Claude/Codex both resume).
		          session.updated = new Date().toISOString();
		          saveSession(session);
		        }
		        wsSend(ws, { type: 'system_message', message: `权限模式已切换为: ${MODE_DESC[mode]}` });
		        wsSend(ws, { type: 'mode_changed', mode });
		      } else {
	        wsSend(ws, { type: 'system_message', message: `无效模式: ${modeInput}\n可选: default, plan, yolo` });
      }
      break;
    }

    case '/help': {
      const base = '可用指令:\n' +
        '/clear — 清除当前会话（含上下文）\n' +
        '/mode [模式] — 查看/切换权限模式（default, plan, yolo）\n' +
        '/cost — 查看当前会话累计统计\n' +
        '/goal <条件> — 建立并持续维护目标（Claude 原生；Codex 兼容提示）\n' +
        '/loop <间隔> <提示> — 定期执行提示（如 /loop 10m 检查测试）\n' +
        '/loop off — 停止当前会话的定期执行\n' +
        '/github [指令] — GitHub 操作（读取开发者配置后执行）\n' +
        '/ssh [指令] — SSH 远程操作（读取开发者配置后执行）\n' +
        '/cf [指令] — Cloudflare API 操作（如 /cf 查看 example.com 的 DNS 记录）\n' +
        '/help — 显示本帮助';
      let agentHelp;
      if (agent === 'codex') {
        agentHelp = base + '\n/model [名称] — 查看/切换 Codex 模型（自由输入）\n/compact — 执行 Codex /compact 压缩上下文\n/init — 分析项目并生成/更新 AGENTS.md';
      } else if (agent === 'agy') {
        agentHelp = base + '\n/model [名称] [effort] — 查看/切换 Antigravity 模型与思考强度'
          + `\n/effort [级别] — 查看/切换思考强度（${AGY_EFFORT_LEVELS.join(', ')}）`
          + '\n/init — 分析项目并生成/更新 AGENTS.md';
      } else {
        agentHelp = base + `\n/model [名称] [effort] — 查看/切换模型，可同时设定 effort（别名: ${Object.keys(MODEL_MAP).join(', ')}，或填网关模型名）`
          + `\n/effort [级别] — 查看/切换思考强度（${CLAUDE_EFFORT_LEVELS.join(', ')}）`
          + '\n/compact — 执行 Claude 原生上下文压缩（保留压缩计划并可自动续跑）\n/init — 分析项目并生成/更新 CLAUDE.md';
      }
      wsSend(ws, { type: 'system_message', message: agentHelp });
      break;
    }

    default:
      wsSend(ws, { type: 'system_message', message: `未知指令: ${cmd}\n输入 /help 查看可用指令` });
  }
}

// === Session Handlers ===
async function handleNewSession(ws, msg) {
  const rawCwd = (msg && msg.cwd) ? String(msg.cwd).trim() : '';
  // 前端生成的创建请求 id：原样带回 session_info，供前端只让这次请求接收
  // 欢迎页队列 / 提示状态；用户切页后服务端不再回包。
  const requestId = typeof msg?.requestId === 'string' ? msg.requestId.trim().slice(0, 80) : '';
  const cwd = rawCwd ? expandUserPath(rawCwd) : null;
  const agent = normalizeAgent(msg?.agent);
  const requestedMode = ['default', 'plan', 'yolo'].includes(msg?.mode) ? msg.mode : 'yolo';
  // 会话级网关由新建弹窗选择；未显式传入时按 agent 取不同的默认路由。
  const requestedGateway = String(msg?.codexGateway || '').trim();
  const codexGateway = requestedGateway
    ? normalizeGatewayForAgent(agent, requestedGateway)
    : defaultNewSessionGateway(agent);
  const taskMode = msg?.taskMode === 'remote' ? 'remote' : 'local';
  const sshHostId = String(msg?.sshHostId || '').trim();
  const remoteCwd = String(msg?.remoteCwd || '').trim();

  // 目录不存在就当场拒绝。否则会话照建，直到发第一条消息才由 spawn 报一句指向 CLI 的
  // ENOENT —— 那时错误信息里既没有 cwd 也没有线索，实际现场排查过一次，绕了很远。
  // 远程任务的 cwd 由服务端生成（下面的 hostDir），不走这条校验。
  if (cwd && taskMode !== 'remote') {
    let stat = null;
    try { stat = fs.statSync(cwd); } catch { /* 不存在 / 无权限 */ }
    if (!stat || !stat.isDirectory()) {
      const hint = cwd === rawCwd ? '' : `（输入 ${rawCwd} 展开而来）`;
      // 带上 requestId：前端只让发起这次创建的请求收尾，不能顺手清掉另一个
      // 还在等 session_info 的待建请求（否则它落成后接不到欢迎页队列）。
      return wsSend(ws, { type: 'error', requestId: requestId || undefined, message: `工作目录不存在或不是目录：${cwd}${hint}` });
    }
  }

  let resolvedCwd = cwd || ((agent === 'claude' || agent === 'agy') ? (process.env.HOME || process.env.USERPROFILE || process.cwd()) : null);
  let hostInfo = null;

  // Remote task: create host-specific directory and inject host info
  if (taskMode === 'remote' && sshHostId) {
    const devConfig = loadDevConfig();
    hostInfo = (devConfig.ssh.hosts || []).find(h => h.id === sshHostId) || null;
    if (hostInfo) {
      const hostDir = path.join(CONFIG_DIR, 'host', sshHostId);
      fs.mkdirSync(hostDir, { recursive: true });
      resolvedCwd = hostDir;
    }
  }

  const viewSeq = ws ? bumpWsViewSeq(ws) : 0;
  const id = crypto.randomUUID();
  const defaultModel = agent === 'codex'
    ? resolveDefaultCodexModel()
    : (agent === 'agy' ? await resolveDefaultAgyModelAsync() : MODEL_MAP.opus);
  const session = {
    id,
    title: 'New Chat',
    titleSource: 'prompt',
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    agent,
    claudeSessionId: null,
    codexThreadId: null,
    agyConversationId: null,
    model: defaultModel,
    codexGateway,
    permissionMode: requestedMode,
    totalCost: 0,
    totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    messages: [],
    cwd: resolvedCwd,
    taskMode,
    sshHostId: taskMode === 'remote' ? sshHostId : '',
    remoteCwd: taskMode === 'remote' ? remoteCwd : '',
  };
  saveSession(session);
  const viewStillCurrent = isWsViewCurrent(ws, viewSeq);
  if (viewStillCurrent) {
    // 摘掉本 ws 在旧进程上的挂载，语义与 handleLoadSession 的那段完全一致：
    // 缺了它，新建空白会话时旧会话的 text_delta/tool_* 会继续推到这个 ws，
    // 新会话会显示别的会话的流式内容，并被置成生成态导致消息发不出去。
    for (const [, entry] of activeProcesses) {
      if (entry.ws === ws) entry.ws = null;
    }
    stopImportedSync(ws);
    wsSessionMap.set(ws, id);
    wsSend(ws, {
      type: 'session_info',
      sessionId: id,
      requestId: requestId || undefined,
      messages: [],
      title: session.title,
      mode: session.permissionMode,
      model: sessionModelLabel(session),
      effort: session.effort || '',
      agent,
      // 会话级 Codex 网关（原始值，空表示该会话未单独指定，取值口径见前端 updateGatewayBadge）
      codexGateway: session.codexGateway || '',
      cwd: session.cwd,
      totalCost: 0,
      totalUsage: session.totalUsage,
      lastTurnStats: session.lastTurnStats || null,
      contextUsage: getSessionContextUsage(session, null),
      updated: session.updated,
      hasUnread: false,
      historyPending: false,
      isRunning: false,
      taskMode: session.taskMode,
      sshHostId: session.sshHostId,
      remoteCwd: session.remoteCwd,
    });
  }
  if (ws && ws.readyState === 1) {
    sendSessionList(ws);
  }

  // Inject initial prompt for remote sessions; if user already switched away, run in background without hijacking ws.
  if (taskMode === 'remote' && hostInfo) {
    const authType = hostInfo.authType || 'key';
    const authInfo = authType === 'password'
      ? `密码认证（密码已配置，使用 sshpass 连接）`
      : `密钥认证：${hostInfo.identityFile || '(未配置)'}`;
    const sshCmd = authType === 'password'
      ? `sshpass -p <password> ssh -p ${hostInfo.port} ${hostInfo.user}@${hostInfo.host}`
      : `ssh -i ${hostInfo.identityFile} -p ${hostInfo.port} ${hostInfo.user}@${hostInfo.host}`;
    const initPrompt = [
      '[系统上下文]',
      '当前为远程任务会话。目标主机信息：',
      `- 主机名：${hostInfo.name}`,
      `- 地址：${hostInfo.user}@${hostInfo.host}:${hostInfo.port}`,
      `- 认证方式：${authInfo}`,
      `- 远端工作目录：${remoteCwd || 'SSH 默认目录'}`,
      `本地工作目录为 ${resolvedCwd}。`,
      `连接命令：${sshCmd}`,
      '严格禁止在回复中打印任何密钥或密码内容。',
    ].join('\n');
    runAsyncWsHandler(viewStillCurrent ? ws : null, 'new_session_remote_init', handleMessage(
      viewStillCurrent ? ws : null,
      {
        text: initPrompt,
        sessionId: id,
        mode: requestedMode,
      },
      { hideInHistory: true, preserveViewSeq: true },
    ));
  }
}

function handleLoadSession(ws, sessionId) {
  const session = loadSession(sessionId);
  if (!session) {
    return wsSend(ws, { type: 'error', message: 'Session not found' });
  }
  if (getSessionAgent(session) === 'claude' && !session.cwd && session.claudeSessionId) {
    const localMeta = resolveClaudeSessionLocalMeta(session.claudeSessionId);
    if (localMeta?.cwd) {
      session.cwd = localMeta.cwd;
      if (!session.importedFrom && localMeta.projectDir) session.importedFrom = localMeta.projectDir;
      saveSession(session);
    }
  }
  // Refresh native CLI history before sending the session snapshot.
  if (!activeProcesses.has(sessionId) && !hasPendingRunForSession(sessionId)) {
    const { session: synced } = syncImportedSession(sessionId);
    if (synced) Object.assign(session, synced);
  }

  const { recentMessages, olderChunks } = splitHistoryMessages(session.messages);
  // 待启动请求的用户消息要等 spawn 前才落盘；重连或切回的新页面在这段时间里
  // load_session 只能读到旧历史，随后的回答却会推过来。把 token 上暂存的那条
  // 补进最新一段快照，页面无需刷新就能按序看到用户消息和回答。
  let pendingUserMessage = null;
  // 本会话当前轮次的请求标识：待启动请求取最新的未取消 token，已启动进程取
  // 启动时记录的 requestId。重连或切页后前端据此忽略上一轮迟到的取消终态，
  // 不会拿旧 done 结束正在等待的新一轮。
  let turnRequestId = '';
  if (!activeProcesses.has(sessionId)) {
    const pendingTokens = pendingRunSessions.get(sessionId);
    if (pendingTokens) {
      let latestToken = null;
      for (const token of pendingTokens.values()) {
        if (token.cancelled) continue;
        if (!latestToken || token.id > latestToken.id) latestToken = token;
      }
      if (latestToken) {
        pendingUserMessage = latestToken.pendingUserMessage || null;
        turnRequestId = latestToken.requestId || '';
      }
    }
  } else {
    turnRequestId = activeProcesses.get(sessionId).requestId || '';
  }
  // 快照数组单独构造，不能往 recentMessages 里 push：短历史时 splitHistoryMessages
  // 返回的就是 session.messages 本身，push 会提前把待启动消息写进内存历史，
  // 随后清未读的 saveSession 把它落盘，取消后重开还能看到未执行的消息。
  const snapshotMessages = pendingUserMessage
    ? recentMessages.concat([pendingUserMessage])
    : recentMessages;
  const effectiveCwd = session.cwd || activeProcesses.get(sessionId)?.cwd || null;

  // Detach ws from any previous session's process
  bumpWsViewSeq(ws);
  for (const [, entry] of activeProcesses) {
    if (entry.ws === ws) entry.ws = null;
  }
  // Stop the previous native-history subscription when switching sessions.
  stopImportedSync(ws);

  wsSessionMap.set(ws, sessionId);

  // Read and clear unread flag
  const hadUnread = !!session.hasUnread;
  if (session.hasUnread) {
    session.hasUnread = false;
    saveSession(session);
  }

  wsSend(ws, {
    type: 'session_info',
    sessionId: session.id,
    messages: snapshotMessages,
    title: session.title,
    mode: session.permissionMode || 'yolo',
    model: sessionModelLabel(session),
    effort: session.effort || '',
    agent: getSessionAgent(session),
    // 会话级 Codex 网关（原始值，空表示该会话未单独指定，取值口径见前端 updateGatewayBadge）
    codexGateway: session.codexGateway || '',
    hasUnread: hadUnread,
    cwd: effectiveCwd,
    totalCost: session.totalCost || 0,
    totalUsage: session.totalUsage || null,
    lastTurnStats: session.lastTurnStats || null,
    contextUsage: getSessionContextUsage(session, activeProcesses.get(sessionId) || null),
    historyTotal: session.messages.length + (pendingUserMessage ? 1 : 0),
    historyBuffered: snapshotMessages.length,
    historyPending: olderChunks.length > 0,
    updated: session.updated,
    // 当前这一轮的请求标识：前端用它区分“观察到的轮次”和“本页刚发出的请求”，
    // 切页/重连后仍能过滤同一会话里上一轮迟到的 done。
    turnRequestId: turnRequestId || undefined,
    // 待启动请求同样算运行中：切回或重连后前端要保留停止按钮，abort 才有入口。
    isRunning: activeProcesses.has(sessionId) || hasPendingRunForSession(sessionId),
    // 断线补齐数据源：运行中任务的实时全量输出（内存 fullText，尚未落盘）。
    // undefined 时 JSON.stringify 自动省略该键，无任务的 load_session 行为与旧版完全一致
    activeOutput: activeProcesses.has(sessionId) ? (activeProcesses.get(sessionId).fullText || '') : undefined,
    taskMode: session.taskMode || 'local',
    sshHostId: session.sshHostId || '',
    remoteCwd: session.remoteCwd || '',
  });

  if (olderChunks.length > 0) {
    olderChunks.forEach((chunk, index) => {
      wsSend(ws, {
        type: 'session_history_chunk',
        sessionId: session.id,
        messages: chunk,
        remaining: Math.max(0, olderChunks.length - index - 1),
      });
    });
  }

  maybeRefreshAgyContextUsage(session);

  // Resume streaming if process is still active (or pending spawn)
  if (activeProcesses.has(sessionId)) {
    const entry = activeProcesses.get(sessionId);
    entry.ws = ws;
    entry.wsDisconnectTime = null; // clear disconnect marker
    plog('INFO', 'ws_resume_attach', {
      sessionId: sessionId.slice(0, 8),
      pid: entry.pid,
      responseLen: (entry.fullText || '').length,
    });
    wsSend(ws, {
      type: 'resume_generating',
      sessionId,
      text: entry.fullText || '',
      toolCalls: entry.toolCalls || [],
      segments: entry.segments || [],
    });
    if (entry.pendingInteractions?.size) {
      for (const pending of entry.pendingInteractions.values()) {
        wsSend(ws, buildInteractiveRequestPayload(sessionId, pending));
      }
    }
  } else if (hasPendingRunForSession(sessionId)) {
    wsSend(ws, {
      type: 'resume_generating',
      sessionId,
      text: '',
      toolCalls: [],
      segments: [],
    });
  }

  // Follow subsequent native CLI updates while this session remains open.
  startImportedSync(ws, sessionId);
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function deleteClaudeLocalSession(claudeSessionId) {
  if (!claudeSessionId) return;
  const projectsDir = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'projects');
  try {
    for (const proj of fs.readdirSync(projectsDir)) {
      const target = path.join(projectsDir, proj, `${claudeSessionId}.jsonl`);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
  } catch {}
}

function deleteCodexLocalSession(session) {
  const threadId = session?.codexThreadId;
  if (!threadId) return { removedFiles: 0, removedDbRows: false, childThreadIds: [] };

  // 按 session_meta 的真实归属甄别，不靠文件名子串猜：一是 importedRolloutPath 可能
  // 是脏的(曾因 subagent 双 session_meta 绑到过别的线程)，无条件信任会删错文件；
  // 二是子线程文件名里是它自己的 id，只匹配父 id 会把派生的 rollout 全留成孤儿。
  const targets = [];
  const childThreadIds = [];
  try {
    for (const filePath of getCodexRolloutFiles()) {
      const owner = readCodexRolloutOwner(filePath);
      if (!owner) continue;
      if (owner.threadId === threadId) {
        targets.push({ filePath: path.resolve(filePath), kind: 'self' });
      } else if (owner.parentThreadId === threadId) {
        targets.push({ filePath: path.resolve(filePath), kind: 'subagent' });
        if (owner.threadId) childThreadIds.push(owner.threadId);
      }
    }
  } catch {}

  // 删除前留痕：事后可从日志核对删了哪些文件。
  plog('INFO', 'codex_local_delete_plan', {
    threadId,
    total: targets.length,
    files: targets.map((t) => `${t.kind}:${path.basename(t.filePath)}`),
  });

  let removedFiles = 0;
  for (const target of targets) {
    try {
      if (target.filePath.startsWith(CODEX_SESSIONS_DIR) && fs.existsSync(target.filePath)) {
        fs.unlinkSync(target.filePath);
        removedFiles++;
      }
    } catch {}
  }

  let removedDbRows = false;
  try {
    const sqlitePath = spawnSync('sqlite3', ['-version'], { stdio: 'ignore' });
    if (sqlitePath.status === 0) {
      // 子线程在库里是独立的 thread 行，只删父 id 同样会留残行
      const allThreadIds = [threadId, ...childThreadIds];
      const quotedList = allThreadIds.map((id) => sqlQuote(id)).join(', ');
      const stateSql = [
        'PRAGMA foreign_keys = ON;',
        `DELETE FROM thread_dynamic_tools WHERE thread_id IN (${quotedList});`,
        `DELETE FROM stage1_outputs WHERE thread_id IN (${quotedList});`,
        `DELETE FROM logs WHERE thread_id IN (${quotedList});`,
        `DELETE FROM threads WHERE id IN (${quotedList});`,
      ].join(' ');
      const stateResult = spawnSync('sqlite3', [CODEX_STATE_DB_PATH, stateSql], { stdio: 'ignore' });
      if (stateResult.status === 0) removedDbRows = true;

      if (fs.existsSync(CODEX_LOG_DB_PATH)) {
        spawnSync('sqlite3', [CODEX_LOG_DB_PATH, `DELETE FROM logs WHERE thread_id IN (${quotedList});`], { stdio: 'ignore' });
      }
    }
  } catch {}

  return { removedFiles, removedDbRows, childThreadIds };
}

// 单会话删除的完整清理逻辑（handleDeleteSession 与 group_delete 共用，语义必须保持一致）：
// 清 pending 状态 → 杀运行中进程并给查看端发 done → 清 run 目录 → 删 json/附件 → 删本地 CLI 历史
function deleteSessionCleanup(sessionId) {
  pendingSlashCommands.delete(sessionId);
  pendingCompactRetries.delete(sessionId);
  for (const [token, pending] of pendingClaudeRecoveries) {
    if (pending.sessionId === sessionId) pendingClaudeRecoveries.delete(token);
  }
  preemptCompactGuard.delete(sessionId);
  midRunCompactCounts.delete(sessionId);
  autoCompactReplayCounts.delete(sessionId);
  if (activeProcesses.has(sessionId)) {
    const entry = activeProcesses.get(sessionId);
    clearMidRunGraceTimer(entry.contextGuard);
    try { killProcess(entry.pid); } catch {}
    if (entry.tailer) entry.tailer.stop();
    activeProcesses.delete(sessionId);
    if (entry.ws) wsSend(entry.ws, { type: 'done', sessionId });
  }
  cleanRunDir(sessionId);
  const p = sessionPath(sessionId);
  const session = loadSession(sessionId);
  const sessionAgent = getSessionAgent(session);
  for (const attachmentId of collectSessionAttachmentIds(session)) {
    removeAttachmentById(attachmentId);
  }
  if (fs.existsSync(p)) fs.unlinkSync(p);
  if (sessionAgent === 'codex') {
    const result = deleteCodexLocalSession(session);
    plog('INFO', 'codex_local_session_deleted', {
      sessionId: sessionId.slice(0, 8),
      threadId: session?.codexThreadId || null,
      removedFiles: result.removedFiles,
      removedDbRows: result.removedDbRows,
      childThreads: result.childThreadIds.length,
    });
  } else if (sessionAgent === 'claude') {
    deleteClaudeLocalSession(session?.claudeSessionId || null);
  }
}

function handleDeleteSession(ws, sessionId) {
  try {
    stopImportedSync(ws, sessionId);
    if (wsSessionMap.get(ws) === sessionId) {
      wsSessionMap.delete(ws);
      bumpWsViewSeq(ws);
    }
    deleteSessionCleanup(sessionId);
    sendSessionList(ws);
  } catch {
    wsSend(ws, { type: 'error', message: 'Failed to delete session' });
  }
}

// 会话内切网关：只改 session.codexGateway。spawn 侧本来就是「会话级优先、缺省回落全局配置」
// 现读现用，所以下一轮（含 resume 轮）即生效，既不换 CODEX_HOME 也不动 thread id。
// 不碰 session.updated：这是配置项不是内容变更，与 save_codex_config 同一口径。
async function handleSetSessionGateway(ws, sessionId, gateway) {
  const session = sessionId ? loadSession(sessionId) : null;
  if (!session) return wsSend(ws, { type: 'error', message: '会话不存在，无法切换网关' });
  const agent = getSessionAgent(session);
  if (agent !== 'agy' && String(gateway || '').trim() === CLI_DEFAULT_GATEWAY) {
    return wsSend(ws, { type: 'error', message: '只有 Antigravity 会话可以切换为 CLI / 默认配置' });
  }
  const nextGateway = normalizeGatewayForAgent(agent, gateway);
  let latest = session;
  if (agent === 'claude') {
    // 校验会 await 网关模型列表，期间其他标签页可能改了模型。校验的是“模型 + 目标网关”
    // 的组合，模型变了旧结论就作废：按最新模型重新校验，直到校验用的模型仍是当前模型。
    // 校验失败同样要先重读：旧模型不支持目标网关、等待期间已换成两个网关都支持的
    // 模型时，拿旧模型的失败结论直接返回会把合法切换拒掉。
    for (let attempt = 0; ; attempt += 1) {
      const checkedModel = latest.model;
      const check = await validateClaudeModelForRoute({ ...latest, codexGateway: nextGateway });
      // 重读后再判结论：等待期间其他标签页可能改了模型或删除了会话。
      const confirmed = loadSession(session.id);
      if (!confirmed) {
        return wsSend(ws, { type: 'error', message: '会话已被删除，网关未切换' });
      }
      const modelChanged = confirmed.model !== checkedModel;
      if (!modelChanged) {
        if (!check.ok) return wsSend(ws, { type: 'error', message: check.message });
        latest = confirmed;
        break;
      }
      if (attempt >= 2) {
        return wsSend(ws, { type: 'error', message: '会话模型在切换网关期间持续变化，请稍后重试' });
      }
      latest = confirmed;
    }
  } else {
    // 非 Claude 会话没有模型路由校验，只需要重读，避免旧快照覆盖等待期间的新内容。
    latest = loadSession(session.id);
    if (!latest) {
      return wsSend(ws, { type: 'error', message: '会话已被删除，网关未切换' });
    }
  }
  latest.codexGateway = nextGateway;
  saveSession(latest);
  wsSend(ws, { type: 'session_gateway', sessionId: latest.id, codexGateway: latest.codexGateway });
}

function handleRenameSession(ws, sessionId, title) {
  if (!sessionId || !title) return;
  const session = loadSession(sessionId);
  if (session) {
    cancelAutoSessionTitle(session.id);
    session.title = String(title).slice(0, 100);
    session.titleSource = 'manual';
    session.updated = new Date().toISOString();
    saveSession(session);
    sendSessionList(ws);
    wsSend(ws, { type: 'session_renamed', sessionId, title: session.title, source: 'manual' });
  }
}

		function handleSetMode(ws, sessionId, mode) {
		  const VALID_MODES = ['default', 'plan', 'yolo'];
		  if (!mode || !VALID_MODES.includes(mode)) return;
		  if (sessionId) {
		    const session = loadSession(sessionId);
		    if (session) {
		      session.permissionMode = mode;
		      // Same rule as /mode: don't clear runtime context on mode changes.
		      session.updated = new Date().toISOString();
		      saveSession(session);
		    }
		  }
		  wsSend(ws, { type: 'mode_changed', mode });
		}

function handleDisconnect(ws, wsId) {
  const affectedSessions = [];
  for (const [sid, entry] of activeProcesses) {
    if (entry.ws === ws) {
      entry.ws = null;
      entry.wsDisconnectTime = new Date().toISOString();
      affectedSessions.push({ sessionId: sid.slice(0, 8), pid: entry.pid });
    }
  }
  wsSessionMap.delete(ws);
  bumpWsViewSeq(ws);
  stopImportedSync(ws);
  plog('INFO', 'ws_disconnect', { wsId, activeProcessesAffected: affectedSessions });
}

function handleDetachView(ws) {
  for (const [, entry] of activeProcesses) {
    if (entry.ws === ws) {
      entry.ws = null;
      entry.wsDisconnectTime = new Date().toISOString();
    }
  }
  stopImportedSync(ws);
  wsSessionMap.delete(ws);
  bumpWsViewSeq(ws);
}

// 当前页面挂载在哪个 ws 上：发起请求的 ws 可能已切走或断开，启动后要把流接到
// 用户此刻真正打开的页面，否则待启动期间切回再等代理就绪，输出不会出现在页面上。
function findWsForSession(sessionId) {
  if (!sessionId) return null;
  let found = null;
  for (const [candidate, sid] of wsSessionMap) {
    if (sid === sessionId && candidate.readyState === 1) found = candidate;
  }
  return found;
}

// 同一会话可能同时开在多个标签页。取消、失败这类终态只发给其中一个页面，
// 其余页面会一直停在生成态；统一按会话找出全部挂载页。
function findAllWsForSession(sessionId) {
  const list = [];
  if (!sessionId) return list;
  for (const [candidate, sid] of wsSessionMap) {
    if (sid === sessionId && candidate.readyState === 1) list.push(candidate);
  }
  return list;
}

// 会话还没有页面挂载（新会话尚未发出 session_info）时，回退到发起请求的页面。
function sendToSessionViews(sessionId, payload, fallbackWs = null) {
  const targets = findAllWsForSession(sessionId);
  if (targets.length === 0 && fallbackWs && fallbackWs.readyState === 1) {
    targets.push(fallbackWs);
  }
  for (const target of targets) wsSend(target, payload);
}

function writeClaudeStdinLine(entry, payload) {
  const stdin = entry?.claudeStdin;
  if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
  try {
    stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch (err) {
    plog('WARN', 'claude_stdin_write_fail', {
      error: err?.message || String(err),
    });
    return false;
  }
}

function buildInteractiveRequestPayload(sessionId, pending) {
  return {
    type: 'interactive_request',
    sessionId,
    requestId: pending.requestId,
    kind: pending.kind,
    toolName: pending.toolName,
    toolUseId: pending.toolUseId || '',
    input: pending.displayInput,
    description: pending.description || '',
  };
}

// Claude CLI 在 --permission-prompt-tool stdio 下把 AskUserQuestion 与权限确认发成
// control_request；这里登记挂起请求并推给所有挂载该会话的页面，等前端回答后写回 stdin。
function handleClaudeControlRequest(sessionId, entry, event) {
  const request = event?.request;
  const requestId = event?.request_id;
  if (typeof requestId !== 'string' || !requestId || !request || typeof request !== 'object') return;
  if (!entry || entry.recoveryReplay || entry.guardReplay || !entry.claudeStdin) return;
  const subtype = request.subtype;
  if (subtype !== 'can_use_tool') {
    writeClaudeStdinLine(entry, {
      type: 'control_response',
      response: { subtype: 'error', request_id: requestId, error: `cc-web 不支持的控制请求: ${String(subtype || '')}` },
    });
    plog('WARN', 'claude_control_unsupported', {
      sessionId: sessionId.slice(0, 8),
      requestId,
      subtype: String(subtype || ''),
    });
    return;
  }
  const toolName = String(request.tool_name || '');
  const input = request.input && typeof request.input === 'object' ? request.input : {};
  const kind = toolName === 'AskUserQuestion' ? 'ask_user_question' : 'permission';
  const pending = {
    requestId,
    sessionId,
    kind,
    toolName,
    toolUseId: typeof request.tool_use_id === 'string' ? request.tool_use_id : '',
    input,
    displayInput: kind === 'ask_user_question' ? input : truncateObj(input, 2000),
    description: typeof request.description === 'string' ? request.description : '',
  };
  if (!entry.pendingInteractions) entry.pendingInteractions = new Map();
  entry.pendingInteractions.set(requestId, pending);
  plog('INFO', 'claude_interactive_request', {
    sessionId: sessionId.slice(0, 8),
    requestId,
    kind,
    toolName,
  });
  sendToSessionViews(
    sessionId,
    buildInteractiveRequestPayload(sessionId, pending),
    entry.ws && entry.ws.readyState === 1 ? entry.ws : null,
  );
}

function clearPendingInteractions(sessionId, entry, reason = 'cleared') {
  const pending = entry?.pendingInteractions;
  if (!pending || pending.size === 0) return;
  pending.clear();
  sendToSessionViews(sessionId, { type: 'interactive_clear', sessionId, reason }, null);
}

function handleInteractiveResponse(ws, msg) {
  const requestId = typeof msg?.requestId === 'string' ? msg.requestId : '';
  const sessionId = String(msg?.sessionId || wsSessionMap.get(ws) || '');
  if (!requestId || !sessionId) {
    return wsSend(ws, { type: 'error', message: '交互应答缺少会话或请求标识' });
  }
  const entry = activeProcesses.get(sessionId);
  const pending = entry?.pendingInteractions?.get(requestId);
  if (!entry || !pending) {
    return wsSend(ws, { type: 'interactive_resolved', sessionId, requestId, ok: false, reason: 'stale' });
  }
  let response;
  if (pending.kind === 'ask_user_question' && msg.behavior !== 'deny') {
    const rawAnswers = msg.answers && typeof msg.answers === 'object' ? msg.answers : {};
    const questions = Array.isArray(pending.input?.questions) ? pending.input.questions : [];
    const answers = {};
    for (const q of questions) {
      const key = q?.question;
      if (typeof key !== 'string' || !key) continue;
      const value = rawAnswers[key];
      if (typeof value === 'string' && value.trim()) answers[key] = value.trim().slice(0, 4000);
    }
    if (Object.keys(answers).length === 0) {
      response = { behavior: 'deny', message: '用户未提供有效回答' };
    } else {
      response = {
        behavior: 'allow',
        updatedInput: { ...pending.input, questions, answers },
      };
    }
  } else if (msg.behavior === 'allow') {
    response = { behavior: 'allow', updatedInput: pending.input };
  } else {
    response = {
      behavior: 'deny',
      message: String(msg.message || '用户拒绝了该操作').slice(0, 500),
    };
  }
  entry.pendingInteractions.delete(requestId);
  const written = writeClaudeStdinLine(entry, {
    type: 'control_response',
    response: { subtype: 'success', request_id: requestId, response },
  });
  if (!written) {
    return sendToSessionViews(sessionId, { type: 'interactive_resolved', sessionId, requestId, ok: false, reason: 'write_failed' });
  }
  plog('INFO', 'claude_interactive_response', {
    sessionId: sessionId.slice(0, 8),
    requestId,
    kind: pending.kind,
    toolName: pending.toolName,
    behavior: response.behavior,
  });
  sendToSessionViews(sessionId, { type: 'interactive_resolved', sessionId, requestId, ok: true });
}

function handleAbort(ws) {
  const sessionId = wsSessionMap.get(ws);
  const entry = sessionId ? activeProcesses.get(sessionId) : null;
  if (entry) {
    plog('INFO', 'user_abort', { sessionId: sessionId.slice(0, 8), pid: entry.pid });
    entry.abortedByUser = true;
    clearMidRunGraceTimer(entry.contextGuard);
    clearPendingInteractions(sessionId, entry, 'aborted');
    sendGracefulSignalLadder(sessionId, entry);
    // handleProcessComplete will be triggered by the PID monitor
    return;
  }
  // 还没有 activeProcesses（例如欢迎页首条消息正在等默认模型）：取消待启动的请求，
  // 由 handleMessage 在下一个检查点收尾并回 done。
  // 切走再打开或断线重连后，发起请求的旧 WS 已不在 pendingRuns 上；按当前挂载的
  // 会话定位待启动请求，否则新页面点停止找不到取消 token，请求仍会拉起 CLI。
  // 同一 WS 从待启动会话 A 切到 B 时，pendingRuns 上仍是 A 的 token：只能取消
  // 属于当前会话的那个，否则在 B 点停止会把 A 停掉、B 照常启动。
  // 归属必须严格一致：页面挂在会话 B 上时，不能因为 token 属于 A（或属于
  // 欢迎页某个还没确定会话的请求）就把它取消。只有页面还停在欢迎页
  // （sessionId 为空）时，无会话 id 的 token 才算属于这个页面。
  const pendingToken = ws ? pendingRuns.get(ws) : null;
  const tokenBelongsToView = pendingToken
    && !pendingToken.cancelled
    && (sessionId
      ? pendingToken.sessionId === sessionId
      : !pendingToken.sessionId);
  if (tokenBelongsToView) {
    pendingToken.cancelled = true;
    plog('INFO', 'user_abort_pending', { sessionId: sessionId ? sessionId.slice(0, 8) : null });
    return;
  }
  if (sessionId && pendingRunSessions.has(sessionId)) {
    cancelPendingRunsForSession(sessionId);
    plog('INFO', 'user_abort_pending_session', { sessionId: sessionId.slice(0, 8) });
  }
}

// === Runtime Message Handler ===
/**
 * 处理用户消息（文本/附件）并 spawn Claude/Codex detached 子进程。
 *
 * 特殊路径：/goal 命令在此函数独立处理（绕过 handleSlashCommand），驱动
 * 多轮自治循环。详见 docs/RUNTIME.md "/goal 多轮自治"。
 *
 * 附件校验：解析 msg.attachments，过期则报错返回。
 *
 * @param {object} ws
 * @param {object} msg - { text, sessionId, mode, attachments, agent }
 * @param {object} [options={}] - { hideInHistory }
 */
async function handleMessage(ws, msg, options = {}) {
  // 没有页面挂载（后台 /loop、断线后的续跑链）同样要有会话占用：忙判断只看
  // sessionId，取消只看 pendingRuns（只有有 WS 时才登记）。
  const pendingRun = beginPendingRun(ws, msg?.sessionId);
  try {
    return await handleMessageRun(ws, msg, options, pendingRun);
  } finally {
    endPendingRun(ws, pendingRun);
  }
}

async function handleMessageRun(ws, msg, options, pendingRun) {
  const { text, sessionId, mode } = msg;
  const {
    hideInHistory = false,
    skipUserHistory = false,
    isCompactReplay = false,
    recoveryReplay = false,
    codexEmptyFinalRetry = false,
    midRunContinuation = false,
    rootTaskText = null,
    preserveViewSeq = false,
    pendingStateOwnerId = null,
    // 斜杠命令的压缩/任务标记由调用方指定，但要等这次请求真正占住会话、
    // 确定要拉起 CLI 时才写入。写在 handleMessage 之前的话，请求被待启动检查
    // 拒绝后标记还留在会话上，下一次普通消息收尾会把别人的压缩状态吃掉。
    pendingSlashKind = null,
    // 同一请求内部续跑（如预防压缩先跑 /compact）会再进一次 handleMessage，
    // 此时外层请求的待启动占用仍登记在同一会话上，必须显式放行。
    parentPendingRun = null,
    // 同一条用户消息内部的压缩/重放沿用外层已校验的网关与模型，避免等待期间
    // 另一个标签页切了网关后，压缩轮和重放轮各自读到新组合。
    fixedRoute = null,
  } = options;
  const textValue = typeof text === 'string' ? text : '';
  const attachments = Array.isArray(msg.attachments) ? msg.attachments.slice(0, MAX_MESSAGE_ATTACHMENTS) : [];
  const normalizedText = textValue.trim();
  // 前端生成的创建请求 id：session_info / 待启动取消的 done 原样带回，
  // 前端据此只让发起请求的那次会话创建接收欢迎页队列与 /goal 状态。
  const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim().slice(0, 80) : '';
  // 待启动 token 上带请求 id：重连/切页后 load_session 把它当作本会话当前轮次
  // 标识下发，前端才能忽略上一轮迟到的取消终态。
  if (pendingRun) pendingRun.requestId = requestId;
  const pendingCancelled = () => isPendingRunCancelled(pendingRun);
  // 本次请求拥有的压缩状态 id。调用方在拉起本请求前已经写好状态（斜杠命令、
  // 自动压缩续跑）时会显式传入，保证“写状态的人”和“有权清理的人”是同一个。
  const stateOwnerId = pendingStateOwnerId || (pendingRun ? pendingRun.id : nextPendingRunOwnerId());
  // 已有会话的 id 前端本来就知道；新会话要等 session_info 发出才算「已告知」。
  let sessionAnnounced = Boolean(sessionId);
  const finishPendingCancelled = (sessionForCancel) => {
    const cancelSessionId = sessionForCancel?.id || '';
    // 只清理本次请求自己登记的压缩/重放状态：同一会话可能有另一个标签页
    // 刚发起自己的压缩链，按 sessionId 无条件删除会把它的状态一起抹掉，
    // 导致那条链路压缩完成后原消息不再重放。斜杠命令的标记在拉起 CLI 前
    // 才登记，这里同样只按归属清。
    clearPendingStateOwnedBy(cancelSessionId, stateOwnerId);
    plog('INFO', 'user_abort_pending_done', {
      sessionId: cancelSessionId ? cancelSessionId.slice(0, 8) : null,
    });
    // abort 之后用户可能已经切走（甚至在新页面发了新请求）。这条 done 只属于
    // 发起请求时的视图；但断线重连或切回后，新页面同样在等这一轮的终态，
    // 只发旧 ws 会让新页面一直停在生成态。同一会话开在多个标签页时都要补发。
    // 新会话还没发 session_info 时没有页面挂载，回退到仍停在本轮的发起页。
    // 带上 requestId：前端据此忽略已经过期的终态，不结束新请求的生成态。
    sendToSessionViews(cancelSessionId, {
      type: 'done',
      sessionId: sessionAnnounced ? cancelSessionId : '',
      agent: sessionForCancel ? getSessionAgent(sessionForCancel) : normalizeAgent(msg.agent),
      requestId: requestId || undefined,
      willContinue: false,
      // 取消的轮次没有落盘：前端缓存的快照里仍带着刚发出的用户气泡，
      // 切回该会话会命中缓存显示一条磁盘上不存在的消息。
      cancelled: true,
    }, isWsViewCurrent(ws, viewSeq) ? ws : null);
  };
  const resolvedAttachments = resolveMessageAttachments(attachments);
  if (attachments.length > 0 && resolvedAttachments.length === 0) {
    return wsSend(ws, { type: 'error', message: '图片附件已过期或不可用，请重新上传后再发送。' });
  }
  if (!normalizedText && resolvedAttachments.length === 0) return;

  const savedAttachments = resolvedAttachments.map((attachment) => ({
    id: attachment.id,
    kind: 'image',
    filename: attachment.filename,
    mime: attachment.mime,
    size: attachment.size,
    createdAt: attachment.createdAt,
    expiresAt: attachment.expiresAt,
    storageState: attachment.storageState,
  }));

  // 手动发送与 /loop 共用同一份会话占用：已拉起进程、或另一条请求还在等
  // 模型目录/网关校验（尚未 activeProcesses），都算忙。只查 activeProcesses
  // 会让“/loop 先开始校验、手动消息随后到”这种时序叠出两个进程。
  // 同一请求内部的续跑（parentPendingRun）和本次请求自己的 token 不算冲突。
  if (sessionId && (activeProcesses.has(sessionId)
      || hasPendingRunForSession(sessionId, [pendingRun, parentPendingRun]))) {
    if (pendingStateOwnerId) clearPendingStateOwnedBy(sessionId, pendingStateOwnerId);
    const busyTargetWs = preserveViewSeq && wsSessionMap.get(ws) !== sessionId ? null : ws;
    // reason:'busy' 标明这是被占用检查拒绝的请求；前端不能把它当成正在执行
    // 那一轮的失败，否则会收掉停止按钮并暂停队列。
    return wsSend(busyTargetWs, {
      type: 'error',
      message: '正在处理中，请先点击停止按钮。',
      reason: 'busy',
      sessionId: sessionId || undefined,
      // 带回被拒请求的 id：前端据此只撤销这一次请求的生成态，
      // 不能把同一会话里另一条仍在执行的请求一起收掉。
      requestId: requestId || undefined,
    });
  }
  // 确认本次请求占住了会话，才把它登记为该 ws 上可取消的那一个。
  attachPendingRunWs(ws, pendingRun);

  // 用户消息先不落盘：模型校验、代理就绪这些 await 期间用户可能点停止，
  // 取消的轮次不该留在历史里（RUNTIME.md 承诺 CLI 启动前停止不留历史）。
  // session_info 仍要带上这一条，否则前端按快照重建时用户气泡会消失；
  // 真正拉起 CLI 前再和 session 一起写入。
  // 必须在第一个 await 之前挂到 token 上：重连页面在等待期间 load_session
  // 要靠它补出用户气泡，挂晚了就只能看到随后的回答。
  const pendingUserMessage = (!hideInHistory && !skipUserHistory)
    ? {
      role: 'user',
      content: textValue,
      attachments: savedAttachments,
      timestamp: new Date().toISOString(),
    }
    : null;
  if (pendingRun) pendingRun.pendingUserMessage = pendingUserMessage;

  const derivedTitle = normalizedText
    ? textValue.slice(0, 60).replace(/\n/g, ' ')
    : `图片: ${savedAttachments[0]?.filename || 'image'}`;

  let session;
  if (sessionId) session = loadSession(sessionId);
  // 新建会话还没有落盘，只能整份写入；已有会话在 await 之后保存时必须重读，
  // 否则会把这期间另一标签页已生效的网关/模型/effort 用旧快照覆盖回去。
  const createdNow = !session;
  const viewSeq = ws ? (preserveViewSeq ? (ws._ccwebViewSeq || 0) : bumpWsViewSeq(ws)) : 0;
  const isCurrentViewTarget = () => Boolean(
    ws
    && isWsViewCurrent(ws, viewSeq)
    && (!preserveViewSeq || !session?.id || wsSessionMap.get(ws) === session.id),
  );
  if (!session) {
    const id = crypto.randomUUID();
    const agent = normalizeAgent(msg.agent);
    const requestedGateway = String(msg?.codexGateway || '').trim();
    const resolvedCwd = (agent === 'claude' || agent === 'agy') ? (process.env.HOME || process.env.USERPROFILE || process.cwd()) : null;
    const defaultModel = agent === 'codex'
      ? resolveDefaultCodexModel()
      : (agent === 'agy' ? await resolveDefaultAgyModelAsync() : null);
    // 等待模型目录期间用户可能已经点了停止；此时会话还没创建，直接收尾。
    if (pendingCancelled()) return finishPendingCancelled(null);
	    session = {
	      id,
	      title: derivedTitle,
	      titleSource: 'prompt',
	      created: new Date().toISOString(),
	      updated: new Date().toISOString(),
	      agent,
	      claudeSessionId: null,
	      codexThreadId: null,
	      agyConversationId: null,
	      codexProvider: '',
	      model: defaultModel,
	      codexGateway: requestedGateway
	        ? normalizeGatewayForAgent(agent, requestedGateway)
	        : defaultNewSessionGateway(agent),
	      permissionMode: mode || 'yolo',
	      totalCost: 0,
	      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
	      messages: [],
	      cwd: resolvedCwd,
	    };
	  }
  normalizeSession(session);
  if (!midRunContinuation && !hideInHistory && !isCompactReplay) {
    midRunCompactCounts.delete(session.id);
    autoCompactReplayCounts.delete(session.id);
  }
  if (isCodexSession(session) && prepareCodexThreadProvider(session)) {
    // provider 只属于本会话的 rollout 解析结果，按字段写回，不覆盖别的标签页
    // 在等待期间已生效的网关/模型/effort（新建会话这时还没落盘，必须整份写）。
    if (createdNow) {
      saveSession(session);
    } else {
      const storedProvider = loadSession(session.id);
      if (storedProvider && storedProvider.codexProvider !== session.codexProvider) {
        storedProvider.codexProvider = session.codexProvider;
        saveSession(storedProvider);
      }
    }
  }

  if (normalizedText.startsWith('/') && !/^\/goal(?:\s|$)/i.test(normalizedText) && resolvedAttachments.length > 0) {
    return wsSend(isCurrentViewTarget() ? ws : null, { type: 'error', message: '命令消息暂不支持同时附带图片。请先发送图片说明，再单独使用 /model 或 /mode。' });
  }

  if (mode && ['default', 'plan', 'yolo'].includes(mode)) {
    session.permissionMode = mode;
  }

  // 本轮要用的网关和模型在第一次 await 之前固定：等待模型目录或代理就绪期间
  // 另一个标签页切换了网关/模型时，当前这轮仍按提交时的组合启动，下一次请求
  // 才用新选项；磁盘上的新选择保留不动。只固定网关会出现“旧网关 + 新网关
  // 独有模型”的错配。
  // 旧会话的 codexGateway 为空表示跟随全局默认，这里先解析成具体网关再固定：
  // 否则校验、代理健康检查与 spawn 各自在 await 之后重读全局，等待期间改默认
  // 会让本轮走未校验的新网关，或跳过原路由的代理就绪检查。
  // fixedRoute 用于同一条用户消息内部的压缩与重放，沿用外层已固定的组合。
  // 只有 Claude/Codex 的空会话网关才表示「跟随 Codex 全局默认」；agy 的空字符串
  // 是 CLI 默认路由，不能拿全局值覆盖，否则默认请求会走错网关。
  const inheritsGlobalGateway = session.agent === 'claude' || session.agent === 'codex';
  // fixedRoute 用属性存在性判断而不是 ||：空模型（CLI 默认）和 agy 空网关都是
  // 有效值，用 || 会在压缩/重放时退回磁盘上已被下一轮改掉的配置。
  const roundGateway = fixedRoute
    ? fixedRoute.gateway
    : (session.codexGateway || (inheritsGlobalGateway ? loadCodexConfig().gateway : ''));
  const roundModel = fixedRoute ? fixedRoute.model : session.model;
  // 同一条用户消息内部的压缩/重放与进程守护都读这一份快照。
  const roundRoute = { gateway: roundGateway, model: roundModel };

  if (isClaudeSession(session)) {
    // 校验也用这个固定组合。若校验期间重读磁盘换成新组合再校验，本轮就会
    // 悄悄改用用户刚选的模型，和“等待期固定组合”的语义冲突。
    const modelCheck = await validateClaudeModelForRoute(session, roundModel, roundGateway);
    // 校验会 await 网关模型列表，期间用户可能已经点了停止。取消优先于校验失败：
    // 本轮不会再启动 CLI，也不该把页面切成“任务出错”。
    if (pendingCancelled()) return finishPendingCancelled(session);
    // 新建会话这时还没落盘（下面才写），前端也不知道它的 id，不可能有别的
    // 标签页在这期间删除它；已有会话则要确认没被删。
    if (!createdNow && !loadSession(session.id)) {
      cleanRunDir(session.id);
      return sendToSessionViews(session.id, {
        type: 'error',
        message: '会话已被删除，本轮消息未发送。',
        sessionId: session.id,
        requestId: requestId || undefined,
        resetHistory: true,
      }, isCurrentViewTarget() ? ws : null);
    }
    if (!modelCheck.ok) {
      if (hideInHistory || isCompactReplay) {
        pendingSlashCommands.delete(session.id);
        pendingCompactRetries.delete(session.id);
      }
      plog('WARN', 'claude_model_route_mismatch', {
        sessionId: session.id.slice(0, 8),
        model: roundModel,
        gateway: modelCheck.route.gateway,
        upstream: modelCheck.route.upstream,
      });
      // 消息尚未落盘，带 resetHistory 让所有挂载页按磁盘重载、撤掉临时气泡。
      // 新建会话这时还没发 session_info：sessionId 留空，前端按发起请求的
      // requestId 结束欢迎页的生成态。
      return sendToSessionViews(session.id, {
        type: 'error',
        message: modelCheck.message,
        sessionId: sessionAnnounced ? session.id : '',
        requestId: requestId || undefined,
        resetHistory: true,
      }, isCurrentViewTarget() ? ws : null);
    }
  }

  // Claude 的 runtime ID 只是原生 transcript 的 resume 句柄。transcript 被 CLI
  // 清理后继续 --resume 只会固定失败；先拦截本轮消息，由用户选择从本地快照恢复
  // 或清除失效句柄、以新的 Claude 上下文继续。恢复后的重放不再重复预检。
  if (
    !recoveryReplay
    && isClaudeSession(session)
    && session.claudeSessionId
    && !locateClaudeSessionJsonl(session.claudeSessionId)
  ) {
    // 等待模型目录/代理期间可能已经断线并由新页面接管：恢复提示发给所有
    // 挂载该会话的页面，原发起页仍当前可见时也作为回退目标。
    const recoveryTargets = findAllWsForSession(session.id);
    const fallbackRecoveryWs = isCurrentViewTarget() ? ws : null;
    if (recoveryTargets.length === 0 && !fallbackRecoveryWs) return;
    return requestClaudeRecovery(
      fallbackRecoveryWs,
      session,
      textValue,
      attachments,
      session.permissionMode || 'yolo',
      { hideInHistory, requestId },
      recoveryTargets,
    );
  }

  // === P2 预防性水位压缩（仅 Claude transcript）===
  // 发送前读原生上下文水位，接近上限（默认 80%）则先 /compact 再重放原消息，
  // 复用 P0 自动 compact 注入链路（pendingCompactRetries + pendingSlashCommands + 重放）。
  // Codex 不注入：codex exec 把 /compact 当普通用户消息，压缩轮会多一条无意义回复，
  // 且 80% 水位（237500 × 0.8 = 190000）低于 Codex 自身的 200000 自动压缩阈值。
  // Codex 交给 model_auto_compact_token_limit 在真实用户消息那一轮压缩。
  // 约束：定位/估算/判定任何一步不确定（无 jsonl、无 usage、解析失败、带附件无法重放、
  // 处于自动压缩重试循环等）一律不触发，直接走原流程——正常路径零改变。
  let initialClaudeSnap = null;
  if (
    isClaudeSession(session)
    && session.claudeSessionId
    && normalizedText
    && normalizedText !== '/compact'
    && !hideInHistory
    && resolvedAttachments.length === 0
    && !preemptCompactGuard.has(session.id)
    && pendingCompactRetries.get(session.id)?.reason !== 'auto'
  ) {
    try {
      const jsonlPath = locateClaudeSessionJsonl(session.claudeSessionId);
      initialClaudeSnap = jsonlPath ? inspectClaudeTranscriptContext(jsonlPath) : null;
      const usageTokens = initialClaudeSnap?.effectiveTokens ?? null;
      const context = resolveClaudeContextSettings(session);
      const effectivePct = (!HAS_EXPLICIT_AUTOCOMPACT_PCT && context.autoCompactWindow) ? null : AUTOCOMPACT_PCT;
      if (usageTokens !== null
          && shouldPreemptiveCompact(usageTokens, context.model, effectivePct, context.disable1m, context.autoCompactWindow)) {
        preemptCompactGuard.add(session.id);
        plog('INFO', 'preemptive_compact', {
          sessionId: session.id.slice(0, 8),
          usageTokens,
          windowTokens: context.autoCompactWindow || (isOneMillionContext(context.model, context.disable1m) ? 1_000_000 : 200_000),
          pct: effectivePct ?? Math.round(((context.autoCompactWindow - 25000) / context.autoCompactWindow) * 100),
          model: session.model || 'default',
          agent: getSessionAgent(session),
        });
        const targetWs = isCurrentViewTarget() ? ws : null;
        wsSend(targetWs, { type: 'system_message', kind: 'compact', message: '◎ 检测到上下文接近上限，先执行压缩再发送您的消息' });
        // 与 handleProcessComplete 的 auto 分支完全一致的注入方式：
        // reason:'auto' 的重试条目 + kind:'compact' 的 slash 标记 + /compact 走 handleMessage spawn
        pendingCompactRetries.set(session.id, {
          text: normalizedText,
          mode: session.permissionMode || 'yolo',
          reason: 'auto',
          trigger: 'preemptive',
          ownerId: stateOwnerId,
          fixedRoute: roundRoute,
        });
        pendingSlashCommands.set(session.id, { kind: 'compact', ownerId: stateOwnerId });
        runAsyncWsHandler(targetWs, 'preemptive_compact', handleMessage(
          targetWs,
          { text: '/compact', sessionId: session.id, mode: session.permissionMode || 'yolo' },
          {
            hideInHistory: true,
            preserveViewSeq: true,
            pendingStateOwnerId: stateOwnerId,
            parentPendingRun: pendingRun,
            fixedRoute: roundRoute,
          },
        ));
        return;
      }
    } catch {}
  }

  if (!hideInHistory && normalizedText !== '/compact' && getRuntimeSessionId(session)) {
    pendingCompactRetries.set(session.id, {
      text: normalizedText,
      mode: session.permissionMode || 'yolo',
      reason: 'normal',
      ownerId: stateOwnerId,
      fixedRoute: roundRoute,
    });
  }

  // 首条消息的标题先记在内存里给 session_info 用；落盘等 spawn 前的那次重读，
  // 否则会覆盖另一个标签页在这期间已生效的网关/模型。
  const titleFromPrompt = session.title === 'New Chat' || session.title === 'Untitled';
  if (titleFromPrompt) {
    session.title = derivedTitle;
    session.titleSource = 'prompt';
  }

  // 已有会话这里不写盘：标题、mode 都随 spawn 前的那次重读一起落盘。
  // 新建会话必须立刻落盘，后面所有接口都按 id 读文件。
  if (createdNow) {
    session.updated = new Date().toISOString();
    saveSession(session);
  }

  const currentSessionId = session.id;
  attachPendingRunSession(pendingRun, currentSessionId);

  const shouldAttachWs = isCurrentViewTarget();
  if (shouldAttachWs) {
    for (const [, entry] of activeProcesses) {
      if (entry.ws === ws) entry.ws = null;
    }
    wsSessionMap.set(ws, currentSessionId);

    if (!sessionId) {
      wsSend(ws, {
        type: 'session_info',
        sessionId: currentSessionId,
        requestId: requestId || undefined,
        messages: pendingUserMessage ? session.messages.concat(pendingUserMessage) : session.messages,
        title: session.title,
        mode: session.permissionMode || 'yolo',
        model: sessionModelLabel(session),
        effort: session.effort || '',
        agent: getSessionAgent(session),
        codexGateway: session.codexGateway || '',
        cwd: session.cwd || null,
        totalCost: session.totalCost || 0,
        totalUsage: session.totalUsage || null,
        lastTurnStats: session.lastTurnStats || null,
        contextUsage: getSessionContextUsage(session, null),
        updated: session.updated,
        hasUnread: false,
        historyPending: false,
        // 这条 session_info 只发给欢迎页首条消息（确认创建会话），此时本轮
        // 正在等模型目录/代理就绪。标成运行中，前端才会保留刚显示的停止按钮。
        isRunning: true,
        taskMode: session.taskMode || 'local',
        sshHostId: session.sshHostId || '',
        remoteCwd: session.remoteCwd || '',
      });
      sessionAnnounced = true;
    }
  }
  if (ws && ws.readyState === 1) {
    sendSessionList(ws);
  }

  const sessionAgent = getSessionAgent(session);
  const nonNativeGoalMatch = (sessionAgent === 'codex' || sessionAgent === 'agy')
    ? normalizedText.match(/^\/goal(?:\s+(.+))?$/i)
    : null;
  const spawnText = nonNativeGoalMatch
    ? (nonNativeGoalMatch[1]
      ? `Create and persist a durable goal for this thread: ${nonNativeGoalMatch[1].trim()}\n\nWork autonomously toward this goal now. Keep the goal updated with meaningful progress, and only mark it complete when the stated condition is satisfied.`
      : 'Clear the durable goal for this thread. Confirm that it has been removed.')
    : textValue;
  // 探测本机共享网关路由服务（在线时通过 /route/<upstream>/<agent> 统一处理跨网关兼容恢复；
  // 离线或未配置时自动回落原有直连，不影响 cc-web 独立运行）。
  const shouldProbeSharedRouter = (sessionAgent === 'claude' && loadModelConfig().mode !== 'custom')
    || (sessionAgent === 'codex' && loadCodexConfig().mode !== 'custom')
    || (sessionAgent === 'agy' && Boolean(roundGateway));
  const sharedRouter = shouldProbeSharedRouter ? await gatewayRouterClient.probe() : null;

  // 网关/模型已在第一次 await 前固定（roundGateway/roundModel），持久化仍保留磁盘上的新选择。
  // 等待网关校验或路由探测期间用户可能已经点了停止；真正拉起 CLI 之前再确认一次。
  if (pendingCancelled()) return finishPendingCancelled(session);

  // 模型校验和代理就绪都会 await。等待期间另一个标签页可能已经成功切换网关、
  // 模型或 effort（界面已提示成功），也可能删除了会话。这里重读一次，只写回本
  // 请求负责的字段（本轮用户消息、显式传入的 mode），其它字段以磁盘最新值为准；
  // 否则把这期间读到的旧快照整份保存，会把对方已生效的切换静默回滚。
  const latestBeforeSpawn = loadSession(currentSessionId);
  if (!latestBeforeSpawn) {
    cleanRunDir(currentSessionId);
    return sendToSessionViews(currentSessionId,
      {
        type: 'error',
        message: '会话已被删除，本轮消息未发送。',
        sessionId: currentSessionId,
        requestId: requestId || undefined,
        resetHistory: true,
      },
      isCurrentViewTarget() ? ws : null);
  }
  session = latestBeforeSpawn;
  // 重读时以磁盘为准；显式传入的 mode 属于本请求，照常写回。
  if (mode && ['default', 'plan', 'yolo'].includes(mode)) session.permissionMode = mode;
  if (titleFromPrompt && (session.title === 'New Chat' || session.title === 'Untitled')) {
    session.title = derivedTitle;
    session.titleSource = 'prompt';
  }
  // 到这里已经确定要拉起 CLI，但 spawn 参数还没构建。用户消息仍不落盘：
  // 网关缺凭据等错误会让 CLI 一次都不启动，那条消息也不该留在历史里。
  session.updated = new Date().toISOString();
  saveSession(session);
  // 斜杠命令的压缩/任务标记同样等确认要跑才登记：请求在待启动检查或模型校验
  // 阶段被拒时不会有标记残留，也就不会影响同一会话里的其它消息收尾。
  if (pendingSlashKind) {
    const current = pendingSlashCommands.get(currentSessionId);
    if (!current || current.ownerId === stateOwnerId) {
      pendingSlashCommands.set(currentSessionId, { kind: pendingSlashKind, ownerId: stateOwnerId });
    }
  }

  const dir = runDir(currentSessionId);
  fs.mkdirSync(dir, { recursive: true });
  const runId = crypto.randomUUID();
  // spawn 用本轮开始时固定的网关（roundGateway），其余字段用磁盘最新值；
  // 磁盘上的新网关选项已经随上面的 saveSession 保留，不会被这一轮覆盖回去。
  const spawnSession = roundGateway === session.codexGateway && roundModel === session.model
    ? session
    : { ...session, codexGateway: roundGateway, model: roundModel };
  let spawnSpec;
  if (sessionAgent === 'claude') {
    spawnSpec = buildClaudeSpawnSpec(spawnSession, {
      attachments: resolvedAttachments,
      settingsPath: path.join(dir, 'claude-settings.json'),
      sharedRouter,
    });
  } else if (sessionAgent === 'codex') {
    spawnSpec = buildCodexSpawnSpec(spawnSession, {
      attachments: resolvedAttachments,
      sharedRouter,
    });
  } else {
    spawnSpec = buildAgySpawnSpec(spawnSession, {
      attachments: resolvedAttachments,
      sharedRouter,
      agyAutoCompactOverride: lastObservedAgyAutoCompactOverride.value || '512000',
    });
  }
  if (spawnSpec?.error) {
    cleanRunDir(currentSessionId);
    // 消息没有落盘；带上 resetHistory，前端据此丢弃含临时用户气泡的缓存快照。
    // 重连后的新页面同样要收到这条失败终态。
    return sendToSessionViews(currentSessionId, {
      type: 'error',
      message: spawnSpec.error,
      sessionId: currentSessionId,
      requestId: requestId || undefined,
      resetHistory: true,
    }, isCurrentViewTarget() ? ws : null);
  }
  if (spawnSpec.settingsEnv) {
    fs.writeFileSync(spawnSpec.settingsPath, JSON.stringify({ env: spawnSpec.settingsEnv }), { mode: 0o600 });
    try { fs.chmodSync(spawnSpec.settingsPath, 0o600); } catch {}
  }
  // spawn 参数已确认可用，这时才把用户消息写进历史。
  if (pendingUserMessage) session.messages.push(pendingUserMessage);
  // 已经从内存写回磁盘，后续 load_session 不会再补这一条，避免重复。
  if (pendingRun) pendingRun.pendingUserMessage = null;
  saveSession(session);

  // 进程从未真正启动（spawn 同步抛错或异步 ENOENT）：撤回刚写进历史的用户消息，
  // 并向所有挂载页发同一个失败终态。否则其他标签页只收到完成通知，历史里还会
  // 留下一条从未执行的输入。
  const failSpawnBeforeStart = (err) => {
    const stored = loadSession(currentSessionId);
    const last = stored?.messages?.[stored.messages.length - 1];
    if (pendingUserMessage && last
      && JSON.stringify(last) === JSON.stringify(pendingUserMessage)) {
      stored.messages.pop();
      stored.updated = new Date().toISOString();
      saveSession(stored);
    }
    pendingSlashCommands.delete(currentSessionId);
    cleanRunDir(currentSessionId);
    const fallbackView = isCurrentViewTarget() ? ws : null;
    sendToSessionViews(currentSessionId, {
      type: 'error',
      message: formatRuntimeError(getSessionAgent(session), err.message, {
        exitCode: null,
        signal: null,
        gateway: session.codexGateway || '',
      }),
      sessionId: currentSessionId,
      requestId: requestId || undefined,
      resetHistory: true,
    }, fallbackView);
    // 失败终态之外仍补一条普通 done：旧前端与重连页面都靠 done 结束生成态，
    // 只发 error 会让它们停在“运行中”。不带 requestId，避免被当成某一轮的终态。
    sendToSessionViews(currentSessionId, {
      type: 'done',
      sessionId: currentSessionId,
      agent: getSessionAgent(session),
      willContinue: false,
    }, fallbackView);
  };

  // === Detached process with file-based I/O ===
  const inputPath = path.join(dir, 'input.txt');
  const outputPath = path.join(dir, 'output.jsonl');
  const errorPath = path.join(dir, 'error.log');

  const useClaudeStreamJson = spawnSpec.stdinFormat === 'claude-stream-json';
  const useAgyStreamJson = spawnSpec.stdinFormat === 'agy-stream-json';
  const usePipeStdin = useClaudeStreamJson || useAgyStreamJson;

  if (useClaudeStreamJson) {
    const content = [];
    if (spawnText) content.push({ type: 'text', text: spawnText });
    for (const attachment of resolvedAttachments) {
      const data = fs.readFileSync(attachment.path).toString('base64');
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: attachment.mime,
          data,
        },
      });
    }
    fs.writeFileSync(inputPath, `${JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content,
      },
    })}\n`);
  } else if (useAgyStreamJson) {
    let agyText = spawnText || '';
    if (resolvedAttachments.length > 0) {
      const attachmentList = resolvedAttachments
        .map((attachment) => `- ${attachment.path} (${attachment.filename || 'image'})`)
        .join('\n');
      const attachmentNote = `[用户附带本地图片文件，请使用 view_file 工具查看]\n${attachmentList}`;
      agyText = agyText ? `${agyText}\n\n${attachmentNote}` : attachmentNote;
    }
    fs.writeFileSync(inputPath, `${JSON.stringify({
      event: 'user',
      message: {
        content: [{ type: 'text', text: agyText }],
      },
    })}\n`);
  } else {
    fs.writeFileSync(inputPath, spawnText);
  }

  if (pendingCancelled()) {
    cleanRunDir(currentSessionId);
    return finishPendingCancelled(session);
  }
  const outputFd = fs.openSync(outputPath, 'w');
  const errorFd = fs.openSync(errorPath, 'w');

  const processStartedAtMs = Date.now();
  let proc;
  try {
    let stdinSource;
    if (usePipeStdin) {
      // stream-json requires an open pipe (not a closed file) so CLI doesn't exit on EOF prematurely
      stdinSource = 'pipe';
    } else {
      stdinSource = fs.openSync(inputPath, 'r');
    }
    proc = spawn(spawnSpec.command, spawnSpec.args, {
      env: spawnSpec.env,
      cwd: spawnSpec.cwd,
      stdio: [stdinSource, outputFd, errorFd],
      detached: !IS_WIN,
      windowsHide: true,
    });
    if (usePipeStdin) {
      // Attach stdin error handler before writing so early child exit (EPIPE) cannot
      // bubble as an unhandled stream error and crash the whole cc-web server.
      if (proc.stdin) {
        proc.stdin.on('error', (stdinErr) => {
          plog('WARN', 'process_stdin_error', {
            sessionId: currentSessionId.slice(0, 8),
            code: stdinErr?.code || null,
            error: stdinErr?.message || String(stdinErr),
          });
          const active = activeProcesses.get(currentSessionId);
          if (active && active.pid === proc.pid && !active.lastError && stdinErr?.code !== 'EPIPE') {
            active.lastError = stdinErr?.message || '写入子进程输入失败';
          }
        });
        try {
          proc.stdin.write(fs.readFileSync(inputPath));
          // Claude 的 stream-json 通道在整轮期间保持打开：中途的 control_response
          // 要从这里写回，收到 result 后由 entry.closeClaudeStdin() 关闭。
          if (!useClaudeStreamJson) proc.stdin.end();
        } catch (stdinErr) {
          plog('WARN', 'process_stdin_write_exception', {
            sessionId: currentSessionId.slice(0, 8),
            code: stdinErr?.code || null,
            error: stdinErr?.message || String(stdinErr),
          });
        }
      }
    } else {
      fs.closeSync(stdinSource);
    }
  } catch (err) {
    fs.closeSync(outputFd);
    fs.closeSync(errorFd);
    plog('ERROR', 'process_spawn_fail', { sessionId: currentSessionId.slice(0, 8), error: err.message });
    return failSpawnBeforeStart(err);
  }

  fs.closeSync(outputFd);
  fs.closeSync(errorFd);

  fs.writeFileSync(path.join(dir, 'pid'), String(proc.pid));
  fs.writeFileSync(path.join(dir, 'run-id'), runId);
  proc.unref(); // Process survives Node.js exit

  plog('INFO', 'process_spawn', {
    sessionId: currentSessionId.slice(0, 8),
    pid: proc.pid,
    agent: getSessionAgent(session),
    mode: spawnSpec.mode,
    // 记录实际传给 CLI 的模型，而不是磁盘上可能已被下一轮切换的新值。
    model: spawnSession.model || 'default',
    resume: spawnSpec.resume,
    viaSharedRouter: Boolean(spawnSpec.viaSharedRouter),
    codexHomeDir: spawnSpec.codexHomeDir || null,
    codexRuntimeKey: spawnSpec.codexRuntimeKey || null,
    args: spawnSpec.args.join(' '),
  });

  // spawn 失败（命令不存在、无执行权限）由 error 事件异步投递，上面的 try/catch 拦不到。
  // 不监听会冒泡成 uncaughtException，把整个服务连同其他会话一起打死。
  // 此时 proc.pid 为 undefined 且不会再触发 exit，收尾只能走这里。
  proc.on('error', (err) => {
    plog('ERROR', 'process_spawn_fail', {
      sessionId: currentSessionId.slice(0, 8),
      command: spawnSpec.command,
      error: err.message,
    });
    const failed = activeProcesses.get(currentSessionId);
    if (failed) {
      clearMidRunGraceTimer(failed.contextGuard);
      if (failed.tailer) failed.tailer.stop();
      activeProcesses.delete(currentSessionId);
    }
    failSpawnBeforeStart(err);
  });

  // Fast exit detection (while Node.js is running)
  proc.on('exit', (code, signal) => {
    plog('INFO', 'process_exit_event', {
      sessionId: currentSessionId.slice(0, 8),
      pid: proc.pid,
      exitCode: code,
      signal: signal,
    });
    // PID monitor may notice the disappearance before the delayed finalizer below.
    // Persist the authoritative exit result now so the monitor never substitutes
    // an unknown signal for a successful exit.
    const exiting = activeProcesses.get(currentSessionId);
    if (exiting && exiting.pid === proc.pid) {
      exiting.exitCode = code;
      exiting.signal = signal;
    }
    // Small delay to ensure file is fully flushed
    setTimeout(() => {
      // pid 一致性守卫：300ms 窗口内若收尾已被 pid monitor 等通道执行（entry 已删），
      // 或该会话已 spawn 新进程，此处必须跳过——否则会错杀新进程的 entry
      // （吞掉其输出、提前推送 done，表现为任务"瞬间完成且无回复"）
      const current = activeProcesses.get(currentSessionId);
      if (current && current.pid === proc.pid) {
        handleProcessComplete(currentSessionId, code, signal);
      }
    }, 300);
  });

  const streamWs = shouldAttachWs
    && isWsViewCurrent(ws, viewSeq)
    && wsSessionMap.get(ws) === currentSessionId
    ? ws
    // 等待代理/模型校验期间用户切走又切回（或断线重连）时，发起请求的 ws 已不再是
    // 当前页面；把流接到此刻挂载该会话的 ws，页面才能继续收到本轮输出。
    : findWsForSession(currentSessionId);

  const entry = {
    pid: proc.pid,
    runId,
    ws: streamWs,
    agent: getSessionAgent(session),
    cwd: spawnSpec.cwd,
    inputText: spawnText,
    claudeFreshContext: isClaudeSession(session) && !session.claudeSessionId,
    agyFreshContext: isAgySession(session) && !session.agyConversationId,
    agySeenToolSteps: new Set(),
    mode: session.permissionMode || 'yolo',
    codexResumed: !!spawnSpec.resume,
    codexResumeFallbackAttempted: !!options.codexResumeFallbackAttempted,
    codexEmptyFinalRetry,
    hideInHistory,
    midRunContinuation,
    rootTaskText: rootTaskText || (!hideInHistory ? textValue : null),
    fullText: '',
    attachments: resolvedAttachments,
    toolCalls: [],
    segments: [],
    claudeStdin: useClaudeStreamJson ? proc.stdin : null,
    pendingInteractions: new Map(),
    lastCost: null,
    lastUsage: null,
    startedAtMs: processStartedAtMs,
    turnStartedAtMs: null,
    turnEndedAtMs: null,
    apiDurationMs: null,
    turnApiDurationMs: null,
    claudeApiDurationBaselineMs: isClaudeSession(session)
      ? (Number.isFinite(session.claudeApiDurationBaselineMs) ? session.claudeApiDurationBaselineMs : null)
      : null,
    turnDurationMs: null,
    codexThreadUsageBaseline: getSessionAgent(session) === 'codex'
      ? codexThreadUsageBaseline(session)
      : null,
    claudeUsageByMessageId: new Map(),
    claudeUsageFromResult: false,
    lastError: null,
    errorSent: false,
    codexHomeDir: spawnSpec.codexHomeDir || '',
    codexRuntimeKey: spawnSpec.codexRuntimeKey || '',
    codexProvider: spawnSpec.codexProvider || '',
    tailer: null,
    // 本轮的网关/模型快照与请求 id：上下文守护按实际启动模型算阈值，重连页
    // 也能据此识别“当前这一轮”的终态归属。
    fixedRoute: roundRoute,
    requestId: requestId || '',
    // 守护必须按实际启动的模型初始化：等待期间磁盘上的会话可能已切到新模型，
    // 用新模型算 1M/普通阈值会把运行中压缩的 820K/170K 判反。
    contextGuard: createContextGuard(spawnSession, processStartedAtMs, initialClaudeSnap, false),
  };
  entry.closeClaudeStdin = () => {
    const stdin = entry.claudeStdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return;
    try { stdin.end(); } catch {}
  };
  activeProcesses.set(currentSessionId, entry);
  if (ws && ws.readyState === 1) {
    sendSessionList(ws);
  }

  // Tail the output file for real-time streaming
  entry.tailer = new FileTailer(outputPath, (line) => {
    try {
      const event = JSON.parse(line);
      processRuntimeEvent(entry, event, currentSessionId);
    } catch {}
  });
  entry.tailer.start();
}

function truncateObj(obj, maxLen) {
  const s = JSON.stringify(obj);
  if (s.length <= maxLen) return obj;
  return s.slice(0, maxLen) + '...';
}

function safeJsonParse(input) {
  if (input === null || input === undefined) return input;
  if (typeof input !== 'string') return input;
  const trimmed = input.trim();
  if (!trimmed) return input;
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    return input;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return input;
  }
}

function sanitizeToolInput(toolName, input) {
  const parsed = safeJsonParse(input);
  if (toolName === 'AskUserQuestion') {
    return parsed;
  }
  return truncateObj(parsed, 500);
}

const {
  sanitizeAgentChildEnv,
  buildClaudeSpawnSpec,
  buildCodexSpawnSpec,
  buildAgySpawnSpec,
  processClaudeEvent,
  processCodexEvent,
  processAgyEvent,
  processRuntimeEvent,
} = createAgentRuntime({
  processEnv: process.env,
  resolveCodexGatewayEnv,
  resolveAnthropicGateway,
  resolveAgyDefaultGateway,
  gatewayParts,
  CLAUDE_PATH,
  CODEX_PATH,
  AGY_PATH,
  MODEL_MAP,
  loadModelConfig,
  applyCustomTemplateToSettings,
  loadCodexConfig,
  prepareCodexCustomRuntime,
  wsSend,
  truncateObj,
  sanitizeToolInput,
  isInjectedClaudeUserEntry,
  loadSession,
  saveSession,
  setRuntimeSessionId,
  getRuntimeSessionId,
  onContextCheck: evaluateMidRunContextGuard,
  locateClaudeSessionJsonl,
  resolveClaudeContextSettings,
  onClaudeControlRequest: handleClaudeControlRequest,
});

// === Check Update ===
function handleCheckUpdate(ws) {
  const localVersion = (() => {
    try {
      const cl = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8');
      const m = cl.match(/##\s*v([\d.]+)/) || cl.match(/\*\*v([\d.]+)\*\*/);
      if (m) return m[1];
    } catch {}
    try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || 'unknown'; } catch {}
    return 'unknown';
  })();

  const https = require('https');
  const options = {
    hostname: 'raw.githubusercontent.com',
    path: '/ZgDaniel/cc-web/main/CHANGELOG.md',
    headers: { 'User-Agent': 'cc-web-update-check' },
    timeout: 10000,
  };

  const req = https.request(options, (res) => {
    let body = '';
    res.on('data', c => body += c);
    res.on('end', () => {
      if (res.statusCode !== 200) {
        return wsSend(ws, { type: 'update_info', localVersion, error: `HTTP ${res.statusCode}` });
      }
      const m = body.match(/##\s*v([\d.]+)/) || body.match(/\*\*v([\d.]+)\*\*/);
      const latest = m ? m[1] : null;
      if (!latest) {
        return wsSend(ws, { type: 'update_info', localVersion, error: '无法解析远端版本号' });
      }
      const hasUpdate = latest !== localVersion;
      wsSend(ws, {
        type: 'update_info',
        localVersion,
        latestVersion: latest,
        hasUpdate,
        releaseUrl: 'https://github.com/ZgDaniel/cc-web',
      });
    });
  });
  req.on('error', (e) => {
    wsSend(ws, { type: 'update_info', localVersion, error: '网络请求失败: ' + e.message });
  });
  req.on('timeout', () => {
    req.destroy();
    wsSend(ws, { type: 'update_info', localVersion, error: '请求超时' });
  });
  req.end();
}

// === Native Session Import ===

const CLAUDE_PROJECTS_DIR = path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude', 'projects');
const CODEX_SESSIONS_DIR = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'sessions');
const CODEX_STATE_DB_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'state_5.sqlite');
const CODEX_LOG_DB_PATH = path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex', 'logs_1.sqlite');

// 从 ~/.claude/projects/<dir>/<sanitized-id>.jsonl 定位 Claude 原生 transcript 文件。
// 找不到（含 HOME 缺失/目录不可读）返回 null；调用方必须容忍 null。
function locateClaudeSessionJsonl(claudeSessionId) {
  if (!claudeSessionId) return null;
  try {
    const dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR).filter((dir) => {
      try { return fs.statSync(path.join(CLAUDE_PROJECTS_DIR, dir)).isDirectory(); } catch { return false; }
    });
    for (const dir of dirs) {
      const filePath = path.join(CLAUDE_PROJECTS_DIR, dir, `${sanitizeId(claudeSessionId)}.jsonl`);
      if (fs.existsSync(filePath)) return filePath;
    }
  } catch {}
  return null;
}

// Codex rollout 可能位于默认 ~/.codex、托管 runtime home 或会话隔离 home。
// 文件名通常包含 thread id，但最终仍以首条 session_meta 的 owner 为准，
// 避免把 subagent 的 rollout 当成当前线程。
function locateCodexThreadJsonl(session) {
  const threadId = String(session?.codexThreadId || '').trim();
  if (!threadId) return null;
  const candidates = [];
  const addCandidate = (filePath) => {
    if (!filePath || candidates.includes(filePath)) return;
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) candidates.push(filePath);
    } catch {}
  };
  addCandidate(session?.importedRolloutPath);
  const dirs = [
    CODEX_SESSIONS_DIR,
    path.join(CODEX_RUNTIME_HOME, 'sessions'),
    session?.codexHomeDir ? path.join(session.codexHomeDir, 'sessions') : '',
  ];
  for (const dir of new Set(dirs.filter(Boolean))) {
    for (const filePath of walkJsonlFiles(dir)) {
      if (path.basename(filePath).includes(threadId)) addCandidate(filePath);
    }
  }
  for (const filePath of candidates) {
    const owner = readCodexRolloutOwner(filePath);
    if (owner?.threadId === threadId) return filePath;
  }
  return null;
}

function claudeProjectDirForCwd(cwd) {
  return String(path.resolve(cwd || process.env.HOME || process.cwd())).replace(/^[\/]/, '-').replace(/[\/]/g, '-');
}

function claudeTraceProjectKey(cwd) {
  const dirName = path.basename(path.resolve(cwd || process.env.HOME || process.cwd())).replace(/ /g, '_').replace(/[^A-Za-z0-9_.@-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 96) || 'root';
  const hash = crypto.createHash('sha256').update(path.resolve(cwd || process.env.HOME || process.cwd()), 'utf8').digest('hex').slice(0, 16);
  return `${dirName}.${hash}`;
}

// 定位 ai-session-trace 保存的 Claude transcript 快照。只接受 sessionId、cwd 和
// SHA-256 都匹配的快照，不把任意同 ID 文件当可恢复数据。
function locateClaudeTranscriptSnapshot(session) {
  if (!session?.claudeSessionId || !session.cwd) return null;
  const traceRoot = process.env.AI_SESSION_TRACE_ROOT || path.join(process.env.HOME || '', '.ai-session-trace');
  const snapshotDir = path.join(traceRoot, 'claude', claudeTraceProjectKey(session.cwd), sanitizeId(session.claudeSessionId));
  const transcriptPath = path.join(snapshotDir, 'transcript.jsonl');
  const digestPath = path.join(snapshotDir, 'transcript.sha256');
  let content;
  try { content = fs.readFileSync(transcriptPath); } catch { return null; }
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  let expectedDigest = '';
  try { expectedDigest = fs.readFileSync(digestPath, 'utf8').trim().split(/\s+/)[0] || ''; } catch { return null; }
  if (!/^[0-9a-f]{64}$/i.test(expectedDigest) || expectedDigest.toLowerCase() !== digest) {
    plog('WARN', 'claude_recovery_snapshot_bad_digest', { sessionId: session.id.slice(0, 8), snapshotPath: transcriptPath });
    return null;
  }
  let sessionIdMatches = false;
  for (const line of content.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.sessionId === session.claudeSessionId || entry.session_id === session.claudeSessionId) {
        sessionIdMatches = true;
        break;
      }
    } catch {}
  }
  if (!sessionIdMatches) return null;
  return { snapshotPath: transcriptPath, content, sha256: digest };
}

function requestClaudeRecovery(ws, session, text, attachments, mode, options, extraTargets = []) {
  const now = Date.now();
  for (const [token, pending] of pendingClaudeRecoveries) {
    if (pending.expiresAt <= now) pendingClaudeRecoveries.delete(token);
  }
  const recoveryToken = crypto.randomUUID();
  // 同一会话只保留最新一份待恢复消息，避免重复点击发送后旧弹窗还能重放。
  for (const [token, pending] of pendingClaudeRecoveries) {
    if (pending.sessionId === session.id) pendingClaudeRecoveries.delete(token);
  }
  pendingClaudeRecoveries.set(recoveryToken, {
    sessionId: session.id,
    text,
    attachments,
    mode,
    hideInHistory: !!options.hideInHistory,
    // 恢复后的重放仍属于原请求：在途 token 与重连快照都要用它标识这一轮，
    // 否则上一轮迟到的取消终态会被当成当前轮次收尾。
    requestId: typeof options.requestId === 'string' ? options.requestId : '',
    expiresAt: now + CLAUDE_RECOVERY_TTL_MS,
  });
  const snapshot = locateClaudeTranscriptSnapshot(session);
  plog('WARN', 'claude_recovery_required', {
    sessionId: session.id.slice(0, 8),
    claudeSessionId: session.claudeSessionId,
    snapshotAvailable: !!snapshot,
  });
  // 同一会话可能开在多个标签页（或原页断线后由新页接管）。恢复提示必须送到
  // 此刻挂载该会话的所有页面，否则接管页既看不到恢复选项，也没有失败终态。
  // recoveryToken 只生成一份，所有页面共用，避免后发的提示把先发的作废。
  const targets = [];
  for (const target of [ws, ...(Array.isArray(extraTargets) ? extraTargets : [])]) {
    if (target && target.readyState === 1 && !targets.includes(target)) targets.push(target);
  }
  for (const target of targets) {
    wsSend(target, {
      type: 'claude_recovery_required',
      sessionId: session.id,
      recoveryToken,
      claudeSessionId: session.claudeSessionId,
      snapshotAvailable: !!snapshot,
      snapshotPath: snapshot?.snapshotPath || null,
    });
  }
}

// 恢复 token 是同一会话所有挂载页共用的：任一页面完成恢复或取消后，其他页面
// 必须关闭同一个弹窗，否则会拿已消费的 token 再发一次，或把已发送的内容退回草稿。
function broadcastClaudeRecoverySettled(sessionId, recoveryToken, action) {
  for (const target of findAllWsForSession(sessionId)) {
    wsSend(target, { type: 'claude_recovery_settled', sessionId, recoveryToken, action });
  }
}

function handleClaudeRecoveryChoice(ws, msg) {
  const token = String(msg?.recoveryToken || '');
  const pending = pendingClaudeRecoveries.get(token);
  if (!pending || pending.expiresAt <= Date.now()) {
    pendingClaudeRecoveries.delete(token);
    return wsSend(ws, { type: 'error', message: 'Claude 会话恢复选项已过期，请重新发送消息。' });
  }
  const action = msg.action;
  if (msg.sessionId !== pending.sessionId || !['restore_snapshot', 'new_context', 'cancel'].includes(action)) {
    return wsSend(ws, { type: 'error', message: '无效的 Claude 会话恢复选项。' });
  }
  if (action === 'cancel') {
    pendingClaudeRecoveries.delete(token);
    broadcastClaudeRecoverySettled(pending.sessionId, token, 'cancelled');
    return;
  }
  const session = loadSession(pending.sessionId);
  if (!session || !isClaudeSession(session) || !session.claudeSessionId) {
    pendingClaudeRecoveries.delete(token);
    broadcastClaudeRecoverySettled(pending.sessionId, token, 'cancelled');
    return wsSend(ws, { type: 'error', message: '待恢复的 Claude 会话已不存在。' });
  }
  if (activeProcesses.has(session.id)) {
    return wsSend(ws, { type: 'error', message: '当前会话正在处理中，请先点击停止按钮。' });
  }

  // token 在手但会话已经恢复出可用 transcript 时，不覆盖现有文件；保留 pending
  // 让用户能改选 new_context，或取消后重新发送。
  if (action === 'restore_snapshot' && locateClaudeSessionJsonl(session.claudeSessionId)) {
    return wsSend(ws, { type: 'error', message: 'Claude transcript 已可正常恢复，无需还原快照。' });
  }

  if (action === 'restore_snapshot') {
    const snapshot = locateClaudeTranscriptSnapshot(session);
    if (!snapshot) {
      return wsSend(ws, { type: 'error', message: '没有找到通过完整性校验的 Claude transcript 快照。' });
    }
    const projectDir = path.join(CLAUDE_PROJECTS_DIR, claudeProjectDirForCwd(session.cwd));
    const targetPath = path.join(projectDir, `${sanitizeId(session.claudeSessionId)}.jsonl`);
    try {
      fs.mkdirSync(projectDir, { recursive: true });
      const tmpPath = `${targetPath}.recover-${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmpPath, snapshot.content, { mode: 0o600 });
      fs.renameSync(tmpPath, targetPath);
    } catch (e) {
      plog('ERROR', 'claude_recovery_restore_failed', { sessionId: session.id.slice(0, 8), error: e.message });
      return wsSend(ws, { type: 'error', message: `恢复 Claude transcript 失败: ${e.message}` });
    }
    plog('INFO', 'claude_recovery_snapshot_restored', {
      sessionId: session.id.slice(0, 8),
      claudeSessionId: session.claudeSessionId,
      targetPath,
      sha256: snapshot.sha256,
    });
  } else {
    const oldClaudeSessionId = session.claudeSessionId;
    session.claudeSessionId = null;
    session.claudeApiDurationBaselineMs = null;
    session.updated = new Date().toISOString();
    saveSession(session);
    plog('INFO', 'claude_recovery_new_context', {
      sessionId: session.id.slice(0, 8),
      oldClaudeSessionId,
    });
  }

  pendingClaudeRecoveries.delete(token);
  broadcastClaudeRecoverySettled(session.id, token, 'recovered');
  bumpWsViewSeq(ws);
  wsSessionMap.set(ws, session.id);
  handleMessage(ws, {
    text: pending.text,
    sessionId: session.id,
    mode: pending.mode,
    attachments: pending.attachments,
    requestId: pending.requestId || undefined,
  }, { hideInHistory: pending.hideInHistory, recoveryReplay: true });
}

function resolveClaudeSessionLocalMeta(claudeSessionId) {
  if (!claudeSessionId) return null;
  const filePath = locateClaudeSessionJsonl(claudeSessionId);
  if (!filePath) return null;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n');
    let cwd = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed);
        if (entry.type === 'user' && entry.cwd) {
          cwd = entry.cwd;
          break;
        }
      } catch {}
    }
    return { cwd, projectDir: path.basename(path.dirname(filePath)), filePath };
  } catch {}
  return null;
}

// Claude CLI 把若干系统注入和本地命令记录也写成 type=user 条目：
// <local-command-caveat>(带 isMeta)、斜杠命令的 <command-name>/<local-command-stdout>、
// subagent 完成时的 <task-notification>、! 前缀的 <bash-input>/<bash-stdout>。
// 它们不是用户说的话，取标题时必须跳过，否则标题会变成 "Caveat: The messages below were…"。
const INJECTED_USER_TAGS = new Set([
  'local-command-caveat',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'task-notification',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'system-reminder',
]);
const CLAUDE_SKILL_CONTEXT_PREFIX = /^Base directory for this skill:\s+\S/;

function extractClaudeUserText(raw) {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  return raw.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
}

function isInjectedClaudeUserEntry(entry, text) {
  if (entry?.isMeta === true) return true;
  const normalized = String(text || '').trimStart();
  if (isMidRunContinuationText(normalized)) return true;
  // stream-json marks Skill context as synthetic but omits isMeta; require both
  // signals here so a real user message with the same prefix is left untouched.
  if (entry?.isSynthetic === true && CLAUDE_SKILL_CONTEXT_PREFIX.test(normalized)) return true;
  const match = normalized.match(/^<([a-z-]+)>/);
  return match ? INJECTED_USER_TAGS.has(match[1]) : false;
}

function isMidRunCompactCommandMessage(message) {
  return message?.role === 'user'
    && message?.kind === 'local-command'
    && message?.localCommand?.type === 'slash'
    && /^\/compact(?:\s|$)/.test(String(message.localCommand.command || '').trim());
}

function isMidRunInterruptNoticeMessage(message) {
  return message?.role === 'user'
    && !message?.kind
    && String(message?.content || '').trim() === '[Request interrupted by user]';
}

function isMidRunNoResponseMessage(message) {
  return message?.role === 'assistant'
    && !(message?.toolCalls?.length)
    && String(message?.content || '').trim() === 'No response requested.';
}

function stripPrecedingMidRunCompactArtifacts(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const keptTail = [];
  let strippedCompactCmd = false;
  let strippedNoResponse = false;
  while (messages.length > 0) {
    const tail = messages[messages.length - 1];
    if (tail?.role === 'system' && tail?.kind === 'compact-summary') {
      keptTail.push(messages.pop());
      continue;
    }
    if (!strippedCompactCmd && isMidRunCompactCommandMessage(tail)) {
      strippedCompactCmd = true;
      messages.pop();
      continue;
    }
    if (strippedCompactCmd && !strippedNoResponse && isMidRunNoResponseMessage(tail)) {
      strippedNoResponse = true;
      messages.pop();
      continue;
    }
    if (strippedCompactCmd && isMidRunInterruptNoticeMessage(tail)) {
      messages.pop();
      break;
    }
    break;
  }
  while (keptTail.length > 0) {
    messages.push(keptTail.pop());
  }
}

function stripMidRunNoiseFromSavedMessages(messages) {
  const cleaned = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'user' && !message?.kind && isMidRunContinuationText(message.content)) {
      stripPrecedingMidRunCompactArtifacts(cleaned);
      continue;
    }
    cleaned.push(message);
  }
  return cleaned;
}

// /model 这类斜杠命令的回显里带 \x1b[1m 之类的样式码，是给终端看的，
// 直接渲染会变成乱码字符。
function stripAnsiCodes(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

// 标签不存在返回 null，存在但内容为空返回 ''——两者要区分开，
// <bash-stdout></bash-stdout> 是"命令没输出"，不是"这条不是输出"。
function extractClaudeTagBody(text, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m ? m[1] : null;
}

const LOCAL_COMMAND_OUTPUT_LIMIT = 4000;

function trimLocalCommandOutput(text) {
  const out = stripAnsiCodes(text).trim();
  return out.length > LOCAL_COMMAND_OUTPUT_LIMIT
    ? `${out.slice(0, LOCAL_COMMAND_OUTPUT_LIMIT)}\n…(输出已截断)`
    : out;
}

// 本地命令在 jsonl 里是相邻两条 type=user：一条输入、一条输出。
// ! 前缀的 shell 命令用 <bash-input> / <bash-stdout>+<bash-stderr>（同一条里两个标签都在，
// 任一可为空），斜杠命令用 <command-name>+<command-args> / <local-command-stdout>。
function parseClaudeLocalCommand(text) {
  const s = String(text || '').trimStart();

  const bashInput = extractClaudeTagBody(s, 'bash-input');
  if (bashInput !== null) {
    return { part: 'input', type: 'bash', command: bashInput.trim() };
  }

  const cmdName = extractClaudeTagBody(s, 'command-name');
  if (cmdName !== null) {
    const args = (extractClaudeTagBody(s, 'command-args') || '').trim();
    return {
      part: 'input',
      type: 'slash',
      command: [cmdName.trim(), args].filter(Boolean).join(' '),
    };
  }

  const stdout = extractClaudeTagBody(s, 'bash-stdout') ?? extractClaudeTagBody(s, 'local-command-stdout');
  const stderr = extractClaudeTagBody(s, 'bash-stderr') ?? extractClaudeTagBody(s, 'local-command-stderr');
  if (stdout !== null || stderr !== null) {
    return {
      part: 'output',
      stdout: trimLocalCommandOutput(stdout),
      stderr: trimLocalCommandOutput(stderr),
    };
  }

  return null;
}

function parseJsonlToMessages(lines) {
  const messages = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch { continue; }
    if (entry.type === 'user') {
      const raw = entry.message?.content;
      let content = '';
      let directImageCount = 0;
      if (typeof raw === 'string') {
        content = raw;
      } else if (Array.isArray(raw)) {
        // skip tool_result blocks, only take text blocks and direct user image blocks
        content = raw
          .filter(b => b.type === 'text')
          .map(b => b.text || '')
          .join('');
        directImageCount = raw.filter(b => b.type === 'image').length;
      }
      if (content.trim()) {
        // 上下文压缩后 CLI 自动注入的续接摘要(isCompactSummary)不是用户手打的，
        // 但它承接了压缩点之后的对话，有阅读价值——标成系统消息而非用户发言，
        // 否则会顶着 user 身份和真正的提问挤在一起。
        if (entry.isCompactSummary === true) {
          messages.push({ role: 'system', kind: 'compact-summary', content, timestamp: entry.timestamp || null });
          continue;
        }
        // 本地命令原样显示就是一堆裸 XML 标签。折成一条 local-command 消息，
        // 紧跟的那条输出并进同一条里，前端按"命令 + 输出"的卡片渲染。
        const local = parseClaudeLocalCommand(content);
        if (local?.part === 'input') {
          messages.push({
            role: 'user',
            kind: 'local-command',
            content: '',
            localCommand: { type: local.type, command: local.command, stdout: '', stderr: '' },
            timestamp: entry.timestamp || null,
          });
          continue;
        }
        if (local?.part === 'output') {
          // 找不到配对的输入（历史被截断）就整条丢掉，不回退成裸 XML
          const prev = messages[messages.length - 1];
          if (prev?.kind === 'local-command') {
            prev.localCommand.stdout = local.stdout;
            prev.localCommand.stderr = local.stderr;
          }
          continue;
        }
        if (isMidRunContinuationText(content)) {
          stripPrecedingMidRunCompactArtifacts(messages);
          continue;
        }
        // caveat、系统提醒、subagent 完成通知等纯注入内容不是用户说的话，没有阅读价值
        if (isInjectedClaudeUserEntry(entry, content)) continue;

        messages.push({ role: 'user', content, timestamp: entry.timestamp || null });
      } else if (directImageCount > 0 && entry.isMeta !== true && entry.isCompactSummary !== true) {
        messages.push({ role: 'user', content: '', _nativeImageCount: directImageCount, timestamp: entry.timestamp || null });
      }
    } else if (entry.type === 'assistant') {
      const blocks = entry.message?.content;
      if (!Array.isArray(blocks)) continue;
      let content = '';
      const toolCalls = [];
      const segments = [];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) {
          content += b.text;
          appendAssistantSegment(segments, { type: 'text', content: b.text });
        } else if (b.type === 'tool_use') {
          const toolCall = { name: b.name, id: b.id, input: b.input, done: true };
          toolCalls.push(toolCall);
          appendAssistantSegment(segments, { type: 'tools', toolCalls: [toolCall] });
        }
        // skip thinking blocks
      }
      if (content.trim() || toolCalls.length > 0) {
        messages.push({ role: 'assistant', content, toolCalls, segments, timestamp: entry.timestamp || null });
      }
    }
    // skip other types
  }
  return messages;
}

const {
  parseCodexRolloutLines,
  getCodexRolloutFiles,
  getImportedCodexThreadIds,
  parseCodexRolloutFile,
  readCodexRolloutOwner,
} = createCodexRolloutStore({
  codexSessionsDir: CODEX_SESSIONS_DIR,
  sessionsDir: SESSIONS_DIR,
  normalizeSession,
  sanitizeToolInput,
});

function readLatestCodexTurnUsage(filePath, afterMs = 0) {
  if (!filePath) return null;
  let content;
  try { content = fs.readFileSync(filePath, 'utf8'); } catch { return null; }
  let latest = null;
  let latestMs = -Infinity;
  let latestTokenCount = null;
  let latestTokenCountMs = -Infinity;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('token')) continue;
    let record;
    try { record = JSON.parse(trimmed); } catch { continue; }
    const recordedMs = Date.parse(record.timestamp || '');
    if (!Number.isFinite(recordedMs) || recordedMs < afterMs) continue;
    if (record.type === 'token_usage_record' && record.payload?.turn_token_usage) {
      if (recordedMs >= latestMs) {
        latest = record.payload.turn_token_usage;
        latestMs = recordedMs;
      }
    } else if (record.type === 'event_msg' && record.payload?.type === 'token_count') {
      const usage = record.payload?.info?.last_token_usage;
      if (usage && recordedMs >= latestTokenCountMs) {
        latestTokenCount = usage;
        latestTokenCountMs = recordedMs;
      }
    }
  }
  return latest || latestTokenCount;
}

function readCodexTurnUsageForEntry(session, entry, afterMs = entry?.startedAtMs) {
  const filePath = session?.agent === 'codex' ? locateCodexThreadJsonl(session) : null;
  return readLatestCodexTurnUsage(filePath, Number(afterMs) || 0);
}

function getImportedSessionIds() {
  const imported = new Set();
  try {
    for (const f of fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'))) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
        if (s.claudeSessionId) imported.add(s.claudeSessionId);
      } catch {}
    }
  } catch {}
  return imported;
}

function handleListNativeSessions(ws) {
  const groups = [];
  try {
    const imported = getImportedSessionIds();
    const dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR).filter(d => {
      try { return fs.statSync(path.join(CLAUDE_PROJECTS_DIR, d)).isDirectory(); } catch { return false; }
    });
    for (const dir of dirs) {
      const dirPath = path.join(CLAUDE_PROJECTS_DIR, dir);
      const sessionItems = [];
      try {
        const files = fs.readdirSync(dirPath).filter(f => f.endsWith('.jsonl'));
        for (const f of files) {
          const sessionId = f.replace('.jsonl', '');
          const filePath = path.join(dirPath, f);
          try {
            const content = fs.readFileSync(filePath, 'utf8');
            const lines = content.split('\n');
            // Find first user message for title
            // 兜底时在 UUID 前缀后标注"(无用户对话)"，这类会话没有任何真实用户输入
            let title = `${sessionId.slice(0, 20)}(无用户对话)`;
            let titleFound = false;
            let cwd = null;
            let updatedAt = null;
            let lastTs = null;
            for (const line of lines) {
              const t = line.trim();
              if (!t) continue;
              try {
                const e = JSON.parse(t);
                if (e.timestamp) lastTs = e.timestamp;
                if (e.type === 'user') {
                  if (!cwd) cwd = e.cwd || null;
                  if (!titleFound) {
                    const text = extractClaudeUserText(e.message?.content);
                    if (text.trim() && !isInjectedClaudeUserEntry(e, text)) {
                      title = text.trim().slice(0, 80).replace(/\n/g, ' ');
                      titleFound = true;
                    }
                  }
                }
              } catch {}
            }
            updatedAt = lastTs;
            sessionItems.push({ sessionId, title, cwd, updatedAt, alreadyImported: imported.has(sessionId) });
          } catch {}
        }
      } catch {}
      if (sessionItems.length > 0) {
        sessionItems.sort((a, b) => {
          if (!a.updatedAt) return 1;
          if (!b.updatedAt) return -1;
          return new Date(b.updatedAt) - new Date(a.updatedAt);
        });
        groups.push({ dir, sessions: sessionItems });
      }
    }
  } catch {}
  wsSend(ws, { type: 'native_sessions', groups });
}

function handleImportNativeSession(ws, msg) {
  const { sessionId, projectDir } = msg;
  if (!sessionId || !projectDir) {
    return wsSend(ws, { type: 'error', message: '缺少 sessionId 或 projectDir' });
  }
  const filePath = path.join(CLAUDE_PROJECTS_DIR, String(projectDir), `${sanitizeId(sessionId)}.jsonl`);
  if (!filePath.startsWith(CLAUDE_PROJECTS_DIR)) {
    return wsSend(ws, { type: 'error', message: '非法路径' });
  }
  let content;
  try { content = fs.readFileSync(filePath, 'utf8'); } catch {
    return wsSend(ws, { type: 'error', message: '无法读取会话文件' });
  }
  const lines = content.split('\n');
  const messages = mergeAssistantSegmentsByTurn(parseJsonlToMessages(lines));

  // Find or create cc-web session with this claudeSessionId
  let existingSession = null;
  try {
    for (const f of fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'))) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
        if (s.claudeSessionId === sessionId) { existingSession = s; break; }
      } catch {}
    }
  } catch {}
  if (existingSession?.messages?.length) {
    preserveUserMessageAttachments(existingSession.messages, messages);
  }
  finalizeImportedNativeMessages(messages);

  // Determine title and cwd from messages/raw
  // 与列表同口径：兜底标题带"(无用户对话)"标注，扫描不到真实用户消息时保留
  let title = `${sessionId.slice(0, 20)}(无用户对话)`;
  let cwd = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t);
      if (e.type === 'user') {
        if (!cwd) cwd = e.cwd || null;
        const text = extractClaudeUserText(e.message?.content);
        // 与列表同一口径：跳过 caveat/本地命令这类注入条目，否则标题会变成
        // "<local-command-caveat>Caveat: The messages below were…"
        if (text.trim() && !isInjectedClaudeUserEntry(e, text)) {
          title = text.trim().slice(0, 60).replace(/\n/g, ' ');
          break;
        }
      }
    } catch {}
  }

  const id = existingSession ? existingSession.id : crypto.randomUUID();
  const session = {
    id,
    title,
    created: existingSession?.created || new Date().toISOString(),
    updated: new Date().toISOString(),
    agent: 'claude',
    claudeSessionId: sessionId,
    codexThreadId: null,
    importedFrom: projectDir,
    model: existingSession?.model || null,
    permissionMode: existingSession?.permissionMode || 'yolo',
    totalCost: existingSession?.totalCost || 0,
    totalUsage: existingSession?.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    lastTurnStats: existingSession?.lastTurnStats || null,
    messages,
    cwd: cwd || existingSession?.cwd || null,
  };
  saveSession(session);
  stopImportedSync(ws);
  bumpWsViewSeq(ws);
  wsSessionMap.set(ws, id);
  wsSend(ws, {
    type: 'session_info',
    sessionId: id,
    messages: session.messages,
    title: session.title,
    mode: session.permissionMode,
    model: sessionModelLabel(session),
    effort: session.effort || '',
    agent: getSessionAgent(session),
    cwd: session.cwd,
    totalCost: session.totalCost || 0,
    totalUsage: session.totalUsage || null,
    lastTurnStats: session.lastTurnStats || null,
    contextUsage: getSessionContextUsage(session, null),
    updated: session.updated,
    hasUnread: false,
    historyPending: false,
    isRunning: false,
    taskMode: session.taskMode || 'local',
    sshHostId: session.sshHostId || '',
    remoteCwd: session.remoteCwd || '',
  });
  sendSessionList(ws);
  startImportedSync(ws, id);
}

function handleListCodexSessions(ws) {
  const imported = getImportedCodexThreadIds();
  const items = [];
  const seen = new Set();
  for (const filePath of getCodexRolloutFiles()) {
    const parsed = parseCodexRolloutFile(filePath);
    if (!parsed?.meta?.threadId) continue;
    // subagent 派生的子线程不是独立会话，终端 codex 也不列它们
    if (parsed.meta.source === 'subagent') continue;
    if (seen.has(parsed.meta.threadId)) continue;
    seen.add(parsed.meta.threadId);
    const title = parsed.meta.title || parsed.meta.threadId.slice(0, 20);
    items.push({
      threadId: parsed.meta.threadId,
      title,
      cwd: parsed.meta.cwd || null,
      updatedAt: parsed.meta.updatedAt || null,
      cliVersion: parsed.meta.cliVersion || '',
      source: parsed.meta.source || '',
      rolloutPath: filePath,
      alreadyImported: imported.has(parsed.meta.threadId),
    });
  }
  wsSend(ws, { type: 'codex_sessions', sessions: items });
}

function handleImportCodexSession(ws, msg) {
  const threadId = String(msg?.threadId || '').trim();
  if (!threadId) {
    return wsSend(ws, { type: 'error', message: '缺少 threadId' });
  }

  let parsed = null;
  const requestedPath = msg?.rolloutPath ? path.resolve(String(msg.rolloutPath)) : '';
  if (requestedPath && requestedPath.startsWith(CODEX_SESSIONS_DIR) && fs.existsSync(requestedPath)) {
    parsed = parseCodexRolloutFile(requestedPath);
  }
  if (!parsed) {
    for (const filePath of getCodexRolloutFiles()) {
      const candidate = parseCodexRolloutFile(filePath);
      if (candidate?.meta?.threadId === threadId) {
        parsed = candidate;
        break;
      }
    }
  }

  if (!parsed || parsed.meta.threadId !== threadId) {
    return wsSend(ws, { type: 'error', message: '未找到对应的 Codex 会话文件' });
  }

  let existingSession = null;
  try {
    for (const f of fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'))) {
      try {
        const s = normalizeSession(JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8')));
        if (s.codexThreadId === threadId) { existingSession = s; break; }
      } catch {}
    }
  } catch {}

  const id = existingSession ? existingSession.id : crypto.randomUUID();
  const session = {
    id,
    title: parsed.meta.title || existingSession?.title || threadId.slice(0, 20),
    created: existingSession?.created || new Date().toISOString(),
    updated: new Date().toISOString(),
    agent: 'codex',
    claudeSessionId: null,
    codexThreadId: threadId,
    codexProvider: parsed.meta.modelProvider || existingSession?.codexProvider || '',
    importedFrom: 'codex',
    importedRolloutPath: parsed.filePath,
    model: existingSession?.model || null,
    permissionMode: existingSession?.permissionMode || 'yolo',
    totalCost: existingSession?.totalCost || 0,
    totalUsage: parsed.totalUsage || existingSession?.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    lastTurnStats: existingSession?.lastTurnStats || null,
    messages: parsed.messages,
    cwd: parsed.meta.cwd || existingSession?.cwd || null,
  };

  saveSession(session);
  stopImportedSync(ws);
  bumpWsViewSeq(ws);
  wsSessionMap.set(ws, id);
  wsSend(ws, {
    type: 'session_info',
    sessionId: id,
    messages: session.messages,
    title: session.title,
    mode: session.permissionMode,
    model: sessionModelLabel(session),
    effort: session.effort || '',
    agent: getSessionAgent(session),
    cwd: session.cwd,
    totalCost: session.totalCost || 0,
    totalUsage: session.totalUsage || null,
    lastTurnStats: session.lastTurnStats || null,
    contextUsage: getSessionContextUsage(session, null),
    updated: session.updated,
    hasUnread: false,
    historyPending: false,
    isRunning: false,
    taskMode: session.taskMode || 'local',
    sshHostId: session.sshHostId || '',
    remoteCwd: session.remoteCwd || '',
  });
  sendSessionList(ws);
  startImportedSync(ws, id);
}

function handleListCwdSuggestions(ws) {
  const paths = new Set();
  // Always include HOME
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (home) paths.add(home);
  wsSend(ws, { type: 'cwd_suggestions', paths: Array.from(paths).sort() });
}

// === Startup ===
// 恢复要同步回放残留 run 目录里的 output.jsonl，耗时随回合长度增长。放到 listen
// 回调里执行：端口先绑好、SIGTERM/SIGINT 处理器已注册，恢复拖慢时服务仍可控。

// WS 心跳（ws 库官方 heartbeat 模式）：每轮先把客户端标记为待验证并发 ping；
// 下一轮仍见 isAlive===false（无 pong 回应）判定为死连接，terminate 释放。
// 网络闪断后无需等 TCP 超时即可发现死连接。定时器不 unref（服务常驻）
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) { client.terminate(); continue; }
    client.isAlive = false;
    try { client.ping(); } catch {}
  }
}, WS_PING_INTERVAL_MS);

// Periodic heartbeat: log active processes status every 60s
setInterval(() => {
  if (activeProcesses.size === 0) return;
  const procs = [];
  for (const [sid, entry] of activeProcesses) {
    const alive = isProcessRunning(entry.pid);
    procs.push({
      sessionId: sid.slice(0, 8),
      pid: entry.pid,
      alive,
      wsConnected: !!entry.ws,
      wsDisconnectTime: entry.wsDisconnectTime || null,
      responseLen: (entry.fullText || '').length,
    });
  }
  plog('INFO', 'heartbeat', { activeCount: procs.length, wsClients: wss.clients.size, processes: procs });
}, 60000);

plog('INFO', 'server_start', { port: PORT });

let shuttingDown = false;

function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  plog('INFO', 'server_shutdown_start', { reason, activeProcesses: activeProcesses.size });

  try {
    for (const client of wss.clients) {
      try { client.close(1001, 'server shutting down'); } catch {}
    }
  } catch {}

  try {
    if (agyAcpClient) agyAcpClient.close();
  } catch {}

  try {
    for (const [, entry] of activeProcesses) {
      if (entry.tailer) entry.tailer.stop();
    }
  } catch {}

  const forceTimer = setTimeout(() => {
    plog('WARN', 'server_shutdown_forced', { reason });
    process.exit(exitCode);
  }, 5000);
  forceTimer.unref?.();

  try {
    server.close(() => {
      clearTimeout(forceTimer);
      plog('INFO', 'server_shutdown_complete', { reason });
      process.exit(exitCode);
    });
  } catch (err) {
    clearTimeout(forceTimer);
    plog('ERROR', 'server_shutdown_error', { reason, error: err.message });
    process.exit(exitCode);
  }
}

function killPortOccupant(port) {
  try {
    const result = require('child_process').execSync(`lsof -ti :${port}`, { encoding: 'utf8' }).trim();
    if (!result) return false;
    for (const pid of result.split('\n').map(Number).filter(Boolean)) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    // Wait for port to be released
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const check = require('child_process').execSync(`lsof -ti :${port}`, { encoding: 'utf8' }).trim();
        if (!check) return true;
      } catch { return true; }
      require('child_process').execSync('sleep 0.2', { stdio: 'ignore' });
    }
    return true;
  } catch { return false; }
}

function handleServerListenError(err) {
  if (err && err.code === 'EADDRINUSE') {
    plog('WARN', 'server_port_in_use_retry', { port: PORT, host: HOST });
    if (killPortOccupant(PORT)) {
      try { server.listen(PORT, HOST); } catch {}
      return;
    }
    plog('ERROR', 'server_port_in_use', { port: PORT, error: err.message });
    console.error(`CC-Web server failed: ${HOST}:${PORT} is already in use.`);
    process.exit(98);
    return;
  }
  plog('ERROR', 'server_error', { error: err?.message || String(err) });
  console.error(err);
  process.exit(1);
}

server.on('error', handleServerListenError);

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('uncaughtException', (err) => {
  if (err && err.code === 'EADDRINUSE') return handleServerListenError(err);
  plog('ERROR', 'uncaught_exception', { error: err?.stack || err?.message || String(err) });
  console.error(err);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  plog('ERROR', 'unhandled_rejection', { error: reason?.stack || reason?.message || String(reason) });
});

server.listen(PORT, HOST, () => {
  ensureAuthLoaded();
  console.log(`CC-Web server listening on ${HOST}:${PORT}`);
  recoverProcesses();
  restoreSessionLoops();
});
