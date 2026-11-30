#!/usr/bin/env node

/**
 * 端到端隔离回归测试（约 880 行，无测试框架）。
 *
 * 启动方式：npm run regression
 *
 * 隔离机制：
 *   - 抢空闲端口 + mkdtemp 建临时根
 *   - 通过 CC_WEB_CONFIG_DIR/SESSIONS_DIR/LOGS_DIR/HOME 环境变量指向临时目录
 *   - CLAUDE_PATH/CODEX_PATH 指向 mock-claude.js / mock-codex.js
 *
 * 断言：nextMessage 轮询 messages 数组（50ms 间隔，15s 超时），
 *      process.log 直接 grep process_spawn 行校验 spawn 参数。
 *
 * 覆盖场景：
 *   - Codex/Claude config 保存/回读 + API key 掩码
 *   - /init /model /compact（含自动 compact 重试）
 *   - Claude token 超限 → 自动 /compact + 重放（P0 正则补全，mock stderr 报 Prompt is too long）
 *   - Claude 预防性水位压缩：高水位 resume 会话先压缩再重放（P2）+ compact_boundary
 *     事件透传为含 token 数的 system_message（P1）
 *   - lib/context-usage 单元：jsonl 尾扫求和 / 无 usage / 文件缺失 / 1m-普通窗口四组合
 *   - 附件上传 → 带图消息 → session JSON 持久化
 *   - 模式切换保 thread id（Codex + Claude 双侧）
 *   - Codex Profile 切换 → 隔离 runtime config.toml
 *   - Claude /goal 多轮自治（TURN_1 → goal_feedback → TURN_2 顺序断言）
 *   - Codex /goal 兼容提示 + /loop 持久化调度与取消
 *   - Native session 导入（Claude .jsonl + Codex rollout + SQLite）
 *   - Codex 导入删除（JSON + rollout + SQLite thread 三处清理）
 *   - 会话标题手动体检 + 每轮结束自动整理（手工标题优先）
 *
 * 安全/健壮性覆盖（5 项目标 + 7 项断言）：
 *   - 改密失效 + 新 token 立即可用 + 并发连接被踢下线（testPasswordChangeAtomicity）
 *   - tokens.json 绝对过期/缺失字段迁移（testAuthStoreTokenMigration）
 *   - XSS：CSP 头 + DOMPurify sanitize + 无内联 onclick（testXssHardening）
 *   - WS 重连不重渲染聊天区（testWsReconnectPreservesState）
 *   - WS 心跳协议级 ping + 运行中任务 activeOutput 断线补齐（testWsHeartbeatAndActiveOutput）
 *   - atomicWriteJson + kill 进程组 + HTTP 旧 token 拒绝（testRobustnessHardening）
 *   - 用户停止先发 SIGINT，让 Codex 先闭合未完成 tool call（testCodexAbortGracefulSignal）
 *   - XFF 解析纯函数单测（testClientIpResolution）
 *   - 可信代理 + IP 封禁端到端（testIpBanEnforcement）
 *   - spawn 失败（CLI 路径不存在）只报错单个会话，服务不退出（testSpawnFailureIsolation）
 *   - 新建会话 cwd 展开 ~ 并校验存在性（testSessionCwdValidation）
 *
 * 盲区：无前端 DOM driver；无浏览器运行时 XSS 验证（依赖 DOMPurify 库可信度）；
 *      无并发场景；无断电级持久化测试；无 Windows taskkill 覆盖。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');

const REPO_DIR = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(REPO_DIR, 'server.js');
const MOCK_CLAUDE = path.join(REPO_DIR, 'scripts', 'mock-claude.js');
const MOCK_CODEX = path.join(REPO_DIR, 'scripts', 'mock-codex.js');
const { createAgentRuntime } = require(path.join(REPO_DIR, 'lib', 'agent-runtime.js'));
const {
  mergeCodexHistoryByUserTurn,
  needsCodexToolLayoutMigration,
} = require(path.join(REPO_DIR, 'lib', 'codex-history-migration.js'));
const {
  createSessionBodySearch,
  extractMessageText,
} = require(path.join(REPO_DIR, 'lib', 'session-body-search.js'));
const {
  buildUsageRanges,
  createUsageCollector,
  cacheReadTokensFromRow,
} = require(path.join(REPO_DIR, 'lib', 'llmproxy-usage.js'));
const {
  createApirouterUsageCollector,
  parseRetryAfterMs,
} = require(path.join(REPO_DIR, 'lib', 'apirouter-usage.js'));
const {
  parseEnvFile,
  createGatewayEnvResolver,
} = require(path.join(REPO_DIR, 'lib', 'gateway-env.js'));
const {
  normalizeGateway,
  gatewayParts,
  DEFAULT_NEW_SESSION_GATEWAYS,
  defaultNewSessionGateway,
} = require(path.join(REPO_DIR, 'lib', 'gateway-routing.js'));
const {
  createCodexProxyManager,
  isCompatibleHealth,
} = require(path.join(REPO_DIR, 'lib', 'codex-proxy-manager.js'));
const {
  calculateCacheHitRate,
  calculateOutputTokensPerSecond,
  createTurnStats,
  subtractTurnUsage,
} = require(path.join(REPO_DIR, 'lib', 'turn-stats.js'));

function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      server.close(() => resolve(port));
    });
  });
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function testCodexHistoryMigration() {
  const snapshot = [
    { role: 'user', content: 'first migration prompt', attachments: [{ id: 'keep-attachment' }] },
    { role: 'assistant', content: 'first visible answer with a long stable tail', toolCalls: [{ name: 'exec', id: 'old-1' }] },
    { role: 'user', content: 'second migration prompt' },
    { role: 'assistant', content: 'old compact streamed answer', toolCalls: [{ name: 'exec', id: 'old-2' }] },
    { role: 'user', content: 'browser only prompt' },
    { role: 'assistant', content: 'browser only answer', toolCalls: [] },
  ];
  const native = [
    { role: 'user', content: 'first migration prompt' },
    {
      role: 'assistant',
      content: 'first visible answer with a long stable tail\n\nexpanded native detail',
      toolCalls: [{ name: 'exec', id: 'native-1', input: 'native one' }],
      segments: [
        { type: 'text', content: 'first visible answer with a long stable tail' },
        { type: 'tools', toolCalls: [{ name: 'exec', id: 'native-1', input: 'native one' }] },
        { type: 'text', content: 'expanded native detail' },
      ],
    },
    { role: 'user', content: 'second migration prompt' },
    {
      role: 'assistant',
      content: 'old compact streamed answer',
      toolCalls: [{ name: 'exec', id: 'native-2', input: 'native two' }],
      segments: [
        { type: 'text', content: 'old compact streamed answer' },
        { type: 'tools', toolCalls: [{ name: 'exec', id: 'native-2', input: 'native two' }] },
      ],
    },
    { role: 'user', content: 'native only prompt' },
    { role: 'assistant', content: 'native only answer', toolCalls: [], segments: [{ type: 'text', content: 'native only answer' }] },
  ];

  assert(needsCodexToolLayoutMigration(snapshot, native), 'Codex legacy snapshot should migrate when user turns and text anchors agree');
  const merged = mergeCodexHistoryByUserTurn(snapshot, native);
  assert(merged.length === 8, `Codex migration should replace matched turns and retain unmatched turns (got ${merged.length})`);
  assert(merged[0] === snapshot[0], 'Codex migration must preserve cc-web-only user fields');
  assert(merged[1].segments?.map((segment) => segment.type).join(',') === 'text,tools,text', 'First matched assistant turn must adopt native ordered segments');
  assert(merged[3].segments?.map((segment) => segment.type).join(',') === 'text,tools', 'Second matched assistant turn must adopt native ordered segments');
  assert(merged[4].content === 'native only prompt', 'Codex migration must retain native-only terminal turns');
  assert(merged[4].segments === undefined, 'Unmatched native user turns must not receive fabricated segments');
  assert(merged[6].content === 'browser only prompt' && merged[7].content === 'browser only answer', 'Codex migration must retain cc-web-only turns');

  const unrelated = [
    { role: 'user', content: 'first migration prompt' },
    { role: 'assistant', content: 'completely unrelated native response', toolCalls: [], segments: [{ type: 'text', content: 'completely unrelated native response' }] },
    { role: 'user', content: 'native only prompt' },
    { role: 'assistant', content: 'native only answer', toolCalls: [], segments: [{ type: 'text', content: 'native only answer' }] },
  ];
  assert(!needsCodexToolLayoutMigration(snapshot, unrelated), 'Codex migration must reject unanchored assistant text');

  const shorterUnrelated = [
    { role: 'user', content: 'different first prompt' },
    { role: 'assistant', content: 'first visible answer with a long stable tail', toolCalls: [], segments: [{ type: 'text', content: 'first visible answer with a long stable tail' }] },
  ];
  assert(!needsCodexToolLayoutMigration(snapshot, shorterUnrelated), 'Shorter unrelated rollout must not truncate cc-web history');

  const trailingSnapshot = [
    { role: 'user', content: 'trailing migration prompt' },
    { role: 'assistant', content: 'trailing stable answer', toolCalls: [] },
    { role: 'user', content: 'new turn already persisted by cc-web' },
    { role: 'assistant', content: 'new turn answer still absent from rollout', toolCalls: [] },
  ];
  const trailingNative = [
    { role: 'user', content: 'trailing migration prompt' },
    { role: 'assistant', content: 'trailing stable answer', toolCalls: [], segments: [{ type: 'text', content: 'trailing stable answer' }] },
    { role: 'user', content: 'new turn already persisted by cc-web' },
  ];
  assert(needsCodexToolLayoutMigration(trailingSnapshot, trailingNative), 'Codex migration should handle a rollout lagging one completed cc-web turn');
  const trailingMerged = mergeCodexHistoryByUserTurn(trailingSnapshot, trailingNative);
  assert(trailingMerged.length === 4 && trailingMerged[3].content === 'new turn answer still absent from rollout', 'Trailing native lag must preserve the completed cc-web answer');

  const localBoundarySnapshot = [
    { role: 'user', content: 'local boundary prompt' },
    { role: 'assistant', content: 'same short reply', toolCalls: [] },
    { role: 'system', kind: 'compact', content: 'local boundary notice' },
  ];
  const localBoundaryNative = [
    { role: 'user', content: 'local boundary prompt' },
    { role: 'assistant', content: 'same short reply', toolCalls: [], segments: [{ type: 'text', content: 'same short reply' }] },
  ];
  const localBoundaryMerged = mergeCodexHistoryByUserTurn(localBoundarySnapshot, localBoundaryNative);
  assert(localBoundaryMerged[1].segments?.[0]?.content === 'same short reply', 'Exact short assistant replies should migrate');
  assert(localBoundaryMerged.some((message) => message.content === 'local boundary notice'), 'Codex migration must retain local system messages inside a turn');
  console.log('Codex history migration checks passed.');
}

function testTurnStats() {
  const claudeUsage = {
    input_tokens: 120,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 50,
    output_tokens: 40,
  };
  const codexUsage = { input_tokens: 100, cached_input_tokens: 25, output_tokens: 20 };
  assert(Math.abs(calculateCacheHitRate('claude', claudeUsage) - 0.15) < 1e-12,
    'Claude cache hit rate must use cache read divided by all input categories');
  assert(Math.abs(calculateCacheHitRate('codex', codexUsage) - 0.25) < 1e-12,
    'Codex cache hit rate must use cached input divided by input');
  assert(calculateCacheHitRate('claude', {}) === null, 'Zero cache denominator must be unavailable');
  assert(calculateCacheHitRate('codex', { input_tokens: 0, cached_input_tokens: 5 }) === null,
    'Codex cache rate must not divide by zero');
  assert(calculateCacheHitRate('codex', { input_tokens: 100, output_tokens: 10 }) === null,
    'Missing Codex cache details must remain unavailable');
  assert(calculateCacheHitRate('claude', { input_tokens: 100 }) === null,
    'Missing Claude cache details must remain unavailable');
  assert(calculateOutputTokensPerSecond(40, 1500) === 40 / 1.5,
    'Output speed must use exact turn duration rather than session age');
  assert(calculateOutputTokensPerSecond(40, 0) === null, 'Zero duration must not produce infinite speed');
  assert(calculateOutputTokensPerSecond(0, 1000) === 0, 'Zero output tokens are a valid measured value');

  const claudeStats = createTurnStats({
    agent: 'claude', usage: claudeUsage, durationMs: 1500,
    durationSource: 'claude_api_duration', durationIncludesToolWait: false,
  });
  assert(claudeStats.usage.cacheCreationInputTokens === 50, 'Claude cache-write tokens must survive normalization');
  assert(claudeStats.durationIncludesToolWait === false, 'Claude API duration must be marked as excluding tools');

  const codexStats = createTurnStats({ agent: 'codex', usage: codexUsage, durationMs: 2000 });
  assert(codexStats.durationIncludesToolWait === true, 'Codex wall time must disclose included process wait');
  const codexDelta = subtractTurnUsage(
    { input_tokens: 150, cached_input_tokens: 50, output_tokens: 40 },
    { input_tokens: 100, cached_input_tokens: 25, output_tokens: 20 },
  );
  assert(codexDelta.inputTokens === 50 && codexDelta.cachedInputTokens === 25 && codexDelta.outputTokens === 20,
    'Codex cumulative usage fallback must produce the current-turn delta');
  console.log('Turn stats checks passed.');
}

function testRecoveredSessionUsage() {
  const source = fs.readFileSync(SERVER_PATH, 'utf8');
  const start = source.indexOf('function normalizeUsageTotals');
  const end = source.indexOf('function usageTotalsEqual', start);
  assert(start >= 0 && end > start, 'Recovered session usage helpers must be extractable');
  const recoveredSessionUsage = new Function('fs',
    `${source.slice(start, end)}\nreturn recoveredSessionUsage;`)(fs);

  const codexSession = { totalUsage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 } };
  const codexUsage = recoveredSessionUsage(codexSession, {
    agent: 'codex',
    lastUsage: { input_tokens: 3, cached_input_tokens: 1, output_tokens: 1 },
    codexCumulativeUsage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 },
  });
  assert(codexUsage.inputTokens === 10 && codexUsage.cachedInputTokens === 4 && codexUsage.outputTokens === 2,
    'Codex recovery must replace cumulative usage instead of adding the turn delta again');

  const claudeUsage = recoveredSessionUsage(
    { totalUsage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 } },
    { agent: 'claude', lastUsage: { input_tokens: 3, cached_input_tokens: 1, output_tokens: 1 } },
  );
  assert(claudeUsage.inputTokens === 13 && claudeUsage.cachedInputTokens === 5 && claudeUsage.outputTokens === 3,
    'Claude recovery must add one turn-local usage to the persisted total');
  console.log('Recovered session usage checks passed.');
}

function testSessionOverviewMatcher() {
  const source = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const start = source.indexOf('  function createSessionOverviewMatcher');
  const end = source.indexOf('  function getSessionOverviewMatches', start);
  assert(start >= 0 && end > start, 'Session overview matcher must be extractable from public/app.js');
  const createMatcher = new Function(`${source.slice(start, end)}\nreturn createSessionOverviewMatcher;`)();

  const plain = createMatcher('foo.*', false);
  assert(!plain.error && plain.matches(['literal foo.* text']), 'Plain search must treat regex metacharacters literally');
  assert(!plain.matches(['fooxx text']), 'Plain search must not interpret .* as a wildcard');
  assert(createMatcher('ALPHA', false).matches(['alpha']), 'Plain search must remain case-insensitive');

  const regex = createMatcher('^sensor/(\\d+)$', true);
  assert(!regex.error && regex.matches(['sensor/42']), 'Regex search must match a full field');
  assert(regex.matches(['sensor/42']), 'Regex matcher must be reusable across renders');
  assert(!regex.matches(['prefix sensor/42']), 'Regex anchors must apply to each field independently');
  assert(!createMatcher('sensor/42\\nother', true).matches(['sensor/42', 'other']), 'Regex must not match across joined fields');
  assert(createMatcher('codex', true).matches(['Codex']), 'Regex search must be case-insensitive');

  const invalid = createMatcher('[unclosed', true);
  assert(invalid.error === '正则无效' && !invalid.matches(['[unclosed']), 'Invalid regex must report an error and match nothing');
  const tooLong = createMatcher('a'.repeat(257), true);
  assert(tooLong.error === '搜索词过长' && !tooLong.matches(['a'.repeat(257)]), 'Oversized query must be rejected');
  assert(createMatcher('', true).matches(['anything']), 'Empty query must match every session');

  console.log('Session overview matcher checks passed.');
}

function testSessionBodySearch() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-body-search-'));
  const sessionsDir = path.join(tempRoot, 'sessions');
  mkdirp(sessionsDir);
  const writeSession = (id, messages) => {
    fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify({ id, messages }));
  };

  try {
    assert(extractMessageText({ role: 'user', content: '  user body  ' }) === 'user body', 'User body extraction must trim text');
    assert(extractMessageText({ role: 'assistant', content: [{ type: 'text', text: 'answer' }, { type: 'tool_use', input: 'secret' }] }) === 'answer', 'Assistant extraction must ignore non-text blocks');
    assert(extractMessageText({ role: 'assistant', content: [{ type: 'tool_result', content: 'secret' }] }) === '', 'Tool result blocks must not be searchable');
    assert(!extractMessageText({ role: 'system', content: 'system body' }), 'System messages must not be searchable');
    assert(!extractMessageText({ role: 'user', kind: 'local-command', content: 'local body' }), 'Local commands must not be searchable');
    assert(!extractMessageText({ role: 'system', kind: 'compact-summary', content: 'summary body' }), 'Compact summaries must not be searchable');

    writeSession('alpha', [
      { role: 'user', content: 'Needle in user body' },
      { role: 'assistant', content: 'needle in assistant body', toolCalls: [{ input: 'tool-only-needle' }] },
      { role: 'system', content: 'needle in system' },
      { role: 'user', kind: 'local-command', content: 'needle in local command' },
      { role: 'system', kind: 'compact-summary', content: 'needle in compact summary' },
    ]);
    writeSession('tool-only', [
      { role: 'assistant', content: '', toolCalls: [{ name: 'exec', input: 'tool-only-needle' }], segments: [{ type: 'tools', toolCalls: [{ input: 'tool-only-needle' }] }] },
    ]);
    writeSession('regex', [{ role: 'assistant', content: 'sensor/42 and SENSOR/7' }]);
    writeSession('whitespace', [{ role: 'user', content: `${'a'.repeat(90)}\n\t  target phrase ${'b'.repeat(90)}` }]);
    writeSession('slow-regex', [{ role: 'user', content: `${'a'.repeat(5000)}!` }]);

    const search = createSessionBodySearch({ sessionsDir });
    const plain = search.search('NEEDLE');
    assert(plain.ok && plain.results.length === 1, 'Plain body search must find only user/assistant bodies');
    assert(plain.results[0].sessionId === 'alpha' && plain.results[0].matchCount === 2, 'Plain body search must count user and assistant matches');
    assert(!plain.results.some((result) => result.sessionId === 'tool-only'), 'Tool calls must not be searchable');
    assert(search.search('tool-only-needle').results.length === 0, 'Tool-only content must not match');
    assert(search.search('system').results.length === 0, 'System content must not match');
    assert(search.search('local command').results.length === 0, 'Local commands must not match');
    assert(search.search('compact summary').results.length === 0, 'Compact summaries must not match');

    const regex = search.search('^sensor/\\d+$', true);
    assert(regex.ok && regex.results.length === 0, 'Regex anchors must not span a whole multi-hit message');
    const regexHits = search.search('sensor/\\d+', true);
    assert(regexHits.ok && regexHits.results[0]?.sessionId === 'regex' && regexHits.results[0]?.matchCount === 2, 'Regex body search must count all case-insensitive matches');
    assert(!search.search('[unclosed', true).ok, 'Invalid regex must return an error');
    assert(search.search('a'.repeat(257)).error === '搜索词过长', 'Oversized body query must be rejected');
    assert(search.search('').results.length === 0, 'Empty body query must return no results');

    const snippet = search.search('target phrase').results[0];
    assert(snippet.snippet.includes('target phrase') && snippet.snippet.includes('\n') === false, 'Snippet must retain the hit and collapse whitespace');
    assert(snippet.snippet.slice(snippet.snippetStart, snippet.snippetEnd) === 'target phrase', 'Snippet offsets must point at the normalized hit');

    const before = search.search('needle').results.find((result) => result.sessionId === 'alpha').matchCount;
    writeSession('many-matches', [{ role: 'user', content: 'needle '.repeat(1001) }]);
    const capped = search.search('needle').results.find((result) => result.sessionId === 'many-matches');
    assert(capped?.matchCount === 1000 && capped.matchCountCapped, 'Per-session match count must cap at 1000');
    writeSession('alpha', [{ role: 'user', content: 'needle needle needle' }]);
    const updated = search.search('needle').results.find((result) => result.sessionId === 'alpha');
    assert(before === 2 && updated.matchCount === 3, 'Changed session files must be parsed again');
    fs.rmSync(path.join(sessionsDir, 'alpha.json'));
    assert(!search.search('needle').results.some((result) => result.sessionId === 'alpha'), 'Deleted sessions must disappear from results');

    const timeout = search.search('^(a+)+$', true);
    assert(!timeout.ok && timeout.error === '正则执行超时', 'Catastrophic regex must be stopped by the timeout');
    console.log('Session body search checks passed.');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function testLlmproxyUsage() {
  assert(cacheReadTokensFromRow({
    metadata: { usage_object: { prompt_tokens_details: { cached_tokens: 321 } } },
  }) === 321, 'llmproxy usage must read OpenAI-style prompt_tokens_details.cached_tokens');
  assert(cacheReadTokensFromRow({
    metadata: { usage_object: { input_tokens_details: { cached_tokens: 123 } } },
  }) === 123, 'llmproxy usage must accept Responses-style input_tokens_details.cached_tokens');
  assert(cacheReadTokensFromRow({
    metadata: { usage_object: { cache_read_input_tokens: 77 } },
  }) === 77, 'llmproxy usage must retain legacy cache_read_input_tokens compatibility');
  assert(cacheReadTokensFromRow({ metadata: { usage_object: { prompt_tokens: 100 } } }) === 0,
    'llmproxy usage must not invent cache tokens when the upstream omits the field');

  const ranges = buildUsageRanges(new Date('2026-11-10T08:50:00Z'), 'Asia/Shanghai', '2000-01-01');
  assert(ranges.today.start === '2026-11-09 16:00:00', `llmproxy today start must be UTC (got ${ranges.today.start})`);
  assert(ranges.today.end === '2026-11-10 16:00:00', `llmproxy today end must be UTC (got ${ranges.today.end})`);
  assert(ranges.month.start === '2026-10-31 16:00:00', `llmproxy month start must be UTC (got ${ranges.month.start})`);
  assert(ranges.month.end === '2026-11-30 16:00:00', `llmproxy month end must be UTC (got ${ranges.month.end})`);
  const newYearRanges = buildUsageRanges(new Date('2026-12-31T17:30:00Z'), 'Asia/Shanghai', '2000-01-01');
  assert(newYearRanges.month.start === '2026-12-31 16:00:00' && newYearRanges.month.end === '2027-01-31 16:00:00', 'llmproxy month range must cross the new year');
  const afterNewYearRanges = buildUsageRanges(new Date('2027-01-01T01:30:00Z'), 'Asia/Shanghai', '2000-01-01');
  assert(afterNewYearRanges.today.start === '2026-12-31 16:00:00' && afterNewYearRanges.today.end === '2027-01-01 16:00:00', 'llmproxy day range must cross the new year');

  const requests = [];
  const rows = [
    { startTime: '2026-11-09T15:59:59.000Z', model: 'openai/grok-4.7', spend: 1, total_tokens: 1000000, prompt_tokens: 600000, completion_tokens: 400000, metadata: { usage_object: { cache_read_input_tokens: 100000 } } },
    { startTime: '2026-11-09T16:00:00.000Z', model: 'openai/grok-4.7', spend: 2, total_tokens: 2000000, prompt_tokens: 1200000, completion_tokens: 800000, metadata: { usage_object: { cache_read_input_tokens: 200000 } } },
    { startTime: '2026-11-10T15:59:59.000Z', model: 'openai/claude-sonnet-test', spend: 3, total_tokens: 3000000, prompt_tokens: 1800000, completion_tokens: 1200000, metadata: { usage_object: { prompt_tokens_details: { cached_tokens: 300000 } } } },
    { startTime: '2026-11-10T16:00:00.000Z', model: 'openai/grok-4.7', spend: 4, total_tokens: 4000000, prompt_tokens: 2400000, completion_tokens: 1600000, metadata: { usage_object: { cache_read_input_tokens: 400000 } } },
  ];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed);
    const page = Number(parsed.searchParams.get('page'));
    return {
      ok: true,
      json: async () => ({ data: page === 1 ? rows.slice(0, 2) : rows.slice(2), total_pages: 2, total_is_capped: false }),
    };
  };
  const collector = createUsageCollector({
    fetchImpl,
    cacheTtlMs: 0,
    nowProvider: () => new Date('2026-11-10T08:50:00Z'),
  });
  const payload = await collector.refresh({
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2000-01-01',
  });
  assert(requests.length === 2, `llmproxy usage must fetch every page (got ${requests.length})`);
  assert(requests.every((url) => url.searchParams.get('end_user') === 'huxiaojie'), 'llmproxy usage must always filter by the configured end_user');
  assert(requests[0].searchParams.get('page_size') === '1000', 'llmproxy usage must request the maximum page size');
  assert(payload.today.spend === 5 && payload.today.totalTokens === 5000000, 'llmproxy today metrics must include both pages and exclude the next day');
  assert(payload.monthToDate.spend === 10 && payload.monthToDate.totalTokens === 10000000, 'llmproxy month metrics must exclude the previous month');
  assert(payload.history.spend === 10 && payload.history.totalTokens === 10000000, 'llmproxy history metrics must include every page');
  assert(payload.monthToDate.cacheReadTokens === 1000000, 'llmproxy cache-read tokens must be aggregated');
  assert(payload.today.models.length === 2 && payload.today.models[0].model === 'openai/claude-sonnet-test', 'llmproxy today models must be aggregated and sorted by spend');
  assert(payload.today.models.find((item) => item.model === 'openai/grok-4.7')?.calls === 1, 'llmproxy today model calls must be counted');
  const monthGrok = payload.monthToDate.models.find((item) => item.model === 'openai/grok-4.7');
  assert(monthGrok?.calls === 3 && monthGrok.spend === 7 && monthGrok.totalTokens === 7000000, 'llmproxy month model metrics must include every matching request');
  const historyGrok = payload.history.models.find((item) => item.model === 'openai/grok-4.7');
  assert(historyGrok?.calls === 3 && historyGrok.spend === 7 && historyGrok.totalTokens === 7000000, 'llmproxy history model metrics must include every matching request');
  assert(payload.remainingUsd === 1990 && payload.usedPercent === 0.5, 'llmproxy quota calculations are incorrect');
  assert(payload.endUser === 'huxiaojie' && payload.authToken === undefined, 'llmproxy response must expose end_user without exposing the API key');

  let retryFetches = 0;
  const retryCollector = createUsageCollector({
    fetchImpl: async () => {
      retryFetches += 1;
      if (retryFetches === 1) throw new Error('temporary failure');
      return { ok: true, json: async () => ({ data: [], total_pages: 1, total_is_capped: false }) };
    },
    cacheTtlMs: 0,
  });
  const retryConfig = {
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2000-01-01',
  };
  await retryCollector.refresh(retryConfig).catch(() => {});
  const retryPayload = await retryCollector.refresh(retryConfig);
  assert(retryFetches === 2 && retryPayload.monthToDate.spend === 0, 'llmproxy usage must allow retry after a failed refresh');

  const snapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-llmproxy-snapshot-'));
  const snapshotPath = path.join(snapshotRoot, 'usage.json');
  const snapshotRequests = [];
  let snapshotNow = new Date('2026-11-10T08:50:00Z');
  const snapshotRows = [
    { request_id: 'snapshot-1', startTime: '2026-11-10T08:40:00.000Z', model: 'openai/test-model', spend: 2, total_tokens: 10 },
  ];
  const snapshotFetch = async (url) => {
    const parsed = new URL(url);
    snapshotRequests.push(parsed);
    const start = Date.parse(`${parsed.searchParams.get('start_date').replace(' ', 'T')}Z`);
    const end = Date.parse(`${parsed.searchParams.get('end_date').replace(' ', 'T')}Z`);
    const rows = snapshotRows.filter((row) => {
      const at = Date.parse(row.startTime);
      return at >= start && at <= end;
    });
    return { ok: true, json: async () => ({ data: rows, total_pages: 1, total_is_capped: false }) };
  };
  const snapshotCollector = createUsageCollector({
    fetchImpl: snapshotFetch,
    cacheTtlMs: 0,
    snapshotPath,
    nowProvider: () => snapshotNow,
  });
  const firstSnapshotPayload = await snapshotCollector.refresh(retryConfig);
  assert(firstSnapshotPayload.history.spend === 2, 'llmproxy snapshot must include the initial history');
  snapshotNow = new Date('2026-11-10T09:00:00Z');
  snapshotRows.push({ request_id: 'snapshot-2', startTime: '2026-11-10T08:55:00.000Z', model: 'openai/test-model', spend: 3, total_tokens: 20 });
  const incrementalPayload = await snapshotCollector.refresh(retryConfig, { force: true });
  assert(incrementalPayload.history.spend === 5 && incrementalPayload.today.spend === 5, 'llmproxy snapshot must merge new rows incrementally');
  assert(snapshotRequests.at(-1).searchParams.get('start_date') !== '2000-01-01 00:00:00', 'llmproxy snapshot refresh must not re-read the full history');
  const restoredCollector = createUsageCollector({ fetchImpl: snapshotFetch, cacheTtlMs: 0, snapshotPath, nowProvider: () => snapshotNow });
  assert(restoredCollector.getCached()?.history.spend === 5, 'llmproxy snapshot must restore cached history after restart');
  assert(restoredCollector.isFresh() === false, 'llmproxy disk snapshots must still trigger an in-memory refresh');
  const dedupedPayload = await restoredCollector.refresh(retryConfig, { force: true });
  assert(dedupedPayload.history.spend === 5, 'llmproxy incremental overlap must not double-count request ids');
  snapshotNow = new Date('2026-12-01T00:05:00Z');
  snapshotRows.push({ request_id: 'snapshot-3', startTime: '2026-12-01T00:01:00.000Z', model: 'openai/test-model', spend: 7, total_tokens: 30 });
  const rolloverPayload = await restoredCollector.refresh(retryConfig, { force: true });
  assert(rolloverPayload.history.spend === 12 && rolloverPayload.monthToDate.spend === 7 && rolloverPayload.today.spend === 7, 'llmproxy incremental refresh must dedupe long gaps and reset day/month totals');
  fs.rmSync(snapshotRoot, { recursive: true, force: true });

  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  assert(/setInterval\(\(\) => \{[\s\S]{0,220}send\(\{ type: 'get_llmproxy_usage' \}\);/.test(appSource), 'Periodic llmproxy refresh must use the server cache');
  assert(/setInterval\(\(\) => \{[\s\S]{0,260}send\(\{ type: 'get_apirouter_usage' \}\);/.test(appSource), 'Periodic APIRouter refresh must use the server cache');
  assert(/if \(llmproxyUsageHasData\)[\s\S]{0,180}classList\.add\('stale'\)/.test(appSource), 'llmproxy refresh errors must preserve rendered data');
  assert(/if \(apirouterUsageHasData\)[\s\S]{0,180}classList\.add\('stale'\)/.test(appSource), 'APIRouter refresh errors must preserve rendered data');

  const protocolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-llmproxy-protocol-'));
  const protocolConfigDir = path.join(protocolRoot, 'config');
  const protocolSessionsDir = path.join(protocolRoot, 'sessions');
  const protocolLogsDir = path.join(protocolRoot, 'logs');
  const protocolHomeDir = path.join(protocolRoot, 'home');
  for (const dir of [protocolConfigDir, protocolSessionsDir, protocolLogsDir, protocolHomeDir]) mkdirp(dir);
  let protocolFetchCount = 0;
  const protocolUsage = {
    data: [{
      startTime: new Date().toISOString(), model: 'openai/protocol-model', spend: 1.25,
      total_tokens: 2000000, prompt_tokens: 1500000, completion_tokens: 500000,
    }],
    total_pages: 1,
    total_is_capped: false,
  };
  const protocolMock = http.createServer((req, res) => {
    if (req.url?.startsWith('/spend/logs/v2?')) protocolFetchCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(protocolUsage));
  });
  await new Promise((resolve, reject) => {
    protocolMock.once('error', reject);
    protocolMock.listen(0, '127.0.0.1', resolve);
  });
  const protocolMockPort = protocolMock.address().port;
  const protocolBaseUrl = `http://127.0.0.1:${protocolMockPort}`;
  fs.writeFileSync(path.join(protocolConfigDir, 'llmproxy-usage.json'), JSON.stringify({
    enabled: true, baseUrl: `${protocolBaseUrl}/v1`, endUser: 'huxiaojie',
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2000-01-01',
  }));
  fs.writeFileSync(path.join(protocolConfigDir, 'apirouter-usage.json'), JSON.stringify({ enabled: false }));
  const protocolPort = await getFreePort();
  const protocolPassword = 'Llmproxy!234';
  const protocolApiKey = 'protocol-test-token';
  try {
    await withServer({
      PORT: String(protocolPort),
      CC_WEB_PASSWORD: protocolPassword,
      CC_WEB_CONFIG_DIR: protocolConfigDir,
      CC_WEB_SESSIONS_DIR: protocolSessionsDir,
      CC_WEB_LOGS_DIR: protocolLogsDir,
      HOME: protocolHomeDir,
      TZ: 'Asia/Shanghai',
      LLMPROXY_BASE_URL: `${protocolBaseUrl}/v1`,
      LLMPROXY_API_KEY: protocolApiKey,
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
    }, async () => {
      const { ws, messages } = await connectWs(protocolPort, protocolPassword);
      ws.send(JSON.stringify({ type: 'get_llmproxy_usage', force: true }));
      // 登录广播和刷新可能并发；单飞场景下手工刷新复用在途请求，等待它结束后再次强制刷新。
      await nextMessage(messages, ws, (item) => item.type === 'llmproxy_usage');
      ws.send(JSON.stringify({ type: 'get_llmproxy_usage', force: true }));
      const msg = await nextMessage(messages, ws, (item) => item.type === 'llmproxy_usage'
        && item.today?.models?.[0]?.model === 'openai/protocol-model');
      assert(msg.ok === true, `llmproxy protocol payload failed: ${msg.message || 'unknown error'}`);
      assert(protocolFetchCount >= 1, 'llmproxy protocol case must query the isolated gateway');
      assert(msg.today?.models?.[0]?.model === 'openai/protocol-model', 'llmproxy protocol payload must include today model breakdown');
      assert(msg.monthToDate?.models?.[0]?.calls === 1, 'llmproxy protocol payload must include month model breakdown');
      assert(msg.history?.models?.[0]?.totalTokens === 2000000, 'llmproxy protocol payload must include history model breakdown');
      assert(!JSON.stringify(msg).includes(protocolApiKey), 'llmproxy protocol payload must not expose the API key');
      ws.close();
    });
  } finally {
    await new Promise((resolve) => protocolMock.close(resolve));
    fs.rmSync(protocolRoot, { recursive: true, force: true });
  }
  console.log('llmproxy usage checks passed.');
}

async function testApirouterUsage() {
  const requests = [];
  const logRows = [
    {
      created_at: 1794474400,
      other: JSON.stringify({
        subscription_plan_title: '旧订阅',
        subscription_total: 500000,
        subscription_used: 100000,
        subscription_remain: 400000,
        billing_source: 'subscription',
      }),
    },
    {
      created_at: 1794474545,
      other: JSON.stringify({
        subscription_plan_title: 'Axera员工标准版',
        subscription_total: 73855244,
        subscription_used: 16180365,
        subscription_remain: 57674879,
        billing_source: 'subscription',
      }),
    },
  ];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    requests.push({ pathname: parsed.pathname, authorization: options.headers?.Authorization });
    if (parsed.pathname === '/api/status') {
      return {
        ok: true,
        json: async () => ({
          success: true,
          data: { quota_display_type: 'CNY', quota_per_unit: 500000, usd_exchange_rate: 6.77 },
        }),
      };
    }
    if (parsed.pathname === '/api/usage/token/') {
      return {
        ok: true,
        json: async () => ({
          code: true,
          data: {
            object: 'token_usage',
            name: 'auto_group',
            unlimited_quota: true,
            total_available: -32642193,
            total_granted: 0,
            total_used: 32642193,
            expires_at: 0,
            user_quota: { total_available: 7435, total_used: 425909028 },
          },
        }),
      };
    }
    if (parsed.pathname === '/api/log/token') {
      return { ok: true, json: async () => ({ success: true, data: logRows }) };
    }
    throw new Error(`unexpected APIRouter URL: ${url}`);
  };
  const collector = createApirouterUsageCollector({
    fetchImpl,
    cacheTtlMs: 0,
    nowProvider: () => new Date('2026-11-12T09:32:00Z'),
  });
  const payload = await collector.refresh({
    enabled: true,
    baseUrl: 'https://apirouter.example',
    authToken: 'test-token',
    timezone: 'Asia/Shanghai',
  });
  const close = (left, right) => Math.abs(Number(left) - Number(right)) < 0.00001;

  assert(requests.length === 3, `APIRouter usage must fetch status, token and log endpoints (got ${requests.length})`);
  assert(requests.find((item) => item.pathname === '/api/status')?.authorization === undefined, 'APIRouter status must remain unauthenticated');
  assert(requests.filter((item) => item.pathname !== '/api/status').every((item) => item.authorization === 'Bearer test-token'), 'APIRouter usage endpoints must use the model key');
  assert(payload.ok === true && payload.currency === 'CNY' && payload.currencySymbol === '¥', 'APIRouter usage must expose the display currency');
  assert(payload.key.name === 'auto_group' && payload.key.unlimitedQuota === true && payload.key.available === null, 'Unlimited APIRouter keys must not expose a negative available quota');
  assert(close(payload.key.used, (32642193 / 500000) * 6.77), 'APIRouter key usage must be converted to the display currency');
  assert(close(payload.wallet.available, (7435 / 500000) * 6.77), 'APIRouter wallet quota must be converted to the display currency');
  assert(payload.subscription.title === 'Axera员工标准版', 'APIRouter usage must select the latest subscription log');
  assert(close(payload.subscription.total, 1000) && close(payload.subscription.remaining, (57674879 / 500000) * 6.77), 'APIRouter subscription quotas must be converted correctly');
  assert(close(payload.subscription.used, (16180365 / 500000) * 6.77), 'APIRouter subscription usage must be converted correctly');
  assert(payload.updatedAt === '2026-11-12T09:32:00.000Z', 'APIRouter usage timestamp must use the collector clock');
  assert(!JSON.stringify(payload).includes('test-token'), 'APIRouter usage payload must never expose the model key');

  const collectorWithoutLogs = createApirouterUsageCollector({
    fetchImpl: async (url, options = {}) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/log/token') throw new Error('log endpoint unavailable');
      return fetchImpl(url, options);
    },
    cacheTtlMs: 0,
  });
  const withoutLogs = await collectorWithoutLogs.refresh({
    enabled: true,
    baseUrl: 'https://apirouter.example',
    authToken: 'test-token',
  });
  assert(withoutLogs.ok === true && withoutLogs.subscription === null, 'APIRouter token usage must remain available when optional logs fail');

  let failureFetches = 0;
  const failingCollector = createApirouterUsageCollector({
    fetchImpl: async () => {
      failureFetches += 1;
      return { ok: false, status: 429, json: async () => ({}) };
    },
    cacheTtlMs: 0,
    failureCacheTtlMs: 60 * 1000,
  });
  const failingConfig = {
    enabled: true,
    baseUrl: 'https://apirouter.example',
    authToken: 'test-token',
  };
  await failingCollector.refresh(failingConfig).catch(() => {});
  const fetchesAfterFirstRefresh = failureFetches;
  await failingCollector.refresh(failingConfig, { force: true }).catch(() => {});
  assert(fetchesAfterFirstRefresh > 0 && failureFetches === fetchesAfterFirstRefresh, 'APIRouter failures must back off even for forced refreshes');
  assert(parseRetryAfterMs('120') === 120000, 'APIRouter must parse Retry-After seconds');

  let staleMode = 'ok';
  const staleCollector = createApirouterUsageCollector({
    fetchImpl: async (url, options = {}) => {
      if (staleMode === 'fail') throw new Error('temporary upstream failure');
      return fetchImpl(url, options);
    },
    cacheTtlMs: 0,
    failureCacheTtlMs: 60 * 1000,
  });
  await staleCollector.refresh(failingConfig);
  staleMode = 'fail';
  await staleCollector.refresh(failingConfig, { force: true }).catch(() => {});
  const stalePayload = await staleCollector.refresh(failingConfig, { force: true });
  assert(stalePayload.ok === true && stalePayload.stale === true && stalePayload.key.name === 'auto_group', 'APIRouter backoff must keep the last successful payload');

  const apiSnapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-apirouter-snapshot-'));
  const apiSnapshotPath = path.join(apiSnapshotRoot, 'usage.json');
  const persistedCollector = createApirouterUsageCollector({
    fetchImpl,
    cacheTtlMs: 0,
    snapshotPath: apiSnapshotPath,
    nowProvider: () => new Date('2026-11-12T09:32:00Z'),
  });
  await persistedCollector.refresh(failingConfig);
  const restoredApirouterCollector = createApirouterUsageCollector({ fetchImpl, cacheTtlMs: 0, snapshotPath: apiSnapshotPath });
  assert(restoredApirouterCollector.getCached()?.key.name === 'auto_group', 'APIRouter snapshot must restore the last successful payload');
  assert(restoredApirouterCollector.isFresh() === false, 'APIRouter disk snapshots must still trigger an in-memory refresh');
  fs.rmSync(apiSnapshotRoot, { recursive: true, force: true });
  console.log('APIRouter usage checks passed.');
}

function testGatewayEnv() {
  const parsed = parseEnvFile([
    'export APIROUTER_BASE_URL="https://apirouter.example/v1"',
    'export APIROUTER_API_KEY="apirouter-key"',
    'export LLMPROXY_BASE_URL="https://llmproxy.example/v1"',
    'export LLMPROXY_API_KEY="llmproxy-key"',
    'export OPENAI_BASE_URL="$LLMPROXY_BASE_URL"',
    'export OPENAI_API_KEY="${LLMPROXY_API_KEY}"',
  ].join('\n'));
  assert(parsed.OPENAI_BASE_URL === 'https://llmproxy.example/v1', 'gateway env must expand $VAR references');
  assert(parsed.OPENAI_API_KEY === 'llmproxy-key', 'gateway env must expand braced ${VAR} references');

  const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-gateway-env-')), 'codex.env');
  fs.writeFileSync(envFile, [
    'export APIROUTER_BASE_URL="https://apirouter.example/v1"',
    'export APIROUTER_API_KEY="apirouter-key"',
    'export LLMPROXY_BASE_URL="https://llmproxy.example/v1"',
    'export LLMPROXY_API_KEY="llmproxy-key"',
    'export OPENAI_BASE_URL="https://openai.example/v1"',
    'export OPENAI_API_KEY="openai-key"',
  ].join('\n'));
  const resolver = createGatewayEnvResolver({ env: {}, envPath: envFile });
  assert(JSON.stringify(resolver.resolveGateway('apirouter')) === JSON.stringify({
    baseUrl: 'https://apirouter.example/v1',
    apiKey: 'apirouter-key',
  }), 'APIRouter runtime must use only APIROUTER_* variables');
  assert(JSON.stringify(resolver.resolveGateway('llmproxy')) === JSON.stringify({
    baseUrl: 'https://llmproxy.example/v1',
    apiKey: 'llmproxy-key',
  }), 'llmproxy runtime must use only LLMPROXY_* variables');
  const apiUsage = resolver.loadUsageConfig({ baseUrl: 'https://legacy-api.example' }, 'APIROUTER', {});
  const llmUsage = resolver.loadUsageConfig({ baseUrl: 'https://legacy-llm.example' }, 'LLMPROXY', {});
  assert(apiUsage.baseUrl === 'https://apirouter.example' && apiUsage.authToken === 'apirouter-key', 'APIRouter usage must strip /v1 and use its own key');
  assert(llmUsage.baseUrl === 'https://llmproxy.example' && llmUsage.authToken === 'llmproxy-key', 'llmproxy usage must strip /v1 and use its own key');

  const processResolver = createGatewayEnvResolver({
    env: {
      HOME: process.env.HOME,
      APIROUTER_BASE_URL: 'https://process-api.example/v1',
      APIROUTER_API_KEY: 'process-api-key',
    },
    envPath: envFile,
  });
  assert(processResolver.resolveGateway('apirouter').apiKey === 'process-api-key', 'process environment must override ~/.agents/codex.env');
  const claudeEnvFile = path.join(path.dirname(envFile), 'claude.env');
  fs.writeFileSync(claudeEnvFile, [
    'APIROUTER_ANTHROPIC_AUTH_TOKEN="apirouter-anthropic-token"',
    'LLMPROXY_ANTHROPIC_AUTH_TOKEN="llmproxy-anthropic-token"',
  ].join('\n'));
  const scopedResolver = createGatewayEnvResolver({ env: {}, envPath: envFile, claudeEnvPath: claudeEnvFile });
  assert(scopedResolver.resolveAnthropicGateway('apirouter').authToken === 'apirouter-anthropic-token', 'APIRouter Anthropic runtime must combine base URL and token from separate env files');
  assert(scopedResolver.resolveAnthropicGateway('llmproxy').baseUrl === 'https://llmproxy.example', 'llmproxy must use LLMPROXY_BASE_URL without /v1 for Anthropic');
  assert(scopedResolver.resolveAnthropicGateway('llmproxy').authToken === 'llmproxy-anthropic-token', 'llmproxy Anthropic runtime must keep its token isolated');
  console.log('Gateway environment checks passed.');
}

function testGatewayRouting() {
  const expected = [
    ['proxy-apirouter', 'proxy', 'apirouter'],
    ['proxy-llmproxy', 'proxy', 'llmproxy'],
    ['direct-apirouter', 'direct', 'apirouter'],
    ['direct-llmproxy', 'direct', 'llmproxy'],
  ];
  for (const [id, transport, upstream] of expected) {
    assert(JSON.stringify(gatewayParts(id)) === JSON.stringify({ gateway: id, transport, upstream }), `Route ${id} must split correctly`);
    assert(normalizeGateway(id) === id, `Route ${id} must survive normalization`);
  }
  assert(normalizeGateway('apirouter') === 'direct-apirouter', 'Legacy apirouter must map to direct-apirouter');
  assert(normalizeGateway('localproxy') === 'proxy-apirouter', 'Legacy localproxy must map to proxy-apirouter');
  assert(defaultNewSessionGateway('claude') === 'direct-llmproxy',
    'New Claude sessions must default to direct llmproxy');
  assert(defaultNewSessionGateway('codex') === 'proxy-llmproxy',
    'New Codex sessions must default to proxy llmproxy');

  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const start = appSource.indexOf('  const DEFAULT_NEW_SESSION_GATEWAYS');
  const end = appSource.indexOf('  function defaultNewSessionGateway', start);
  assert(start >= 0 && end > start, 'Browser new-session gateway defaults must be extractable from public/app.js');
  const browserDefaults = new Function(`${appSource.slice(start, end)}\nreturn DEFAULT_NEW_SESSION_GATEWAYS;`)();
  assert(JSON.stringify(browserDefaults) === JSON.stringify(DEFAULT_NEW_SESSION_GATEWAYS),
    'Browser and server new-session gateway defaults must stay aligned');
  assert((appSource.match(/gatewayOptionsHtml\(defaultNewSessionGateway\(targetAgent\)\)/g) || []).length === 2,
    'Both new-session gateway selects must use the agent-specific default');
  console.log('Gateway routing checks passed.');
}

function testCodexGatewayHeaderCases() {
  let runtimeThreadId = null;
  const runtime = createAgentRuntime({
    processEnv: {
      HOME: '/tmp',
      CODEX_LITELLM_END_USER_ID: 'huxiaojie',
      CODEX_CLIENT_HOSTNAME: 'test-host',
    },
    resolveCodexGatewayEnv: (upstream) => upstream === 'llmproxy'
      ? { baseUrl: 'https://llmproxy.example/v1', apiKey: 'llmproxy-key' }
      : { baseUrl: 'https://apirouter.example/v1', apiKey: 'apirouter-key' },
    resolveAnthropicGateway: (upstream) => upstream === 'llmproxy'
      ? { baseUrl: 'https://llmproxy.example', authToken: 'llmproxy-token' }
      : { baseUrl: 'https://apirouter.example', authToken: 'apirouter-token' },
    codexProxyBaseUrl: () => 'http://127.0.0.1:8799',
    gatewayParts,
    CLAUDE_PATH: '', CODEX_PATH: '', MODEL_MAP: {},
    loadModelConfig: () => ({}), applyCustomTemplateToSettings: () => {},
    loadCodexConfig: () => ({ gateway: 'proxy-apirouter' }),
    prepareCodexCustomRuntime: () => ({ mode: 'local' }),
    wsSend: () => {}, truncateObj: (x) => x, sanitizeToolInput: (_, x) => x,
    isInjectedClaudeUserEntry: () => false, loadSession: () => null, saveSession: () => {},
    setRuntimeSessionId: () => {}, clearRuntimeSessionId: () => {}, getRuntimeSessionId: () => runtimeThreadId,
  });
  const spec = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'proxy-llmproxy',
  });
  const providerOverride = spec.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(providerOverride, 'Codex gateway provider must be passed as one TOML table');
  assert(providerOverride.includes('base_url="http://127.0.0.1:8799/llmproxy/v1"'), 'Codex proxy llmproxy route must use the managed proxy base URL');
  assert(providerOverride.includes('env_key="LLMPROXY_API_KEY"'),
    'Codex proxy llmproxy route must read the route-specific key, not the shared OPENAI_API_KEY');
  assert(providerOverride.includes('env_http_headers={"X-LiteLLM-End-User-Id"="CODEX_LITELLM_END_USER_ID",'),
    'Codex localproxy provider must send the LiteLLM end-user header from the injected environment');
  assert(providerOverride.includes('"X-Client-Hostname"="CODEX_CLIENT_HOSTNAME"}'),
    'Codex localproxy provider must send the client hostname from the injected environment');
  assert(providerOverride.includes('capabilities={remote_compaction="unsupported"}'),
    'Codex gateway provider must disable remote compaction: name="OpenAI" would otherwise trip the proxy on compaction_trigger');
  assert(spec.env.CODEX_LITELLM_END_USER_ID === 'huxiaojie', 'Codex child process must receive the end-user environment');
  assert(spec.env.CODEX_CLIENT_HOSTNAME === 'test-host', 'Codex child process must receive the client-hostname environment');
  assert(spec.codexProvider === 'ccweb_gateway', 'A new Codex thread must use the ccweb_gateway provider identity');

  const direct = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'direct-apirouter',
  });
  const directProvider = direct.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(directProvider.includes('base_url="https://apirouter.example/v1"'), 'Codex direct route must bypass the proxy');
  assert(directProvider.includes('env_key="APIROUTER_API_KEY"'),
    'Codex direct apirouter route must read APIROUTER_API_KEY even when the CLI wrapper reloads shared env');
  assert(!direct.args.join(' ').includes('127.0.0.1:8799'), 'Codex direct route must not reference the proxy');

  const proxyApiRouter = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'proxy-apirouter',
  });
  const proxyApiRouterProvider = proxyApiRouter.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(proxyApiRouterProvider.includes('base_url="http://127.0.0.1:8799/apirouter/v1"')
    && proxyApiRouterProvider.includes('env_key="APIROUTER_API_KEY"'),
  'Codex new proxy-apirouter threads must use the APIRouter path and route-specific key');

  const directLlmproxy = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'direct-llmproxy',
  });
  const directLlmproxyProvider = directLlmproxy.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(directLlmproxyProvider.includes('base_url="https://llmproxy.example/v1"')
    && directLlmproxyProvider.includes('env_key="LLMPROXY_API_KEY"'),
  'Codex direct-llmproxy threads must use the LLMProxy base URL and route-specific key');

  runtimeThreadId = 'legacy-localproxy-thread';
  const resumedProxy = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp',
    codexThreadId: runtimeThreadId, codexProvider: 'localproxy', codexGateway: 'proxy-llmproxy',
  });
  assert(resumedProxy.args.includes('model_provider="localproxy"'),
    'Resuming a historical Codex thread must preserve its provider identity');
  const resumedProxyOverride = resumedProxy.args.find((arg) => arg.startsWith('model_providers.localproxy={'));
  assert(resumedProxyOverride?.includes('base_url="http://127.0.0.1:8799/llmproxy/v1"'),
    'A resumed thread must use the current route base URL under its historical provider');
  assert(!resumedProxy.args.join(' ').includes('model_provider="ccweb_gateway"'),
    'A resumed historical thread must not be switched to ccweb_gateway');

  const resumedDirect = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp',
    codexThreadId: runtimeThreadId, codexProvider: 'localproxy', codexGateway: 'direct-apirouter',
  });
  assert(resumedDirect.args.includes('model_provider="localproxy"'),
    'Switching gateway options must not change a resumed thread provider identity');
  const resumedDirectOverride = resumedDirect.args.find((arg) => arg.startsWith('model_providers.localproxy={'));
  assert(resumedDirectOverride?.includes('base_url="https://apirouter.example/v1"'),
    'A resumed thread direct route must update base_url without renaming the provider');

  const claudeProxySettingsPath = '/tmp/cc-web-claude-proxy-settings.json';
  const claudeProxy = runtime.buildClaudeSpawnSpec(
    { model: 'claude-opus', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'proxy-apirouter' },
    { settingsPath: claudeProxySettingsPath },
  );
  assert(claudeProxy.env.ANTHROPIC_BASE_URL === 'http://127.0.0.1:8799/apirouter', 'Claude proxy route must use the selected proxy path');
  assert(claudeProxy.env.ANTHROPIC_AUTH_TOKEN === 'apirouter-token', 'Claude proxy route must use the selected upstream token');
  assert(claudeProxy.args[claudeProxy.args.indexOf('--settings') + 1] === claudeProxySettingsPath,
    'Claude --settings must reference a private file instead of embedding credentials in argv');
  assert(!claudeProxy.args.join(' ').includes('apirouter-token'),
    'Claude auth token must never be exposed through process arguments or spawn logs');
  const claudeProxySettings = claudeProxy.settingsEnv;
  assert(claudeProxySettings.ANTHROPIC_BASE_URL === 'http://127.0.0.1:8799/apirouter',
    'Claude proxy settings must override the wrapper login environment base URL');
  assert(claudeProxySettings.ANTHROPIC_AUTH_TOKEN === 'apirouter-token',
    'Claude proxy settings must override the wrapper login environment token');
  assert(claudeProxySettings.ANTHROPIC_CUSTOM_HEADERS.includes('X-LiteLLM-End-User-Id: huxiaojie'),
    'Claude route settings must preserve the LiteLLM end-user header');
  assert(claudeProxySettings.ANTHROPIC_CUSTOM_HEADERS.includes('X-Client-Hostname: test-host'),
    'Claude route settings must preserve the client hostname header');
  const claudeDirectSettingsPath = '/tmp/cc-web-claude-direct-settings.json';
  const claudeDirect = runtime.buildClaudeSpawnSpec(
    { model: 'claude-opus', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'direct-llmproxy' },
    { settingsPath: claudeDirectSettingsPath },
  );
  assert(claudeDirect.env.ANTHROPIC_BASE_URL === 'https://llmproxy.example', 'Claude direct route must bypass the proxy');
  assert(claudeDirect.env.ANTHROPIC_AUTH_TOKEN === 'llmproxy-token', 'Claude direct route must use the llmproxy token');
  assert(claudeDirect.args[claudeDirect.args.indexOf('--settings') + 1] === claudeDirectSettingsPath,
    'Claude direct route --settings must reference its private settings file');
  const claudeDirectSettings = claudeDirect.settingsEnv;
  assert(claudeDirectSettings.ANTHROPIC_BASE_URL === 'https://llmproxy.example'
    && claudeDirectSettings.ANTHROPIC_AUTH_TOKEN === 'llmproxy-token',
  'Claude direct llmproxy settings must match the selected route');
  console.log('Gateway runtime checks passed.');
}

async function testCodexProxyManager() {
  const compatibleHealth = {
    status: 200,
    body: {
      ok: true,
      version: 2,
      routes: ['/apirouter/v1/responses', '/llmproxy/v1/responses', '/apirouter/v1/messages', '/llmproxy/v1/messages'],
      upstreams: { apirouter: true, llmproxy: true },
    },
  };
  assert(isCompatibleHealth(compatibleHealth), 'Version 2 dual-route health response must be compatible');
  assert(!isCompatibleHealth({ status: 200, body: { ok: true, upstream: 'legacy' } }), 'Legacy proxy health must not be reused');

  const external = createCodexProxyManager({
    port: 8787,
    proxyPath: __filename,
    logsDir: os.tmpdir(),
    healthImpl: async () => compatibleHealth,
  });
  assert(await external.ensureReady() === 'http://127.0.0.1:8787', 'Compatible external proxy must be reused');
  assert(external.status().managed === false, 'Reused external proxy must not be marked as owned');

  let externalAlive = true;
  let ownedStarted = false;
  let takeoverAttempts = 0;
  const takeoverLogs = [];
  const takeoverPort = await getFreePort();
  const takeover = createCodexProxyManager({
    port: takeoverPort,
    proxyPath: path.join(REPO_DIR, 'lib', 'gateway-routing.js'),
    logsDir: os.tmpdir(),
    spawnImpl: () => {
      takeoverAttempts += 1;
      ownedStarted = true;
      const replacement = new (require('events').EventEmitter)();
      replacement.pid = 4244;
      replacement.exitCode = null;
      return replacement;
    },
    portAvailableImpl: async () => true,
    healthImpl: async (port) => {
      if (port !== takeoverPort) return { status: 0 };
      if (!externalAlive) await sleep(20);
      return externalAlive || ownedStarted ? compatibleHealth : { status: 0 };
    },
    log: (level, event, detail) => takeoverLogs.push({ level, event, detail }),
    resolveUpstreams: () => ({ apirouter: 'https://api.example/v1', llmproxy: 'https://llm.example/v1' }),
    healthCheckIntervalMs: 10,
    externalFailureThreshold: 2,
    takeoverTimeoutMs: 300,
  });
  assert(await takeover.ensureReady() === `http://127.0.0.1:${takeoverPort}`,
    'External proxy must still be reused before takeover');
  await sleep(50);
  assert(takeoverAttempts === 0, 'A healthy reused proxy must not be replaced');
  externalAlive = false;
  const takeoverDeadline = Date.now() + 1500;
  while (!takeover.status().managed && Date.now() < takeoverDeadline) await sleep(20);
  assert(takeover.status().managed === true,
    'CC-Web must take over a vanished external proxy so an already-running CLI can reconnect');
  assert(takeover.status().port === takeoverPort,
    'External proxy takeover must reuse the original port instead of moving to a nearby one');
  assert(takeoverAttempts === 1, 'External proxy takeover must start exactly one owned process');
  assert(takeoverLogs.filter((entry) => entry.event === 'codex_proxy_external_missing').length === 1,
    'Concurrent health checks must schedule exactly one external proxy takeover');
  takeover.stop();

  let flapping = false;
  let flappingStarts = 0;
  const flappingPort = await getFreePort();
  const flappingManager = createCodexProxyManager({
    port: flappingPort,
    proxyPath: path.join(REPO_DIR, 'lib', 'gateway-routing.js'),
    logsDir: os.tmpdir(),
    spawnImpl: () => {
      flappingStarts += 1;
      const replacement = new (require('events').EventEmitter)();
      replacement.pid = 4245;
      replacement.exitCode = null;
      return replacement;
    },
    portAvailableImpl: async () => true,
    healthImpl: async () => (flapping ? { status: 0 } : compatibleHealth),
    resolveUpstreams: () => ({ apirouter: 'https://api.example/v1', llmproxy: 'https://llm.example/v1' }),
    healthCheckIntervalMs: 10,
    externalFailureThreshold: 2,
  });
  assert(await flappingManager.ensureReady() === `http://127.0.0.1:${flappingPort}`,
    'Flapping test must begin by reusing the external proxy');
  flapping = true;
  await sleep(25);
  flapping = false;
  await sleep(100);
  assert(flappingStarts === 0, 'A transient external health failure must not replace a recovered proxy');
  flappingManager.stop();

  let fallbackHealthPort = null;
  let fallbackHealthUp = false;
  let fallbackSpawned = false;
  let fallbackExternalAlive = true;
  const fallbackPort = await getFreePort();
  const fallbackManager = createCodexProxyManager({
    port: fallbackPort,
    proxyPath: path.join(REPO_DIR, 'lib', 'gateway-routing.js'),
    logsDir: os.tmpdir(),
    spawnImpl: () => {
      fallbackSpawned = true;
      const replacement = new (require('events').EventEmitter)();
      replacement.pid = 4246;
      replacement.exitCode = null;
      return replacement;
    },
    portAvailableImpl: async (port) => port !== fallbackPort,
    healthImpl: async (port) => {
      if (port === fallbackPort && fallbackExternalAlive && !fallbackSpawned) return compatibleHealth;
      return fallbackHealthUp && port === fallbackHealthPort ? compatibleHealth : { status: 0 };
    },
    resolveUpstreams: () => ({ apirouter: 'https://api.example/v1', llmproxy: 'https://llm.example/v1' }),
    healthCheckIntervalMs: 10,
    externalFailureThreshold: 2,
    takeoverTimeoutMs: 100,
  });
  assert(await fallbackManager.ensureReady() === `http://127.0.0.1:${fallbackPort}`,
    'Fallback test must begin by reusing the external proxy');
  fallbackExternalAlive = false;
  fallbackHealthPort = await getFreePort();
  fallbackHealthUp = true;
  const fallbackDeadline = Date.now() + 1500;
  while (!fallbackManager.status().managed && Date.now() < fallbackDeadline) await sleep(20);
  assert(fallbackManager.status().managed === true,
    'A taken-over proxy must recover on a nearby port when another process occupies the preferred port');
  assert(fallbackManager.status().port !== fallbackPort,
    'Busy-port fallback must use a different port');
  fallbackManager.stop();

  let interruptedFallbackSpawned = false;
  let interruptedExternalAlive = true;
  const interruptedLogs = [];
  const interruptedPort = await getFreePort();
  const interruptedManager = createCodexProxyManager({
    port: interruptedPort,
    proxyPath: path.join(REPO_DIR, 'lib', 'gateway-routing.js'),
    logsDir: os.tmpdir(),
    spawnImpl: () => {
      interruptedFallbackSpawned = true;
      const replacement = new (require('events').EventEmitter)();
      replacement.pid = 4247;
      replacement.exitCode = null;
      return replacement;
    },
    portAvailableImpl: async (port) => port !== interruptedPort,
    healthImpl: async (port) => {
      if (port === interruptedPort && interruptedExternalAlive && !interruptedFallbackSpawned) {
        return compatibleHealth;
      }
      return { status: 0 };
    },
    log: (level, event, detail) => interruptedLogs.push({ level, event, detail }),
    resolveUpstreams: () => ({ apirouter: 'https://api.example/v1', llmproxy: 'https://llm.example/v1' }),
    healthCheckIntervalMs: 10,
    externalFailureThreshold: 2,
    takeoverTimeoutMs: 50,
    startupTimeoutMs: 500,
  });
  assert(await interruptedManager.ensureReady() === `http://127.0.0.1:${interruptedPort}`,
    'Interrupted fallback test must begin by reusing the external proxy');
  interruptedExternalAlive = false;
  const interruptedDeadline = Date.now() + 1000;
  while (!interruptedFallbackSpawned && Date.now() < interruptedDeadline) await sleep(10);
  assert(interruptedFallbackSpawned, 'Interrupted fallback test must reach the nearby-port spawn');
  interruptedManager.stop();
  await sleep(100);
  assert(!interruptedLogs.some((entry) => entry.event === 'codex_proxy_takeover_failed'),
    'Stopping during nearby-port fallback must not report a takeover failure');

  const fakeChild = new (require('events').EventEmitter)();
  fakeChild.pid = 4242;
  fakeChild.exitCode = null;
  let spawnedArgs = null;
  let healthChecks = 0;
  const owned = createCodexProxyManager({
    port: 8787,
    proxyPath: path.join(REPO_DIR, 'lib', 'gateway-routing.js'),
    logsDir: os.tmpdir(),
    spawnImpl: (command, args) => { spawnedArgs = { command, args }; return fakeChild; },
    portAvailableImpl: async (port) => port === 8788,
    healthImpl: async (port) => (port < 8788 ? { status: 0 } : compatibleHealth),
    resolveUpstreams: () => ({ apirouter: 'https://api.example/v1', llmproxy: 'https://llm.example/v1' }),
    startupTimeoutMs: 500,
  });
  assert(await owned.ensureReady() === 'http://127.0.0.1:8788', 'Occupied incompatible port must select a nearby free port');
  assert(spawnedArgs.args.includes('--apirouter-upstream') && spawnedArgs.args.includes('--llmproxy-upstream'), 'Managed proxy must receive both upstream arguments');
  assert(owned.status().managed === true, 'Self-started proxy must be marked as owned');
  owned.stop();
  assert(owned.status().managed === true, 'Stopping must not start another proxy');

  let attempts = 0;
  const retryPort = await getFreePort();
  const retryable = createCodexProxyManager({
    port: retryPort,
    proxyPath: path.join(REPO_DIR, 'lib', 'gateway-routing.js'),
    logsDir: os.tmpdir(),
    spawnImpl: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient spawn failure');
      const retryChild = new (require('events').EventEmitter)();
      retryChild.pid = 4243;
      retryChild.exitCode = null;
      return retryChild;
    },
    portAvailableImpl: async () => true,
    healthImpl: async (port) => ((port === retryPort && attempts < 2) ? { status: 0 } : compatibleHealth),
    resolveUpstreams: () => ({ apirouter: 'https://api.example/v1', llmproxy: 'https://llm.example/v1' }),
    startupTimeoutMs: 500,
  });
  let firstStartError = null;
  try { await retryable.ensureReady(); } catch (error) { firstStartError = error; }
  assert(firstStartError && /transient spawn failure/.test(firstStartError.message),
    'The first managed proxy startup failure must be reported to its caller');
  assert(await retryable.ensureReady() === `http://127.0.0.1:${retryPort}`,
    'A failed initial proxy startup must be retryable without restarting CC-Web');
  assert(attempts === 2, 'Retry must invoke the proxy spawn path again');
  retryable.stop();
  console.log('Codex proxy manager checks passed.');
}

async function testPerSessionGatewayRoutes() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-gateway-routes-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  mkdirp(path.join(homeDir, '.agents'));
  fs.writeFileSync(path.join(homeDir, '.agents', 'codex.env'), [
    'APIROUTER_BASE_URL="https://apirouter.example/v1"',
    'APIROUTER_API_KEY="apirouter-key"',
    'LLMPROXY_BASE_URL="https://llmproxy.example/v1"',
    'LLMPROXY_API_KEY="llmproxy-key"',
  ].join('\n'));

  const proxyServer = http.createServer((req, res) => {
    if (req.url !== '/health') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      version: 2,
      routes: ['/apirouter/v1/responses', '/llmproxy/v1/responses', '/apirouter/v1/messages', '/llmproxy/v1/messages'],
      upstreams: { apirouter: true, llmproxy: true },
    }));
  });
  await new Promise((resolve, reject) => {
    proxyServer.once('error', reject);
    proxyServer.listen(0, '127.0.0.1', resolve);
  });
  const proxyPort = proxyServer.address().port;
  const port = await getFreePort();
  const password = 'GatewayRoutes!234';
  const gateways = ['proxy-apirouter', 'proxy-llmproxy', 'direct-apirouter', 'direct-llmproxy'];

  try {
    await withServer({
      PORT: String(port),
      CC_WEB_PASSWORD: password,
      CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir,
      CC_WEB_LOGS_DIR: logsDir,
      HOME: homeDir,
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
      CODEX_PROXY_PORT: String(proxyPort),
      CC_WEB_CODEX_PROXY_DISABLED: '0',
      APIROUTER_BASE_URL: 'https://apirouter.example/v1',
      APIROUTER_API_KEY: 'apirouter-key',
      LLMPROXY_BASE_URL: 'https://llmproxy.example/v1',
      LLMPROXY_API_KEY: 'llmproxy-key',
    }, async () => {
      const defaultPage = await connectWs(port, password);
      await nextMessage(defaultPage.messages, defaultPage.ws, (msg) => msg.type === 'session_list');
      for (const [agent, expectedGateway] of Object.entries(DEFAULT_NEW_SESSION_GATEWAYS)) {
        defaultPage.ws.send(JSON.stringify({
          type: 'new_session', agent, cwd: workDir, mode: 'yolo',
        }));
        const info = await nextMessage(defaultPage.messages, defaultPage.ws,
          (msg) => msg.type === 'session_info' && msg.agent === agent);
        assert(info.codexGateway === expectedGateway,
          `New ${agent} sessions without an explicit route must default to ${expectedGateway}`);
        await nextMessage(defaultPage.messages, defaultPage.ws,
          (msg) => msg.type === 'session_list' && msg.sessions.some((item) => item.id === info.sessionId));
      }
      defaultPage.ws.close();

      const pages = [];
      for (const gateway of gateways) {
        const page = await connectWs(port, password);
        await nextMessage(page.messages, page.ws, (msg) => msg.type === 'session_list');
        page.ws.send(JSON.stringify({
          type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: gateway,
        }));
        const info = await nextMessage(page.messages, page.ws,
          (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.codexGateway === gateway);
        const listed = await nextMessage(page.messages, page.ws,
          (msg) => msg.type === 'session_list' && msg.sessions.some((item) => item.id === info.sessionId));
        const listedSession = listed.sessions.find((item) => item.id === info.sessionId);
        assert(listedSession.model === (info.model || ''), `session_list must expose model for ${gateway}`);
        assert(listedSession.effort === (info.effort || ''), `session_list must expose effort for ${gateway}`);
        assert(listedSession.codexGateway === gateway, `session_list must expose gateway for ${gateway}`);
        pages.push({ ...page, gateway, sessionId: info.sessionId });
      }

      for (const page of pages) {
        page.ws.send(JSON.stringify({
          type: 'message', text: `route ${page.gateway}`, sessionId: page.sessionId, mode: 'yolo', agent: 'codex',
        }));
      }
      await Promise.all(pages.map((page) => nextMessage(
        page.messages,
        page.ws,
        (msg) => msg.type === 'done' && msg.sessionId === page.sessionId,
      )));

      const spawnEvents = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter((item) => item?.event === 'process_spawn' && item.agent === 'codex');
      const expectedUrls = {
        'proxy-apirouter': `http://127.0.0.1:${proxyPort}/apirouter/v1`,
        'proxy-llmproxy': `http://127.0.0.1:${proxyPort}/llmproxy/v1`,
        'direct-apirouter': 'https://apirouter.example/v1',
        'direct-llmproxy': 'https://llmproxy.example/v1',
      };
      for (const page of pages) {
        const spawn = spawnEvents.find((item) => item.sessionId === page.sessionId.slice(0, 8));
        assert(spawn, `Missing Codex spawn for ${page.gateway}`);
        assert(spawn.args.includes('model_provider="ccweb_gateway"'),
          `${page.gateway} new thread must use the ccweb_gateway provider identity`);
        assert(spawn.args.includes(`base_url="${expectedUrls[page.gateway]}"`),
          `${page.gateway} must spawn with its own provider URL (got ${spawn.args})`);
      }

      const legacyThreadId = 'legacy-localproxy-resume-thread';
      const legacySessionId = 'legacy-localproxy-session';
      const legacyRolloutDir = path.join(homeDir, '.codex', 'sessions', '2026', '03', '12');
      mkdirp(legacyRolloutDir);
      fs.writeFileSync(path.join(legacyRolloutDir, `rollout-2026-03-12T00-00-00-${legacyThreadId}.jsonl`), `${JSON.stringify({
        timestamp: '2026-03-12T00:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: legacyThreadId, cwd: workDir, cli_version: '0.160.1', source: 'exec', model_provider: 'localproxy',
        },
      })}\n`);
      fs.writeFileSync(path.join(sessionsDir, `${legacySessionId}.json`), JSON.stringify({
        id: legacySessionId,
        title: 'legacy localproxy session',
        created: '2026-03-12T00:00:00.000Z',
        updated: '2026-03-12T00:00:00.000Z',
        agent: 'codex',
        claudeSessionId: null,
        codexThreadId: legacyThreadId,
        codexGateway: 'proxy-llmproxy',
        model: 'gpt-6-astra',
        permissionMode: 'yolo',
        messages: [],
        cwd: workDir,
      }, null, 2));
      pages[0].ws.send(JSON.stringify({
        type: 'message', text: 'legacy localproxy resume', sessionId: legacySessionId, mode: 'yolo', agent: 'codex',
      }));
      await nextMessage(pages[0].messages, pages[0].ws,
        (msg) => msg.type === 'done' && msg.sessionId === legacySessionId);
      const legacySession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${legacySessionId}.json`), 'utf8'));
      assert(legacySession.codexProvider === 'localproxy',
        'Resuming an old session must persist the provider recovered from its rollout');
      const allSpawnEvents = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter((item) => item?.event === 'process_spawn' && item.agent === 'codex');
      const legacySpawn = allSpawnEvents.find((item) => item.sessionId === legacySessionId.slice(0, 8));
      assert(legacySpawn, 'Missing legacy Codex resume spawn');
      assert(legacySpawn.args.includes('model_provider="localproxy"'),
        'Legacy resume must retain the thread provider instead of using ccweb_gateway');
      assert(legacySpawn.args.includes('model_providers.localproxy={'),
        'Legacy resume must define the provider table under the historical name');
      assert(legacySpawn.args.includes(`base_url="http://127.0.0.1:${proxyPort}/llmproxy/v1"`),
        'Legacy resume must still honor the currently selected gateway route');

      pages[0].ws.send(JSON.stringify({
        type: 'set_session_gateway', sessionId: legacySessionId, gateway: 'proxy-apirouter',
      }));
      await nextMessage(pages[0].messages, pages[0].ws,
        (msg) => msg.type === 'session_gateway' && msg.sessionId === legacySessionId);
      pages[0].ws.send(JSON.stringify({
        type: 'message', text: 'legacy route switch', sessionId: legacySessionId, mode: 'yolo', agent: 'codex',
      }));
      await nextMessage(pages[0].messages, pages[0].ws,
        (msg) => msg.type === 'done' && msg.sessionId === legacySessionId);
      const switchedSpawn = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .filter((item) => item?.event === 'process_spawn' && item.agent === 'codex')
        .filter((item) => item.sessionId === legacySessionId.slice(0, 8))
        .pop();
      assert(switchedSpawn?.args.includes('model_provider="localproxy"'),
        'Switching the route must not change the legacy thread provider identity');
      assert(switchedSpawn?.args.includes(`base_url="http://127.0.0.1:${proxyPort}/apirouter/v1"`),
        'Switching the route must update the legacy provider base_url');
      for (const page of pages) page.ws.close();
    });
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Per-session gateway route checks passed.');
}

function testApirouterUsageFormatting() {
  const source = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const start = source.indexOf('  function formatApirouterAmount');
  const end = source.indexOf('  function renderApirouterUsage', start);
  assert(start >= 0 && end > start, 'APIRouter amount formatter must be extractable from public/app.js');
  const formatAmount = new Function(`${source.slice(start, end)}; return formatApirouterAmount;`)();
  assert(formatAmount(null, { currencySymbol: '¥' }) === '--', 'Missing APIRouter amounts must not render as zero');
  assert(formatAmount(undefined, { currencySymbol: '¥' }) === '--', 'Undefined APIRouter amounts must render as unavailable');
  assert(formatAmount(12.5, { currencySymbol: '¥' }) === '¥12.50', 'APIRouter currency amounts must use the configured symbol');
  assert(formatAmount(1250, { currency: 'TOKENS' }) === '1,250 tokens', 'APIRouter token quotas must render as token counts');
  console.log('APIRouter usage formatting checks passed.');
}

function testSessionHistorySync() {
  const source = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const start = source.indexOf('  function getHistorySessionId');
  const end = source.indexOf('  function openSessionOverview', start);
  assert(start >= 0 && end > start, 'Session history helpers must be extractable from public/app.js');
  const history = { state: null };
  history.pushState = (state) => { history.state = state; };
  history.replaceState = (state) => { history.state = state; };
  const location = { href: 'http://localhost/' };
  const helpers = new Function('history', 'location', `${source.slice(start, end)}
    return { pushSessionHistory, replaceSessionHistory, syncSessionHistory, getHistorySessionId };`)(history, location);

  helpers.pushSessionHistory('session-a');
  assert(history.state.ccWebSessionId === 'session-a', 'Opening a session must record its id in browser history');

  history.state = { ...history.state, ccWebView: 'session-overview' };
  helpers.syncSessionHistory('session-b');
  assert(history.state.ccWebSessionId === 'session-b', 'Confirmed session changes must update the current history entry');
  assert(history.state.ccWebView === 'session-overview', 'Session history sync must preserve the overview view marker');

  helpers.syncSessionHistory(null);
  assert(!Object.prototype.hasOwnProperty.call(history.state, 'ccWebSessionId'), 'Leaving a session must clear its stale history id');
  assert(history.state.ccWebView === 'session-overview', 'Clearing a session must preserve the overview view marker');
  assert(/function resetChatView\(agent\)[\s\S]{0,200}syncSessionHistory\(null\)/.test(source), 'Resetting chat view must clear the stale history session id');
  assert(/function applySessionSnapshot\(snapshot[\s\S]{0,1000}syncSessionHistory\(currentSessionId\)/.test(source), 'Applying a session snapshot must sync the current history session id');

  console.log('Session history sync checks passed.');
}

function sql(dbPath, statement) {
  const result = spawnSync('sqlite3', [dbPath, statement], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `sqlite3 failed: ${statement}`);
  return result.stdout.trim();
}

async function waitForPort(port, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const probe = spawnSync('bash', ['-lc', `ss -tln | grep -q ':${port} '`], { encoding: 'utf8' });
    if (probe.status === 0) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for port ${port}`);
}

async function waitForFile(filePath, timeoutMs = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fs.existsSync(filePath)) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitForCondition(predicate, message, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await sleep(100);
  }
  throw new Error(message);
}

async function withServer(env, fn) {
  if (!Object.prototype.hasOwnProperty.call(env, 'CC_WEB_CODEX_PROXY_DISABLED')) {
    env = { ...env, CC_WEB_CODEX_PROXY_DISABLED: '1' };
  }
  const child = spawn('/usr/bin/node', [SERVER_PATH], {
    cwd: REPO_DIR,
    // 与跑测者的 shell 环境解耦，都放在 ...env 之前，单个用例仍可覆盖：
    //   CLAUDE_CODE_DISABLE_1M_CONTEXT —— withContextSuffix 会读它，外部设成 1
    //     会让 [1m] 后缀相关断言随环境时好时坏。
    //   HOST —— 仓库 .env 里的 HOST 会被 server.js 读走，绑到对外网卡后下面所有
    //     127.0.0.1 的连接都是 ECONNREFUSED；waitForPort 只看端口不看地址，抓不到。
    env: {
      ...process.env,
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '',
      APIROUTER_BASE_URL: 'http://127.0.0.1:1/v1',
      APIROUTER_API_KEY: 'regression-apirouter-key',
      LLMPROXY_BASE_URL: 'http://127.0.0.1:1/v1',
      LLMPROXY_API_KEY: 'regression-llmproxy-key',
      HOST: '127.0.0.1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  try {
    await waitForPort(env.PORT, 10000);
    await fn({ child, stdout: () => stdout, stderr: () => stderr });
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    if (!child.killed) child.kill('SIGKILL');
  }
}

function connectWs(port, password) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const messages = [];

    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', password }));
    });
    ws.on('message', (buf) => {
      const msg = JSON.parse(String(buf));
      messages.push(msg);
      if (msg.type === 'auth_result' && msg.success) resolve({ ws, messages, token: msg.token });
      if (msg.type === 'auth_result' && !msg.success) reject(new Error('Auth failed'));
    });
    ws.on('error', reject);
  });
}

async function uploadAttachment(port, token, { filename, mime, data }) {
  const response = await fetch(`http://127.0.0.1:${port}/api/attachments`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': mime,
      'X-Filename': encodeURIComponent(filename),
    },
    body: data,
  });
  const payload = await response.json();
  assert(response.ok && payload.ok, `Attachment upload failed: ${payload.message || response.status}`);
  return payload.attachment;
}

function nextMessage(messages, ws, predicate, timeoutMs = 15000) {
  const callSite = (() => {
    const stack = String(new Error().stack || '').split('\n');
    return (stack[3] || stack[2] || '').trim();
  })();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const idx = messages.findIndex(predicate);
      if (idx !== -1) {
        clearInterval(timer);
        const found = messages.splice(idx, 1)[0];
        resolve(found);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        const recentTypes = messages.slice(-12).map((m) => m?.type).join(', ');
        const pendingTypes = messages.slice(0, 12).map((m) => m?.type).join(', ');
        reject(new Error(`Timed out waiting for expected WebSocket message (wsState=${ws.readyState}, callSite=${callSite}, pendingTypes=[${pendingTypes}], recentTypes=[${recentTypes}])`));
      }
    }, 50);
  });
}

// opts: { sessionId, projectDirName, prompt, answer, cwd, usage }。
// usage 会挂到 assistant 行的 message.usage 上（P2 水位估算读取的就是这个位置）。
function createFakeClaudeHistory(homeDir, opts = {}) {
  const sessionId = opts.sessionId || 'claude-import-test';
  const prompt = opts.prompt || 'Claude import prompt';
  const answer = opts.answer || 'Claude import answer';
  const projectDirName = opts.projectDirName || 'tmp-project';
  const projectDir = path.join(homeDir, '.claude', 'projects', projectDirName);
  mkdirp(projectDir);
  const filePath = path.join(projectDir, `${sessionId}.jsonl`);
  const assistantMessage = { content: [{ type: 'text', text: answer }] };
  if (opts.usage) assistantMessage.usage = opts.usage;
  const lines = [
    JSON.stringify({
      type: 'user',
      cwd: opts.cwd || '/tmp/project-a',
      timestamp: '2026-03-12T00:00:00.000Z',
      message: { content: prompt },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-12T00:00:02.000Z',
      message: assistantMessage,
    }),
  ];
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
  return { sessionId, projectDir: projectDirName, filePath, title: prompt };
}

function createFakeCodexHistory(homeDir) {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '03', '12');
  mkdirp(sessionsDir);
  const threadId = 'codex-import-thread';
  const rolloutPath = path.join(sessionsDir, 'rollout-2026-03-12T00-00-00-codex-import-thread.jsonl');
  const rolloutLines = [
    JSON.stringify({
      timestamp: '2026-03-12T00:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: threadId, cwd: '/tmp/project-b', cli_version: '0.114.0', source: 'exec', model_provider: 'localproxy',
      },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:00.100Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '# AGENTS.md wrapper should be ignored' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Codex import prompt' },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex import answer' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:03.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 8 } },
      },
    }),
  ];
  fs.writeFileSync(rolloutPath, `${rolloutLines.join('\n')}\n`);

  const stateDb = path.join(homeDir, '.codex', 'state_5.sqlite');
  mkdirp(path.dirname(stateDb));
  sql(stateDb, `
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      sandbox_policy TEXT NOT NULL,
      approval_mode TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      has_user_event INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER,
      git_sha TEXT,
      git_branch TEXT,
      git_origin_url TEXT,
      cli_version TEXT NOT NULL DEFAULT '',
      first_user_message TEXT NOT NULL DEFAULT '',
      agent_nickname TEXT,
      agent_role TEXT,
      memory_mode TEXT NOT NULL DEFAULT 'enabled'
    );
    CREATE TABLE IF NOT EXISTS stage1_outputs (
      thread_id TEXT PRIMARY KEY,
      source_updated_at INTEGER NOT NULL,
      raw_memory TEXT NOT NULL,
      rollout_summary TEXT NOT NULL,
      generated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_dynamic_tools (
      thread_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      input_schema TEXT NOT NULL,
      PRIMARY KEY(thread_id, position)
    );
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      ts_nanos INTEGER NOT NULL,
      level TEXT NOT NULL,
      target TEXT NOT NULL,
      message TEXT,
      module_path TEXT,
      file TEXT,
      line INTEGER,
      thread_id TEXT,
      process_uuid TEXT,
      estimated_bytes INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, cli_version)
    VALUES ('${threadId}', '${rolloutPath.replace(/'/g, "''")}', 1, 2, 'exec', 'localproxy', '/tmp/project-b', 'Codex import prompt', '{}', 'never', '0.114.0');
    INSERT INTO logs (ts, ts_nanos, level, target, thread_id) VALUES (1, 0, 'INFO', 'test', '${threadId}');
  `);

  const logsDb = path.join(homeDir, '.codex', 'logs_1.sqlite');
  sql(logsDb, `
    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      ts_nanos INTEGER NOT NULL,
      level TEXT NOT NULL,
      target TEXT NOT NULL,
      message TEXT,
      module_path TEXT,
      file TEXT,
      line INTEGER,
      thread_id TEXT,
      process_uuid TEXT,
      estimated_bytes INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO logs (ts, ts_nanos, level, target, thread_id) VALUES (1, 0, 'INFO', 'test', '${threadId}');
  `);

  return { threadId, rolloutPath, stateDb, logsDb };
}

// Unit coverage for auth-store token migration paths (lib/auth.js loadTokens):
//   - missing absoluteExpiresAt + issuedAt within 7d  -> accept + backfill field
//   - missing absoluteExpiresAt + issuedAt older 7d   -> reject (abs-expired)
//   - missing absoluteExpiresAt + missing issuedAt    -> reject (cannot decide)
//   - absoluteExpiresAt in the past                   -> reject
//   - absoluteExpiresAt in the future                 -> accept as-is
async function testAuthStoreTokenMigration() {
  const { createAuthStore } = require('../lib/auth');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-auth-'));
  const tokensPath = path.join(tempDir, 'tokens.json');

  const fixedNow = Date.parse('2026-06-15T12:00:00.000Z');
  const authStore = createAuthStore({
    AUTH_CONFIG_PATH: path.join(tempDir, 'auth.json'),
    TOKENS_PATH: tokensPath,
    now: () => fixedNow,
  });

  const dayMs = 24 * 60 * 60 * 1000;
  const iso = (offsetMs) => new Date(fixedNow + offsetMs).toISOString();

  const records = [
    // 1) missing absExp, issuedAt within 7d  -> accept + backfill
    { digest: 'a'.repeat(64), issuedAt: iso(-1 * dayMs), expiresAt: iso(1 * dayMs) },
    // 2) missing absExp, issuedAt > 7d ago   -> reject
    { digest: 'b'.repeat(64), issuedAt: iso(-8 * dayMs), expiresAt: iso(1 * dayMs) },
    // 3) missing absExp, missing issuedAt    -> reject
    { digest: 'c'.repeat(64), expiresAt: iso(1 * dayMs) },
    // 4) absExp in the past                  -> reject
    { digest: 'd'.repeat(64), issuedAt: iso(-8 * dayMs), expiresAt: iso(1 * dayMs), absoluteExpiresAt: iso(-1 * dayMs) },
    // 5) absExp in the future                -> accept as-is
    { digest: 'e'.repeat(64), issuedAt: iso(-1 * dayMs), expiresAt: iso(1 * dayMs), absoluteExpiresAt: iso(5 * dayMs) },
  ];
  fs.writeFileSync(tokensPath, JSON.stringify({ tokens: records }, null, 2));

  const { map, dirty } = authStore.loadTokens();
  assert(dirty, 'loadTokens should mark dirty when migration backfills or drops records');
  assert(map.size === 2, `Expected 2 surviving tokens, got ${map.size}`);
  assert(map.has('a'.repeat(64)), 'Record 1 (missing absExp, fresh issuedAt) should be migrated and kept');
  assert(map.get('a'.repeat(64)).absoluteExpiresAt, 'Migrated record should have absoluteExpiresAt backfilled');
  assert(!map.has('b'.repeat(64)), 'Record 2 (issuedAt older than 7d) should be rejected by inferred absolute expiry');
  assert(!map.has('c'.repeat(64)), 'Record 3 (missing issuedAt + absExp) should be rejected (undecidable)');
  assert(!map.has('d'.repeat(64)), 'Record 4 (absExp in the past) should be rejected');
  assert(map.has('e'.repeat(64)), 'Record 5 (absExp in the future) should be accepted as-is');

  fs.rmSync(tempDir, { recursive: true, force: true });
  console.log('Auth-store token migration checks passed.');
}

// Unit coverage for lib/context-usage.js (P2 预防性水位压缩 + 第 3 层运行中边界加固)：
//   - estimateClaudeContextUsage 从文件末尾向前扫到最近主链 compact_boundary，
//     取 max(最近有效主链 assistant usage 或 postTokens, ceil(segmentBytes / 3.0))
//   - 0-usage / <synthetic> / isApiErrorMessage / isSidechain 均不计入有效 usage
//   - 无有效 usage 且无消息负载 / 文件不存在 → null
//   - shouldPreemptiveCompact：[1m] / 普通窗口 × 高低水位组合
async function testContextUsage() {
  const {
    canSyncClaudeSnapshot,
    estimateClaudeContextUsage,
    estimateMessageBytes,
    inspectClaudeTranscriptContext,
    isOneMillionContext,
    shouldPreemptiveCompact,
    sumUsageTokens,
  } = require('../lib/context-usage');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-usage-'));

  const usageLine = (usage, extra = {}) => JSON.stringify({
    type: 'assistant',
    ...extra,
    message: { content: [{ type: 'text', text: 'ok' }], ...(extra.model ? { model: extra.model } : {}), usage },
  });

  const jsonlPath = path.join(tempDir, 'session.jsonl');
  fs.writeFileSync(jsonlPath, [
    JSON.stringify({ type: 'user', message: { content: 'q' } }),
    usageLine({ input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 5 }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'no usage here' }] } }),
    'this-line-is-not-json',
    usageLine({ input_tokens: 900, cache_read_input_tokens: 90, cache_creation_input_tokens: 10, output_tokens: 5 }),
    '',
  ].join('\n'));

  assert(estimateClaudeContextUsage(jsonlPath) === 1000, 'estimate should sum the LAST usage-bearing assistant line (900+90+10)');

  // 0-usage 占位行必须返回 null（sumUsageTokens），且不得覆盖更早的有效 usage
  assert(sumUsageTokens({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }) === null,
    'sumUsageTokens must treat all-zero usage as null');
  const zeroUsageOnlyPath = path.join(tempDir, 'zero-usage-only.jsonl');
  fs.writeFileSync(zeroUsageOnlyPath, `${usageLine({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })}\n`);
  assert(inspectClaudeTranscriptContext(zeroUsageOnlyPath)?.usageTokens === null,
    '0-usage assistant line must yield usageTokens === null');
  const zeroAfterValidPath = path.join(tempDir, 'zero-after-valid.jsonl');
  fs.writeFileSync(zeroAfterValidPath, [
    usageLine({ input_tokens: 4000, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 }),
    usageLine({ input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    usageLine({ input_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, { model: '<synthetic>' }),
    usageLine({ input_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, { isApiErrorMessage: true }),
    '',
  ].join('\n'));
  assert(inspectClaudeTranscriptContext(zeroAfterValidPath)?.usageTokens === 5000,
    '0-usage, <synthetic>, and isApiErrorMessage lines must be skipped when resolving usageTokens');

  // 旁支（isSidechain: true）既不计入 usageTokens，也不计入主链 segmentBytes
  const sidechainPath = path.join(tempDir, 'sidechain.jsonl');
  fs.writeFileSync(sidechainPath, [
    usageLine({ input_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      message: {
        content: [{ type: 'text', text: 'x'.repeat(20000) }],
        usage: { input_tokens: 999999, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }),
    '',
  ].join('\n'));
  const sidechainSnap = inspectClaudeTranscriptContext(sidechainPath);
  assert(sidechainSnap?.usageTokens === 2000, 'sidechain usage must not override main-chain usageTokens');
  assert(sidechainSnap?.segmentBytes < 1000, 'sidechain payload must not inflate main-chain segmentBytes');

  // compact_boundary 截断倒扫并回退到 postTokens，不越界读到压缩前的大 usage
  const compactBoundaryPath = path.join(tempDir, 'compact-boundary.jsonl');
  fs.writeFileSync(compactBoundaryPath, [
    usageLine({ input_tokens: 241946, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      isSidechain: false,
      compactMetadata: { trigger: 'manual', preTokens: 250552, postTokens: 14633 },
    }),
    JSON.stringify({ type: 'user', message: { content: 'continue task' } }),
    '',
  ].join('\n'));
  const compactSnap = inspectClaudeTranscriptContext(compactBoundaryPath);
  assert(compactSnap?.usageTokens === null, 'compact_boundary without post-compact assistant usage must have usageTokens === null');
  assert(compactSnap?.postCompactTokens === 14633, 'compact_boundary must fall back to compactMetadata.postTokens');
  assert(compactSnap?.lastCompactLineOffset > 0, 'compact_boundary must record byte offset');
  assert(estimateClaudeContextUsage(compactBoundaryPath) === 14633,
    'estimateClaudeContextUsage after compact_boundary must return postTokens (14633), not pre-compact 241946');

  // effectiveTokens 取 max(usageTokens, estimatedSegmentTokens)
  const inflatedSegmentPath = path.join(tempDir, 'inflated-segment.jsonl');
  fs.writeFileSync(inflatedSegmentPath, [
    JSON.stringify({ type: 'user', message: { content: 'tool_result:' + 'A'.repeat(300000) } }),
    usageLine({ input_tokens: 5000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    '',
  ].join('\n'));
  const inflatedSnap = inspectClaudeTranscriptContext(inflatedSegmentPath);
  assert(inflatedSnap?.usageTokens === 5000, 'inflated segment fixture should retain API usageTokens=5000');
  assert(inflatedSnap?.estimatedSegmentTokens > 100000, 'inflated segment should estimate > 100k tokens');
  assert(inflatedSnap?.effectiveTokens === inflatedSnap?.estimatedSegmentTokens && inflatedSnap.effectiveTokens > 100000,
    'effectiveTokens must take max(usageTokens, estimatedSegmentTokens)');

  const binaryMessage = { content: [{ type: 'tool_result', content: [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(2000000) } },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(2000000) } },
    { type: 'text', text: 'visible text' },
  ] }] };
  const binaryPath = path.join(tempDir, 'binary.jsonl');
  fs.writeFileSync(binaryPath, `${JSON.stringify({ type: 'user', message: binaryMessage })}\n`);
  assert(estimateMessageBytes(binaryMessage) < 1000, 'nested image and PDF base64 must not count as text');
  assert(inspectClaudeTranscriptContext(binaryPath)?.segmentBytes === estimateMessageBytes(binaryMessage),
    'disk and live estimates must use the same calculation');

  const noUsagePath = path.join(tempDir, 'no-usage.jsonl');
  fs.writeFileSync(noUsagePath, `${JSON.stringify({ type: 'assistant', message: { content: [] } })}\n`);
  assert(inspectClaudeTranscriptContext(noUsagePath)?.usageTokens === null, 'jsonl without usage must have usageTokens === null');
  const metadataOnlyPath = path.join(tempDir, 'meta-only.jsonl');
  fs.writeFileSync(metadataOnlyPath, `${JSON.stringify({ type: 'progress', data: { step: 1 } })}\n`);
  assert(estimateClaudeContextUsage(metadataOnlyPath) === null, 'jsonl without messages or usage must return null');
  assert(estimateClaudeContextUsage(path.join(tempDir, 'missing.jsonl')) === null, 'missing file must return null');

  // 4 combos: window size from model label × water level (threshold 80%)
  assert(shouldPreemptiveCompact(200000, 'claude-opus-4-6[1m]', 80) === false, '1M window: 200k is below 80% threshold');
  assert(shouldPreemptiveCompact(800000, 'claude-opus-4-6[1m]', 80) === true, '1M window: 800k reaches 80% threshold');
  assert(shouldPreemptiveCompact(160000, 'claude-sonnet-4-6', 80) === true, '200k window: 160k reaches 80% threshold');
  assert(shouldPreemptiveCompact(159999, 'claude-sonnet-4-6', 80) === false, '200k window: 159,999 is below 80% threshold');
  assert(shouldPreemptiveCompact(null, 'claude-opus-4-6[1m]', 80) === false, 'null usage must never preempt');
  assert(!isOneMillionContext('claude-opus-4-6[1m]', 'true'), 'disabled 1M must use ordinary window');
  assert(shouldPreemptiveCompact(160000, 'claude-opus-4-6[1m]', 80, '1'), 'disabled 1M must preempt at 160k');
  assert(!canSyncClaudeSnapshot({ afterOffset: 100 }, { lastCompactLineOffset: 100 }), 'old boundary cannot unlock sync');
  assert(canSyncClaudeSnapshot({ afterOffset: 100 }, { lastCompactLineOffset: 101 }), 'new boundary without UUID must unlock sync');
  assert(!canSyncClaudeSnapshot({ afterOffset: null }, { lastCompactLineOffset: 101 }), 'unknown baseline must not unlock sync');
  assert(!canSyncClaudeSnapshot({ uuid: 'new' }, { lastCompactUuid: 'old', lastCompactLineOffset: 101 }), 'different UUID cannot unlock sync');
  assert(canSyncClaudeSnapshot({ uuid: 'new' }, { lastCompactUuid: 'new' }), 'matching UUID must unlock sync');

  fs.rmSync(tempDir, { recursive: true, force: true });
  console.log('Context usage estimation checks passed.');
}

// Startup recovery replayed a Claude output.jsonl containing thousands of
// system events. Event normalization must not load/save the large session JSON
// for each one; it must collect the runtime ID and persist once by the caller.
async function testRecoveryReplayRuntime() {
  const runtime = createAgentRuntime({
    processEnv: process.env, CLAUDE_PATH: '', CODEX_PATH: '', MODEL_MAP: {},
    loadModelConfig: () => ({}), applyCustomTemplateToSettings: () => {},
    loadCodexConfig: () => ({}), prepareCodexCustomRuntime: () => null,
    wsSend: () => {}, truncateObj: (x) => x, sanitizeToolInput: (_, x) => x,
    isInjectedClaudeUserEntry: () => false,
    loadSession: () => { throw new Error('recoveryReplay must not loadSession'); },
    saveSession: () => { throw new Error('recoveryReplay must not saveSession'); },
    setRuntimeSessionId: () => {}, clearRuntimeSessionId: () => {}, getRuntimeSessionId: () => null,
  });
  const entry = { agent: 'claude', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true };
  runtime.processClaudeEvent(entry, { type: 'system', session_id: 'recovered-claude-id' }, 'session');
  runtime.processClaudeEvent(entry, { type: 'system', subtype: 'hook_progress', session_id: 'recovered-claude-id' }, 'session');
  runtime.processClaudeEvent(entry, { type: 'assistant', message: { content: [{ type: 'text', text: 'recovered answer' }] } }, 'session');
  runtime.processClaudeEvent(entry, { type: 'result', session_id: 'recovered-claude-id', total_cost_usd: 1.5 }, 'session');
  assert(entry.recoveredRuntimeSessionId === 'recovered-claude-id', 'Recovery must collect the Claude runtime ID in memory');
  assert(entry.fullText === 'recovered answer', 'Recovery must collect the final assistant text in memory');
  assert(entry.lastCost === 1.5, 'Recovery must collect final cost without persisting per event');

  const segmentEntry = { agent: 'claude', ws: null, fullText: '', toolCalls: [], segments: [], lastError: null, recoveryReplay: true };
  runtime.processClaudeEvent(segmentEntry, {
    type: 'assistant', message: { content: [{ type: 'text', text: 'Text A' }] },
  }, 'session');
  runtime.processClaudeEvent(segmentEntry, {
    type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'segment-tool-1', name: 'Bash', input: { command: 'printf 1' } },
      { type: 'tool_use', id: 'segment-tool-2', name: 'Bash', input: { command: 'printf 2' } },
    ] },
  }, 'session');
  runtime.processClaudeEvent(segmentEntry, {
    type: 'assistant', message: { content: [{ type: 'text', text: 'Text B' }] },
  }, 'session');
  runtime.processClaudeEvent(segmentEntry, {
    type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'segment-tool-3', name: 'Bash', input: { command: 'printf 3' } },
    ] },
  }, 'session');
  assert(segmentEntry.segments.map((segment) => segment.type).join(',') === 'text,tools,text,tools', 'Runtime must split tools at every text boundary');
  assert(segmentEntry.segments[1].toolCalls.map((tool) => tool.id).join(',') === 'segment-tool-1,segment-tool-2', 'Adjacent runtime tools must share one segment');
  assert(segmentEntry.segments[3].toolCalls.map((tool) => tool.id).join(',') === 'segment-tool-3', 'Runtime tool after text must stay in a later segment');

  const codexEntry = { agent: 'codex', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true };
  runtime.processCodexEvent(codexEntry, { type: 'thread.started', thread_id: 'recovered-codex-id' }, 'session');
  runtime.processCodexEvent(codexEntry, { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }, 'session');
  assert(codexEntry.recoveredRuntimeSessionId === 'recovered-codex-id', 'Recovery must collect the Codex thread ID in memory');
  assert(codexEntry.lastUsage?.input_tokens === 4, 'Recovery must retain usage for one final session write');

  const codexSegmentEntry = { agent: 'codex', ws: null, fullText: '', toolCalls: [], segments: [], lastError: null, recoveryReplay: true };
  runtime.processCodexEvent(codexSegmentEntry, {
    type: 'item.completed', item: { id: 'segment-message-1', type: 'agent_message', text: 'Text A' },
  }, 'session');
  runtime.processCodexEvent(codexSegmentEntry, {
    type: 'item.completed', item: { id: 'segment-codex-1', type: 'command_execution', command: 'printf 1', status: 'completed' },
  }, 'session');
  runtime.processCodexEvent(codexSegmentEntry, {
    type: 'item.completed', item: { id: 'segment-codex-2', type: 'command_execution', command: 'printf 2', status: 'completed' },
  }, 'session');
  runtime.processCodexEvent(codexSegmentEntry, {
    type: 'item.completed', item: { id: 'segment-message-2', type: 'agent_message', text: 'Text B' },
  }, 'session');
  runtime.processCodexEvent(codexSegmentEntry, {
    type: 'item.completed', item: { id: 'segment-codex-3', type: 'command_execution', command: 'printf 3', status: 'completed' },
  }, 'session');
  assert(codexSegmentEntry.segments.map((segment) => segment.type).join(',') === 'text,tools,text,tools', 'Codex runtime must split tools at every text boundary');
  assert(codexSegmentEntry.segments[1].toolCalls.map((tool) => tool.id).join(',') === 'segment-codex-1,segment-codex-2', 'Adjacent Codex runtime tools must share one segment');
  assert(codexSegmentEntry.segments[3].toolCalls.map((tool) => tool.id).join(',') === 'segment-codex-3', 'Codex runtime tool after text must stay in a later segment');
  const claudeUsageEntry = { agent: 'claude', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true };
  const sharedResponseUsage = {
    input_tokens: 100,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 5,
    output_tokens: 7,
  };
  runtime.processClaudeEvent(claudeUsageEntry, {
    type: 'assistant',
    message: { id: 'response-a', content: [{ type: 'text', text: 'one' }], usage: sharedResponseUsage },
  }, 'session');
  runtime.processClaudeEvent(claudeUsageEntry, {
    type: 'assistant',
    message: { id: 'response-a', content: [{ type: 'text', text: 'two' }], usage: sharedResponseUsage },
  }, 'session');
  runtime.processClaudeEvent(claudeUsageEntry, {
    type: 'assistant',
    message: { id: 'response-b', content: [{ type: 'text', text: 'three' }], usage: sharedResponseUsage },
  }, 'session');
  assert(claudeUsageEntry.lastUsage.input_tokens === 200,
    'Claude assistant fallback must count distinct message IDs once');
  runtime.processClaudeEvent(claudeUsageEntry, {
    type: 'result',
    duration_api_ms: 1500,
    usage: { input_tokens: 240, cache_read_input_tokens: 60, cache_creation_input_tokens: 100, output_tokens: 80 },
  }, 'session');
  assert(claudeUsageEntry.lastUsage.input_tokens === 240 && claudeUsageEntry.claudeUsageFromResult,
    'Claude result usage must supersede the assistant fallback');
  assert(claudeUsageEntry.apiDurationMs === 1500, 'Claude API duration must be retained for output speed');

  const codexUsageEntry = { agent: 'codex', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true };
  runtime.processCodexEvent(codexUsageEntry, { type: 'turn.started' }, 'session');
  assert(Number.isFinite(codexUsageEntry.turnStartedAtMs), 'Codex turn start must be recorded');
  runtime.processCodexEvent(codexUsageEntry, { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }, 'session');
  assert(Number.isFinite(codexUsageEntry.turnEndedAtMs), 'Codex turn completion must record its exact end time');
  assert(codexUsageEntry.turnEndedAtMs >= codexUsageEntry.turnStartedAtMs,
    'Codex completed timestamp must bound the turn started timestamp');
  console.log('Recovery replay runtime checks passed.');
}

function testCodexCumulativeUsage() {
  const saved = [];
  const session = { agent: 'codex', totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } };
  const runtime = createAgentRuntime({
    processEnv: process.env, CLAUDE_PATH: '', CODEX_PATH: '', MODEL_MAP: {},
    loadModelConfig: () => ({}), applyCustomTemplateToSettings: () => {},
    loadCodexConfig: () => ({}), prepareCodexCustomRuntime: () => null,
    wsSend: () => {}, truncateObj: (x) => x, sanitizeToolInput: (_, x) => x,
    isInjectedClaudeUserEntry: () => false, loadSession: () => session,
    saveSession: (value) => saved.push(JSON.parse(JSON.stringify(value))),
    setRuntimeSessionId: () => {}, clearRuntimeSessionId: () => {}, getRuntimeSessionId: () => null,
  });
  const entry = { agent: 'codex', ws: null, recoveryReplay: false };
  runtime.processCodexEvent(entry, {
    type: 'turn.completed',
    usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 40 },
  }, 'session');
  assert(entry.lastUsage.input_tokens === 150 && entry.lastUsage.cached_input_tokens === 50 && entry.lastUsage.output_tokens === 40,
    'The first cumulative usage in a Codex process must be the full current turn');
  assert(session.totalUsage.inputTokens === 150 && session.totalUsage.cachedInputTokens === 50 && session.totalUsage.outputTokens === 40,
    'Codex cumulative usage must replace rather than accumulate again');
  assert(saved.length === 1 && saved[0].totalUsage.inputTokens === 150,
    'Codex cumulative usage must persist exactly once');
  runtime.processCodexEvent(entry, {
    type: 'turn.completed',
    usage: { input_tokens: 210, cached_input_tokens: 70, output_tokens: 60 },
  }, 'session');
  assert(entry.lastUsage.input_tokens === 60 && entry.lastUsage.cached_input_tokens === 20 && entry.lastUsage.output_tokens === 20,
    'A later cumulative usage in the same Codex process must be reduced to the current-turn delta');
  console.log('Codex cumulative usage checks passed.');
}

function testCodexRolloutUsageReader() {
  const source = fs.readFileSync(SERVER_PATH, 'utf8');
  const start = source.indexOf('function readLatestCodexTurnUsage');
  const end = source.indexOf('function readCodexTurnUsageForEntry', start);
  assert(start >= 0 && end > start, 'Codex rollout usage reader must be extractable');
  const readLatest = new Function('fs', `${source.slice(start, end)}\nreturn readLatestCodexTurnUsage;`)(fs);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-codex-usage-'));
  const rolloutPath = path.join(tempDir, 'rollout.jsonl');
  try {
    fs.writeFileSync(rolloutPath, [
      JSON.stringify({
        timestamp: '2026-11-25T00:00:00.000Z', type: 'token_usage_record',
        payload: { turn_token_usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 2 } },
      }),
      JSON.stringify({ timestamp: '2026-11-25T00:00:01.000Z', type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 4 } } } }),
      JSON.stringify({
        timestamp: '2026-11-25T00:00:02.000Z', type: 'token_usage_record',
        payload: { turn_token_usage: { input_tokens: 30, cached_input_tokens: 20, output_tokens: 6 } },
      }),
      '',
    ].join('\n'));
    const usage = readLatest(rolloutPath, Date.parse('2026-11-25T00:00:01.500Z'));
    assert(usage.input_tokens === 30 && usage.cached_input_tokens === 20 && usage.output_tokens === 6,
      'Codex rollout reader must choose the current turn and prefer exact turn_token_usage');
    fs.writeFileSync(rolloutPath, JSON.stringify({ timestamp: '2026-11-25T00:00:01.000Z', type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 4 } } } }));
    const legacyUsage = readLatest(rolloutPath, Date.parse('2026-11-25T00:00:00.000Z'));
    assert(legacyUsage?.input_tokens === 20 && legacyUsage?.cached_input_tokens === 10,
      'Codex rollout reader must fall back to token_count.last_token_usage for older CLIs');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('Codex rollout usage reader checks passed.');
}

async function main() {
  testCodexHistoryMigration();
  testTurnStats();
  testRecoveredSessionUsage();
  testCodexCumulativeUsage();
  testCodexRolloutUsageReader();
  testSessionOverviewMatcher();
  testSessionBodySearch();
  await testLlmproxyUsage();
  await testApirouterUsage();
  testGatewayEnv();
  testGatewayRouting();
  testCodexGatewayHeaderCases();
  await testCodexProxyManager();
  await testPerSessionGatewayRoutes();
  testApirouterUsageFormatting();
  testSessionHistorySync();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-regression-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  mkdirp(configDir);
  mkdirp(sessionsDir);
  mkdirp(logsDir);
  mkdirp(homeDir);

  const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  mkdirp(path.dirname(claudeSettingsPath));
  fs.writeFileSync(claudeSettingsPath, JSON.stringify({
    env: {
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5-20251001',
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
    },
  }, null, 2));

  // 主回归禁止认证后访问真实 llmproxy；协议级用例使用隔离的本地 mock endpoint。
  fs.writeFileSync(path.join(configDir, 'llmproxy-usage.json'), JSON.stringify({ enabled: false }, null, 2));
  fs.writeFileSync(path.join(configDir, 'apirouter-usage.json'), JSON.stringify({ enabled: false }, null, 2));

  fs.writeFileSync(path.join(configDir, 'notify.json'), JSON.stringify({
    provider: 'off',
    pushplus: { token: '' },
    telegram: { botToken: '', chatId: '' },
    serverchan: { sendKey: '' },
    feishu: { webhook: '' },
    qqbot: { qmsgKey: '' },
  }, null, 2));

  // fixture 的 cwd 必须是真实目录：导入后的会话以该 cwd spawn CLI，
  // 不存在的 cwd 会让 spawn 异步 ENOENT 且不触发 exit 事件（会话卡死）
  const claudeFixtureCwd = path.join(tempRoot, 'project-a');
  const claudeUsageFixtureCwd = path.join(tempRoot, 'project-usage');
  mkdirp(claudeFixtureCwd);
  mkdirp(claudeUsageFixtureCwd);
  // 接住返回值：下面的原生历史实时同步用例要往这个 fixture 文件追加内容
  const claudeFixture = createFakeClaudeHistory(homeDir, { cwd: claudeFixtureCwd });
  // P2 预防压缩 fixture：assistant 行带高水位 usage（150k input + 40k cache_read + 10k
  // cache_creation = 200k tokens ≥ 默认 200k 窗口的 80%），导入后发消息应先 /compact 再重放
  createFakeClaudeHistory(homeDir, {
    sessionId: 'claude-usage-import-test',
    projectDirName: claudeUsageFixtureCwd.replace(/\//g, '-'),
    prompt: 'Claude usage import prompt',
    answer: 'Claude usage import answer',
    cwd: claudeUsageFixtureCwd,
    usage: { input_tokens: 150000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 10000, output_tokens: 500 },
  });
  const codexFixture = createFakeCodexHistory(homeDir);
  const codexUsageFixtureCwd = path.join(tempRoot, 'project-codex-usage');
  mkdirp(codexUsageFixtureCwd);
  const codexUsageThreadId = 'codex-usage-import-thread';
  const codexUsageRolloutPath = path.join(
    homeDir, '.codex', 'sessions', '2026', '03', '12',
    `rollout-2026-03-12T00-00-00-${codexUsageThreadId}.jsonl`,
  );
  fs.writeFileSync(codexUsageRolloutPath, [
    JSON.stringify({
      timestamp: '2026-03-12T00:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: codexUsageThreadId, cwd: codexUsageFixtureCwd, cli_version: '0.114.0',
        source: 'exec', model_provider: 'localproxy',
      },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Codex usage import prompt' },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex usage import answer' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-03-12T00:00:03.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 190000, output_tokens: 1000, total_tokens: 191000 },
          model_context_window: 237500,
        },
      },
    }),
    '',
  ].join('\n'));

  const port = await getFreePort();
  const password = 'Regression!234';

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    CC_WEB_CODEX_PROXY_DISABLED: '1',
    // 心跳间隔压到 400ms：主链路全程覆盖多轮 ping/pong，验证心跳不干扰正常消息流
    CC_WEB_WS_PING_INTERVAL_MS: '400',
  }, async () => {
    const { ws, messages, token } = await connectWs(port, password);

    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');

    // settings changes after startup must refresh the picker and /model aliases.
    ws.send(JSON.stringify({ type: 'list_models' }));
    const oldModelOptions = await nextMessage(messages, ws, (msg) => msg.type === 'model_options');
    assert(oldModelOptions.aliasModels?.sonnet === 'claude-sonnet-4-6', 'Initial model list should use startup settings');
    fs.writeFileSync(claudeSettingsPath, JSON.stringify({
      env: {
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash',
        CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      },
    }, null, 2));
    ws.send(JSON.stringify({ type: 'list_models' }));
    const refreshedModelOptions = await nextMessage(messages, ws, (msg) => msg.type === 'model_options');
    assert(refreshedModelOptions.aliasModels?.sonnet === 'claude-sonnet-5-5',
      'Model list should refresh sonnet after settings changes without restart');
    assert(refreshedModelOptions.aliasModels?.haiku === 'deepseek-flash',
      'Model list should refresh haiku after settings changes without restart');

    const modelRefreshCwd = path.join(tempRoot, 'claude-model-refresh');
    mkdirp(modelRefreshCwd);
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: modelRefreshCwd, mode: 'yolo' }));
    const modelRefreshSession = await nextMessage(messages, ws,
      (msg) => msg.type === 'session_info' && msg.agent === 'claude' && msg.cwd === modelRefreshCwd);
    ws.send(JSON.stringify({
      type: 'message', text: '/model sonnet', sessionId: modelRefreshSession.sessionId, mode: 'yolo', agent: 'claude',
    }));
    await nextMessage(messages, ws,
      (msg) => msg.type === 'model_changed' && msg.model === 'sonnet');
    const sonnetSession = JSON.parse(fs.readFileSync(
      path.join(sessionsDir, `${modelRefreshSession.sessionId}.json`), 'utf8'));
    assert(sonnetSession.model === 'claude-sonnet-5-5',
      'Claude /model sonnet should use refreshed settings without restart');
    ws.send(JSON.stringify({
      type: 'message', text: '/model haiku', sessionId: modelRefreshSession.sessionId, mode: 'yolo', agent: 'claude',
    }));
    await nextMessage(messages, ws,
      (msg) => msg.type === 'model_changed' && msg.model === 'haiku');
    const haikuSession = JSON.parse(fs.readFileSync(
      path.join(sessionsDir, `${modelRefreshSession.sessionId}.json`), 'utf8'));
    assert(haikuSession.model === 'deepseek-flash',
      'Claude /model haiku should use refreshed settings without restart');

    ws.send(JSON.stringify({
      type: 'save_codex_config',
      config: {
        mode: 'custom',
        activeProfile: 'Regression Profile',
        profiles: [{
          name: 'Regression Profile',
          apiKey: 'sk-regression',
          apiBase: 'https://example.com/v1',
          model: 'gpt-5.5',
          models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.3-codex'],
        }],
        enableSearch: true,
      },
    }));
    const codexConfigMsg = await nextMessage(messages, ws, (msg) => msg.type === 'codex_config');
    assert(codexConfigMsg.config.mode === 'custom', 'Codex config mode save/load failed');
    assert(codexConfigMsg.config.activeProfile === 'Regression Profile', 'Codex active profile save/load failed');
    assert(Array.isArray(codexConfigMsg.config.profiles) && codexConfigMsg.config.profiles[0]?.apiKey.includes('****'), 'Codex profile API key should be masked');
    assert(codexConfigMsg.config.profiles[0]?.model === 'gpt-5.5', 'Codex profile model save/load failed');
    assert(Array.isArray(codexConfigMsg.config.profiles[0]?.models) && codexConfigMsg.config.profiles[0].models.length === 3, 'Codex profile model list save/load failed');
    assert(codexConfigMsg.config.supportsSearch === false, 'Codex config should expose unsupported search capability');
    assert(codexConfigMsg.config.enableSearch === false, 'Codex config should ignore unsupported search toggle');

    const codexInitCwd = path.join(tempRoot, 'codex-space');
    mkdirp(codexInitCwd);
    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: codexInitCwd, mode: 'plan', codexGateway: 'direct-apirouter',
    }));
    const codexSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === codexInitCwd);
    assert(codexSession.mode === 'plan', 'Codex new_session should follow requested mode');
    assert(codexSession.model === 'gpt-5.5', 'Codex new_session should inject configured profile model');

    ws.send(JSON.stringify({ type: 'message', text: '/init', sessionId: codexSession.sessionId, mode: 'plan', agent: 'codex' }));
    const codexInitStart = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /AGENTS\.md/.test(msg.message || ''));
    assert(/AGENTS\.md/.test(codexInitStart.message || ''), 'Codex /init should announce AGENTS.md generation');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === codexSession.sessionId);
    assert(fs.existsSync(path.join(codexInitCwd, 'AGENTS.md')), 'Codex /init should generate AGENTS.md in the workspace');

    ws.send(JSON.stringify({ type: 'message', text: '/model gpt-5.3-codex', sessionId: codexSession.sessionId, mode: 'plan', agent: 'codex' }));
    const codexModelChanged = await nextMessage(messages, ws, (msg) => msg.type === 'model_changed' && msg.model === 'gpt-5.3-codex');
    assert(codexModelChanged.model === 'gpt-5.3-codex', 'Codex /model should accept arbitrary Codex model names');

    const codexAttachment = await uploadAttachment(port, token, {
      filename: 'codex-test.png',
      mime: 'image/png',
      data: Buffer.from('codex-image'),
    });
    ws.send(JSON.stringify({
      type: 'message', text: 'first codex prompt', attachments: [codexAttachment],
      mode: 'yolo', agent: 'codex', codexGateway: 'direct-apirouter',
    }));
    const firstMessageSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.title === 'first codex prompt');
    assert(firstMessageSession.agent === 'codex', 'First-message path created wrong agent');
    const runningSessionList = await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && msg.sessions.some((s) => s.id === firstMessageSession.sessionId && s.isRunning));
    assert(runningSessionList.sessions.some((s) => s.id === firstMessageSession.sessionId && s.isRunning), 'Running Codex session should be marked as isRunning');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === firstMessageSession.sessionId);
    const codexTurnStats = await nextMessage(messages, ws, (msg) => (
      msg.type === 'turn_stats' && msg.sessionId === firstMessageSession.sessionId
    ));
    assert(Math.abs(codexTurnStats.stats.cacheHitRate - 0.2) < 1e-12,
      'Codex turn stats must report cached_input_tokens / input_tokens');
    assert(codexTurnStats.stats.outputTokensPerSecond > 0,
      'Codex turn stats must report output speed from completed turns');

    // Switching permission mode must not clear Codex thread id (otherwise resume loses context).
    const codexSessionPath = path.join(sessionsDir, `${firstMessageSession.sessionId}.json`);
    await waitForFile(codexSessionPath, 15000);
    const storedAfterFirst = JSON.parse(fs.readFileSync(codexSessionPath, 'utf8'));
    const threadIdBeforeMode = storedAfterFirst.codexThreadId;
    assert(threadIdBeforeMode, 'Codex thread id should be persisted after first run');
    assert(Math.abs(storedAfterFirst.lastTurnStats?.cacheHitRate - 0.2) < 1e-12,
      'Codex turn stats must persist with the session');

    ws.send(JSON.stringify({ type: 'set_mode', sessionId: firstMessageSession.sessionId, mode: 'plan' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'mode_changed' && msg.mode === 'plan');
    await waitForFile(codexSessionPath, 15000);
    const storedAfterMode = JSON.parse(fs.readFileSync(codexSessionPath, 'utf8'));
    assert(storedAfterMode.codexThreadId === threadIdBeforeMode, 'Codex thread id should survive mode switch');

    ws.send(JSON.stringify({ type: 'message', text: 'second codex prompt', sessionId: firstMessageSession.sessionId, mode: 'plan', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === firstMessageSession.sessionId);
    const storedAfterFirstResume = JSON.parse(fs.readFileSync(codexSessionPath, 'utf8'));
    assert(storedAfterFirstResume.codexProvider === 'openai_compat',
      'A custom-profile Codex thread must cache the provider identity used by thread.started');

    const processLog = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    const spawnLine = processLog
      .trim()
      .split('\n')
      .find((line) => line.includes(`"event":"process_spawn"`) && line.includes(firstMessageSession.sessionId.slice(0, 8)));
    assert(spawnLine && !spawnLine.includes('--search') && spawnLine.includes('--image'), 'Codex exec should attach images and not append unsupported --search flag');

	    const allSpawnsForSession = processLog
	      .trim()
	      .split('\n')
	      .filter((line) => line.includes(`"event":"process_spawn"`) && line.includes(firstMessageSession.sessionId.slice(0, 8)));
	    const lastSpawn = allSpawnsForSession[allSpawnsForSession.length - 1] || '';
	    assert(lastSpawn.includes('resume') && lastSpawn.includes(threadIdBeforeMode), 'Codex mode switch should keep resume thread id');
	    assert(lastSpawn.includes('-s read-only'), 'Codex plan mode should set sandbox read-only');
	    assert(lastSpawn.includes('-s read-only resume'), 'Codex resume in plan mode must place -s before resume subcommand');

    ws.send(JSON.stringify({ type: 'message', text: '/goal finish regression verification', sessionId: firstMessageSession.sessionId, mode: 'plan', agent: 'codex' }));
    const codexGoalText = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Create and persist a durable goal/.test(msg.text || ''));
    assert(/finish regression verification/.test(codexGoalText.text || ''), 'Codex /goal should pass the declared condition to its compatible prompt');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === firstMessageSession.sessionId);

    ws.send(JSON.stringify({ type: 'message', text: '/loop 1s verify scheduled Codex follow-up', sessionId: firstMessageSession.sessionId, mode: 'plan', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已设置 \/loop/.test(msg.message || ''));
    const loopStart = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /◎ Loop · 正在执行周期提示/.test(msg.message || ''));
    assert(/verify scheduled Codex follow-up/.test(loopStart.message || ''), '/loop should preserve its scheduled prompt');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === firstMessageSession.sessionId);
    const loopSession = JSON.parse(fs.readFileSync(codexSessionPath, 'utf8'));
    assert(loopSession.loop?.intervalMs === 1000, '/loop should persist its interval on the session');
    ws.send(JSON.stringify({ type: 'message', text: '/loop off', sessionId: firstMessageSession.sessionId, mode: 'plan', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已停止当前会话的 \/loop/.test(msg.message || ''));
    const loopStoppedSession = JSON.parse(fs.readFileSync(codexSessionPath, 'utf8'));
    assert(loopStoppedSession.loop === null, '/loop off should clear persisted loop state');
    assert((loopStoppedSession.messages || []).some((m) => m.role === 'user' && String(m.content || '').startsWith('/loop')), '/loop 命令原文应留痕到会话历史（带任务指令的命令需显示）');

    ws.send(JSON.stringify({
      type: 'save_codex_config',
      config: {
        mode: 'custom',
        activeProfile: 'Regression Profile 2',
        profiles: [{
          name: 'Regression Profile 2',
          apiKey: 'sk-regression-2',
          apiBase: 'https://example.org/v1',
          model: 'gpt-5.4',
          models: ['gpt-5.4'],
        }],
      },
    }));
    await nextMessage(messages, ws, (msg) => msg.type === 'codex_config' && msg.config.activeProfile === 'Regression Profile 2');
    const storedAfterProfileSwitch = JSON.parse(fs.readFileSync(codexSessionPath, 'utf8'));
    assert(storedAfterProfileSwitch.codexThreadId === threadIdBeforeMode, 'Codex profile switch should not clear thread id');
    assert(storedAfterProfileSwitch.model === 'gpt-5.4', 'Codex profile switch should update existing session model');

    ws.send(JSON.stringify({ type: 'message', text: 'third codex prompt', sessionId: firstMessageSession.sessionId, mode: 'plan', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === firstMessageSession.sessionId);
    const processLogAfterProfileSwitch = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    const profileSwitchSpawn = processLogAfterProfileSwitch
      .trim()
      .split('\n')
      .filter((line) => line.includes(`"event":"process_spawn"`) && line.includes(firstMessageSession.sessionId.slice(0, 8)))
      .pop() || '';
    assert(profileSwitchSpawn.includes('resume') && profileSwitchSpawn.includes(threadIdBeforeMode), 'Codex profile switch should keep resume context');
    assert(profileSwitchSpawn.includes('--model gpt-5.4'), 'Codex profile switch should run with new profile model');

    const runtimeToml = fs.readFileSync(path.join(configDir, 'codex-session-home', firstMessageSession.sessionId, 'config.toml'), 'utf8');
    assert(runtimeToml.includes('preferred_auth_method = "apikey"'), 'Codex custom profile should write isolated runtime auth mode');
    assert(runtimeToml.includes('base_url = "https://example.org/v1"'), 'Codex custom profile should write isolated runtime base_url');
    assert(runtimeToml.includes('model = "gpt-5.4"'), 'Codex custom profile should write isolated runtime model');

    // 保存模型配置触发全量模型重映射时，会话 updated 不得被刷新（时间戳批量污染回归）
    // 模型名用 claude- 前缀：withContextSuffix 只给原生 Claude 模型补 [1m]
    const remapSessionId = 'regression-remap-claude-session';
    const remapSessionPath = path.join(sessionsDir, `${remapSessionId}.json`);
    const remapUpdatedBefore = '2026-01-01T00:00:00.000Z';
    // 第一步：先保存旧模板 v1，建立 current 配置基线（真实场景：会话先在旧模板下创建）
    ws.send(JSON.stringify({
      type: 'save_model_config',
      config: {
        mode: 'custom',
        activeTemplate: 'Regression Template',
        templates: [{
          name: 'Regression Template',
          apiKey: 'sk-regression-model',
          apiBase: 'https://example.org/v1',
          opusModel: 'claude-regression-opus-v1',
        }],
      },
    }));
    await nextMessage(messages, ws, (msg) => msg.type === 'model_config' && msg.config?.templates?.[0]?.opusModel === 'claude-regression-opus-v1');
    // 写入旧模板模型名的会话
    fs.writeFileSync(remapSessionPath, JSON.stringify({
      id: remapSessionId,
      title: 'Regression Remap Session',
      created: remapUpdatedBefore,
      updated: remapUpdatedBefore,
      agent: 'claude',
      model: 'claude-regression-opus-v1[1m]',
      messages: [],
    }, null, 2));
    // 第二步：模板模型名改为 v2，触发全量模型重映射（旧名 v1 与新名 v2 都在查找表中）
    ws.send(JSON.stringify({
      type: 'save_model_config',
      config: {
        mode: 'custom',
        activeTemplate: 'Regression Template',
        templates: [{
          name: 'Regression Template',
          apiKey: 'sk-regression-model',
          apiBase: 'https://example.org/v1',
          opusModel: 'claude-regression-opus-v2',
        }],
      },
    }));
    await nextMessage(messages, ws, (msg) => msg.type === 'model_config' && msg.config?.templates?.[0]?.opusModel === 'claude-regression-opus-v2');
    await waitForFile(remapSessionPath, 15000);
    const remapStored = JSON.parse(fs.readFileSync(remapSessionPath, 'utf8'));
    assert(remapStored.model === 'claude-regression-opus-v2[1m]', '保存模型配置后旧模型名会话应被重映射为新模板模型名');
    assert(remapStored.updated === remapUpdatedBefore, '模型重映射不得刷新会话 updated 时间戳（时间戳批量污染回归）');
    // 恢复 local 模式，避免影响后续测试的模型配置状态
    ws.send(JSON.stringify({
      type: 'save_model_config',
      config: { mode: 'local', activeTemplate: '', templates: [] },
    }));
    await nextMessage(messages, ws, (msg) => msg.type === 'model_config' && msg.config?.mode === 'local');
    try { fs.rmSync(remapSessionPath); } catch {}

    ws.send(JSON.stringify({ type: 'message', text: '/compact', sessionId: firstMessageSession.sessionId, mode: 'yolo', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /正在执行/.test(msg.message || '') && /Codex \/compact/.test(msg.message || ''));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === firstMessageSession.sessionId);
    const compactDoneMsg = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已执行 Codex \/compact/.test(msg.message || ''));
    assert(/已执行 Codex \/compact/.test(compactDoneMsg.message || ''), 'Codex /compact should complete with Codex-specific status message');

    const autoCompactCwd = path.join(tempRoot, 'codex-auto-compact');
    mkdirp(autoCompactCwd);
    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: autoCompactCwd, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const autoCompactSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === autoCompactCwd);
    ws.send(JSON.stringify({ type: 'message', text: 'warm up auto compact', sessionId: autoCompactSession.sessionId, mode: 'yolo', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === autoCompactSession.sessionId);
    ws.send(JSON.stringify({ type: 'message', text: 'trigger codex context limit', sessionId: autoCompactSession.sessionId, mode: 'yolo', agent: 'codex' }));
    const autoCompactStart = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /正在按 Codex \/compact 自动压缩/.test(msg.message || ''));
    assert(/Codex \/compact/.test(autoCompactStart.message || ''), 'Codex auto /compact should announce auto compact start');
    const autoCompactDone = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已执行 Codex \/compact/.test(msg.message || ''));
    assert(/已执行 Codex \/compact/.test(autoCompactDone.message || ''), 'Codex auto /compact should finish compact step');
	    const autoCompactResume = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /按 Codex 压缩计划继续执行/.test(msg.message || ''));
	    assert(/继续执行/.test(autoCompactResume.message || ''), 'Codex auto /compact should announce retry');
	    // Some Codex builds won't echo the original prompt text as a text delta on retry; accept either.
	    const autoCompactRetry = await nextMessage(messages, ws, (msg) => (
	      (msg.type === 'text_delta' && /trigger codex context limit/.test(msg.text || '')) ||
	      (msg.type === 'done' && msg.sessionId === autoCompactSession.sessionId)
	    ), 20000);
	    if (autoCompactRetry.type === 'text_delta') {
	      assert(/trigger codex context limit/.test(autoCompactRetry.text || ''), 'Codex auto /compact should replay the failed prompt after compact');
	    }

    const detachedPage = await connectWs(port, password);
    await nextMessage(detachedPage.messages, detachedPage.ws, (msg) => msg.type === 'session_list');
    const detachedCwd = path.join(tempRoot, 'codex-detached-compact');
    mkdirp(detachedCwd);
    detachedPage.ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: detachedCwd, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const detachedSession = await nextMessage(detachedPage.messages, detachedPage.ws, (msg) => (
      msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === detachedCwd
    ));
    detachedPage.ws.send(JSON.stringify({
      type: 'message', text: 'warm detached compact', sessionId: detachedSession.sessionId, mode: 'yolo', agent: 'codex',
    }));
    await nextMessage(detachedPage.messages, detachedPage.ws, (msg) => (
      msg.type === 'done' && msg.sessionId === detachedSession.sessionId
    ));
    detachedPage.ws.send(JSON.stringify({
      type: 'message', text: 'trigger codex detached context limit',
      sessionId: detachedSession.sessionId, mode: 'yolo', agent: 'codex',
    }));
    await sleep(50);
    detachedPage.ws.close();
    const detachedSessionPath = path.join(sessionsDir, `${detachedSession.sessionId}.json`);
    await waitForCondition(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(detachedSessionPath, 'utf8'));
        return (saved.messages || []).some((message) => message.role === 'assistant'
          && /trigger codex detached context limit/.test(message.content || ''));
      } catch {
        return false;
      }
    }, 'Detached Codex context-limit recovery did not finish compact+replay');
    const detachedLog = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    const detachedSessionEvents = detachedLog.trim().split('\n')
      .filter((line) => line.includes(detachedSession.sessionId.slice(0, 8)));
    const detachedSpawns = detachedSessionEvents.filter((line) => line.includes('"event":"process_spawn"'));
    assert(detachedSpawns.length >= 4,
      `Detached context-limit recovery should spawn warmup+failure+compact+replay (got ${detachedSpawns.length})`);
    assert(detachedSessionEvents.some((line) => line.includes('"event":"detached_auto_continue"')),
      'Detached context-limit recovery must continue without an open WebSocket');

    const claudeAttachment = await uploadAttachment(port, token, {
      filename: 'claude-test.png',
      mime: 'image/png',
      data: Buffer.from('claude-image'),
    });
    ws.send(JSON.stringify({ type: 'message', text: 'describe attachment', attachments: [claudeAttachment], mode: 'yolo', agent: 'claude' }));
    const claudeImageSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && msg.title === 'describe attachment');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === claudeImageSession.sessionId);
    const claudeTurnStats = await nextMessage(messages, ws, (msg) => (
      msg.type === 'turn_stats' && msg.sessionId === claudeImageSession.sessionId
    ));
    assert(Math.abs(claudeTurnStats.stats.cacheHitRate - 0.15) < 1e-12,
      'Claude turn stats must use cache reads divided by all input categories');
    assert(Math.abs(claudeTurnStats.stats.outputTokensPerSecond - (40 / 1.5)) < 1e-12,
      'Claude turn stats must use duration_api_ms for output speed');
    assert(claudeTurnStats.stats.durationIncludesToolWait === false,
      'Claude API duration must exclude tool wait');
    const claudeSpawnLine = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .trim()
      .split('\n')
      .find((line) => line.includes(`"event":"process_spawn"`) && line.includes(claudeImageSession.sessionId.slice(0, 8)));
    assert(claudeSpawnLine && claudeSpawnLine.includes('--input-format stream-json'), 'Claude image message should switch stdin to stream-json');
    const storedClaudeSession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${claudeImageSession.sessionId}.json`), 'utf8'));
    assert(Math.abs(storedClaudeSession.lastTurnStats?.cacheHitRate - 0.15) < 1e-12,
      'Claude turn stats must persist with the session');
    assert(Math.abs(storedClaudeSession.lastTurnStats?.outputTokensPerSecond - (40 / 1.5)) < 1e-12,
      'Claude persisted turn stats must retain the API-duration output speed');
    assert(Array.isArray(storedClaudeSession.messages?.[0]?.attachments) && storedClaudeSession.messages[0].attachments.length === 1, 'Claude message should persist attachment metadata');
    assert(storedClaudeSession.claudeSessionId, 'Claude session id should be persisted after first run');
    const claudeSessionIdBeforeMode = storedClaudeSession.claudeSessionId;
    // Real Claude writes its native transcript on the first run. The mock does not,
    // so create it here; otherwise the new missing-transcript preflight correctly
    // intercepts the resume-mode case before it can assert --resume semantics.
    const claudeNativeDir = path.join(homeDir, '.claude', 'projects', path.resolve(storedClaudeSession.cwd).replace(/^\//, '-').replace(/\//g, '-'));
    mkdirp(claudeNativeDir);
    fs.writeFileSync(path.join(claudeNativeDir, `${claudeSessionIdBeforeMode}.jsonl`), JSON.stringify({
      type: 'user', sessionId: claudeSessionIdBeforeMode, cwd: storedClaudeSession.cwd,
      message: { role: 'user', content: 'describe attachment' },
    }) + '\n');

    // Mode switching must not clear Claude runtime session id (resume should keep context).
    ws.send(JSON.stringify({ type: 'set_mode', sessionId: claudeImageSession.sessionId, mode: 'plan' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'mode_changed' && msg.mode === 'plan');
    const storedClaudeAfterMode = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${claudeImageSession.sessionId}.json`), 'utf8'));
    assert(storedClaudeAfterMode.claudeSessionId === claudeSessionIdBeforeMode, 'Claude session id should survive mode switch');

    ws.send(JSON.stringify({ type: 'message', text: 'second claude prompt', sessionId: claudeImageSession.sessionId, mode: 'plan', agent: 'claude' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === claudeImageSession.sessionId);
    const claudeSpawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.includes(`"event":"process_spawn"`) && line.includes(claudeImageSession.sessionId.slice(0, 8)));
    const lastClaudeSpawn = claudeSpawns[claudeSpawns.length - 1] || '';
    assert(lastClaudeSpawn.includes(`--resume ${claudeSessionIdBeforeMode}`), 'Claude mode switch should keep --resume session id');
    assert(lastClaudeSpawn.includes('--permission-mode plan'), 'Claude plan mode should set --permission-mode plan');

    // /goal multi-turn coverage: ensure cc-web does not intercept Claude /goal, surfaces synthetic
    // Stop hook feedback as a goal_feedback system_message, never persists it to session.messages,
    // AND preserves the strict event order TURN_1 -> feedback -> TURN_2.
    const goalEvents = [];
    const goalListener = (buf) => {
      try { goalEvents.push(JSON.parse(String(buf))); } catch {}
    };
    ws.on('message', goalListener);
    ws.send(JSON.stringify({ type: 'message', text: '/goal verify multi-turn', sessionId: claudeImageSession.sessionId, mode: 'plan', agent: 'claude' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === claudeImageSession.sessionId);
    ws.off('message', goalListener);
    const idxTurn1 = goalEvents.findIndex((e) => e.type === 'text_delta' && /GOAL_TURN_1/.test(e.text || ''));
    const idxFeedback = goalEvents.findIndex((e) => e.type === 'system_message' && e.kind === 'goal_feedback');
    const idxTurn2 = goalEvents.findIndex((e) => e.type === 'text_delta' && /GOAL_TURN_2/.test(e.text || ''));
    assert(idxTurn1 >= 0, '/goal should emit GOAL_TURN_1 text_delta');
    assert(idxFeedback >= 0, '/goal should emit goal_feedback system_message');
    assert(idxTurn2 >= 0, '/goal should emit GOAL_TURN_2 text_delta');
    assert(idxTurn1 < idxFeedback && idxFeedback < idxTurn2, '/goal events must arrive in order: TURN_1 -> feedback -> TURN_2');
    assert(/keep going/.test(goalEvents[idxFeedback].message || ''), '/goal feedback must contain evaluator hint');
    const goalUnknownCmd = goalEvents.find((e) => e.type === 'system_message' && /未知指令/.test(e.message || ''));
    assert(!goalUnknownCmd, '/goal must bypass cc-web slash command interceptor (no "未知指令")');

    // Claude Skill context is an internal synthetic prompt. Keep the Skill tool card,
    // but never surface or persist the full SKILL.md body as hook feedback.
    const skillEvents = [];
    const skillListener = (buf) => {
      try { skillEvents.push(JSON.parse(String(buf))); } catch {}
    };
    ws.on('message', skillListener);
    ws.send(JSON.stringify({ type: 'message', text: 'trigger claude skill context', sessionId: claudeImageSession.sessionId, mode: 'plan', agent: 'claude' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === claudeImageSession.sessionId);
    ws.off('message', skillListener);
    assert(skillEvents.some((e) => e.type === 'tool_start' && e.name === 'Skill'), 'Skill tool call should remain visible');
    assert(skillEvents.some((e) => e.type === 'text_delta' && /SKILL_CONTEXT_HIDDEN_OK/.test(e.text || '')), 'Assistant output after Skill context should still stream');
    assert(!skillEvents.some((e) => e.type === 'system_message' && /Base directory for this skill:|SKILL_CONTEXT_SHOULD_BE_HIDDEN/.test(e.message || '')), 'Synthetic Skill context must not be sent as a system message');
    const skillSessionOnDisk = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${claudeImageSession.sessionId}.json`), 'utf8'));
    assert(!JSON.stringify(skillSessionOnDisk.messages || []).includes('SKILL_CONTEXT_SHOULD_BE_HIDDEN'), 'Synthetic Skill context must not be persisted');

    // Cloudflare dev config: save with token + 2 zones, verify masked echo & disk merge.
    const cfTokenValue = 'cf-regression-token-1234567890';
    ws.send(JSON.stringify({
      type: 'save_dev_config',
      config: {
        github: { token: '', repos: [] },
        ssh: { hosts: [] },
        cloudflare: {
          apiToken: cfTokenValue,
          zones: [
            { name: 'example.com', notes: '主站' },
            { name: 'example.org', notes: '' },
          ],
        },
      },
    }));
    const cfConfigMsg = await nextMessage(messages, ws, (msg) => msg.type === 'dev_config');
    assert(cfConfigMsg.config.cloudflare?.apiToken?.includes('****') && !cfConfigMsg.config.cloudflare.apiToken.includes(cfTokenValue), 'Cloudflare API token must be masked in dev_config echo');
    assert(cfConfigMsg.config.cloudflare?.zones?.length === 2 && cfConfigMsg.config.cloudflare.zones[0]?.name === 'example.com', 'Cloudflare zones must round-trip completely');
    assert(cfConfigMsg.config.cloudflare.zones.every(z => /^z_[0-9a-f]{8}$/.test(z.id || '')), 'Cloudflare zones should auto-generate z_ + 8-hex ids');

    // Re-save with masked token -> original token must survive on disk.
    ws.send(JSON.stringify({
      type: 'save_dev_config',
      config: {
        github: { token: '', repos: [] },
        ssh: { hosts: [] },
        cloudflare: { apiToken: cfConfigMsg.config.cloudflare.apiToken, zones: cfConfigMsg.config.cloudflare.zones },
      },
    }));
    await nextMessage(messages, ws, (msg) => msg.type === 'dev_config' && msg.config.cloudflare?.apiToken === cfConfigMsg.config.cloudflare.apiToken);
    const devJsonOnDisk = JSON.parse(fs.readFileSync(path.join(configDir, 'dev.json'), 'utf8'));
    assert(devJsonOnDisk.cloudflare?.apiToken === cfTokenValue, 'Masked Cloudflare token save must keep the original token on disk');

    // /cf with args: prompt injected to CLI must contain the raw token, endpoint, zone name and user instruction.
    ws.send(JSON.stringify({ type: 'message', text: '/cf 检查 DNS', sessionId: claudeImageSession.sessionId, mode: 'plan', agent: 'claude' }));
    const cfPromptDelta = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /api\.cloudflare\.com/.test(msg.text || ''));
    assert(cfPromptDelta.text.includes(cfTokenValue), '/cf prompt must inject the raw Cloudflare API token to the CLI');
    assert(/Bearer/.test(cfPromptDelta.text || '') && /api\.cloudflare\.com\/client\/v4/.test(cfPromptDelta.text || ''), '/cf prompt must include endpoint and Bearer auth instructions');
    assert(/example\.com/.test(cfPromptDelta.text || ''), '/cf prompt must list configured zone names');
    assert(/检查 DNS/.test(cfPromptDelta.text || ''), '/cf prompt must carry the user instruction');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === claudeImageSession.sessionId);
    const cfSessionOnDisk = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${claudeImageSession.sessionId}.json`), 'utf8'));
    assert(!(cfSessionOnDisk.messages || []).some(m => m.role === 'user' && String(m.content || '').includes(cfTokenValue)), '/cf prompt with raw token must not be persisted as a user message');
    assert((cfSessionOnDisk.messages || []).some(m => m.role === 'user' && String(m.content || '').trim() === '/cf 检查 DNS'), '/cf 命令原文应留痕到会话历史（带任务指令的命令需显示）');

    // /cf without args: usage hint via system_message.
    ws.send(JSON.stringify({ type: 'message', text: '/cf', sessionId: claudeImageSession.sessionId, mode: 'plan', agent: 'claude' }));
    const cfUsage = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /用法: \/cf/.test(msg.message || ''));
    assert(/cf/.test(cfUsage.message || ''), '/cf without args should emit a usage system_message');
    const goalSessionJson = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${claudeImageSession.sessionId}.json`), 'utf8'));
    assert(!JSON.stringify(goalSessionJson.messages || []).includes('Stop hook feedback'), '/goal Stop hook feedback must not be persisted to session.messages');

    // P0 行为级：Claude token 超限识别。mock 首次运行 stderr 报
    // "API Error: Prompt is too long: 1048576 tokens > 1000000 maximum" 并非零退出
    // （旧 isContextLimitError Claude 分支只认 Request too large (max 20MB)，识别不到这种错误）。
    // 期望链路：失败 → 自动注入 /compact → 原消息重放，共 3 次 spawn。
    const claudeSpawnsBeforeLimit = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.includes('"event":"process_spawn"') && line.includes(claudeImageSession.sessionId.slice(0, 8))).length;
    ws.send(JSON.stringify({ type: 'message', text: 'trigger claude context limit', sessionId: claudeImageSession.sessionId, mode: 'plan', agent: 'claude' }));
    const claudeLimitStart = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /自动执行 \/compact/.test(msg.message || ''));
    assert(/Claude Code 原版策略/.test(claudeLimitStart.message || ''), 'Claude "Prompt is too long" failure should trigger auto compact');
    await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Claude compact finished/.test(msg.text || ''));
    const claudeBoundaryMsg = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /上下文已压缩（前 93,158 → 后 5,762 tokens）/.test(msg.message || ''));
    assert(claudeBoundaryMsg.kind === 'compact', 'compact_boundary should surface as kind=compact system_message with token counts');
    await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已自动按压缩计划继续执行/.test(msg.message || ''));
    const claudeLimitReplay = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /trigger claude context limit/.test(msg.text || ''));
    assert(/trigger claude context limit/.test(claudeLimitReplay.text || ''), 'Original prompt must be replayed after auto compact');
    const claudeSpawnsAfterLimit = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.includes('"event":"process_spawn"') && line.includes(claudeImageSession.sessionId.slice(0, 8))).length;
    assert(claudeSpawnsAfterLimit - claudeSpawnsBeforeLimit === 3, `Auto compact chain should spawn fail+compact+replay = 3 processes (got ${claudeSpawnsAfterLimit - claudeSpawnsBeforeLimit})`);
    // compact 注入的消息本身不得写入历史（hideInHistory）
    const claudeLimitSessionJson = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${claudeImageSession.sessionId}.json`), 'utf8'));
    assert(!JSON.stringify(claudeLimitSessionJson.messages || []).includes('"content":"/compact"'), 'Injected /compact must stay out of session history');

    ws.send(JSON.stringify({ type: 'list_native_sessions' }));
    const nativeSessions = await nextMessage(messages, ws, (msg) => msg.type === 'native_sessions');
    assert(nativeSessions.groups?.length > 0, 'Claude native session listing failed');
    const flatNative = nativeSessions.groups.flatMap((g) => g.sessions.map((s) => ({ ...s, dir: g.dir })));
    const firstClaude = flatNative.find((s) => s.title === 'Claude import prompt');
    assert(firstClaude, 'Claude import fixture should be listed');
    ws.send(JSON.stringify({ type: 'import_native_session', sessionId: firstClaude.sessionId, projectDir: firstClaude.dir }));
    const importedClaude = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && msg.title === 'Claude import prompt');
    assert(importedClaude.messages?.[0]?.content === 'Claude import prompt', 'Claude import parsed wrong first message');

    // Importing a session must start native-history sync immediately.
    fs.appendFileSync(claudeFixture.filePath, [
      JSON.stringify({
        type: 'user',
        cwd: claudeFixtureCwd,
        timestamp: '2026-03-12T00:00:04.000Z',
        message: { content: 'Claude live prompt' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-03-12T00:00:05.000Z',
        message: { content: [{ type: 'text', text: 'Claude live answer' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-03-12T00:00:06.000Z',
        message: { content: [{ type: 'tool_use', id: 'live-tool-1', name: 'Bash', input: { command: 'printf 1' } }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-03-12T00:00:07.000Z',
        message: { content: [{ type: 'tool_use', id: 'live-tool-2', name: 'Bash', input: { command: 'printf 2' } }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-03-12T00:00:08.000Z',
        message: { content: [{ type: 'text', text: 'After tools' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-03-12T00:00:09.000Z',
        message: { content: [{ type: 'tool_use', id: 'live-tool-3', name: 'Bash', input: { command: 'printf 3' } }] },
      }),
    ].join('\n') + '\n');
    const claudeLiveUpdate = await nextMessage(messages, ws, (msg) => (
      (msg.type === 'imported_messages_appended' || msg.type === 'imported_messages_replaced')
      && msg.sessionId === importedClaude.sessionId
    ));
    if (claudeLiveUpdate.type === 'imported_messages_appended') {
      const syncedClaude = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${importedClaude.sessionId}.json`), 'utf8'));
      const start = syncedClaude.messages.findIndex((item) => item.content === 'Claude live prompt');
      const liveMessages = start >= 0 ? syncedClaude.messages.slice(start) : claudeLiveUpdate.messages;
      assert(liveMessages.map((item) => item.content).join('|') === 'Claude live prompt|Claude live answer\n\nAfter tools', 'Claude imported session did not sync appended messages');
    } else {
      const syncedClaude = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${importedClaude.sessionId}.json`), 'utf8'));
      const start = syncedClaude.messages.findIndex((item) => item.content === 'Claude live prompt');
      assert(syncedClaude.messages.slice(start).map((item) => item.content).join('|') === 'Claude live prompt|Claude live answer\n\nAfter tools', 'Claude replacement sync lost the text/tool sequence');
    }
    const syncedClaude = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${importedClaude.sessionId}.json`), 'utf8'));
    const liveStart = syncedClaude.messages.findIndex((item) => item.content === 'Claude live prompt');
    const liveAssistant = syncedClaude.messages.slice(liveStart).find((item) => item.role === 'assistant');
    const liveSegments = liveAssistant?.segments || [];
    assert(liveSegments.map((segment) => segment.type).join(',') === 'text,tools,text,tools', 'Claude sync must preserve text/tool/text/tool segments');
    assert(liveSegments[0].content === 'Claude live answer', 'Claude first text segment changed');
    assert(liveSegments[1].toolCalls.map((tool) => tool.id).join(',') === 'live-tool-1,live-tool-2', 'Adjacent Claude tools must share one segment in tool order');
    assert(liveSegments[2].content === 'After tools', 'Claude second text segment changed');
    assert(liveSegments[3].toolCalls.map((tool) => tool.id).join(',') === 'live-tool-3', 'A tool after text must stay in a later segment');
    assert(liveSegments.filter((segment) => segment.type === 'text').map((segment) => segment.content).join('\n\n') === liveAssistant.content, 'Claude segment text must match the visible assistant content');

    // Two adjacent tools fold in their own segment; one later tool stays visible.
    // Text is a hard boundary, so the tool after it cannot join the first group.
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    assert(/const TOOL_FOLD_AT = 2;/.test(appSource), 'Tool fold threshold must be 2');
    assert(appSource.includes('streamingSegments') && !appSource.includes('streamingToolCards'), 'Live rendering must use ordered text/tool segments');
    assert(!appSource.includes('const FOLD_AT = 3'), 'Legacy per-card fold threshold must not remain');
    assert(!appSource.includes('insertBefore(toolsDiv, bubble.firstChild)'), 'Tool groups must not be moved ahead of all assistant text');

    // P2 行为级：预防性水位压缩。导入一个 transcript 带高水位 usage（200k tokens ≥ 200k
    // 窗口 × 80%）的会话，再发消息：期望 通知 → /compact 运行（含 P1 boundary 透传）→
    // 原消息重放，共 2 次 spawn；原消息仅经重放记录一次。
    const usageImportItem = flatNative.find((s) => s.title === 'Claude usage import prompt');
    assert(usageImportItem, 'Claude high-usage fixture should be listed');
    ws.send(JSON.stringify({ type: 'import_native_session', sessionId: usageImportItem.sessionId, projectDir: usageImportItem.dir }));
    const usageSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && msg.title === 'Claude usage import prompt');
    const preemptEvents = [];
    const preemptListener = (buf) => {
      try { preemptEvents.push(JSON.parse(String(buf))); } catch {}
    };
    ws.on('message', preemptListener);
    ws.send(JSON.stringify({ type: 'message', text: 'preempt usage replay prompt', sessionId: usageSession.sessionId, mode: 'yolo', agent: 'claude' }));
    const preemptNotice = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /◎ 检测到上下文接近上限，先执行压缩再发送您的消息/.test(msg.message || ''));
    assert(preemptNotice.kind === 'compact', 'Preemptive compact notice should be a kind=compact system_message');
    await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Claude compact finished/.test(msg.text || ''));
    await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /上下文已压缩（前 93,158 → 后 5,762 tokens）/.test(msg.message || ''));
    const preemptResume = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已自动按压缩计划继续执行/.test(msg.message || ''));
    assert(preemptResume.kind === 'compact' && /前置上下文压缩已完成，现已自动按压缩计划继续执行您的消息/.test(preemptResume.message || ''),
      `Preemptive compact must emit preemptive-specific resume notice (got ${preemptResume.message})`);
    const preemptReplay = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /preempt usage replay prompt/.test(msg.text || ''));
    assert(/preempt usage replay prompt/.test(preemptReplay.text || ''), 'Original prompt must be replayed after preemptive compact');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === usageSession.sessionId && !msg.willContinue);
    ws.off('message', preemptListener);
    const preemptSysTexts = preemptEvents.filter((e) => e.type === 'system_message').map((e) => e.message || '');
    assert(!preemptSysTexts.some((text) => /因上下文过大失败|下次继续在同一会话发送即可/.test(text)),
      `Preemptive compact must not emit error-replay or manual-compact wording (got ${JSON.stringify(preemptSysTexts)})`);
    const preemptSpawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.includes('"event":"process_spawn"') && line.includes(usageSession.sessionId.slice(0, 8)));
    assert(preemptSpawns.length === 2, `Preemptive compact should spawn compact+replay = 2 processes (got ${preemptSpawns.length})`);
    const usageSessionJson = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${usageSession.sessionId}.json`), 'utf8'));
    const replayedUserCount = (usageSessionJson.messages || []).filter((m) => m.role === 'user' && m.content === 'preempt usage replay prompt').length;
    assert(replayedUserCount === 1, `Preempted message should be recorded exactly once via replay (got ${replayedUserCount})`);
    // 低水位对照：导入的普通会话（fixture 无 usage 字段 → 水位不可确凿读取）不得触发预防压缩
    ws.send(JSON.stringify({ type: 'message', text: 'low water prompt', sessionId: importedClaude.sessionId, mode: 'yolo', agent: 'claude' }));
    const lowWaterDelta = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /low water prompt/.test(msg.text || ''));
    assert(/low water prompt/.test(lowWaterDelta.text || ''), 'Session without readable watermark must go through the normal path');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === importedClaude.sessionId);

    ws.send(JSON.stringify({ type: 'list_codex_sessions' }));
    const codexSessions = await nextMessage(messages, ws, (msg) => msg.type === 'codex_sessions');
    const importedCodexItem = codexSessions.sessions.find((item) => item.threadId === codexFixture.threadId);
    assert(importedCodexItem, 'Codex session listing failed');

    ws.send(JSON.stringify({ type: 'import_codex_session', threadId: importedCodexItem.threadId, rolloutPath: importedCodexItem.rolloutPath }));
    const importedCodex = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.title === 'Codex import prompt');
    assert(importedCodex.messages?.[0]?.content === 'Codex import prompt', 'Codex import kept wrapper instructions');
    assert(importedCodex.totalUsage?.inputTokens === 20, 'Codex import usage parse failed');

    const codexPreemptPage = await connectWs(port, password);
    await nextMessage(codexPreemptPage.messages, codexPreemptPage.ws, (msg) => msg.type === 'session_list');
    codexPreemptPage.ws.send(JSON.stringify({
      type: 'import_codex_session', threadId: codexUsageThreadId, rolloutPath: codexUsageRolloutPath,
    }));
    const codexUsageSession = await nextMessage(codexPreemptPage.messages, codexPreemptPage.ws, (msg) => (
      msg.type === 'session_info' && msg.agent === 'codex' && msg.title === 'Codex usage import prompt'
    ));
    codexPreemptPage.ws.send(JSON.stringify({
      type: 'message', text: 'preempt codex usage replay prompt',
      sessionId: codexUsageSession.sessionId, mode: 'yolo', agent: 'codex',
    }));
    // Codex 不注入 /compact：高水位也直接走普通路径，由 Codex 自身的
    // model_auto_compact_token_limit 在真实用户消息那一轮压缩。
    const codexDirectReply = await nextMessage(codexPreemptPage.messages, codexPreemptPage.ws, (msg) => (
      msg.type === 'text_delta' && /preempt codex usage replay prompt/.test(msg.text || '')
    ));
    assert(/Codex mock handled/.test(codexDirectReply.text || ''),
      'Codex high-usage prompt should be answered directly without a compact round');
    await nextMessage(codexPreemptPage.messages, codexPreemptPage.ws, (msg) => msg.type === 'done' && msg.sessionId === codexUsageSession.sessionId);
    codexPreemptPage.ws.close();
    const codexPreemptLogLines = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .trim()
      .split('\n');
    const codexPreemptSpawns = codexPreemptLogLines
      .filter((line) => line.includes('"event":"process_spawn"') && line.includes(codexUsageSession.sessionId.slice(0, 8)));
    assert(codexPreemptSpawns.length === 1,
      `Codex must not preemptively spawn /compact (got ${codexPreemptSpawns.length} processes)`);
    const codexPreemptEvents = codexPreemptLogLines
      .filter((line) => line.includes('"event":"preemptive_compact"') && line.includes(codexUsageSession.sessionId.slice(0, 8)));
    assert(codexPreemptEvents.length === 0, 'Codex session must not emit preemptive_compact');

    fs.appendFileSync(codexFixture.rolloutPath, [
      JSON.stringify({
        timestamp: '2026-03-12T00:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Codex live prompt' },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Codex live answer' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:06.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 35, cached_input_tokens: 7, output_tokens: 14 } },
        },
      }),
    ].join('\n') + '\n');
    const codexLiveAppend = await nextMessage(messages, ws, (msg) => (
      msg.type === 'imported_messages_appended' && msg.sessionId === importedCodex.sessionId
    ));
    assert(codexLiveAppend.messages?.map((item) => item.content).join('|') === 'Codex live prompt|Codex live answer', 'Codex imported session did not sync appended messages');
    assert(codexLiveAppend.totalUsage?.inputTokens === 35, 'Codex appended sync did not update usage');

    // Codex adds tool details to the existing assistant turn without growing message count.
    fs.appendFileSync(codexFixture.rolloutPath, [
      JSON.stringify({
        timestamp: '2026-03-12T00:00:07.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'shell_command',
          call_id: 'call-live',
          arguments: JSON.stringify({ command: 'printf live' }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:08.000Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call-live', output: 'live' },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:08.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'shell_command',
          call_id: 'call-live-2',
          arguments: JSON.stringify({ command: 'printf live2' }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:08.600Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call-live-2', output: 'live2' },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:08.700Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Codex after tools' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:08.800Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'shell_command',
          call_id: 'call-live-3',
          arguments: JSON.stringify({ command: 'printf live3' }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:08.900Z',
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call-live-3', output: 'live3' },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:09.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 20 } },
        },
      }),
    ].join('\n') + '\n');
    const codexTailReplace = await nextMessage(messages, ws, (msg) => (
      msg.type === 'imported_messages_replaced' && msg.sessionId === importedCodex.sessionId
    ));
    assert(codexTailReplace.previousTotal === 4 && codexTailReplace.fromIndex === 3, 'Codex tail replacement reported the wrong range');
    assert(codexTailReplace.messages?.[0]?.toolCalls?.[0]?.done === true, 'Codex tool result did not replace the existing assistant turn');
    assert(codexTailReplace.totalUsage?.inputTokens === 50, 'Codex tail replacement did not update usage');

    const syncedCodexSession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${importedCodex.sessionId}.json`), 'utf8'));
    assert(syncedCodexSession.messages?.length === 4, 'Codex synchronized snapshot has the wrong message count');
    assert(syncedCodexSession.totalUsage?.outputTokens === 20, 'Codex synchronized snapshot did not persist usage');
    const liveCodexAssistant = syncedCodexSession.messages.find((item) => item.role === 'assistant' && item.content?.startsWith('Codex live answer'));
    const codexSegments = liveCodexAssistant?.segments || [];
    assert(codexSegments.map((segment) => segment.type).join(',') === 'text,tools,text,tools', 'Codex sync must preserve text/tool/text/tool segments');
    assert(codexSegments[0].content === 'Codex live answer', 'Codex first text segment changed');
    assert(codexSegments[1].toolCalls.map((tool) => tool.id).join(',') === 'call-live,call-live-2', 'Adjacent Codex tools must share one segment in tool order');
    assert(codexSegments[2].content === 'Codex after tools', 'Codex second text segment changed');
    assert(codexSegments[3].toolCalls.map((tool) => tool.id).join(',') === 'call-live-3', 'A Codex tool after text must stay in a later segment');
    assert(codexSegments.filter((segment) => segment.type === 'text').map((segment) => segment.content).join('\n\n') === liveCodexAssistant.content, 'Codex segment text must match the visible assistant content');

    // Codex custom tool calls are persisted with custom_tool_call records.
    fs.appendFileSync(codexFixture.rolloutPath, [
      JSON.stringify({
        timestamp: '2026-03-12T00:00:10.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'custom-live',
          input: 'printf custom',
        },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:11.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'custom-live',
          output: [{ type: 'input_text', text: 'custom output' }],
        },
      }),
    ].join('\n') + '\n');
    const codexCustomTool = await nextMessage(messages, ws, (msg) => (
      (msg.type === 'imported_messages_appended' || msg.type === 'imported_messages_replaced') &&
      msg.sessionId === importedCodex.sessionId
    ));
    const customToolMessage = codexCustomTool.messages?.find((item) => item?.toolCalls?.some((tool) => tool.name === 'exec'));
    const customTool = customToolMessage?.toolCalls?.find((tool) => tool.name === 'exec');
    assert(customTool, 'Codex custom tool call was not parsed');
    assert(customTool.done === true, 'Codex custom tool output was not parsed');
    assert(customTool.result === 'custom output', 'Codex custom tool output text was not preserved');

    // A rollout may be atomically replaced while the CLI is running.
    const replacedRolloutPath = `${codexFixture.rolloutPath}.replacement`;
    fs.copyFileSync(codexFixture.rolloutPath, replacedRolloutPath);
    fs.appendFileSync(replacedRolloutPath, [
      JSON.stringify({
        timestamp: '2026-03-12T00:00:12.000Z',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'Codex replaced prompt' },
      }),
      JSON.stringify({
        timestamp: '2026-03-12T00:00:13.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Codex replaced answer' }],
        },
      }),
    ].join('\n') + '\n');
    fs.renameSync(replacedRolloutPath, codexFixture.rolloutPath);
    const codexReplacedRollout = await nextMessage(messages, ws, (msg) => (
      msg.type === 'imported_messages_appended' && msg.sessionId === importedCodex.sessionId
    ));
    assert(codexReplacedRollout.messages?.map((item) => item.content).join('|') === 'Codex replaced prompt|Codex replaced answer', 'Codex atomic rollout replacement was not synchronized');

    // Guard (bugfix): a stale / shorter native rollout must NOT truncate turns that
    // cc-web already persisted — e.g. browser-issued turns that ran under an isolated
    // CODEX_HOME and never fell back into the native rollout. Regression for the Codex
    // "browser-issued turn disappears after reopen" bug.
    const staleGuardPath = path.join(sessionsDir, `${importedCodex.sessionId}.json`);
    const staleGuardBefore = JSON.parse(fs.readFileSync(staleGuardPath, 'utf8'));
    const staleBaseLen = staleGuardBefore.messages.length;
    staleGuardBefore.messages.push(
      { role: 'user', content: 'browser-only prompt', timestamp: '2026-03-12T00:00:20.000Z' },
      { role: 'assistant', content: 'browser-only answer', toolCalls: [], timestamp: '2026-03-12T00:00:21.000Z' },
    );
    fs.writeFileSync(staleGuardPath, JSON.stringify(staleGuardBefore, null, 2));
    // Poke the native rollout with a usage-only record: it fires a sync while the parsed
    // native history stays shorter than the just-persisted snapshot.
    fs.appendFileSync(codexFixture.rolloutPath, JSON.stringify({
      timestamp: '2026-03-12T00:00:22.000Z',
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 77, cached_input_tokens: 15, output_tokens: 30 } } },
    }) + '\n');
    await nextMessage(messages, ws, (msg) => (
      msg.type === 'imported_messages_replaced' &&
      msg.sessionId === importedCodex.sessionId &&
      msg.totalUsage?.inputTokens === 77
    ), 15000);
    const staleGuardAfter = JSON.parse(fs.readFileSync(staleGuardPath, 'utf8'));
    assert(staleGuardAfter.messages.length === staleBaseLen + 2, 'Stale shorter native rollout must not truncate cc-web-persisted turns');
    assert(staleGuardAfter.messages.some((m) => m.content === 'browser-only prompt'), 'Browser-issued turn must survive a stale native sync');

    const importedSessionId = importedCodex.sessionId;
    ws.send(JSON.stringify({ type: 'delete_session', sessionId: importedSessionId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && !msg.sessions.some((s) => s.id === importedSessionId));

    assert(!fs.existsSync(path.join(sessionsDir, `${importedSessionId}.json`)), 'Deleting Codex session did not remove session JSON');
    assert(!fs.existsSync(codexFixture.rolloutPath), 'Deleting Codex session did not remove rollout file');
    assert(sql(codexFixture.stateDb, `select count(*) from threads where id='${codexFixture.threadId}'`) === '0', 'Deleting Codex session did not remove thread row');

    // Password change must atomically invalidate all prior tokens (incl. concurrent sessions)
    // and issue a fresh token to the active connection. Old token used on a new WS must
    // fail with reason='session_expired'; new token must succeed.
    const secondConn = await connectWs(port, password);
    assert(secondConn.token && secondConn.token !== token, 'Second concurrent login should issue distinct token');
    // Register close listener BEFORE change_password so we don't miss the close event
    // (server closes secondConn synchronously inside handleChangePassword).
    const secondConnClosed = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      secondConn.ws.on('close', () => { clearTimeout(timer); resolve(true); });
      secondConn.ws.on('error', () => { clearTimeout(timer); resolve(false); });
    });
    ws.send(JSON.stringify({ type: 'change_password', currentPassword: password, newPassword: 'NewRegression!567' }));
    const pwdChanged = await nextMessage(messages, ws, (msg) => msg.type === 'password_changed' && msg.success);
    assert(pwdChanged.success && pwdChanged.token, 'Password change should succeed and return a new token');
    assert(pwdChanged.token !== token && pwdChanged.token !== secondConn.token, 'New token must differ from all prior tokens');
    // Old token (from second concurrent login) must now be invalid
    const staleConnPromise = new Promise((resolve) => {
      const wsStale = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      wsStale.on('open', () => { wsStale.send(JSON.stringify({ type: 'auth', token: secondConn.token })); });
      wsStale.on('message', (buf) => {
        const msg = JSON.parse(String(buf));
        if (msg.type === 'auth_result') {
          resolve(msg);
          wsStale.close();
        }
      });
      wsStale.on('error', () => resolve({ success: false, reason: 'ws_error' }));
    });
    const staleResult = await staleConnPromise;
    assert(staleResult.success === false && staleResult.reason === 'session_expired', 'Old token must be invalidated immediately after password change');
    // pwdChanged.token must work via token-auth on a fresh WS. This locks the
    // tokenMemory shape regression: if revokeAllTokens returned the wrong Map shape,
    // server would crash inside isTokenValid on `hit.record.*` access.
    const newTokenAuthPromise = new Promise((resolve, reject) => {
      const wsNew = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      wsNew.on('open', () => { wsNew.send(JSON.stringify({ type: 'auth', token: pwdChanged.token })); });
      wsNew.on('message', (buf) => {
        const msg = JSON.parse(String(buf));
        if (msg.type === 'auth_result') {
          if (msg.success) resolve(msg);
          else reject(new Error(`new token auth failed: ${msg.reason}`));
        }
      });
      wsNew.on('error', (e) => reject(new Error(`ws error: ${e.message}`)));
    });
    const newTokenResult = await newTokenAuthPromise;
    assert(newTokenResult.success === true, 'password_changed.token must work via token-auth on fresh WS');
    // Already-authenticated concurrent connection (secondConn) must be force-closed
    // by the server so it cannot continue sending business messages despite token
    // revocation.
    assert(await secondConnClosed, 'Concurrent authenticated connection must be force-closed after password change');

    ws.close();
    console.log('Regression checks passed.');
  });

  // Standalone auth-store unit tests: absoluteExpiresAt migration paths
  await testAuthStoreTokenMigration();

  // P2 unit tests: lib/context-usage.js (watermark estimation + preempt threshold)
  await testContextUsage();
  await testClaudeAutoCompactWindow();
  await testRecoveryReplayRuntime();
  await testMidRunRecoveryAttach();
  await testMidRunContextGuard();
  await testEmptyStreamBubbleCleanup();
  await testPendingSpawnCancellation();

  // Static + HTTP-header checks for XSS hardening (Goal 2)
  await testXssHardening();

  // WS reconnect must not re-render the chat area (Goal 4: 症状 1)
  await testWsReconnectPreservesState();

  // 输入框草稿按会话隔离，并在刷新/切换后恢复
  await testComposerDraftPersistence();

  // WS 心跳 + 运行中任务断线内容补齐（Goal 6）
  await testWsHeartbeatAndActiveOutput();

  // Goal 5: long-term robustness (atomic writes + killProcess process-group + HTTP token revocation)
  await testRobustnessHardening();

  await testCodexAbortGracefulSignal();

  // Client IP resolution + IP ban enforcement (Goal 3)
  await testClientIpResolution();
  await testIpBanEnforcement();

  // 会话分组协议（group_create/rename/delete + session_move）
  await testSessionGroups();
  await testSessionBodySearchProtocol();

  // 会话标题（首问候选识别 + 运行中保护 + 自动整理 + 手工标题来源保护）
  await testSessionTitleAudit();
  await testAutoSessionTitle();
  await testBenignCodexStderrExit();
  await testCodexHistoricalToolOutputWarning();
  await testCodexEmptyFinalRecovery();

  // Claude transcript 过期后必须在 spawn 前拦截，并由显式选择决定恢复方式
  await testClaudeMissingTranscriptRecovery();
  await testClaudeSnapshotRecovery();

  // spawn 失败只影响单个会话，不能打死整个服务（proc.on('error') 缺失回归）
  await testSpawnFailureIsolation();

  // 新建会话的 cwd 展开 ~ 并校验存在性（字面量波浪号会被误报成「找不到 CLI」）
  await testSessionCwdValidation();
}

// Pure-function tests for client IP resolution (Goal 3).
// Covers: no trusted proxies (XFF ignored), single trusted proxy, multi-hop
// trusted chain, IPv4-mapped IPv6 (::ffff:), IPv6 trusted subnet, tainted XFF
// (any invalid token → whole XFF discarded).
async function testClientIpResolution() {
  const { createClientIpResolver } = require('../lib/client-ip');

  // Case 1: no trusted proxies → XFF always ignored, falls back to socket
  {
    const { resolveClientIP } = createClientIpResolver('');
    const ip = resolveClientIP({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });
    assert(ip === '127.0.0.1', `No trusted proxies: XFF must be ignored (got ${ip})`);
  }

  // Case 2: single trusted proxy 127.0.0.1, XFF honored
  {
    const { resolveClientIP } = createClientIpResolver('127.0.0.1');
    const ip = resolveClientIP({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });
    assert(ip === '203.0.113.10', `Trusted proxy 127.0.0.1: XFF=203.0.113.10 must resolve (got ${ip})`);
  }

  // Case 3: multi-hop chain A(trusted) → B(trusted) → server
  {
    const { resolveClientIP } = createClientIpResolver('127.0.0.1,10.0.0.1');
    const ip = resolveClientIP({
      socket: { remoteAddress: '10.0.0.1' },
      headers: { 'x-forwarded-for': '1.2.3.4, 127.0.0.1' },
    });
    assert(ip === '1.2.3.4', `Multi-hop trusted chain must return original client (got ${ip})`);
  }

  // Case 4: untrusted socket → XFF discarded even if present
  {
    const { resolveClientIP } = createClientIpResolver('127.0.0.1');
    const ip = resolveClientIP({
      socket: { remoteAddress: '8.8.8.8' },
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });
    assert(ip === '8.8.8.8', `Untrusted socket: XFF must be ignored (got ${ip})`);
  }

  // Case 5: IPv4-mapped IPv6 normalization
  {
    const { resolveClientIP, isTrustedProxy } = createClientIpResolver('127.0.0.1');
    assert(isTrustedProxy('::ffff:127.0.0.1') === true, '::ffff:127.0.0.1 must normalize to trusted 127.0.0.1');
    const ip = resolveClientIP({
      socket: { remoteAddress: '::ffff:127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.20' },
    });
    assert(ip === '203.0.113.20', `IPv4-mapped IPv6 socket must be normalized (got ${ip})`);
  }

  // Case 6: IPv6 trusted subnet (2001:db8::/32)
  {
    const { resolveClientIP, isTrustedProxy } = createClientIpResolver('2001:db8::/32');
    assert(isTrustedProxy('2001:db8::1') === true, 'IPv6 trusted subnet must match');
    assert(isTrustedProxy('2001:db9::1') === false, 'IPv6 outside trusted subnet must NOT match');
    const ip = resolveClientIP({
      socket: { remoteAddress: '2001:db8::1' },
      headers: { 'x-forwarded-for': '2001:dead:beef::1' },
    });
    assert(ip === '2001:dead:beef::1', `IPv6 trusted proxy must honor XFF (got ${ip})`);
  }

  // Case 7: tainted XFF (any invalid token → whole XFF discarded)
  {
    const { resolveClientIP } = createClientIpResolver('127.0.0.1');
    const ip = resolveClientIP({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': '203.0.113.10, NOT_AN_IP, 198.51.100.5' },
    });
    assert(ip === '127.0.0.1', `Tainted XFF (invalid token) must discard whole XFF (got ${ip})`);
  }

  // Case 8: missing XFF header → socket address only
  {
    const { resolveClientIP } = createClientIpResolver('127.0.0.1');
    const ip = resolveClientIP({
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
    });
    assert(ip === '127.0.0.1', `Missing XFF must fall back to socket (got ${ip})`);
  }

  console.log('Client IP resolution checks passed.');
}

async function testIpBanEnforcement() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-ban-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'BanTest!234';
  const port = await getFreePort();

  // Scenario A: TRUSTED_PROXIES configured = 127.0.0.1, so XFF=203.0.113.10 is honored.
  // After 3 password failures with that XFF, the source IP must be banned and
  // subsequent WS connections from the same XFF must be rejected with banned=true.
  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    CC_WEB_TRUSTED_PROXIES: '127.0.0.1',
  }, async () => {
    // 3 failed auths with X-Forwarded-For: 203.0.113.10
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          headers: { 'X-Forwarded-For': '203.0.113.10' },
        });
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'auth', password: 'wrong-password-' + i }));
        });
        ws.on('message', (buf) => {
          const msg = JSON.parse(String(buf));
          if (msg.type === 'auth_result') {
            ws.close();
            resolve(msg);
          }
        });
        ws.on('error', () => resolve(null));
      });
    }
    // 4th attempt with same XFF → expect banned
    const bannedResult = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { 'X-Forwarded-For': '203.0.113.10' },
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', password: 'wrong-again' }));
      });
      ws.on('message', (buf) => {
        const msg = JSON.parse(String(buf));
        if (msg.type === 'auth_result') {
          ws.close();
          resolve(msg);
        }
      });
      ws.on('error', () => resolve(null));
      setTimeout(() => { try { ws.close(); } catch {}; resolve(null); }, 5000);
    });
    assert(bannedResult && bannedResult.banned === true, 'Trusted-proxy XFF=203.0.113.10 must trigger ban after 3 failures');

    // HTTP /api/attachments from the same banned XFF must return 403 (not 401)
    const resp = await fetch(`http://127.0.0.1:${port}/api/attachments`, {
      method: 'POST',
      headers: {
        'X-Forwarded-For': '203.0.113.10',
        Authorization: 'Bearer invalid-token',
        'Content-Type': 'image/png',
        'X-Filename': 'test.png',
      },
      body: Buffer.from('test'),
    });
    assert(resp.status === 403, `Banned IP via XFF must be rejected with 403 (got ${resp.status})`);
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });

  // Scenario B: no trusted proxies configured → XFF must be ignored.
  // 3 failed auths with arbitrary XFF must NOT ban that XFF (since IP resolves to 127.0.0.1,
  // which is whitelisted and never banned; we just verify XFF is NOT recorded as banned).
  const tempRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-ban2-'));
  const configDir2 = path.join(tempRoot2, 'config');
  const sessionsDir2 = path.join(tempRoot2, 'sessions');
  const logsDir2 = path.join(tempRoot2, 'logs');
  const homeDir2 = path.join(tempRoot2, 'home');
  for (const d of [configDir2, sessionsDir2, logsDir2, homeDir2]) mkdirp(d);
  const port2 = await getFreePort();

  await withServer({
    PORT: String(port2),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir2,
    CC_WEB_SESSIONS_DIR: sessionsDir2,
    CC_WEB_LOGS_DIR: logsDir2,
    HOME: homeDir2,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    // CC_WEB_TRUSTED_PROXIES intentionally NOT set
  }, async () => {
    // Attempt 3 failed auths with spoofed XFF
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws`);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'auth', password: 'wrong' }));
        });
        ws.on('message', (buf) => {
          const msg = JSON.parse(String(buf));
          if (msg.type === 'auth_result') { ws.close(); resolve(msg); }
        });
        ws.on('error', () => resolve(null));
      });
    }
    // Subsequent HTTP call from the SAME spoofed XFF should NOT be 403 (XFF must be ignored)
    // Because loopback is whitelisted, client resolves to 127.0.0.1 → never banned → 401 from missing token
    const resp = await fetch(`http://127.0.0.1:${port2}/api/attachments`, {
      method: 'POST',
      headers: {
        'X-Forwarded-For': '198.51.100.42',
        Authorization: 'Bearer invalid',
        'Content-Type': 'image/png',
        'X-Filename': 'test.png',
      },
      body: Buffer.from('test'),
    });
    assert(resp.status === 401, `Spoofed XFF without trusted_proxies must NOT ban (expected 401, got ${resp.status})`);
  });

  fs.rmSync(tempRoot2, { recursive: true, force: true });
  console.log('IP ban enforcement checks passed.');
}

// Goal 4: WS reconnect must NOT trigger a full session reload.
// First auth triggers pendingInitialSessionLoad → session_list → syncViewForAgent.
// Reconnect (auth via stored token) must skip pendingInitialSessionLoad so the user's
// scroll position is preserved. Verified via (1) static scan of app.js source and
// (2) behavioral check that server only sends session_list on both connects, but the
// second connect does NOT receive a fresh session_info for the previously-viewed session.
async function testWsReconnectPreservesState() {
  // 1. Static scan: hasInitialAuthCompleted flag must gate pendingInitialSessionLoad
  const indexHtml = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  assert(/hasInitialAuthCompleted\s*=\s*false/.test(indexHtml), 'app.js must declare hasInitialAuthCompleted=false initially');
  assert(/!hasInitialAuthCompleted/.test(indexHtml), 'app.js must gate pendingInitialSessionLoad behind !hasInitialAuthCompleted');
  assert(/hasInitialAuthCompleted\s*=\s*true/.test(indexHtml), 'app.js must set hasInitialAuthCompleted=true after first successful auth');
  // On auth failure / token invalidation, the flag must reset
  assert(/hasInitialAuthCompleted\s*=\s*false[\s\S]{0,200}cc-web-auth-failed/.test(indexHtml) || /auth-failed[\s\S]{0,200}hasInitialAuthCompleted\s*=\s*false/.test(indexHtml), 'app.js must reset hasInitialAuthCompleted on auth failure');
  // 多标签页抢占 entry.ws 后，原标签页只收到 background_done；它必须用
  // session_info/background_done 的权威 isRunning 回写 sessions，否则队列派发守卫
  // 会一直读到旧的“运行中”，队首消息永远停在待发送。
  assert(/function syncSessionRunningState\(sessionId, isRunning\)/.test(indexHtml), 'app.js must define syncSessionRunningState helper');
  assert(/case 'session_info':[\s\S]{0,400}syncSessionRunningState\(msg\.sessionId, msg\.isRunning\)/.test(indexHtml), 'session_info must synchronize authoritative isRunning into sessions');
  assert(/case 'background_done':[\s\S]{0,1200}syncSessionRunningState\(msg\.sessionId, false\)[\s\S]{0,300}finishGenerating\(msg\.sessionId\)/.test(indexHtml), 'background_done for the open session must mark sessions idle before reload/queue dispatch');

  // 2. Behavioral: simulate reconnect via real WS + token-auth
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-reconnect-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'Reconnect!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    // First connection: password auth → get token
    const first = await connectWs(port, password);
    const firstToken = first.token;
    // Server should send session_list on first auth
    await nextMessage(first.messages, first.ws, (msg) => msg.type === 'session_list');
    first.ws.close();

    // Wait a moment for the server to register the disconnect
    await sleep(200);

    // Reconnect with stored token (simulating WS drop + reconnect)
    const reconnect = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const messages = [];
      ws.on('open', () => { ws.send(JSON.stringify({ type: 'auth', token: firstToken })); });
      ws.on('message', (buf) => {
        const msg = JSON.parse(String(buf));
        messages.push(msg);
        if (msg.type === 'auth_result' && msg.success) {
          // Give it a moment to receive follow-up messages
          setTimeout(() => resolve({ ws, messages, token: msg.token }), 300);
        }
        if (msg.type === 'auth_result' && !msg.success) {
          reject(new Error(`Token auth failed on reconnect: ${msg.reason}`));
        }
      });
      ws.on('error', reject);
    });

    // Reconnect must succeed via token auth
    assert(reconnect.token === firstToken, 'Reconnect should preserve the same token');
    // Server still sends session_list (sidebar update is fine)
    const hasSessionList = reconnect.messages.some((m) => m.type === 'session_list');
    assert(hasSessionList, 'Server should send session_list on reconnect (sidebar refresh is expected)');
    // Server must NOT proactively send session_info for any previously-viewed session
    // (reconnect with valid token doesn't trigger initial session load on client side;
    //  server's role is to NOT push session_info without an explicit load_session request)
    const unsolicitedSessionInfo = reconnect.messages.find((m) => m.type === 'session_info' && !m.historyPending);
    assert(!unsolicitedSessionInfo, 'Server must NOT push session_info on reconnect without explicit load_session (would force re-render)');

    reconnect.ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('WS reconnect state preservation checks passed.');
}

async function testComposerDraftPersistence() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  assert(/const COMPOSER_DRAFTS_STORAGE_KEY = 'cc-web-composer-drafts';/.test(appSource), 'Composer drafts must use a dedicated localStorage key');
  assert(/function getComposerDraftKey\(agent, sessionId\)[\s\S]{0,160}sessionId \|\| 'new'/.test(appSource), 'Composer draft keys must isolate new sessions');
  assert(/function saveComposerDraft\([\s\S]{0,600}persistComposerDrafts\(drafts\)/.test(appSource), 'Composer drafts must persist through the storage helper');
  assert(/function persistComposerDrafts\(drafts\)[\s\S]{0,300}localStorage\.setItem\(COMPOSER_DRAFTS_STORAGE_KEY/.test(appSource), 'Composer drafts must persist to localStorage');
  assert(/function restoreComposerDraft\([\s\S]{0,300}msgInput\.value = typeof draft === 'string'/.test(appSource), 'Composer drafts must restore into the message input');
  assert(/function applySessionSnapshot\([\s\S]{0,600}saveComposerDraft\(previousAgent, previousSessionId\)/.test(appSource), 'Switching sessions must save the previous composer draft');
  assert(/function applySessionSnapshot\([\s\S]{0,2500}restoreComposerDraft\(currentAgent, currentSessionId\)/.test(appSource), 'Switching sessions must restore the target composer draft');
  assert(/msgInput\.addEventListener\('input',[\s\S]{0,300}scheduleComposerDraftSave\(\)/.test(appSource), 'Typing must schedule a composer draft save');
  assert(/window\.addEventListener\('pagehide', \(\) => saveComposerDraft\(\)\)/.test(appSource), 'pagehide must flush the current composer draft');
  assert(/function sendMessage\([\s\S]{0,5000}msgInput\.value = '';[\s\S]{0,100}clearComposerDraft\(\)/.test(appSource), 'Sending a message must clear its composer draft');
}

// Goal 6: WS 心跳 + 断线内容补齐。
//  1) 服务端按 CC_WEB_WS_PING_INTERVAL_MS 周期发协议级 ping；客户端正常回 pong 时
//     连接必须保持 OPEN（心跳不得误杀活跃连接）
//  2) 运行中任务的 session_info 必须附带 activeOutput（内存 fullText 快照），
//     且包含已流出的文本片段；任务结束后 activeOutput 必须消失（键省略）
//  3) 双客户端 load_session 抢占 entry.ws 后，原客户端再次 load_session 能拿回
//     补齐数据并继续收到 done（模拟断线重连补齐全链路）
async function testWsHeartbeatAndActiveOutput() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-heartbeat-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'Heartbeat!234';
  const port = await getFreePort();

  // 慢速 mock：分段输出（0s / 1.5s / 3s）+ 4.5s 收尾，保证采样窗口内任务持续运行
  const slowClaudePath = path.join(tempRoot, 'slow-claude.js');
  fs.writeFileSync(slowClaudePath, `#!/usr/bin/env node
const crypto = require('crypto');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { data += chunk; });
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const resumeIndex = args.indexOf('--resume');
  const sessionId = resumeIndex >= 0 && args[resumeIndex + 1] ? args[resumeIndex + 1] : crypto.randomUUID();
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  const assistant = (text) => write({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text }] } });
  write({ type: 'system', session_id: sessionId });
  assistant('SLOW_CHUNK_1');
  setTimeout(() => assistant('SLOW_CHUNK_2'), 1500);
  setTimeout(() => assistant('SLOW_CHUNK_3'), 3000);
  setTimeout(() => write({ type: 'result', session_id: sessionId, total_cost_usd: 0 }), 4500);
});
`);
  fs.chmodSync(slowClaudePath, 0o755);

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: slowClaudePath,
    CODEX_PATH: MOCK_CODEX,
    CC_WEB_WS_PING_INTERVAL_MS: '400',
  }, async () => {
    const conn1 = await connectWs(port, password);
    await nextMessage(conn1.messages, conn1.ws, (msg) => msg.type === 'session_list');

    // 协议级 ping 计数（Node ws 客户端自动回 pong，服务端不应 terminate 该连接）
    let pingCount = 0;
    conn1.ws.on('ping', () => { pingCount += 1; });

    conn1.ws.send(JSON.stringify({ type: 'message', text: 'slow output prompt', mode: 'yolo', agent: 'claude' }));
    const runningSession = await nextMessage(conn1.messages, conn1.ws, (msg) => msg.type === 'session_info' && msg.title === 'slow output prompt');
    const sessionId = runningSession.sessionId;

    // 任务已在输出（第一段已流出）
    const firstDelta = await nextMessage(conn1.messages, conn1.ws, (msg) => msg.type === 'text_delta' && /SLOW_CHUNK_1/.test(msg.text || ''));
    assert(/SLOW_CHUNK_1/.test(firstDelta.text || ''), '慢速任务应先流出 SLOW_CHUNK_1');

    // 第二个客户端（模拟断线后重连/他端查看）load_session：session_info 必须附带运行中实时输出
    const conn2 = await connectWs(port, password);
    await nextMessage(conn2.messages, conn2.ws, (msg) => msg.type === 'session_list');
    conn2.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    const midRunInfo = await nextMessage(conn2.messages, conn2.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    assert(midRunInfo.isRunning === true, '运行中任务的 session_info 应标记 isRunning=true');
    assert(typeof midRunInfo.activeOutput === 'string' && midRunInfo.activeOutput.length > 0, '运行中任务的 session_info 应附带非空 activeOutput');
    assert(midRunInfo.activeOutput.includes('SLOW_CHUNK_1'), 'activeOutput 应包含已流出的 SLOW_CHUNK_1 片段');

    // conn2 的 load_session 抢占了 entry.ws（此后 text_delta 只发给 conn2）。
    // 原客户端再 load_session 切回——这正是断线重连补齐路径：拿回全量 activeOutput + 恢复 done 送达
    conn1.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    const reconnectInfo = await nextMessage(conn1.messages, conn1.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    assert(reconnectInfo.isRunning === true, '原客户端重连式 load_session 应看到 isRunning=true');
    assert(typeof reconnectInfo.activeOutput === 'string' && reconnectInfo.activeOutput.includes('SLOW_CHUNK_1'), '原客户端补齐 load_session 应拿到含已输出片段的 activeOutput');

    // 心跳：等最多 3 秒，应收到至少 1 个协议级 ping；且回 pong 的连接保持 OPEN
    const heartbeatDeadline = Date.now() + 3000;
    while (Date.now() < heartbeatDeadline && pingCount === 0) {
      await sleep(100);
    }
    assert(pingCount >= 1, `3 秒内应收到至少 1 个协议级 ping（间隔 400ms，实际收到 ${pingCount} 个）`);
    assert(conn1.ws.readyState === WebSocket.OPEN, '正常回 pong 的连接不应被心跳 terminate');

    // 原客户端（entry.ws 持有者）必须正常收到 done：心跳未误杀连接、补齐未破坏完成链路
    await nextMessage(conn1.messages, conn1.ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId, 20000);

    // 任务结束后再 load_session：activeOutput 必须省略（仅运行中会话携带），isRunning=false
    conn2.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    const finishedInfo = await nextMessage(conn2.messages, conn2.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    assert(finishedInfo.isRunning === false, '任务结束后 session_info 应标记 isRunning=false');
    assert(!('activeOutput' in finishedInfo), '任务结束后 session_info 不应携带 activeOutput 键');

    conn2.ws.close();
    conn1.ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('WS heartbeat + active output backfill checks passed.');
}

// Goal 5: long-term robustness.
//  1) HTTP /api/attachments must reject revoked tokens with 401 (tokenMemory structure must work for HTTP path too)
//  2) server.js must use atomicWriteJson for all persistent JSON state (sessions/configs)
//  3) killProcess must target the whole process group on Linux (kill -pid) so detached grandchildren don't survive
async function testRobustnessHardening() {
  // Static scan: atomicWriteJson helper + usage in critical save paths
  const serverJs = fs.readFileSync(path.join(REPO_DIR, 'server.js'), 'utf8');
  assert(/function atomicWriteJson\(/.test(serverJs), 'server.js must define atomicWriteJson helper');
  for (const fn of ['saveSession', 'saveBannedIPs', 'saveNotifyConfig', 'saveModelConfig', 'saveCodexConfig', 'saveDevConfig', 'saveAttachmentMeta']) {
    assert(new RegExp(`function ${fn}\\([\\s\\S]{0,300}atomicWriteJson\\(`).test(serverJs), `${fn} must use atomicWriteJson`);
  }
  // killProcess must use process.kill(-pid) for process-group targeting on Linux
  assert(/process\.kill\(-pid,\s*signal\)/.test(serverJs), 'killProcess must target process group via kill(-pid) on Linux');

  // Behavioral: HTTP attachment path rejects revoked tokens
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-robust-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'Robust!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const conn = await connectWs(port, password);
    // Pre-change: attachment upload with valid token works
    const attachment1 = await uploadAttachment(port, conn.token, {
      filename: 'pre.png', mime: 'image/png', data: Buffer.from('pre'),
    });
    assert(attachment1 && attachment1.id, 'Attachment upload with valid token should succeed');

    // Change password → tokenMemory reset, conn.token must be invalid for HTTP path too
    conn.ws.send(JSON.stringify({ type: 'change_password', currentPassword: password, newPassword: 'NewRobust!567' }));
    await nextMessage(conn.messages, conn.ws, (msg) => msg.type === 'password_changed' && msg.success);

    // POST /api/attachments with OLD token must now return 401 (tokenMemory structure must work for HTTP path)
    const resp = await fetch(`http://127.0.0.1:${port}/api/attachments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${conn.token}`,
        'Content-Type': 'image/png',
        'X-Filename': 'post.png',
      },
      body: Buffer.from('post'),
    });
    assert(resp.status === 401, `Old token must be rejected on HTTP path after password change (expected 401, got ${resp.status})`);

    conn.ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Robustness hardening checks passed.');
}

async function testCodexAbortGracefulSignal() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-abort-signal-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'AbortSignal!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');

    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const session = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex');
    ws.send(JSON.stringify({
      type: 'message',
      text: 'trigger codex abort output',
      sessionId: session.sessionId,
      mode: 'yolo',
      agent: 'codex',
    }));

    await nextMessage(messages, ws, (msg) => msg.type === 'tool_start' && msg.toolUseId === 'item_abort_custom');
    ws.send(JSON.stringify({ type: 'abort', sessionId: session.sessionId }));

    const toolEnd = await nextMessage(messages, ws, (msg) => (
      msg.type === 'tool_end' && msg.toolUseId === 'item_abort_custom'
    ));
    assert(toolEnd.result === 'cancelled by SIGINT', `Abort must give Codex a chance to close the tool output (got ${toolEnd.result})`);
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);

    const saved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
    const abortTool = saved.messages
      ?.flatMap((message) => message.toolCalls || [])
      .find((tool) => tool.id === 'item_abort_custom');
    assert(abortTool?.done === true, 'Aborted Codex tool call must be persisted as completed');
    assert(abortTool?.result === 'cancelled by SIGINT', 'Aborted Codex tool output must be persisted');
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Codex abort signal checks passed.');
}

// Verify CSP header is present on every HTTP response and that the front-end no
// longer relies on inline event handlers in the markdown render path. These are
// static guarantees; runtime DOMPurify behavior is the library's responsibility.
async function testXssHardening() {
  const port = await getFreePort();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-xss-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'XssTest!234';

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    // 1. Every HTTP response must carry CSP + X-Content-Type-Options + Referrer-Policy
    for (const path of ['/', '/app.js', '/style.css']) {
      const resp = await fetch(`http://127.0.0.1:${port}${path}`);
      const csp = resp.headers.get('content-security-policy') || '';
      assert(/default-src 'self'/.test(csp), `CSP default-src missing on ${path}`);
      assert(/script-src 'self' https:\/\/cdnjs\.cloudflare\.com/.test(csp), `CSP script-src must restrict to self + cdnjs on ${path}`);
      assert(!/'unsafe-inline'/.test(csp.split(';').find((d) => d.includes('script-src')) || ''), `CSP script-src must NOT allow 'unsafe-inline' on ${path}`);
      assert(resp.headers.get('x-content-type-options') === 'nosniff', `X-Content-Type-Options missing on ${path}`);
      assert(resp.headers.get('referrer-policy') === 'same-origin', `Referrer-Policy missing on ${path}`);
    }

    // 2. index.html must load DOMPurify from CDN
    const indexHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert(/dompurify\/[\d.]+\/purify\.min\.js/.test(indexHtml), 'index.html must reference DOMPurify script');

    // 3. app.js must no longer contain inline onclick=/onerror= strings in markdown path
    //    (decorateCodeBlocks uses addEventListener; renderMarkdown goes through DOMPurify)
    const appJs = await (await fetch(`http://127.0.0.1:${port}/app.js`)).text();
    assert(!/onclick=["']ccCopyCode|onclick=["']ccTogglePreview/.test(appJs), 'app.js must not contain inline onclick= for code block buttons');
    assert(!/window\.ccCopyCode|window\.ccTogglePreview/.test(appJs), 'app.js must not expose global onclick handlers (replaced by decorateCodeBlocks closure)');
    assert(/DOMPurify\.sanitize/.test(appJs), 'app.js renderMarkdown must call DOMPurify.sanitize');
    assert(/decorateCodeBlocks/.test(appJs), 'app.js must define decorateCodeBlocks');
    assert(/code-wrap-btn/.test(appJs) && /setCodeBlockWrapMode/.test(appJs), 'app.js must apply the code block Wrap toggle');
    assert(/uponSanitizeElement/.test(appJs) && /data-cc-link-target/.test(appJs), 'app.js must preserve original link targets for hover preview');
    // Fail-closed: DOMPurify missing path must never return raw marked output
    assert(!/return raw;/.test(appJs.replace(/\/\/[^\n]*/g, '')), 'app.js renderMarkdown must not return raw unsanitized HTML when DOMPurify is unavailable (fail-closed)');

    // 4. style.css must still contain code-block styling (regression: confirm we didn't drop styles)
    const css = await (await fetch(`http://127.0.0.1:${port}/style.css`)).text();
    assert(/\.code-block-wrapper/.test(css), 'style.css must still define .code-block-wrapper');
    assert(/\.code-preview-iframe/.test(css), 'style.css must still define .code-preview-iframe');
    assert(/\.code-block-wrapper\.wrap-off pre code/.test(css), 'style.css must define the non-wrapping code block mode');
    assert(/\.code-block-wrapper pre::-webkit-scrollbar/.test(css), 'style.css must expose the code block horizontal scrollbar');
    assert(/\.code-block-wrapper pre code::-webkit-scrollbar/.test(css), 'style.css must expose the highlight.js code horizontal scrollbar');
    assert(/\.cc-link-target-preview/.test(css), 'style.css must define the unsafe-link hover preview');
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('XSS hardening checks passed.');
}

// 会话分组（groups.json + session.group + group_* 协议）。
//  1) group_create → 广播 group_list 含新组；重名 → error
//  2) session_move → session json 的 group 字段 + session_list 的 group 字段，
//     且 updated 时间戳不被污染（归组不算会话活动）
//  3) group_rename → group_list 断言新名
//  4) group_delete → 组内 2 个会话的 json 文件消失 + group_list 不含该组 +
//     session_list 不含这 2 个会话
async function testSessionGroups() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-groups-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'Groups!234';
  const port = await getFreePort();

  // 直接落盘两个最小会话（不走 CLI spawn，纯数据层验证）
  const sessionIds = ['group-sess-a', 'group-sess-b'];
  const fixedUpdated = '2026-01-01T00:00:00.000Z';
  for (const sid of sessionIds) {
    fs.writeFileSync(path.join(sessionsDir, `${sid}.json`), JSON.stringify({
      id: sid,
      title: `分组测试 ${sid}`,
      agent: 'claude',
      updated: fixedUpdated,
      messages: [],
    }, null, 2));
  }

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    // auth 成功后服务端先推 group_list 再推 session_list
    const initialGroups = await nextMessage(messages, ws, (msg) => msg.type === 'group_list');
    assert(Array.isArray(initialGroups.groups) && initialGroups.groups.length === 0, 'auth should push empty group_list initially');
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && msg.sessions.length === 2);

    // 1) 建组：广播 group_list 含新组
    ws.send(JSON.stringify({ type: 'group_create', name: '测试分组' }));
    const created = await nextMessage(messages, ws, (msg) => msg.type === 'group_list' && msg.groups.some((g) => g.name === '测试分组'));
    const groupId = created.groups.find((g) => g.name === '测试分组').id;
    assert(/^g_[0-9a-f]{8}$/.test(groupId), 'group id should be g_ + 8 hex chars');
    const groupsJson = JSON.parse(fs.readFileSync(path.join(configDir, 'groups.json'), 'utf8'));
    assert(groupsJson.groups.some((g) => g.id === groupId && g.created), 'groups.json should persist the new group with created');

    // 1b) 重名拒绝
    ws.send(JSON.stringify({ type: 'group_create', name: '测试分组' }));
    const dupError = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/已存在/.test(dupError.message || ''), 'duplicate group name should be rejected with error');

    // 2) session_move：json group 字段 + session_list group 字段 + updated 不变
    ws.send(JSON.stringify({ type: 'session_move', sessionId: sessionIds[0], groupId }));
    const movedList = await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && msg.sessions.find((s) => s.id === sessionIds[0])?.group === groupId);
    assert(movedList.sessions.find((s) => s.id === sessionIds[0]).group === groupId, 'session_list should carry group field after move');
    const movedJson = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionIds[0]}.json`), 'utf8'));
    assert(movedJson.group === groupId, 'session json should persist group field');
    assert(movedJson.updated === fixedUpdated, 'session_move must NOT touch session.updated (归组不算会话活动)');

    // 2b) 非法 groupId 拒绝
    ws.send(JSON.stringify({ type: 'session_move', sessionId: sessionIds[1], groupId: 'g_nope1234' }));
    const badMove = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/分组不存在/.test(badMove.message || ''), 'session_move to unknown group should be rejected');

    // 3) 改名
    ws.send(JSON.stringify({ type: 'group_rename', groupId, name: '改名后的组' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'group_list' && msg.groups.some((g) => g.id === groupId && g.name === '改名后的组'));

    // 4) 第二个会话也移入 → 删组连带删 2 个会话
    ws.send(JSON.stringify({ type: 'session_move', sessionId: sessionIds[1], groupId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && msg.sessions.find((s) => s.id === sessionIds[1])?.group === groupId);
    ws.send(JSON.stringify({ type: 'group_delete', groupId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'group_list' && !msg.groups.some((g) => g.id === groupId));
    assert(!fs.existsSync(path.join(sessionsDir, `${sessionIds[0]}.json`)), 'group_delete should delete member session json (a)');
    assert(!fs.existsSync(path.join(sessionsDir, `${sessionIds[1]}.json`)), 'group_delete should delete member session json (b)');
    // 等待"成员已消失"的 session_list（跳过队列中残留的更早广播，如 rename 触发的）
    const afterDelete = await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && !msg.sessions.some((s) => sessionIds.includes(s.id)));
    assert(!afterDelete.sessions.some((s) => sessionIds.includes(s.id)), 'session_list after group_delete must not contain member sessions');

    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Session group checks passed.');
}

async function testSessionBodySearchProtocol() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-body-protocol-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(dir);
  const password = 'BodySearch!234';
  const port = await getFreePort();
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(sessionsDir, 'body-protocol.json'), JSON.stringify({
    id: 'body-protocol',
    title: 'Body protocol',
    agent: 'claude',
    created: now,
    updated: now,
    messages: [
      { role: 'user', content: 'needle in user body' },
      { role: 'assistant', content: 'needle in assistant body', toolCalls: [{ name: 'exec', input: 'needle in tool input' }] },
      { role: 'system', kind: 'compact-summary', content: 'needle in compact summary' },
    ],
  }));

  await withServer({
    PORT: String(port), CC_WEB_PASSWORD: password, CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir, CC_WEB_LOGS_DIR: logsDir, HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE, CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    ws.send(JSON.stringify({ type: 'search_session_bodies', requestId: 'body-request-1', query: 'NEEDLE', regex: false }));
    const result = await nextMessage(messages, ws, (msg) => msg.type === 'session_body_search_result' && msg.requestId === 'body-request-1');
    assert(result.ok && result.query === 'NEEDLE' && result.regex === false, 'Body search response must echo request metadata');
    assert(result.results.length === 1 && result.results[0].sessionId === 'body-protocol', 'Body search must return the matching session');
    assert(result.results[0].matchCount === 2, 'Body search must count user and assistant text only');
    assert(result.results[0].snippet.includes('needle') && result.results[0].snippetStart >= 0, 'Body search must return a snippet');

    ws.send(JSON.stringify({ type: 'search_session_bodies', requestId: 'body-request-2', query: 'tool input', regex: false }));
    const toolResult = await nextMessage(messages, ws, (msg) => msg.type === 'session_body_search_result' && msg.requestId === 'body-request-2');
    assert(toolResult.ok && toolResult.results.length === 0, 'Tool call content must not be searchable');

    ws.send(JSON.stringify({ type: 'search_session_bodies', requestId: 'body-request-3', query: '[unclosed', regex: true }));
    const invalid = await nextMessage(messages, ws, (msg) => msg.type === 'session_body_search_result' && msg.requestId === 'body-request-3');
    assert(!invalid.ok && invalid.error === '正则无效' && invalid.results.length === 0, 'Invalid regex errors must propagate over WebSocket');
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Session body search protocol checks passed.');
}

// 会话标题：手动体检+自动整理。自动整理只接管首问/此前自动标题，手动标题不可覆盖。
async function testSessionTitleAudit() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-title-audit-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const d of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(d);
  const password = 'TitleAudit!234';
  const port = await getFreePort();
  const fixedUpdated = '2026-01-02T03:04:05.000Z';
  const prompt = '帮我分析一下这个问题的具体原因并给出修复方案';
  const inactiveId = 'title-audit-inactive';
  const activeId = 'title-audit-active';
  const semanticId = 'title-audit-semantic';
  const sleepChild = spawn('sleep', ['60'], { stdio: 'ignore' });

  let titleApiRequest = null;
  let titleApiRequests = [];
  let titleAuditRunCount = 0;
  const titleAuditCandidates = [];
  const titleAuditPrompt = '帮我整理这些会话的标题并保留完整事务';
  for (let index = 0; index < 8; index++) {
    titleAuditCandidates.push({
      id: `title-audit-batch-${String(index).padStart(2, '0')}`,
      title: `${titleAuditPrompt} ${index}`,
      agent: index % 2 === 0 ? 'codex' : 'claude',
      updated: fixedUpdated,
      cwd: '/tmp/title-audit',
      messages: [
        { role: 'user', content: `${titleAuditPrompt} ${index}`, timestamp: fixedUpdated },
        { role: 'assistant', content: `第 ${index} 个候选的结论。`, timestamp: fixedUpdated },
      ],
    });
  }
  const titleApiServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      titleApiRequest = JSON.parse(body);
      titleApiRequests.push(titleApiRequest);
      assert(req.headers['x-litellm-end-user-id'] === 'title-regression-user', 'Title API must identify the real end user');
      assert(/^cc-web-title-audit-\d+-\d+(?:r\d+)?$/.test(req.headers['x-session-id'] || ''), 'Title audit must send a stable per-batch or retry session id');
      const prompt = titleApiRequest.messages?.[0]?.content || '';
      const candidates = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      const retryAttempt = /r\d+$/.test(req.headers['x-session-id'] || '');
      const currentAuditRun = titleAuditRunCount;
      const rateLimited = currentAuditRun === 4;
      const targetedRetryFailure = currentAuditRun === 2
        && candidates.some((candidate) => candidate.id === titleAuditCandidates[3].id);
      const adaptivePrimaryFailure = currentAuditRun === 3 && !retryAttempt && candidates.length > 4;
      const adaptiveFourFailure = currentAuditRun === 3 && retryAttempt && candidates.length === 4;
      const truncateThisBatch = adaptivePrimaryFailure || adaptiveFourFailure || (retryAttempt
        ? targetedRetryFailure
        : (currentAuditRun === 0 || currentAuditRun === 1 || targetedRetryFailure));
      let returned = candidates;
      if (adaptiveFourFailure) {
        returned = [];
      } else if (adaptivePrimaryFailure) {
        returned = candidates.slice(0, 4);
      } else if (truncateThisBatch) {
        returned = retryAttempt
          ? []
          : (currentAuditRun === 2
            ? candidates.filter((candidate) => candidate.id !== titleAuditCandidates[3].id)
            : candidates.slice(0, Math.max(0, candidates.length - 1)));
      }
      const content = JSON.stringify(returned.map((candidate) => ({ id: candidate.id, title: `整理后的标题：${candidate.oldTitle}` })));
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(rateLimited ? 429 : 200, { 'Content-Type': 'application/json' });
        const responseBody = Buffer.from(JSON.stringify(rateLimited ? {
          error: { message: 'HTTP 429：限流测试' },
        } : {
          choices: [{
            message: { content },
            finish_reason: truncateThisBatch ? 'length' : 'stop',
          }],
          usage: {
            completion_tokens: 4096,
            completion_tokens_details: {
              reasoning_tokens: truncateThisBatch ? 3072 : 512,
              text_tokens: truncateThisBatch ? 1024 : 256,
            },
          },
        }), 'utf8');
        const splitAt = responseBody.indexOf(Buffer.from('整')) + 1;
        const writeSplit = splitAt > 0
          ? () => { res.write(responseBody.subarray(0, splitAt)); res.end(responseBody.subarray(splitAt)); }
          : () => res.end(responseBody);
        writeSplit();
      }, 20);
    });
  });
  await new Promise((resolve, reject) => {
    titleApiServer.once('error', reject);
    titleApiServer.listen(0, '127.0.0.1', resolve);
  });
  const titleApiPort = titleApiServer.address().port;

  const writeSession = (id, title, agent, messages) => {
    const session = { id, title, agent, updated: fixedUpdated, cwd: '/tmp/title-audit', messages };
    fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify(session, null, 2));
    return session;
  };
  const inactiveBefore = writeSession(inactiveId, prompt.slice(0, 18), 'codex', [
    { role: 'user', content: prompt, timestamp: fixedUpdated },
    { role: 'user', content: '继续实现并补上回归验证', timestamp: fixedUpdated },
    { role: 'assistant', content: '已实现标题体检、备份和写后校验。', timestamp: fixedUpdated },
  ]);
  const activeBefore = writeSession(activeId, prompt, 'claude', [
    { role: 'user', content: prompt, timestamp: fixedUpdated },
  ]);
  writeSession(semanticId, '分析缓存链路抖动', 'claude', [
    { role: 'user', content: '看看缓存链路为什么抖动', timestamp: fixedUpdated },
  ]);
  for (const candidate of titleAuditCandidates) {
    writeSession(candidate.id, candidate.title, candidate.agent, candidate.messages);
  }
  const activeRunDir = path.join(sessionsDir, `${activeId}-run`);
  mkdirp(activeRunDir);
  fs.writeFileSync(path.join(activeRunDir, 'pid'), String(sleepChild.pid));
  fs.writeFileSync(path.join(activeRunDir, 'output.jsonl'), '');

  try {
    await withServer({
      PORT: String(port),
      CC_WEB_PASSWORD: password,
      CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir,
      CC_WEB_LOGS_DIR: logsDir,
      HOME: homeDir,
      CODEX_LITELLM_END_USER_ID: 'title-regression-user',
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
    }, async () => {
      const { ws, messages } = await connectWs(port, password);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_list' && msg.sessions.length === titleAuditCandidates.length + 3);

      ws.send(JSON.stringify({ type: 'audit_session_titles' }));
      const unavailable = await nextMessage(messages, ws, (msg) => msg.type === 'session_title_audit');
      assert(unavailable.aiStatus === 'unavailable', `No custom API should fall back to manual mode (got ${unavailable.aiStatus})`);

      fs.writeFileSync(path.join(configDir, 'notify.json'), JSON.stringify({
        provider: 'off',
        summary: {
          enabled: true,
          apiSource: 'custom',
          apiBase: `http://127.0.0.1:${titleApiPort}`,
          apiKey: 'test-key',
          model: 'test-model',
        },
      }, null, 2));
      titleAuditRunCount += 1;
      ws.send(JSON.stringify({ type: 'audit_session_titles' }));
      const audit = await nextMessage(messages, ws, (msg) => msg.type === 'session_title_audit', 60000);
      assert(audit.aiStatus === 'ready', `Retries should recover truncated batches (got ${audit.aiStatus}: ${audit.aiMessage})`);
      assert(titleApiRequests.length === 4, `Title audit should retry only the missing candidates (got ${titleApiRequests.length})`);
      assert(titleApiRequests.every((request) => request.max_tokens === 4096), 'Every title batch should request 4096 output tokens');
      assert(titleApiRequests.every((request) => request.model === 'test-model'), 'Every title batch should use the configured model');
      const batchSizes = titleApiRequests.map((request) => {
        const prompt = request.messages?.[0]?.content || '';
        return JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)).length;
      });
      assert(batchSizes.join(',') === '8,1,2,1', `Title audit should retry one missing candidate per primary batch (got ${batchSizes.join(',')})`);
      assert(audit.candidates.every((item) => item.suggestion.includes('整理后的标题')), 'All candidates should have suggestions after successful retries');
      const titleAuditCandidatesForAssertions = audit.candidates.filter((item) => item.id !== inactiveId && item.id !== activeId);
      assert(titleAuditCandidatesForAssertions.every((item) => !item.suggestion.includes('\uFFFD')), 'UTF-8 split across HTTP chunks must not corrupt title suggestions');
      assert(!audit.candidates.some((item) => item.id === semanticId), 'Semantic title must not be an audit candidate');
      assert(audit.candidates.find((item) => item.id === activeId)?.active === true, 'Running session must be marked active');
      assert(audit.candidates.find((item) => item.id === inactiveId)?.users.length === 2, 'Audit should expose later user intent as context');

      const newTitle = '实现会话标题体检与安全批量整理';
      ws.send(JSON.stringify({
        type: 'apply_session_titles',
        changes: [
          { id: inactiveId, oldTitle: inactiveBefore.title, newTitle },
          { id: activeId, oldTitle: activeBefore.title, newTitle: '整理运行中会话标题' },
        ],
      }));
      const blocked = await nextMessage(messages, ws, (msg) => msg.type === 'session_titles_applied');
      assert(blocked.success === false && /运行/.test(blocked.message || ''), 'Running session must block the whole apply batch');
      assert(JSON.parse(fs.readFileSync(path.join(sessionsDir, `${inactiveId}.json`), 'utf8')).title === inactiveBefore.title, 'Failed batch must not partially write titles');

      ws.send(JSON.stringify({
        type: 'apply_session_titles',
        changes: [{ id: inactiveId, oldTitle: inactiveBefore.title, newTitle }],
      }));
      const applied = await nextMessage(messages, ws, (msg) => msg.type === 'session_titles_applied');
      assert(applied.success === true && applied.count === 1, `Inactive title should apply (${applied.message || 'no message'})`);
      const renamedList = await nextMessage(messages, ws, (msg) => (
        msg.type === 'session_list' && msg.sessions.find((item) => item.id === inactiveId)?.title === newTitle
      ));
      assert(renamedList.sessions.find((item) => item.id === inactiveId).title === newTitle, 'Applied title must be broadcast in session_list');

      const inactiveAfter = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${inactiveId}.json`), 'utf8'));
      assert(inactiveAfter.title === newTitle, 'Applied title must be persisted');
      assert(inactiveAfter.titleSource === 'manual', 'Applied title must become manual so auto-title cannot overwrite it');
      inactiveAfter.title = inactiveBefore.title;
      delete inactiveAfter.titleSource;
      assert(JSON.stringify(inactiveAfter) === JSON.stringify(inactiveBefore), 'Apply must only change the title field');
      assert(applied.backupDir && fs.existsSync(path.join(applied.backupDir, `${inactiveId}.json`)), 'Apply must create a recoverable backup');

      const auditLogs = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line))
        .filter((entry) => entry.event === 'session_title_api_batch_failed');
      const auditLog = auditLogs[0];
      assert(auditLog && auditLog.truncated === true, 'Title batch diagnostics must be logged');
      assert(auditLog.finishReason === 'length', 'Title batch log must record finish_reason');
      assert(auditLog.reasoningTokens === 3072 && auditLog.textTokens === 1024, 'Title batch log must record reasoning and text token counts');

      titleAuditRunCount += 1;
      ws.send(JSON.stringify({ type: 'audit_session_titles' }));
      const partialAudit = await nextMessage(messages, ws, (msg) => msg.type === 'session_title_audit', 60000);
      assert(partialAudit.aiStatus === 'partial', `A failed retry should report partial results (got ${partialAudit.aiStatus}: ${partialAudit.aiMessage})`);
      assert(partialAudit.candidates.filter((item) => item.suggestion).length === 8, 'Suggestions from successful entries should survive one failed retry');
      assert(partialAudit.candidates.filter((item) => !item.suggestion).length === 1, 'The candidate omitted by every retry should stay manually editable');
      assert(partialAudit.candidates.length === 9, 'Partial audit must retain every eligible candidate for manual editing');
      assert(/输出达到 4096 token 上限被截断/.test(partialAudit.aiMessage), `Failed retry must report the truncation cause (got ${partialAudit.aiMessage})`);
      assert(/已处理 2\/2 批/.test(partialAudit.aiMessage), `Partial audit must report processed batches (got ${partialAudit.aiMessage})`);

      titleAuditRunCount += 1;
      const requestsBeforeAdaptiveRetry = titleApiRequests.length;
      ws.send(JSON.stringify({ type: 'audit_session_titles' }));
      const adaptiveAudit = await nextMessage(messages, ws, (msg) => msg.type === 'session_title_audit', 60000);
      assert(adaptiveAudit.aiStatus === 'ready', `Adaptive retries should recover a failed four-candidate batch (got ${adaptiveAudit.aiStatus}: ${adaptiveAudit.aiMessage})`);
      assert(adaptiveAudit.candidates.every((item) => item.suggestion), 'Adaptive retries should fill every candidate');
      const adaptiveBatchSizes = titleApiRequests.slice(requestsBeforeAdaptiveRetry).map((request) => {
        const prompt = request.messages?.[0]?.content || '';
        return JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)).length;
      });
      assert(adaptiveBatchSizes.join(',') === '8,4,2,2,1', `Adaptive retries should split 4 into 2 and 1 (got ${adaptiveBatchSizes.join(',')})`);

      titleAuditRunCount += 1;
      const requestsBeforeRateLimit = titleApiRequests.length;
      ws.send(JSON.stringify({ type: 'audit_session_titles' }));
      const rateLimitedAudit = await nextMessage(messages, ws, (msg) => msg.type === 'session_title_audit', 60000);
      assert(rateLimitedAudit.aiStatus === 'failed', `HTTP 429 must fail the audit (got ${rateLimitedAudit.aiStatus})`);
      assert(titleApiRequests.length === requestsBeforeRateLimit + 1, 'HTTP 429 must stop the audit without retrying or sending later batches');
      assert(/HTTP 429/.test(rateLimitedAudit.aiMessage), `HTTP 429 must be shown to the user (got ${rateLimitedAudit.aiMessage})`);
      assert(/已处理 1\/2 批/.test(rateLimitedAudit.aiMessage) && /后续请求已停止/.test(rateLimitedAudit.aiMessage), `Rate-limit message must explain that later batches were skipped (got ${rateLimitedAudit.aiMessage})`);

      ws.close();
    });
  } finally {
    try { sleepChild.kill('SIGTERM'); } catch {}
    await new Promise((resolve) => titleApiServer.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Session title audit checks passed.');
}

// 自动标题在每轮完成后的后台任务中落盘，并广播 session_renamed；手工标题来源必须优先。
async function testAutoSessionTitle() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-auto-title-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'AutoTitle!234';
  const port = await getFreePort();
  let apiRequests = 0;
  let titlePrompt = '';
  let lastTitleSessionHeader = '';
  let jiraRequests = 0;
  const jiraApiServer = http.createServer((req, res) => {
    jiraRequests += 1;
    assert(req.url === '/rest/api/2/issue/LAGSW-9877?fields=summary', `Unexpected Jira request: ${req.url}`);
    assert(req.headers.authorization === 'Bearer jira-test-token', 'Jira request must use the configured PAT');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key: 'LAGSW-9877', fields: { summary: '【M57】【X5B】demo双进程，8555出图偏绿' } }));
  });
  await new Promise((resolve, reject) => {
    jiraApiServer.once('error', reject);
    jiraApiServer.listen(0, '127.0.0.1', resolve);
  });
  const jiraApiPort = jiraApiServer.address().port;
  const titleApiServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      apiRequests += 1;
      titleApiRequest = JSON.parse(body);
      assert(req.headers['x-litellm-end-user-id'] === 'title-regression-user', 'Auto-title API must identify the real end user');
      lastTitleSessionHeader = req.headers['x-session-id'] || '';
      assert(lastTitleSessionHeader, 'Auto-title API must send the source session id');
      const prompt = titleApiRequest.messages?.[0]?.content || '';
      titlePrompt = prompt;
      const candidates = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      const badTitles = [
        '排查verify触发需审批提示への成因 记录01a1aaba会话',
        '排查会话审批问题 记录01a1ac91会话',
        'LAGSW-9877',
      ];
      const hasBothTransactions = prompt.includes('事务一：配置 A') && prompt.includes('事务二：配置 B');
      const isIncidentalJiraCase = prompt.includes('排查agent异常命名目录');
      const title = apiRequests <= badTitles.length
        ? badTitles[apiRequests - 1]
        : hasBothTransactions
          ? '事务一配置A与事务二配置B'
          : isIncidentalJiraCase
            ? 'agent异常命名目录排查与路径安全规则防护'
            : 'LAGSW-9877 Jira字段更新与评论规避';
      const content = JSON.stringify([{ id: candidates[0]?.id, title }]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content }, finish_reason: apiRequests === 4 ? 'length' : 'stop' }],
      }));
    });
  });
  await new Promise((resolve, reject) => {
    titleApiServer.once('error', reject);
    titleApiServer.listen(0, '127.0.0.1', resolve);
  });
  const titleApiPort = titleApiServer.address().port;

  try {
    await withServer({
      PORT: String(port),
      CC_WEB_PASSWORD: password,
      CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir,
      CC_WEB_LOGS_DIR: logsDir,
      HOME: homeDir,
      CODEX_LITELLM_END_USER_ID: 'title-regression-user',
      JIRA_API_TOKEN: 'jira-test-token',
      JIRA_BASE_URL: `http://127.0.0.1:${jiraApiPort}`,
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
    }, async () => {
      const { ws, messages } = await connectWs(port, password);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
      fs.writeFileSync(path.join(configDir, 'notify.json'), JSON.stringify({
        provider: 'off',
        summary: {
          enabled: false,
          autoTitle: true,
          apiSource: 'custom',
          apiBase: `http://127.0.0.1:${titleApiPort}`,
          apiKey: 'test-key',
          model: 'test-model',
        },
      }, null, 2));

      ws.send(JSON.stringify({
        type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
      }));
      const session = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === workDir);
      ws.send(JSON.stringify({ type: 'message', text: '自动标题回归测试', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
      await sleep(150);
      const rejected = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
      assert(rejected.title === '自动标题回归测试', `Kana title must not overwrite the prompt title (got ${rejected.title})`);
      assert(rejected.titleSource !== 'auto', 'Rejected title must not be marked as auto');

      ws.send(JSON.stringify({ type: 'message', text: '再次测试自动标题校验', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
      await sleep(150);
      const idRejected = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
      assert(idRejected.title === '自动标题回归测试', `Title containing an internal session id must be rejected (got ${idRejected.title})`);

      ws.send(JSON.stringify({ type: 'message', text: '第三次测试 LAGSW-9877 自动标题校验', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_renamed' && msg.sessionId === session.sessionId && msg.source === 'auto');
      await sleep(150);
      const jiraIdRejected = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
      assert(jiraIdRejected.title === 'LAGSW-9877 demo双进程，8555出图偏绿', `Title containing only a Jira ID must use the issue summary fallback (got ${jiraIdRejected.title})`);

      ws.send(JSON.stringify({ type: 'message', text: '第四次测试带 Jira ID 的自动标题', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
      await sleep(150);
      const saved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
      assert(saved.title.startsWith('LAGSW-9877 demo双进程，8555出图偏绿'), `Auto title must include the Jira issue summary (got ${saved.title})`);
      assert(saved.titleSource === 'auto', 'Auto title source should be persisted');
      const autoTitleApiLogs = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line))
        .filter((entry) => entry.event === 'auto_title_api_failed' || entry.event === 'auto_title_api_truncated');
      assert(autoTitleApiLogs.some((entry) => entry.event === 'auto_title_api_truncated' && entry.truncated === true), 'A truncated auto title with a usable suggestion must be logged as truncated');
      assert(!autoTitleApiLogs.some((entry) => entry.event === 'auto_title_api_failed' && entry.truncated === true), 'A usable truncated auto title must not be logged as failed');
      assert(titlePrompt.includes('jiraIssues') && titlePrompt.includes('8555出图偏绿'), 'Auto-title prompt must include the Jira issue summary');
      assert(titlePrompt.includes('不能只写后续操作而丢掉工单主题'), 'Auto-title prompt must require the Jira issue topic');
      assert(jiraRequests === 1, `Auto title should fetch each Jira issue once (got ${jiraRequests})`);

      const sendTitleTurn = async (text) => {
        ws.send(JSON.stringify({ type: 'message', text, sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
        await sleep(150);
      };
      await sendTitleTurn('事务一：配置 A 并验证');
      for (let index = 1; index <= 7; index++) {
        await sendTitleTurn(`中间事项 ${index}：继续核对配置`);
      }
      await sendTitleTurn('事务二：配置 B 并验证');
      await nextMessage(messages, ws, (msg) => (
        msg.type === 'session_renamed'
        && msg.sessionId === session.sessionId
        && msg.source === 'auto'
        && msg.title.includes('事务一配置A')
        && msg.title.includes('事务二配置B')
      ));
      const fullConversationTitle = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8')).title;
      assert(titlePrompt.includes('事务一：配置 A') && titlePrompt.includes('事务二：配置 B'), 'Auto-title prompt must retain first and later transaction intent beyond the recent six turns');
      assert(titlePrompt.includes('"phases"') && titlePrompt.includes('后段事务不能覆盖或替代前段事务'), 'Auto-title prompt must describe the complete phased conversation');
      assert(fullConversationTitle.includes('事务一配置A') && fullConversationTitle.includes('事务二配置B'), `Auto title must preserve both conversation phases (got ${fullConversationTitle})`);
      assert(!fullConversationTitle.includes('LAGSW-9877'), `Auto title must not force a Jira ID when it is not a main transaction (got ${fullConversationTitle})`);
      assert(apiRequests === 13, `Auto title should call API once per completed turn (got ${apiRequests})`);

      const jiraRequestsBeforeIncidental = jiraRequests;
      ws.send(JSON.stringify({
        type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
      }));
      const incidentalSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.sessionId !== session.sessionId);
      ws.send(JSON.stringify({ type: 'message', text: '排查agent异常命名目录 trigger codex incidental jira example', sessionId: incidentalSession.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === incidentalSession.sessionId);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_renamed' && msg.sessionId === incidentalSession.sessionId && msg.source === 'auto');
      await sleep(150);
      const incidentalSaved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${incidentalSession.sessionId}.json`), 'utf8'));
      assert(incidentalSaved.title === 'agent异常命名目录排查与路径安全规则防护', `Incidental assistant Jira examples must not change the title (got ${incidentalSaved.title})`);
      assert(jiraRequests === jiraRequestsBeforeIncidental, `Assistant-only Jira examples must not query Jira (got ${jiraRequests - jiraRequestsBeforeIncidental} requests)`);

      ws.send(JSON.stringify({ type: 'rename_session', sessionId: session.sessionId, title: '保留手工命名' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'session_renamed' && msg.sessionId === session.sessionId && msg.source === 'manual');
      ws.send(JSON.stringify({ type: 'message', text: '下一轮保留手工标题', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
      await sleep(150);
      const manualSaved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
      assert(manualSaved.title === '保留手工命名', `Manual title must win (got ${manualSaved.title})`);
      assert(manualSaved.titleSource === 'manual', 'Manual title source must remain manual');

      // 开关关闭后即使出现新的首问标题也不能调用标题 API。
      fs.writeFileSync(path.join(configDir, 'notify.json'), JSON.stringify({
        provider: 'off',
        summary: {
          enabled: false,
          autoTitle: false,
          apiSource: 'custom',
          apiBase: `http://127.0.0.1:${titleApiPort}`,
          apiKey: 'test-key',
          model: 'test-model',
        },
      }, null, 2));
      ws.send(JSON.stringify({
        type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
      }));
      const disabledSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.sessionId !== session.sessionId);
      ws.send(JSON.stringify({ type: 'message', text: '关闭开关后不应自动整理', sessionId: disabledSession.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === disabledSession.sessionId);
      await sleep(150);
      const disabledSaved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${disabledSession.sessionId}.json`), 'utf8'));
      assert(disabledSaved.title === '关闭开关后不应自动整理', `Disabled auto-title must keep prompt title (got ${disabledSaved.title})`);
      assert(apiRequests === 14, `Disabled auto-title must not call API (got ${apiRequests})`);
      ws.close();
    });
  } finally {
    await new Promise((resolve) => titleApiServer.close(resolve));
    await new Promise((resolve) => jiraApiServer.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Auto session title checks passed.');
}

// Codex may write non-fatal diagnostics to stderr while still exiting 0. The PID
// monitor can observe the process before the 300ms exit finalizer; it must use the
// authoritative exit event instead of misclassifying the run as a task failure.
async function testBenignCodexStderrExit() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-benign-stderr-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'BenignStderr!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    CC_WEB_PID_MONITOR_INTERVAL_MS: '50',
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const session = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === workDir);
    ws.send(JSON.stringify({ type: 'message', text: 'trigger codex benign stderr', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
    await sleep(400);
    assert(!messages.some((msg) => msg.type === 'error' && msg.message?.includes('Codex 任务失败')), 'Benign Codex stderr on exit 0 must not surface as a task failure');

    const processLog = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    const completion = processLog.split('\n')
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .find((item) => item?.event === 'process_complete' && item.sessionId === session.sessionId.slice(0, 8));
    assert(completion?.exitCode === 0, `PID monitor must preserve observed exit code 0 (got ${completion?.exitCode})`);
    assert(completion?.error === null, `Benign stderr must not become a completion error (got ${completion?.error})`);
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Benign Codex stderr exit checks passed.');
}

// resumed Codex rollout 可能保留历史宿主工具 output 缺失的 stderr。当前轮已有
// 最终回答时 thread 仍可用，必须保留 codexThreadId；只有空回答才走原有的一次重试。
async function testCodexHistoricalToolOutputWarning() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-codex-historical-tool-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'HistoricalTool!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const session = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === workDir);
    const sessionPath = path.join(sessionsDir, `${session.sessionId}.json`);

    ws.send(JSON.stringify({ type: 'message', text: 'seed historical tool warning test', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
    const seeded = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    assert(seeded.codexThreadId, 'Seed turn must persist a Codex thread id');

    ws.send(JSON.stringify({ type: 'message', text: 'trigger codex missing tool output with answer', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
    const answeredDone = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
    assert(answeredDone.willContinue === false, 'A valid answer must not start automatic context recovery');
    await sleep(150);
    const answered = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    assert(answered.codexThreadId === seeded.codexThreadId, 'A valid answer must retain the resumed Codex thread id');
    assert(answered.messages.some((msg) => msg.role === 'assistant' && /Codex mock handled/.test(msg.content || '')), 'A valid answer must remain in session history');
    assert(!messages.some((msg) => msg.type === 'system_message' && /已自动新建上下文/.test(msg.message || '')), 'A valid answer must not announce context replacement');

    ws.send(JSON.stringify({ type: 'message', text: 'trigger codex missing tool output', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
    const fallbackNotice = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /已自动新建上下文/.test(msg.message || ''));
    assert(/无法由 cc-web 回放/.test(fallbackNotice.message || ''), 'Empty final with the warning must use the existing recovery notice');
    const firstEmptyDone = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
    assert(firstEmptyDone.willContinue === true, 'Empty final recovery must mark the first done as continuing');
    const recoveredDone = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
    assert(recoveredDone.willContinue === false, 'New-context replay must finish normally');
    await sleep(150);
    const recovered = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    assert(recovered.codexThreadId && recovered.codexThreadId !== seeded.codexThreadId, 'Empty final recovery must establish a new Codex thread');
    const replayAnswerCount = recovered.messages.filter((msg) => msg.role === 'assistant' && /Codex mock handled/.test(msg.content || '')).length;
    assert(replayAnswerCount === 3, `Seed, valid answer, and recovered answer should each be retained once (got ${replayAnswerCount})`);

    const spawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((item) => item?.event === 'process_spawn' && item.sessionId === session.sessionId.slice(0, 8));
    assert(spawns.length === 4, `Two valid turns and one recovery replay should spawn four processes (got ${spawns.length})`);
    assert(spawns[1].resume === true, 'The valid completed turn must resume the original thread');
    assert(spawns[3].resume === false, 'Only the empty-final recovery replay may start without resume');
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Codex historical tool-output warning checks passed.');
}

// Codex can finish after a tool call without emitting an AgentMessage. cc-web
// must resume once and ask for the conclusion; a second empty finish must be
// surfaced as an error instead of another retry or a silent done.
async function testCodexEmptyFinalRecovery() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-codex-empty-final-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'CodexEmptyFinal!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const session = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.cwd === workDir);

    ws.send(JSON.stringify({ type: 'message', text: 'trigger codex empty final', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
    const retryNotice = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /没有返回最终回答/.test(msg.message || ''));
    assert(/自动重试一次/.test(retryNotice.message || ''), 'Empty Codex final should announce its one-shot retry');
    const recovered = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Codex recovered final summary/.test(msg.text || ''));
    assert(/Codex recovered final summary/.test(recovered.text || ''), 'Recovery prompt should return a final summary');
    const firstDone = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);
    assert(firstDone.willContinue === true, 'First empty final done should mark an in-flight retry');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId && msg.willContinue === false);

    const recoveredSession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
    assert(!recoveredSession.messages.some((msg) => msg.kind === 'codex-empty-final'), 'Successful empty-final recovery must not leave a failure marker');
    assert(!recoveredSession.messages.some((msg) => String(msg.content || '').includes('[cc-web empty-final retry]')), 'Internal Codex retry prompt must stay out of history');
    const userCount = recoveredSession.messages.filter((msg) => msg.role === 'user').length;
    assert(userCount === 1, `Empty-final retry must not add a user turn (got ${userCount})`);

    // The last output flag is runtime state, so cover it at the event-normalizer
    // boundary instead of relying only on the websocket flow above.
    const runtimeProbe = { agent: 'codex', fullText: '', toolCalls: [], lastError: null, ws: null };
    const runtime = createAgentRuntime({
      processEnv: process.env, CLAUDE_PATH: '', CODEX_PATH: '', MODEL_MAP: {},
      loadModelConfig: () => ({}), applyCustomTemplateToSettings: () => {},
      loadCodexConfig: () => ({}), prepareCodexCustomRuntime: () => null,
      wsSend: () => {}, truncateObj: (x) => x, sanitizeToolInput: (_, x) => x,
      isInjectedClaudeUserEntry: () => false, loadSession: () => null, saveSession: () => {},
      setRuntimeSessionId: () => {}, clearRuntimeSessionId: () => {}, getRuntimeSessionId: () => null,
    });
    runtime.processCodexEvent(runtimeProbe, { type: 'item.completed', item: { id: 'probe-msg', type: 'agent_message', text: 'answer' } }, 'probe');
    assert(runtimeProbe.codexLastOutputWasText === true, 'Codex agent_message must mark last output as text');
    runtime.processCodexEvent(runtimeProbe, { type: 'item.completed', item: { id: 'probe-tool', type: 'command_execution', status: 'completed' } }, 'probe');
    assert(runtimeProbe.codexLastOutputWasText === false, 'Codex tool completion must clear last-output text flag');
    runtime.processCodexEvent(runtimeProbe, { type: 'item.completed', item: { id: 'probe-text-2', type: 'agent_message', text: 'final' } }, 'probe');
    runtime.processCodexEvent(runtimeProbe, { type: 'item.completed', item: { id: 'probe-reasoning', type: 'reasoning', text: 'meta' } }, 'probe');
    assert(runtimeProbe.codexLastOutputWasText === true, 'Reasoning events must not replace the final visible agent text');

    ws.send(JSON.stringify({ type: 'message', text: 'trigger codex repeated empty final', sessionId: session.sessionId, mode: 'yolo', agent: 'codex' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /自动重试一次/.test(msg.message || ''));
    const stillEmpty = await nextMessage(messages, ws, (msg) => msg.type === 'error' && /仍未返回最终回答/.test(msg.message || ''));
    assert(/本轮结果可能不完整/.test(stillEmpty.message || ''), 'Second empty final should surface an explicit incomplete-result error');
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === session.sessionId);

    const incompleteSession = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${session.sessionId}.json`), 'utf8'));
    const incomplete = incompleteSession.messages.find((msg) => msg.kind === 'codex-empty-final');
    assert(incomplete?.toolCalls?.length > 0, 'Unrecoverable empty Codex turn must persist a visible incomplete marker with tool calls');

    const spawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((item) => item?.event === 'process_spawn' && item.sessionId === session.sessionId.slice(0, 8));
    assert(spawns.length === 4, `Two empty-final turns must each spawn original + one retry (got ${spawns.length})`);
    assert(spawns.filter((item) => item.resume === false).length === 1, 'Only the first Codex process may start without resume');
    assert(spawns.filter((item) => item.resume === true).length === 3, 'Every recovery and resumed user turn must use Codex resume');
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Codex empty final recovery checks passed.');
}

// spawn 失败（CLI 路径不存在）必须只让本会话报错，不能打死整个服务。
// Node 把 spawn ENOENT 作为 error 事件异步投递，同步 try/catch 拦不到；
// 少了 proc.on('error') 就会冒泡成 uncaughtException，所有会话一起陪葬。
async function testSpawnFailureIsolation() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-spawnfail-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'space');
  for (const d of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(d);
  const password = 'SpawnFail!234';
  const port = await getFreePort();
  const missingClaude = path.join(tempRoot, 'no-such-claude-binary');

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: missingClaude,
    CODEX_PATH: path.join(tempRoot, 'no-such-codex-binary'),
  }, async ({ child }) => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');

    // 1) Claude 侧 spawn ENOENT：报错给前端，而不是静默或退出
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo' }));
    const claudeSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude');
    ws.send(JSON.stringify({ type: 'message', text: 'hello', sessionId: claudeSession.sessionId, mode: 'yolo', agent: 'claude' }));
    const claudeError = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/找不到 Claude CLI/.test(claudeError.message || ''), `spawn ENOENT should surface the Claude CLI hint (got ${claudeError.message})`);

    // 进程必须还活着——这是本用例的核心断言
    await sleep(500);
    assert(child.exitCode === null && child.signalCode === null, 'Server process must survive a failed spawn');
    assert(ws.readyState === 1, 'WebSocket must stay open after a failed spawn');

    // 2) done 必须到达，否则前端永远卡在"运行中"
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === claudeSession.sessionId);
    assert(!fs.existsSync(path.join(sessionsDir, `${claudeSession.sessionId}-run`)), 'Failed spawn must clean up the run dir');

    // 3) 服务不退化：同一连接再失败一次仍然只影响该会话
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo' }));
    const secondSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId !== claudeSession.sessionId);
    ws.send(JSON.stringify({ type: 'message', text: 'again', sessionId: secondSession.sessionId, mode: 'yolo', agent: 'claude' }));
    const secondError = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/找不到 Claude CLI/.test(secondError.message || ''), 'Second failed spawn must still report the error');

    // 4) Codex 走同一条 spawn 路径，错误文案不能串到 Claude 版
    ws.send(JSON.stringify({
      type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-apirouter',
    }));
    const codexSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex');
    ws.send(JSON.stringify({ type: 'message', text: 'hi', sessionId: codexSession.sessionId, mode: 'yolo', agent: 'codex' }));
    const codexError = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/找不到 Codex CLI/.test(codexError.message || ''), `Codex spawn failure must use the Codex hint (got ${codexError.message})`);

    await sleep(500);
    assert(child.exitCode === null && child.signalCode === null, 'Server must survive repeated failed spawns');

    // 5) 日志留痕：process_spawn_fail 带上找不到的命令，且没有 uncaught_exception
    const processLog = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    assert(processLog.includes('process_spawn_fail'), 'process.log should record process_spawn_fail');
    assert(processLog.includes(missingClaude), 'process_spawn_fail should log which command was not found');
    assert(!processLog.includes('uncaught_exception'), 'A failed spawn must not produce an uncaught exception');

    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Spawn failure isolation checks passed.');
}

// 新建会话时的 cwd 必须展开 ~ 并校验存在性。
// 不展开的话字面量 "~/x" 会一路传到 spawn，而 Node 在 cwd 不存在时抛的是
// `spawn <command> ENOENT`（path 字段填 command），前端翻成「找不到 CLI」，
// 把排查方向指向 PATH / CLAUDE_PATH —— 实际现场就是这么绕远的。
async function testSessionCwdValidation() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-cwd-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  // 工作目录放在 HOME 里，~/space 才有得可展
  const workDir = path.join(homeDir, 'space');
  for (const d of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(d);
  const notADir = path.join(homeDir, 'a-file');
  fs.writeFileSync(notADir, 'not a directory');
  const password = 'CwdCheck!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');

    // 1) ~/xxx 展开成绝对路径，且展开后的目录真能跑起 CLI
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: '~/space', mode: 'yolo', taskMode: 'local' }));
    const tilde = await nextMessage(messages, ws, (msg) => msg.type === 'session_info');
    assert(tilde.cwd === workDir, `~/space must expand to ${workDir} (got ${tilde.cwd})`);
    ws.send(JSON.stringify({ type: 'message', text: 'hi', sessionId: tilde.sessionId, mode: 'yolo', agent: 'claude' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === tilde.sessionId, 15000);
    assert(!messages.some((msg) => msg.type === 'error'), 'An expanded cwd must spawn cleanly');

    // 2) 单独一个 ~ 展开成 HOME
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: '~', mode: 'yolo', taskMode: 'local' }));
    const homeOnly = await nextMessage(messages, ws, (msg) => msg.type === 'session_info');
    assert(homeOnly.cwd === homeDir, `Bare ~ must expand to HOME (got ${homeOnly.cwd})`);

    // 3) 不存在的目录：当场报错，且不能建出会话
    const beforeCount = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json')).length;
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: '/definitely/no/such/dir', mode: 'yolo', taskMode: 'local' }));
    const missing = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/工作目录不存在/.test(missing.message || ''), `Missing cwd must be rejected up front (got ${missing.message})`);
    assert(/\/definitely\/no\/such\/dir/.test(missing.message || ''), 'The rejection must name the offending directory');
    await sleep(300);
    assert(!messages.some((msg) => msg.type === 'session_info'), 'A rejected cwd must not create a session');
    const afterCount = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json')).length;
    assert(afterCount === beforeCount, 'A rejected cwd must not leave a session file behind');

    // 4) 展开后仍不存在时，错误里要带上原始输入，否则用户看不懂
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: '~/no-such-space', mode: 'yolo', taskMode: 'local' }));
    const badTilde = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(badTilde.message.includes(path.join(homeDir, 'no-such-space')), 'Expanded path must appear in the error');
    assert(badTilde.message.includes('~/no-such-space'), 'Raw input must appear in the error too');

    // 5) 指向普通文件同样要拒绝（statSync 成功但不是目录）
    ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: notADir, mode: 'yolo', taskMode: 'local' }));
    const fileCwd = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/不是目录/.test(fileCwd.message || ''), `A regular file must be rejected as cwd (got ${fileCwd.message})`);

    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Session cwd validation checks passed.');
}

// transcript 超过 Claude 的 cleanupPeriodDays 后，cc-web 仍保留 claudeSessionId。
// 新消息必须在校验会话仍可恢复之前被拦下：不落用户历史、不 spawn；用户显式选择
// “新上下文”后清除失效句柄并只重放一次，画面历史与 token 无关。
async function testClaudeMissingTranscriptRecovery() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-claude-recovery-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'ClaudeRecovery!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    const sessionId = 'claude-missing-transcript-test';
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'missing transcript',
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
      agent: 'claude',
      claudeSessionId: '01a1dead-dead-7ade-8bad-000000000001',
      codexThreadId: null,
      model: null,
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [{ role: 'user', content: 'preserved history', timestamp: new Date().toISOString() }],
      cwd: workDir,
      // mock CLI 不写原生 transcript；标记为已导入以跳过仅适用于真实 Claude
      // 历史文件的 assistant 同步，避免测试制造重复消息假象。
      importedFrom: 'mock-project',
    }));

    ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    ws.send(JSON.stringify({ type: 'message', text: 'recover me', sessionId, mode: 'yolo', agent: 'claude' }));
    const recovery = await nextMessage(messages, ws, (msg) => msg.type === 'claude_recovery_required' && msg.sessionId === sessionId);
    assert(recovery.snapshotAvailable === false, 'Seed must not report an unrelated snapshot as recoverable');
    assert(recovery.recoveryToken, 'Recovery prompt must carry a token');

    await sleep(300);
    const beforeChoice = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    assert(beforeChoice.messages.length === 1, 'Preflight rejection must not add the user message to history');
    assert(beforeChoice.claudeSessionId === '01a1dead-dead-7ade-8bad-000000000001', 'Rejected round must preserve the old runtime id until the user chooses');
    const logBefore = fs.existsSync(path.join(logsDir, 'process.log')) ? fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8') : '';
    assert(!logBefore.includes('\"event\":\"process_spawn\"'), 'Missing transcript must be rejected before spawn');

    ws.send(JSON.stringify({ type: 'claude_recovery_choice', recoveryToken: recovery.recoveryToken, sessionId, action: 'new_context' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
    const afterChoice = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    assert(afterChoice.claudeSessionId !== '01a1dead-dead-7ade-8bad-000000000001', 'New-context choice must clear the stale runtime id');
    const replayUserCount = afterChoice.messages.filter((m) => m.role === 'user' && m.content === 'recover me').length;
    assert(replayUserCount === 1, `Replay must append the user message exactly once (got ${replayUserCount})`);
    assert(afterChoice.messages[1].content === 'recover me', 'Replay must preserve the original user text');
    assert(afterChoice.messages.some((m) => m.role === 'assistant' && /Claude mock handled: recover me/.test(m.content || '')), 'Replay must include the assistant reply');
    const spawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
      .split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((item) => item?.event === 'process_spawn' && item.sessionId === sessionId.slice(0, 8));
    assert(spawns.length === 1, `Recovery replay must spawn exactly once (got ${spawns.length})`);
    assert(!spawns[0].args.includes('--resume'), 'New-context replay must not resume the stale id');
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Claude missing transcript recovery checks passed.');
}

async function testClaudeSnapshotRecovery() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-claude-snapshot-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'ClaudeSnapshot!234';
  const port = await getFreePort();

  await withServer({
    PORT: String(port), CC_WEB_PASSWORD: password, CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir, CC_WEB_LOGS_DIR: logsDir, HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE, CODEX_PATH: MOCK_CODEX,
  }, async () => {
    const { ws, messages } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    const sessionId = 'claude-snapshot-recovery-test';
    const claudeSessionId = '01a1feed-feed-7eed-8eed-000000000002';
    const history = [
      { type: 'user', sessionId: claudeSessionId, cwd: workDir, message: { role: 'user', content: 'snapshot prompt' } },
      { type: 'assistant', sessionId: claudeSessionId, cwd: workDir, message: { role: 'assistant', content: [{ type: 'text', text: 'snapshot answer' }] } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n';
    const projectKeyName = path.basename(workDir).replace(/ /g, '_').replace(/[^A-Za-z0-9_.@-]+/g, '_') || 'root';
    const hash = require('crypto').createHash('sha256').update(path.resolve(workDir), 'utf8').digest('hex').slice(0, 16);
    const snapshotDir = path.join(homeDir, '.ai-session-trace', 'claude', `${projectKeyName}.${hash}`, claudeSessionId);
    mkdirp(snapshotDir);
    fs.writeFileSync(path.join(snapshotDir, 'transcript.jsonl'), history);
    fs.writeFileSync(path.join(snapshotDir, 'transcript.sha256'), `${require('crypto').createHash('sha256').update(history).digest('hex')}  transcript.jsonl\n`);
    fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify({
      id: sessionId, title: 'snapshot recovery', created: new Date().toISOString(), updated: new Date().toISOString(),
      agent: 'claude', claudeSessionId, codexThreadId: null, model: null, permissionMode: 'yolo', totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [{ role: 'user', content: 'preserved history', timestamp: new Date().toISOString() }], cwd: workDir,
      importedFrom: 'mock-project',
    }));

    ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    ws.send(JSON.stringify({ type: 'message', text: 'restore and retry', sessionId, mode: 'yolo', agent: 'claude' }));
    const recovery = await nextMessage(messages, ws, (msg) => msg.type === 'claude_recovery_required' && msg.sessionId === sessionId);
    assert(recovery.snapshotAvailable === true, 'Validated snapshot must be offered for recovery');
    const tamperedSnapshotPath = path.join(snapshotDir, 'transcript.jsonl');
    fs.appendFileSync(tamperedSnapshotPath, '{"type":"tampered"}\n');
    ws.send(JSON.stringify({ type: 'claude_recovery_choice', recoveryToken: recovery.recoveryToken, sessionId, action: 'restore_snapshot' }));
    const reject = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/完整性校验/.test(reject.message || ''), 'Tampered snapshot must be rejected by revalidation');
    fs.writeFileSync(tamperedSnapshotPath, history);
    ws.send(JSON.stringify({ type: 'claude_recovery_choice', recoveryToken: recovery.recoveryToken, sessionId, action: 'restore_snapshot' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
    const restoredDir = path.join(homeDir, '.claude', 'projects', path.resolve(workDir).replace(/^\//, '-').replace(/\//g, '-'));
    const restoredPath = path.join(restoredDir, `${claudeSessionId}.jsonl`);
    assert(fs.readFileSync(restoredPath, 'utf8') === history, 'Recovered transcript must match the validated snapshot byte-for-byte');
    const after = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    assert(after.claudeSessionId === claudeSessionId, 'Snapshot recovery must retain the runtime id');
    const replayUserCount = after.messages.filter((m) => m.role === 'user' && m.content === 'restore and retry').length;
    assert(replayUserCount === 1 && after.messages[1].content === 'restore and retry', 'Snapshot recovery must append the user message exactly once');
    const spawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((item) => item?.event === 'process_spawn' && item.sessionId === sessionId.slice(0, 8));
    assert(spawns.length === 1, `Snapshot recovery must spawn exactly once (got ${spawns.length})`);
    assert(spawns[0].args.includes(`--resume ${claudeSessionId}`), 'Snapshot recovery must resume the restored transcript');
    ws.close();
  });

  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Claude snapshot recovery checks passed.');
}

// 第 1 层单测：buildClaudeSpawnSpec 注入 CLAUDE_CODE_AUTO_COMPACT_WINDOW 的各种边界
async function testClaudeAutoCompactWindow() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const settingsStart = source.indexOf('function resolveClaudeContextSettings(');
  const settingsEnd = source.indexOf('\nconst SETTINGS_API_KEYS', settingsStart);
  let fakeSettings = {};
  const resolveContext = new Function('fs', 'CLAUDE_SETTINGS_PATH', 'loadModelConfig', 'MODEL_MAP',
    `${source.slice(settingsStart, settingsEnd)}\nreturn resolveClaudeContextSettings;`)(
    { readFileSync: () => JSON.stringify(fakeSettings) }, 'settings.json', () => ({ mode: 'local' }),
    { opus: 'claude-opus-4-6[1m]' },
  );
  fakeSettings = { model: 'opus', env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: 'true' } };
  const disabled = resolveContext({ model: null }, {});
  assert(disabled.model === 'claude-opus-4-6[1m]' && disabled.disable1m === '1',
    'default alias and settings disable flag must both be resolved');
  fakeSettings = { model: 'claude-opus-4-6[1m]' };
  assert(resolveContext({ model: null }, {}).model === 'claude-opus-4-6[1m]', 'missing session model must use settings default');
  const makeRuntime = (extraEnv = {}, resolve = null) => createAgentRuntime({
    processEnv: { HOME: os.tmpdir(), ...extraEnv },
    CLAUDE_PATH: 'claude',
    CODEX_PATH: 'codex',
    MODEL_MAP: {},
    loadModelConfig: () => ({ mode: 'local' }),
    applyCustomTemplateToSettings: () => {},
    loadCodexConfig: () => ({ gateway: 'direct-apirouter' }),
    prepareCodexCustomRuntime: () => null,
    resolveAnthropicGateway: () => ({ baseUrl: 'https://apirouter.example', authToken: 'tok' }),
    gatewayParts: () => ({ gateway: 'direct-apirouter', transport: 'direct', upstream: 'apirouter' }),
    wsSend: () => {},
    truncateObj: (x) => x,
    sanitizeToolInput: (_, x) => x,
    isInjectedClaudeUserEntry: () => false,
    loadSession: () => null,
    saveSession: () => {},
    setRuntimeSessionId: () => {},
    getRuntimeSessionId: () => null,
    resolveClaudeContextSettings: resolve,
  });

  const baseOpts = { settingsPath: '/tmp/test-claude-settings.json' };
  const std = makeRuntime().buildClaudeSpawnSpec({ model: 'gemini-4-hydrogen', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(std.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '200000', 'Non-1M model must inject 200000 into env');
  assert(std.settingsEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '200000', 'Non-1M model must inject 200000 into settingsEnv');

  const onem = makeRuntime().buildClaudeSpawnSpec({ model: 'claude-opus-4-6[1m]', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(onem.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '800000', '1M model must inject 800000 into env');
  assert(onem.settingsEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '800000', '1M model must inject 800000 into settingsEnv');

  const dis1m = makeRuntime({ CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' })
    .buildClaudeSpawnSpec({ model: 'claude-opus-4-6[1m]', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(dis1m.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '200000', 'CLAUDE_CODE_DISABLE_1M_CONTEXT=1 must fall back to 200000');

  const defaultModel = makeRuntime({}, resolveContext)
    .buildClaudeSpawnSpec({ model: null, permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(defaultModel.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '800000', 'default settings model must set 1M window');
  fakeSettings = { model: 'opus', env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: 'true' } };
  const settingsDisabled = makeRuntime({}, resolveContext)
    .buildClaudeSpawnSpec({ model: null, permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(settingsDisabled.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '200000', 'settings disable flag must set ordinary window');

  const off = makeRuntime({ CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW: '0' })
    .buildClaudeSpawnSpec({ model: 'gemini-4-hydrogen', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(!off.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW && !off.settingsEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    'CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW=0 must disable injection');

  const customWin = makeRuntime({ CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW: '350000' })
    .buildClaudeSpawnSpec({ model: 'gemini-4-hydrogen', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(customWin.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '350000', 'Explicit CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW must be respected');

  const disAuto = makeRuntime({ DISABLE_AUTO_COMPACT: '1' })
    .buildClaudeSpawnSpec({ model: 'gemini-4-hydrogen', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(!disAuto.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, 'DISABLE_AUTO_COMPACT=1 must skip injection');

  const ext = makeRuntime({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' })
    .buildClaudeSpawnSpec({ model: 'gemini-4-hydrogen', permissionMode: 'yolo', cwd: '/tmp' }, baseOpts);
  assert(ext.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW === '500000' && !ext.settingsEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    'External CLAUDE_CODE_AUTO_COMPACT_WINDOW must be preserved without override');

  const promptStart = source.indexOf('function buildMidRunContinuationPrompt(');
  const promptEnd = source.indexOf('\nfunction clearMidRunGraceTimer(', promptStart);
  const { buildMidRunContinuationPrompt, recoverMidRunInput } = new Function(
    `${source.slice(promptStart, promptEnd)}\nreturn { buildMidRunContinuationPrompt, recoverMidRunInput };`,
  )();
  assert(recoverMidRunInput(' /compact\n').isCompact && recoverMidRunInput('/compact').rootTaskText === null,
    'recovered compact must not become a task');
  const root = 'original task\n\n原始任务要求：\nkeep this nested text';
  const recovered = recoverMidRunInput(buildMidRunContinuationPrompt(root, 2));
  assert(recovered.hideInHistory && recovered.count === 2 && recovered.rootTaskText === root,
    'recovered continuation must restore the original task and retry count');
  const revisedPrompt = buildMidRunContinuationPrompt(root, 3).replace('请基于压缩摘要与当前工作区已落盘的真实状态，直接接着完成先前尚未收尾的工作，不要从头重复已经完成的步骤。', '请继续尚未完成的任务。');
  const revised = recoverMidRunInput(revisedPrompt);
  assert(revised.hideInHistory && revised.count === 3 && revised.rootTaskText === root,
    'recovery must preserve the task when continuation instructions change');
  const noRoot = recoverMidRunInput(buildMidRunContinuationPrompt('', 1));
  assert(noRoot.hideInHistory && noRoot.count === 1 && noRoot.rootTaskText === '', 'continuation without a root must remain hidden');
  const fallback = recoverMidRunInput('normal task');
  assert(!fallback.hideInHistory && fallback.rootTaskText === 'normal task', 'normal tasks must be unchanged');

  const configStart = source.indexOf('function parsePositiveIntEnv(');
  const configEnd = source.indexOf('\n// 单次用户请求连续触发运行中熔断续跑计数', configStart);
  const limitsStart = source.indexOf('function getClaudeMidRunLimits(');
  const limitsEnd = source.indexOf('\nfunction evaluateMidRunContextGuard(', limitsStart);
  const limitsFor = (env, oneMillion) => new Function('process',
    `${source.slice(configStart, configEnd)}\n${source.slice(limitsStart, limitsEnd)}\nreturn getClaudeMidRunLimits;`,
  )({ env })(oneMillion);
  const limitsEqual = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
  assert(limitsEqual(limitsFor({}, false), { live: 170000, persisted: 170000, emergency: 180000 }), 'ordinary model defaults');
  assert(limitsEqual(limitsFor({ CC_WEB_MIDRUN_CLAUDE_LIVE_LIMIT: 'abc', CC_WEB_MIDRUN_PERSISTED_LIMIT: '0', CC_WEB_MIDRUN_EMERGENCY_LIMIT: '-1' }, true),
    { live: 820000, persisted: 800000, emergency: 900000 }), 'invalid overrides must preserve 1M defaults');
  assert(limitsEqual(limitsFor({ CC_WEB_MIDRUN_CLAUDE_LIVE_LIMIT: '12junk', CC_WEB_MIDRUN_LIVE_LIMIT: '710000', CC_WEB_MIDRUN_PERSISTED_LIMIT: '700000', CC_WEB_MIDRUN_EMERGENCY_LIMIT: '850000' }, true),
    { live: 710000, persisted: 700000, emergency: 850000 }), 'valid overrides and legacy fallback must apply');

  const runtime = makeRuntime();
  const guard = { lastDiskBoundaryOffset: 80, inFlightToolIds: new Set() };
  runtime.processClaudeEvent({ contextGuard: guard, ws: null },
    { type: 'system', subtype: 'compact_boundary' }, 'session');
  assert(guard.diskSyncAfterBoundary.afterOffset === 80, 'UUID-less compact must retain its disk baseline');
  console.log('Claude auto-compact window injection and recovery metadata checks passed.');
}

async function testMidRunRecoveryAttach() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-midrun-recovery-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const projectDir = path.join(homeDir, '.claude', 'projects', 'test-project');
  for (const dir of [configDir, sessionsDir, logsDir, projectDir]) mkdirp(dir);
  const children = [];
  const cases = [
    { id: 'compact-recovery', input: '/compact' },
    { id: 'hidden-recovery', input: '[系统提示：上一轮执行过程中因上下文接近窗口安全上限，cc-web 已在第 2 次安全边界暂停并完成了 /compact 上下文压缩。]\n\n请基于压缩摘要与当前工作区已落盘的真实状态，直接接着完成先前尚未收尾的工作，不要从头重复已经完成的步骤。\n\n原始任务要求：\noriginal task' },
  ];
  cases.push({ id: 'disabled-1m', input: cases[1].input, usage: 170000 });
  try {
    for (const item of cases) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
      children.push(child);
      const run = path.join(sessionsDir, `${item.id}-run`);
      mkdirp(run);
      fs.writeFileSync(path.join(run, 'pid'), String(child.pid));
      fs.writeFileSync(path.join(run, 'input.txt'), item.input);
      fs.writeFileSync(path.join(run, 'output.jsonl'), '');
      fs.writeFileSync(path.join(run, 'error.log'), '');
      fs.writeFileSync(path.join(sessionsDir, `${item.id}.json`), JSON.stringify({
        id: item.id, agent: 'claude', claudeSessionId: item.id,
        model: 'claude-opus-4-6[1m]', cwd: tempRoot, permissionMode: 'yolo', messages: [],
      }));
      fs.writeFileSync(path.join(projectDir, `${item.id}.jsonl`), `${JSON.stringify({
        type: 'assistant', message: { content: [], usage: { input_tokens: item.usage || 850000 } },
      })}\n`);
    }
    const port = await getFreePort();
    await withServer({
      PORT: String(port), CC_WEB_PASSWORD: 'RecoveryGuard!234', CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir, CC_WEB_LOGS_DIR: logsDir, HOME: homeDir,
      CODEX_HOME: path.join(homeDir, '.codex'), CLAUDE_PATH: MOCK_CLAUDE,
      CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
      CC_WEB_MIDRUN_MAX_CONTINUATIONS: '2', CC_WEB_MIDRUN_MONITOR_INTERVAL_MS: '200',
    }, async () => {
      const logPath = path.join(logsDir, 'process.log');
      const records = () => {
        try { return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
      };
      await waitForCondition(() => records().some((r) => r.event === 'midrun_context_abort' && r.sessionId === 'hidden-r'),
        'recovered hidden continuation must still be checked');
      await waitForCondition(() => records().some((r) => r.event === 'midrun_context_abort' && r.sessionId === 'disabled'),
        'disabled 1M must trigger at the ordinary-model threshold');
      await sleep(1200);
      assert(children[0].exitCode === null && children[0].signalCode === null, 'recovered /compact must not be interrupted');
      assert(!records().some((r) => r.event === 'midrun_context_abort' && r.sessionId === 'compact-'),
        'recovered /compact must bypass context guard');
      await waitForCondition(() => records().some((r) => r.event === 'process_complete' && r.sessionId === 'hidden-r'),
        'recovered hidden continuation must finish after guard interruption');
      assert(!records().some((r) => r.event === 'process_spawn' && r.sessionId === 'hidden-r'),
        'recovered retry count at the limit must prevent another compact');
    });
  } finally {
    for (const child of children) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Mid-run recovery attach checks passed.');
}

// 第 2 层闭环：运行中双指标熔断 → 等待在途工具收尾 → SIGINT 保存进度 → /compact → 隐藏续跑 → 超上限停机 + Codex 800k 停机
async function testMidRunContextGuard() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-midrun-guard-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'MidRunGuard!234';
  const port = await getFreePort();
  const mockStateFiles = [];

  try {
    await withServer({
      PORT: String(port),
      CC_WEB_PASSWORD: password,
      CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir,
      CC_WEB_LOGS_DIR: logsDir,
      HOME: homeDir,
      CODEX_HOME: path.join(homeDir, '.codex'),
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
      CC_WEB_MIDRUN_PERSISTED_LIMIT: '350000',
      CC_WEB_MIDRUN_MAX_CONTINUATIONS: '2',
      CC_WEB_MIDRUN_GRACE_MS: '5000',
      CC_WEB_MIDRUN_MONITOR_INTERVAL_MS: '200',
    }, async () => {
      const { ws, messages, token } = await connectWs(port, password);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_list');

      // 1) Claude 连续 450KB tool_result 在第 3 个 tool_result 收尾后熔断 → /compact → 隐藏续跑 → done(willContinue=false)
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s1 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude');
      const sid1 = s1.sessionId;
      const midrunEvents1 = [];
      const midrunListener1 = (buf) => {
        try { midrunEvents1.push(JSON.parse(String(buf))); } catch {}
      };
      ws.on('message', midrunListener1);
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude midrun guard', sessionId: sid1, mode: 'yolo', agent: 'claude' }));

      const midrunNotice1 = await nextMessage(messages, ws, (msg) => (
        msg.type === 'system_message' && /运行中上下文接近安全上限/.test(msg.message || '')
      ));
      assert(midrunNotice1.kind === 'compact', 'Mid-run abort notice must have kind=compact');
      const done1 = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid1 && msg.willContinue === true);
      assert(done1.willContinue === true, 'Aborted turn before /compact must set willContinue=true');

      await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Claude compact finished/.test(msg.text || ''));
      await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /上下文已压缩/.test(msg.message || ''));
      const midrunResume1 = await nextMessage(messages, ws, (msg) => (
        msg.type === 'system_message' && /运行中上下文压缩已完成，现已自动继续执行当前任务/.test(msg.message || '')
      ));
      assert(midrunResume1.kind === 'compact', 'Mid-run compact completion must emit kind=compact resume notice');
      const contDelta1 = await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /MIDRUN_CONTINUATION_COMPLETED: HAS_ROOT/.test(msg.text || ''));
      assert(/MIDRUN_CONTINUATION_COMPLETED: HAS_ROOT/.test(contDelta1.text || ''), 'Continuation turn must receive rootTaskText');
      const finalDone1 = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid1 && msg.willContinue === false);
      assert(finalDone1.willContinue === false, 'Final continuation turn must emit done with willContinue=false');
      ws.off('message', midrunListener1);
      assert(!messages.some((msg) => msg.type === 'error'), 'Mid-run abort + continuation must not emit error messages');
      const midrunSysTexts1 = midrunEvents1.filter((e) => e.type === 'system_message').map((e) => e.message || '');
      assert(!midrunSysTexts1.some((text) => /因上下文过大失败|下次继续在同一会话发送即可/.test(text)),
        `Mid-run auto compact must not emit error-replay or manual-compact wording (got ${JSON.stringify(midrunSysTexts1)})`);

      const saved1 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid1}.json`), 'utf8'));
      if (saved1.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved1.claudeSessionId}.json`));
      const userMsgs1 = (saved1.messages || []).filter((m) => m.role === 'user');
      assert(userMsgs1.length === 1 && userMsgs1[0].content === 'trigger claude midrun guard',
        `Mid-run continuation must not add visible user messages (got ${userMsgs1.length})`);
      const assistantMsgs1 = (saved1.messages || []).filter((m) => m.role === 'assistant');
      assert(assistantMsgs1.length >= 2, `Expected phase + continuation assistant messages (got ${assistantMsgs1.length})`);
      assert(/MIDRUN_HALF_PROGRESS_TEXT/.test(assistantMsgs1[0].content || ''), 'First-half text must be saved');
      assert((assistantMsgs1[0].toolCalls || []).length === 3 && assistantMsgs1[0].toolCalls.every((t) => t.done === true),
        `First-half must persist exactly 3 completed tool calls (got ${(assistantMsgs1[0].toolCalls || []).length})`);

      const mockState1 = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `cc-web-mock-claude-${saved1.claudeSessionId}.json`), 'utf8'));
      assert(mockState1.sigintAtStep === 3 && mockState1.sigintInFlight === false,
        `SIGINT must arrive after 3rd tool_result finishes (step=${mockState1.sigintAtStep}, inFlight=${mockState1.sigintInFlight})`);

      const spawns1 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid1.slice(0, 8));
      assert(spawns1.length === 3, `Expected 3 spawns (run + compact + continuation), got ${spawns1.length}`);

      // 2) 在途工具宽限期：liveTokens >= 820k 在 assistant 阶段触发，但必须等正在进行的 tool_use 收尾后才发 SIGINT
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s2 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && msg.sessionId !== sid1);
      const sid2 = s2.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude midrun grace', sessionId: sid2, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /MIDRUN_CONTINUATION_COMPLETED/.test(msg.text || ''));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid2 && msg.willContinue === false);
      const saved2 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid2}.json`), 'utf8'));
      if (saved2.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved2.claudeSessionId}.json`));
      const mockState2 = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `cc-web-mock-claude-${saved2.claudeSessionId}.json`), 'utf8'));
      assert(mockState2.sigintAtStep === 1 && mockState2.sigintInFlight === false,
        `Grace mode must wait for in-flight tool completion before SIGINT (inFlight=${mockState2.sigintInFlight})`);

      // 3) 防无限续跑护栏：连续超过 CC_WEB_MIDRUN_MAX_CONTINUATIONS=2 后正常停机告警
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s3 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && msg.sessionId !== sid1 && msg.sessionId !== sid2);
      const sid3 = s3.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude midrun overflow loop', sessionId: sid3, mode: 'yolo', agent: 'claude' }));
      const limitNotice = await nextMessage(messages, ws, (msg) => (
        msg.type === 'system_message' && /连续 2 次触发运行中上下文保护上限/.test(msg.message || '')
      ));
      assert(limitNotice.kind === 'compact', 'Max continuations notice must be emitted');
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid3 && msg.willContinue === false);
      const saved3 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid3}.json`), 'utf8'));
      if (saved3.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved3.claudeSessionId}.json`));
      const aborts3 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'midrun_context_abort' && e.sessionId === sid3.slice(0, 8));
      assert(aborts3.length === 3, `Expected 3 mid-run aborts (2 continuations + 1 stop), got ${aborts3.length}`);

      // 4) Codex 运行中 rollout last_token_usage > 800,000：安全暂停，不注入 /compact
      ws.send(JSON.stringify({
        type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', taskMode: 'local', codexGateway: 'direct-apirouter',
      }));
      const s4 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex');
      const sid4 = s4.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'trigger codex midrun limit', sessionId: sid4, mode: 'yolo', agent: 'codex' }));
      const codexNotice = await nextMessage(messages, ws, (msg) => (
        msg.type === 'system_message' && /Codex 运行中上下文已超过安全阈值/.test(msg.message || '')
      ));
      assert(/850,000/.test(codexNotice.message || ''), `Codex notice must include approximate token count (got ${codexNotice.message})`);
      const codexDone = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid4 && msg.willContinue === false);
      assert(codexDone.willContinue === false, 'Codex mid-run pause must not auto-continue with /compact');
      const codexSpawns = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid4.slice(0, 8));
      assert(codexSpawns.length === 1, `Codex mid-run pause must never spawn /compact (got ${codexSpawns.length})`);

      // 累计 usage 超限但单次 usage 很低时不能误中断。
      ws.send(JSON.stringify({ type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', taskMode: 'local', codexGateway: 'direct-apirouter' }));
      const sCum = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && msg.sessionId !== sid4);
      ws.send(JSON.stringify({ type: 'message', text: 'trigger codex cumulative usage', sessionId: sCum.sessionId, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /CODEX_CUMULATIVE_OK/.test(msg.text || ''));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sCum.sessionId && msg.willContinue === false);
      const cumulativeAborts = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'midrun_context_abort' && e.sessionId === sCum.sessionId.slice(0, 8));
      assert(cumulativeAborts.length === 0, 'Cumulative Codex usage must not trigger mid-run protection');

      // 5) 隐藏续跑反复遇到 P0：只允许预算内再次 compact，然后暂停。
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s5 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && ![sid1, sid2, sid3].includes(msg.sessionId));
      const sid5 = s5.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude midrun p0 loop', sessionId: sid5, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /连续 2 次自动压缩，续跑仍然超出上下文限制/.test(msg.message || ''));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid5 && msg.willContinue === false);
      const saved5 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid5}.json`), 'utf8'));
      if (saved5.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved5.claudeSessionId}.json`));
      assert((saved5.messages || []).filter((m) => m.role === 'user').length === 1, 'P0 replay must remain hidden');
      const spawns5 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid5.slice(0, 8));
      assert(spawns5.length === 5, `Expected run + 2 compact/replay pairs, got ${spawns5.length}`);

      // 6) 正常 exitCode=0 正文包含 context window 等短语时，不能误判为超限并触发 /compact。
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s6 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && ![sid1, sid2, sid3, sid5].includes(msg.sessionId));
      const sid6 = s6.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'explain context window prose', sessionId: sid6, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Normal prose discussing context window/.test(msg.text || ''));
      const done6 = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid6);
      assert(done6.willContinue === false, 'Exit 0 prose containing context window must not trigger auto-compact');
      const saved6 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid6}.json`), 'utf8'));
      if (saved6.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved6.claudeSessionId}.json`));
      const spawns6 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid6.slice(0, 8));
      assert(spawns6.length === 1, `Prose turn must spawn exactly once, got ${spawns6.length}`);

      // 7) Claude exitCode=0 但 result.is_error=true 时，必须仍触发 /compact -> replay，且重放不重复写入 user 消息。
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s7 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && ![sid1, sid2, sid3, sid5, sid6].includes(msg.sessionId));
      const sid7 = s7.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude result is_error limit', sessionId: sid7, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid7 && msg.willContinue === false);
      const saved7 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid7}.json`), 'utf8'));
      if (saved7.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved7.claudeSessionId}.json`));
      assert((saved7.messages || []).filter((m) => m.role === 'user').length === 1, 'Auto compact-replay must not duplicate user history');
      const spawns7 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid7.slice(0, 8));
      assert(spawns7.length === 3, `Expected run + compact + replay (3 spawns), got ${spawns7.length}`);

      // 8) Codex 正常 exitCode=0 正文包含 context window 等短语时，同样不能误判为超限并触发 /compact。
      ws.send(JSON.stringify({
        type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', taskMode: 'local', codexGateway: 'direct-apirouter',
      }));
      const s8 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex' && ![sid4, sCum.sessionId].includes(msg.sessionId));
      const sid8 = s8.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'explain codex context window prose', sessionId: sid8, mode: 'yolo', agent: 'codex' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /Normal Codex prose discussing context window/.test(msg.text || ''));
      const done8 = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid8);
      assert(done8.willContinue === false, 'Codex exit 0 prose containing context window must not trigger auto-compact');
      const spawns8 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid8.slice(0, 8));
      assert(spawns8.length === 1, `Codex prose turn must spawn exactly once, got ${spawns8.length}`);

      // 9) 普通轮次反复触发 P0 自动 compact-replay：最多重试 AUTO_COMPACT_MAX_RETRIES(2) 次后停止，且不重复写 user 历史。
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s9 = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'claude' && ![sid1, sid2, sid3, sid5, sid6, sid7].includes(msg.sessionId));
      const sid9 = s9.sessionId;
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude auto compact p0 loop', sessionId: sid9, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /连续 2 次自动压缩并重放仍超出上下文限制/.test(msg.message || ''));
      const done9 = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid9 && msg.willContinue === false);
      assert(done9.willContinue === false, 'Auto compact-replay cap must stop without continuing');
      const saved9 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid9}.json`), 'utf8'));
      if (saved9.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved9.claudeSessionId}.json`));
      assert((saved9.messages || []).filter((m) => m.role === 'user').length === 1, 'Auto compact-replay cap must not duplicate user history');
      const spawns9 = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid9.slice(0, 8));
      assert(spawns9.length === 5, `Expected run + 2 compact/replay pairs (5 spawns), got ${spawns9.length}`);

      // 10) Claude 原生 jsonl 同步与旧快照清洗：滤除运行中自动压缩噪声（[Request interrupted by user]、
      //     No response requested.、自动 /compact、隐藏续跑提示），同时保留 compact-summary 与真实手动中断/压缩。
      const cleanupSessionId = 'midrun-jsonl-cleanup-session';
      const cleanupClaudeId = 'midrun-jsonl-cleanup-claude';
      const cleanupCwd = path.join(tempRoot, 'cleanup-work');
      const cleanupProjectName = cleanupCwd.replace(/^\//, '-').replace(/\//g, '-');
      const cleanupProjectDir = path.join(homeDir, '.claude', 'projects', cleanupProjectName);
      mkdirp(cleanupCwd);
      mkdirp(cleanupProjectDir);
      const hiddenPrompt = '[系统提示：上一轮执行过程中因上下文接近窗口安全上限，cc-web 已在第 1 次安全边界暂停并完成了 /compact 上下文压缩。]\n\n请基于压缩摘要与当前工作区已落盘的真实状态，直接接着完成先前尚未收尾的工作，不要从头重复已经完成的步骤。\n\n原始任务要求：\nreal user prompt';
      fs.writeFileSync(path.join(cleanupProjectDir, `${cleanupClaudeId}.jsonl`), [
        JSON.stringify({ type: 'user', cwd: cleanupCwd, timestamp: '2026-11-27T01:00:00.000Z', message: { content: 'real user prompt' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T01:00:01.000Z', message: { content: [{ type: 'text', text: 'first half answer' }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:02.000Z', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T01:00:03.000Z', message: { content: [{ type: 'text', text: 'No response requested.' }] } }),
        JSON.stringify({ type: 'user', isCompactSummary: true, timestamp: '2026-11-27T01:00:04.000Z', message: { content: 'midrun summary body' } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:05.000Z', message: { content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:06.000Z', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:07.000Z', message: { content: hiddenPrompt } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T01:00:08.000Z', message: { content: [{ type: 'text', text: 'second half answer' }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:09.000Z', message: { content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:10.000Z', message: { content: '<local-command-stdout>Manual compact ok</local-command-stdout>' } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:11.000Z', message: { content: 'manual task' } }),
        JSON.stringify({ type: 'user', timestamp: '2026-11-27T01:00:12.000Z', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T01:00:13.000Z', message: { content: [{ type: 'text', text: 'No response requested.' }] } }),
      ].join('\n') + '\n');
      fs.writeFileSync(path.join(sessionsDir, `${cleanupSessionId}.json`), JSON.stringify({
        id: cleanupSessionId,
        agent: 'claude',
        title: 'real user prompt',
        cwd: cleanupCwd,
        importedFrom: cleanupProjectName,
        claudeSessionId: cleanupClaudeId,
        messages: [
          { role: 'user', content: 'real user prompt', attachments: [{ id: 'keep-att' }] },
          { role: 'assistant', content: 'first half answer', toolCalls: [], segments: [{ type: 'text', content: 'first half answer' }] },
          { role: 'user', content: '[Request interrupted by user]' },
          { role: 'assistant', content: 'No response requested.', toolCalls: [], segments: [{ type: 'text', content: 'No response requested.' }] },
          { role: 'system', kind: 'compact-summary', content: 'midrun summary body' },
          { role: 'user', kind: 'local-command', content: '', localCommand: { type: 'slash', command: '/compact', stdout: 'Compacted', stderr: '' } },
          { role: 'user', content: hiddenPrompt },
          { role: 'assistant', content: 'second half answer', toolCalls: [], segments: [{ type: 'text', content: 'second half answer' }] },
          { role: 'user', kind: 'local-command', content: '', localCommand: { type: 'slash', command: '/compact', stdout: 'Manual compact ok', stderr: '' } },
          { role: 'user', content: 'manual task' },
          { role: 'user', content: '[Request interrupted by user]' },
          { role: 'assistant', content: 'No response requested.', toolCalls: [], segments: [{ type: 'text', content: 'No response requested.' }] },
        ],
      }));
      ws.send(JSON.stringify({ type: 'load_session', sessionId: cleanupSessionId }));
      const cleanedInfo = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === cleanupSessionId);
      const cleanedMsgs = cleanedInfo.messages || [];
      assert(!cleanedMsgs.some((m) => (m.content || '').includes('cc-web 已在第 1 次安全边界暂停')),
        'Cleaned session must not contain leaked mid-run continuation prompt');
      assert(cleanedMsgs.filter((m) => m.kind === 'compact-summary').length === 1,
        'Cleaned session must preserve compact-summary card');
      assert(cleanedMsgs.filter((m) => m.kind === 'local-command' && m.localCommand?.command === '/compact').length === 1
        && cleanedMsgs.find((m) => m.kind === 'local-command')?.localCommand?.stdout === 'Manual compact ok',
        'Cleaned session must strip mid-run /compact card while keeping genuine manual /compact');
      assert(cleanedMsgs.filter((m) => m.content === '[Request interrupted by user]').length === 1
        && cleanedMsgs.filter((m) => m.content === 'No response requested.').length === 1,
        'Cleaned session must strip mid-run abort noise while keeping genuine manual user interrupt');
      assert(cleanedMsgs[0]?.attachments?.[0]?.id === 'keep-att',
        'Cleaning mid-run noise must preserve cc-web-only attachments on real messages');

      // 11) 空输出 /compact 的单次与两次运行中自动压缩：验证实际 WS 到达顺序
      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s11a = await nextMessage(messages, ws, (msg) => (
        msg.type === 'session_info' && msg.agent === 'claude'
        && ![sid1, sid2, sid3, sid5, sid6, sid7].includes(msg.sessionId)
      ));
      const sid11a = s11a.sessionId;
      const events11a = [];
      const listener11a = (buf) => {
        try { events11a.push(JSON.parse(String(buf))); } catch {}
      };
      ws.on('message', listener11a);
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude midrun empty compact', sessionId: sid11a, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid11a && msg.willContinue === false);
      ws.off('message', listener11a);
      const saved11a = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid11a}.json`), 'utf8'));
      if (saved11a.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved11a.claudeSessionId}.json`));
      const iHalfText = events11a.findIndex((e) => e.type === 'text_delta' && /MIDRUN_HALF_PROGRESS_TEXT/.test(e.text || ''));
      const iMidAbort = events11a.findIndex((e) => e.type === 'system_message' && /运行中上下文接近安全上限/.test(e.message || ''));
      const iDoneCont1 = events11a.findIndex((e) => e.type === 'done' && e.sessionId === sid11a && e.willContinue === true);
      const iBoundary = events11a.findIndex((e) => e.type === 'system_message' && /上下文已压缩/.test(e.message || ''));
      const iMidResume = events11a.findIndex((e) => e.type === 'system_message' && /运行中上下文压缩已完成/.test(e.message || ''));
      const iDoneCont2 = events11a.findIndex((e, idx) => idx > iDoneCont1 && e.type === 'done' && e.sessionId === sid11a && e.willContinue === true);
      const iContText = events11a.findIndex((e) => e.type === 'text_delta' && /MIDRUN_CONTINUATION_COMPLETED/.test(e.text || ''));
      const iFinalDone = events11a.findIndex((e) => e.type === 'done' && e.sessionId === sid11a && e.willContinue === false);
      assert(
        iHalfText >= 0 && iMidAbort > iHalfText && iDoneCont1 > iMidAbort
        && iBoundary > iDoneCont1 && iMidResume > iBoundary && iDoneCont2 > iMidResume
        && iContText > iDoneCont2 && iFinalDone > iContText,
        `Empty /compact mid-run WS sequence out of order: ${JSON.stringify({
          iHalfText, iMidAbort, iDoneCont1, iBoundary, iMidResume, iDoneCont2, iContText, iFinalDone,
        })}`,
      );
      assert(!events11a.some((e) => e.type === 'text_delta' && /Claude compact finished/.test(e.text || '')),
        'Empty compact fixture must not emit compact text_delta');

      ws.send(JSON.stringify({ type: 'new_session', agent: 'claude', cwd: workDir, mode: 'yolo', taskMode: 'local' }));
      const s11b = await nextMessage(messages, ws, (msg) => (
        msg.type === 'session_info' && msg.agent === 'claude'
        && ![sid1, sid2, sid3, sid5, sid6, sid7, sid11a].includes(msg.sessionId)
      ));
      const sid11b = s11b.sessionId;
      const events11b = [];
      const listener11b = (buf) => {
        try { events11b.push(JSON.parse(String(buf))); } catch {}
      };
      ws.on('message', listener11b);
      ws.send(JSON.stringify({ type: 'message', text: 'trigger claude midrun double empty compact', sessionId: sid11b, mode: 'yolo', agent: 'claude' }));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sid11b && msg.willContinue === false);
      ws.off('message', listener11b);
      const saved11b = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sid11b}.json`), 'utf8'));
      if (saved11b.claudeSessionId) mockStateFiles.push(path.join(os.tmpdir(), `cc-web-mock-claude-${saved11b.claudeSessionId}.json`));
      const abortIndices = events11b.map((e, idx) => (e.type === 'system_message' && /运行中上下文接近安全上限/.test(e.message || '') ? idx : -1)).filter((idx) => idx >= 0);
      const boundaryIndices = events11b.map((e, idx) => (e.type === 'system_message' && /上下文已压缩/.test(e.message || '') ? idx : -1)).filter((idx) => idx >= 0);
      const resumeIndices = events11b.map((e, idx) => (e.type === 'system_message' && /运行中上下文压缩已完成/.test(e.message || '') ? idx : -1)).filter((idx) => idx >= 0);
      assert(abortIndices.length === 2 && boundaryIndices.length === 2 && resumeIndices.length === 2,
        `Double mid-run empty compact must emit 2 sets of notices (got abort=${abortIndices.length}, boundary=${boundaryIndices.length}, resume=${resumeIndices.length})`);
      assert(abortIndices[0] < boundaryIndices[0] && boundaryIndices[0] < resumeIndices[0]
        && resumeIndices[0] < abortIndices[1] && abortIndices[1] < boundaryIndices[1] && boundaryIndices[1] < resumeIndices[1],
        'Double mid-run empty compact notices must strictly alternate round-by-round');
      const spawns11b = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((e) => e?.event === 'process_spawn' && e.sessionId === sid11b.slice(0, 8));
      assert(spawns11b.length === 5, `Double mid-run empty compact must spawn 5 times, got ${spawns11b.length}`);

      // 12) 纯图片原生解析不泄漏 _nativeImageCount，且重复文本错位时不猜挂附件
      const imgImportClaudeId = 'native-pure-image-import';
      const imgImportCwd = path.join(tempRoot, 'img-import-work');
      const imgImportProj = imgImportCwd.replace(/^\//, '-').replace(/\//g, '-');
      const imgImportDir = path.join(homeDir, '.claude', 'projects', imgImportProj);
      mkdirp(imgImportCwd);
      mkdirp(imgImportDir);
      fs.writeFileSync(path.join(imgImportDir, `${imgImportClaudeId}.jsonl`), [
        JSON.stringify({
          type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T02:00:00.000Z',
          message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] },
        }),
        JSON.stringify({
          type: 'assistant', timestamp: '2026-11-27T02:00:01.000Z',
          message: { content: [{ type: 'text', text: 'saw 1 image' }] },
        }),
        JSON.stringify({
          type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T02:00:02.000Z',
          message: {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BB==' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant', timestamp: '2026-11-27T02:00:03.000Z',
          message: { content: [{ type: 'text', text: 'saw 2 images' }] },
        }),
      ].join('\n') + '\n');
      ws.send(JSON.stringify({ type: 'import_native_session', sessionId: imgImportClaudeId, projectDir: imgImportProj }));
      const importedImgInfo = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.title === `${imgImportClaudeId.slice(0, 20)}(无用户对话)`);
      assert(importedImgInfo.messages?.[0]?.content === '[图片]' && importedImgInfo.messages?.[2]?.content === '[图片 ×2]',
        `Native pure-image import should label image counts (got ${JSON.stringify(importedImgInfo.messages)})`);
      assert((importedImgInfo.messages || []).every((m) => m._nativeImageCount === undefined),
        'Imported native messages must never leak _nativeImageCount');

      const dupAttachSessionId = 'dup-text-no-guess-session';
      const dupAttachClaudeId = 'dup-text-no-guess-claude';
      fs.writeFileSync(path.join(imgImportDir, `${dupAttachClaudeId}.jsonl`), [
        JSON.stringify({ type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T03:00:00.000Z', message: { content: '前置同步' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T03:00:01.000Z', message: { content: [{ type: 'text', text: 'a0' }] } }),
        JSON.stringify({ type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T03:00:02.000Z', message: { content: '继续' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T03:00:03.000Z', message: { content: [{ type: 'text', text: 'a1' }] } }),
        JSON.stringify({ type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T03:00:04.000Z', message: { content: '继续' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T03:00:05.000Z', message: { content: [{ type: 'text', text: 'a2' }] } }),
      ].join('\n') + '\n');
      fs.writeFileSync(path.join(sessionsDir, `${dupAttachSessionId}.json`), JSON.stringify({
        id: dupAttachSessionId,
        agent: 'claude',
        title: '继续',
        cwd: imgImportCwd,
        importedFrom: imgImportProj,
        claudeSessionId: dupAttachClaudeId,
        messages: [
          { role: 'user', content: '继续', attachments: [{ id: 'dup-att-1' }], timestamp: '2026-11-27T03:00:02.000Z' },
          { role: 'assistant', content: 'a1', toolCalls: [], segments: [{ type: 'text', content: 'a1' }] },
          { role: 'user', content: '继续', timestamp: '2026-11-27T03:00:04.000Z' },
          { role: 'assistant', content: 'a2', toolCalls: [], segments: [{ type: 'text', content: 'a2' }] },
        ],
      }));
      ws.send(JSON.stringify({ type: 'load_session', sessionId: dupAttachSessionId }));
      const dupLoaded = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === dupAttachSessionId);
      assert((dupLoaded.messages || []).every((m) => !m.attachments || m.attachments.length === 0),
        'Diverged duplicate-text history must not guess attachment ownership');

      // 13) 再次导入已有 Claude 会话时保留原有用户附件；重复文本但助手回复/时间/图片数不匹配时不误挂；尾部多出未落盘消息仍保留前面已对齐附件
      const reimportClaudeId = 'reimport-keep-att-claude';
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a27sAAAAASUVORK5CYII=';
      const uploadedImage = await uploadAttachment(port, token, {
        filename: 'reimport.png', mime: 'image/png', data: Buffer.from(png, 'base64'),
      });
      fs.writeFileSync(path.join(imgImportDir, `${reimportClaudeId}.jsonl`), [
        JSON.stringify({
          type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T04:00:00.000Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '看图排查' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant', timestamp: '2026-11-27T04:00:01.000Z',
          message: { content: [{ type: 'text', text: 'reimport reply' }] },
        }),
      ].join('\n') + '\n');
      const reimportExistingId = 'reimport-existing-session';
      fs.writeFileSync(path.join(sessionsDir, `${reimportExistingId}.json`), JSON.stringify({
        id: reimportExistingId,
        agent: 'claude',
        title: '看图排查',
        cwd: imgImportCwd,
        importedFrom: imgImportProj,
        claudeSessionId: reimportClaudeId,
        messages: [
          { role: 'user', content: '看图排查', attachments: [uploadedImage], timestamp: '2026-11-27T04:00:00.500Z' },
          { role: 'assistant', content: 'reimport reply', toolCalls: [], segments: [{ type: 'text', content: 'reimport reply' }] },
          { role: 'user', content: 'unsaved trailing prompt', timestamp: '2026-11-27T04:00:10.000Z' },
        ],
      }));
      ws.send(JSON.stringify({ type: 'import_native_session', sessionId: reimportClaudeId, projectDir: imgImportProj }));
      const reimportedInfo = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === reimportExistingId);
      const preserved = reimportedInfo.messages?.[0]?.attachments?.[0];
      assert(preserved?.id === uploadedImage.id && preserved.storageState === 'available',
        'Re-importing an existing Claude session must preserve aligned user attachments even with trailing unsaved turn');
      ws.send(JSON.stringify({ type: 'message', sessionId: reimportExistingId, text: 'resend preserved attachment', attachments: [preserved] }));
      await nextMessage(messages, ws, (msg) => msg.type === 'text_delta' && /\(1 image\): resend preserved attachment/.test(msg.text || ''));
      await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === reimportExistingId && !msg.willContinue);

      const midDupSessionId = 'mid-dup-insert-no-guess';
      const midDupClaudeId = 'mid-dup-insert-claude';
      fs.writeFileSync(path.join(imgImportDir, `${midDupClaudeId}.jsonl`), [
        JSON.stringify({ type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T05:00:00.000Z', message: { content: '继续' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T05:00:01.000Z', message: { content: [{ type: 'text', text: 'inserted reply' }] } }),
        JSON.stringify({ type: 'user', cwd: imgImportCwd, timestamp: '2026-11-27T05:00:05.000Z', message: { content: '继续' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-11-27T05:00:06.000Z', message: { content: [{ type: 'text', text: 'original reply' }] } }),
      ].join('\n') + '\n');
      fs.writeFileSync(path.join(sessionsDir, `${midDupSessionId}.json`), JSON.stringify({
        id: midDupSessionId,
        agent: 'claude',
        title: '继续',
        cwd: imgImportCwd,
        importedFrom: imgImportProj,
        claudeSessionId: midDupClaudeId,
        messages: [
          { role: 'user', content: '继续', attachments: [{ id: 'mid-dup-att' }] },
          { role: 'assistant', content: 'original reply', toolCalls: [], segments: [{ type: 'text', content: 'original reply' }] },
        ],
      }));
      ws.send(JSON.stringify({ type: 'load_session', sessionId: midDupSessionId }));
      const midDupLoaded = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === midDupSessionId);
      assert((midDupLoaded.messages || []).every((m) => !m.attachments || m.attachments.length === 0),
        'Duplicate-text history with mismatched assistant anchor must not attach onto inserted turn');

      ws.close();
    });
  } finally {
    for (const f of mockStateFiles) {
      try { fs.unlinkSync(f); } catch {}
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Mid-run context guard checks passed.');
}

async function testEmptyStreamBubbleCleanup() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const start = appSource.indexOf('  function hasStreamingBubbleContent(bubble) {');
  const end = appSource.indexOf('\n  // --- Rendering ---', start);
  assert(start >= 0 && end > start, 'Streaming bubble helpers must be extractable from public/app.js');
  const fnSource = appSource.slice(start, end);

  const runFinish = ({ text = '', hasTool = false, willContinue = false }) => {
    let adoptCount = 0;
    let removed = false;
    let idRemoved = false;
    const bubble = {
      textContent: text,
      querySelector: (sel) => (hasTool && sel.includes('.tool-call') ? {} : null),
    };
    const streamEl = {
      querySelector: (sel) => (sel === '.msg-bubble' ? bubble : null),
      querySelectorAll: () => [],
      removeAttribute: (attr) => { if (attr === 'id') idRemoved = true; },
      remove: () => { removed = true; },
    };
    const state = { virtStreamEl: streamEl, currentSessionId: 's1' };
    const fn = new Function('state', 'streamEl', 'willContinue', `
      let isGenerating = true;
      let queuedGenerationRestartSessionId = null;
      let pendingText = '';
      let currentSessionId = state.currentSessionId;
      let virtStreamEl = state.virtStreamEl;
      let virtItems = [];
      let stickToBottom = true;
      let streamingSegments = [];
      let pendingBackgroundTasks = [];
      const sendBtn = { hidden: true };
      const abortBtn = { hidden: false };
      const msgInput = { focus() {} };
      const messagesDiv = { querySelector: () => null };
      const activeToolCalls = new Map();
      const sessionGoalState = new Map();
      const document = {
        querySelectorAll: () => [],
        getElementById: (id) => (id === 'streaming-msg' ? streamEl : null),
        createElement: () => ({ className: '', innerHTML: '' }),
      };
      const setCurrentSessionRunningState = () => {};
      const flushRender = () => {};
      const appendBackgroundNote = () => {};
      const setMsgTimeText = () => {};
      const virtAttachStream = () => {};
      const virtAdoptStream = () => { if (virtStreamEl) { virtStreamEl = null; state.adopted++; } };
      const virtRebalance = () => {};
      const scrollToBottom = () => {};
      const updateGoalBar = () => {};
      const syncComposerAction = () => {};
      ${fnSource}
      finishGenerating('s1', { willContinue });
      state.virtStreamEl = virtStreamEl;
      state.isGenerating = isGenerating;
      state.queuedRestartId = queuedGenerationRestartSessionId;
      state.abortHidden = abortBtn.hidden;
    `);
    state.adopted = 0;
    fn(state, streamEl, willContinue);
    adoptCount = state.adopted;
    return {
      adoptCount,
      removed,
      idRemoved,
      virtStreamEl: state.virtStreamEl,
      isGenerating: state.isGenerating,
      queuedRestartId: state.queuedRestartId,
      abortHidden: state.abortHidden,
    };
  };

  const emptyRes = runFinish({ text: '   \n  ', hasTool: false });
  assert(emptyRes.removed === true && emptyRes.adoptCount === 0 && emptyRes.virtStreamEl === null,
    `Empty streaming bubble must be removed without adopting (got ${JSON.stringify(emptyRes)})`);

  const textRes = runFinish({ text: 'hello', hasTool: false });
  assert(textRes.removed === false && textRes.idRemoved === true && textRes.adoptCount === 1 && textRes.isGenerating === false && textRes.abortHidden === true,
    `Non-empty text streaming bubble must be adopted (got ${JSON.stringify(textRes)})`);

  const toolRes = runFinish({ text: '', hasTool: true });
  assert(toolRes.removed === false && toolRes.idRemoved === true && toolRes.adoptCount === 1,
    `Tool-only streaming bubble must be adopted (got ${JSON.stringify(toolRes)})`);

  const contTextRes = runFinish({ text: 'halfway', hasTool: false, willContinue: true });
  assert(contTextRes.removed === false && contTextRes.idRemoved === true && contTextRes.adoptCount === 1
    && contTextRes.isGenerating === true && contTextRes.queuedRestartId === 's1' && contTextRes.abortHidden === false,
    `willContinue=true must seal non-empty bubble while keeping generation active (got ${JSON.stringify(contTextRes)})`);

  const contEmptyRes = runFinish({ text: '  ', hasTool: false, willContinue: true });
  assert(contEmptyRes.removed === true && contEmptyRes.adoptCount === 0 && contEmptyRes.virtStreamEl === null
    && contEmptyRes.isGenerating === true && contEmptyRes.queuedRestartId === 's1',
    `willContinue=true must drop empty bubble while keeping generation active (got ${JSON.stringify(contEmptyRes)})`);

  // Verify persisted-count & DOM-index mapping ignores ephemeral system notices
  const virtCountStart = appSource.indexOf('  function virtItemCount() {');
  const virtCountEnd = appSource.indexOf('  function virtEnsureSpacers() {', virtCountStart);
  assert(virtCountStart >= 0 && virtCountEnd > virtCountStart, 'virtPersistedItemCount helpers must be extractable');
  const virtHelperSource = appSource.slice(virtCountStart, virtCountEnd);
  const virtCheck = new Function('items', `
    let virtItems = items;
    ${virtHelperSource}
    return {
      total: virtItemCount(),
      persisted: virtPersistedItemCount(),
      idx0: virtDomIndexForPersistedIndex(0),
      idx1: virtDomIndexForPersistedIndex(1),
      idx2: virtDomIndexForPersistedIndex(2),
      idx3: virtDomIndexForPersistedIndex(3),
    };
  `)( [
    { el: { dataset: {} } },
    { el: { dataset: { ephemeral: '1' } } },
    { el: { dataset: {} } },
    { el: { dataset: { ephemeral: '1' } } },
  ]);
  assert(virtCheck.total === 4 && virtCheck.persisted === 2 && virtCheck.idx0 === 0 && virtCheck.idx1 === 2 && virtCheck.idx2 === 4 && virtCheck.idx3 === 4,
    `Ephemeral items must not skew persisted count or replaceFrom mapping (got ${JSON.stringify(virtCheck)})`);

  console.log('Empty stream bubble cleanup checks passed.');
}

async function testPendingSpawnCancellation() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-pending-spawn-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(dir);
  const sessionId = 'pending-spawn-claude';
  const model = 'claude-test-route';
  fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify({
    id: sessionId, agent: 'claude', cwd: tempRoot, model, codexGateway: 'direct-apirouter', messages: [],
  }));

  let modelsResponse;
  const gateway = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      modelsResponse = res;
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(0, '127.0.0.1', resolve);
  });

  const port = await getFreePort();
  const password = 'PendingSpawn!234';
  try {
    await withServer({
      PORT: String(port), CC_WEB_PASSWORD: password, CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir, CC_WEB_LOGS_DIR: logsDir, HOME: homeDir,
      CLAUDE_PATH: MOCK_CLAUDE, APIROUTER_BASE_URL: `http://127.0.0.1:${gateway.address().port}/v1`,
    }, async () => {
      const { ws, messages } = await connectWs(port, password);
      const send = (type, fields = {}) => ws.send(JSON.stringify({ type, ...fields }));
      const load = () => {
        send('load_session', { sessionId });
        return nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
      };
      try {
        assert(!(await load()).isRunning, 'Unstarted session must be idle');
        send('message', { sessionId, text: 'cancel while validating the route' });
        await waitForCondition(() => !!modelsResponse, 'Claude route validation did not reach the mock gateway', 4000);
        assert((await load()).isRunning, 'Session must remain running while awaiting route validation');
        await nextMessage(messages, ws, (msg) => msg.type === 'resume_generating' && msg.sessionId === sessionId);

        send('message', { sessionId, text: 'do not start a second request' });
        await nextMessage(messages, ws, (msg) => msg.type === 'error' && /正在处理中/.test(msg.message || ''));
        send('abort');
        send('list_sessions');
        await nextMessage(messages, ws, (msg) => msg.type === 'session_list'
          && msg.sessions.some((item) => item.id === sessionId && item.isRunning));
        modelsResponse.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }));
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId && msg.willContinue === false);
        assert(!(await load()).isRunning, 'Cancelled session must return to idle');
        const saved = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
        const events = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8').trim().split('\n').map(JSON.parse);
        assert(saved.messages.length === 0 && !events.some((e) => e.event === 'process_spawn' && e.sessionId === sessionId.slice(0, 8)),
          'Cancelled route validation must not start Claude or save the cancelled prompt');
      } finally {
        ws.close();
      }
    });
  } finally {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Pending spawn cancellation checks passed.');
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
