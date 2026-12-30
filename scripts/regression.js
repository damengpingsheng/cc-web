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
const MOCK_AGY = path.join(REPO_DIR, 'scripts', 'mock-agy.js');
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
  createGatewayRouterClient,
} = require(path.join(REPO_DIR, 'lib', 'gateway-router-client.js'));
const {
  normalizeGateway,
  normalizeGatewayForAgent,
  gatewayParts,
  gatewayLabel,
  CLI_DEFAULT_GATEWAY,
  DEFAULT_NEW_SESSION_GATEWAYS,
  defaultNewSessionGateway,
} = require(path.join(REPO_DIR, 'lib', 'gateway-routing.js'));
const {
  calculateCacheHitRate,
  calculateOutputTokensPerSecond,
  createTurnStats,
  subtractAccumulatedValue,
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
  assert(subtractAccumulatedValue(1500, 500) === 1000,
    'Cumulative API duration must be reduced to the current-turn delta');
  assert(subtractAccumulatedValue(1500, null) === null,
    'Cumulative API duration without a baseline must stay unavailable');
  assert(subtractAccumulatedValue(500, 1000) === null,
    'Cumulative API duration that regressed must stay unavailable instead of going negative');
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
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2026-11-10',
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

  const startRows = [
    { request_id: 'start-1', startTime: '2026-11-09T16:30:00.000Z', model: 'openai/gpt-6-astra', spend: 1 },
    { request_id: 'start-2', startTime: '2026-11-09T18:30:00.000Z', model: 'openai/gpt-6-astra', spend: 2 },
    { request_id: 'start-3', startTime: '2026-11-09T16:30:00.000Z', model: 'openai/gpt-6.2-sol', spend: 5 },
  ];
  const startCollector = createUsageCollector({
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: startRows, total_pages: 1, total_is_capped: false }) }),
    cacheTtlMs: 0,
    nowProvider: () => new Date('2026-11-10T08:50:00Z'),
  });
  const startPayload = await startCollector.refresh({
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2026-11-10',
    monthlyStart: { 'gpt-*-astra': '2026-11-10 02:00' },
  });
  assert(startPayload.monthToDate.spend === 7, 'llmproxy monthlyStart must exclude matching rows before the start');
  assert(startPayload.history.spend === 8 && startPayload.today.spend === 8, 'llmproxy monthlyStart must not affect history or today');
  assert(startPayload.monthlyStart?.[0]?.match === 'gpt-*-astra' && startPayload.monthlyStart?.[0]?.start === '2026-11-10 02:00',
    'llmproxy payload must expose the effective monthlyStart rules');

  const rebuildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-llmproxy-start-'));
  const rebuildPath = path.join(rebuildRoot, 'usage.json');
  const rebuildRows = [
    { request_id: 'rebuild-1', startTime: '2026-11-09T20:00:00.000Z', model: 'anthropic/claude-opus-5-5', spend: 5 },
    { request_id: 'rebuild-2', startTime: '2026-11-10T08:40:00.000Z', model: 'anthropic/claude-opus-5-5', spend: 2 },
  ];
  const rebuildFetch = async (url) => {
    const parsed = new URL(url);
    const start = Date.parse(`${parsed.searchParams.get('start_date').replace(' ', 'T')}Z`);
    const end = Date.parse(`${parsed.searchParams.get('end_date').replace(' ', 'T')}Z`);
    const data = rebuildRows.filter((row) => {
      const at = Date.parse(row.startTime);
      return at >= start && at <= end;
    });
    return { ok: true, json: async () => ({ data, total_pages: 1, total_is_capped: false }) };
  };
  const rebuildBase = {
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2000-01-01',
  };
  const beforeRebuild = createUsageCollector({
    fetchImpl: rebuildFetch, cacheTtlMs: 0, snapshotPath: rebuildPath,
    nowProvider: () => new Date('2026-11-10T08:50:00Z'),
  });
  const beforeRebuildPayload = await beforeRebuild.refresh(rebuildBase);
  assert(beforeRebuildPayload.monthToDate.spend === 7, 'llmproxy snapshot fixture must start with the full month');
  const afterRebuild = createUsageCollector({
    fetchImpl: rebuildFetch, cacheTtlMs: 0, snapshotPath: rebuildPath,
    nowProvider: () => new Date('2026-11-10T08:50:00Z'),
  });
  const afterRebuildPayload = await afterRebuild.refresh({
    ...rebuildBase,
    monthlyStart: { 'claude-*': '2026-11-10 05:00' },
  });
  assert(afterRebuildPayload.monthToDate.spend === 2 && afterRebuildPayload.history.spend === 7,
    'changing monthlyStart must rebuild the month bucket without touching history');
  fs.rmSync(rebuildRoot, { recursive: true, force: true });

  let retryFetches = 0;
  const retryCollector = createUsageCollector({
    fetchImpl: async () => {
      retryFetches += 1;
      if (retryFetches === 1) throw new Error('temporary failure');
      return { ok: true, json: async () => ({ data: [], total_pages: 1, total_is_capped: false }) };
    },
    cacheTtlMs: 0,
    nowProvider: () => new Date('2026-11-10T08:50:00Z'),
  });
  const retryConfig = {
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    monthlyQuotaUsd: 2000, timezone: 'Asia/Shanghai', historyStart: '2026-11-10',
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

  // 1) High-traffic burst (>1500 rows in 6h) must never double-count; hourly deep reconcile picks up late rows.
  const burstRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-llmproxy-burst-'));
  const burstPath = path.join(burstRoot, 'usage.json');
  const burstTotal = 1750;
  const burstBaseMs = Date.parse('2026-12-17T08:00:00.000Z');
  const burstRows = Array.from({ length: burstTotal }, (_, idx) => ({
    request_id: `req-burst-${idx}`,
    startTime: new Date(burstBaseMs + idx * 5000).toISOString(),
    model: 'openai/gemini-4-carbon',
    spend: 0.1,
    prompt_tokens: 1000,
    completion_tokens: 100,
    total_tokens: 1100,
  }));
  let burstNowMs = burstBaseMs + burstTotal * 5000 + 60000;
  const burstCollector = createUsageCollector({
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const start = Date.parse(`${parsed.searchParams.get('start_date').replace(' ', 'T')}Z`);
      const end = Date.parse(`${parsed.searchParams.get('end_date').replace(' ', 'T')}Z`);
      const page = Number(parsed.searchParams.get('page') || '1');
      const pageSize = Number(parsed.searchParams.get('page_size') || '1000');
      const matching = burstRows.filter((row) => {
        const ts = Date.parse(row.startTime);
        return ts >= start && ts <= end;
      });
      const totalPages = Math.max(1, Math.ceil(matching.length / pageSize));
      const slice = matching.slice((page - 1) * pageSize, page * pageSize);
      return { ok: true, json: async () => ({ total_is_capped: false, total_pages: totalPages, data: slice }) };
    },
    cacheTtlMs: 0,
    snapshotPath: burstPath,
    nowProvider: () => new Date(burstNowMs),
  });
  const burstCfg = {
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    monthlyQuotaUsd: 1000, timezone: 'Asia/Shanghai', historyStart: '2026-12-17',
  };
  const burstFirst = await burstCollector.refresh(burstCfg, { force: true });
  assert(burstFirst.monthToDate.models[0].calls === burstTotal && Math.abs(burstFirst.monthToDate.spend - 175) < 1e-6,
    'llmproxy burst initial sync must count all 1750 rows accurately');
  for (let round = 0; round < 3; round += 1) {
    burstNowMs += 3 * 60 * 1000;
    const burstNext = await burstCollector.refresh(burstCfg, { force: true });
    assert(burstNext.monthToDate.models[0].calls === burstTotal && Math.abs(burstNext.monthToDate.spend - 175) < 1e-6,
      'llmproxy fast incremental polls must not recount rows when 6h overlap exceeds 1500 rows');
  }
  burstRows.push({
    request_id: 'req-burst-delayed',
    startTime: new Date(burstBaseMs + 30 * 60 * 1000).toISOString(),
    model: 'openai/gemini-4-carbon',
    spend: 2.5,
    prompt_tokens: 1000,
    completion_tokens: 100,
    total_tokens: 1100,
  });
  burstNowMs += 65 * 60 * 1000;
  const burstDeep = await burstCollector.refresh(burstCfg, { force: false });
  assert(burstDeep.monthToDate.models[0].calls === burstTotal + 1 && Math.abs(burstDeep.monthToDate.spend - 177.5) < 1e-6,
    'llmproxy hourly 6h deep reconcile must pick up delayed rows without recounting existing keys');
  fs.rmSync(burstRoot, { recursive: true, force: true });

  // 2) Auto-sync remote premium-budget resets & user quota + daily buckets targeted rebuild.
  const budgetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-llmproxy-budget-'));
  const budgetPath = path.join(budgetRoot, 'usage.json');
  let remoteResets = {
    gpt: '2026-12-03T11:18:00+00:00',
    claude: '2026-12-05T00:00:00+00:00',
    gemini: '2026-12-03T11:18:00+00:00',
  };
  let remoteLimit = 1000;
  const budgetRanges = [];
  const budgetRows = [
    { request_id: 'b-d20-astra', startTime: '2026-12-20T04:00:00.000Z', model: 'openai/gpt-6.3-astra', spend: 120, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    { request_id: 'b-d22-pre', startTime: '2026-12-22T01:00:00.000Z', model: 'anthropic/claude-opus-5-6', spend: 30, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    { request_id: 'b-d22-post', startTime: '2026-12-22T06:00:00.000Z', model: 'anthropic/claude-opus-5-6', spend: 40, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    { request_id: 'b-d25-opus', startTime: '2026-12-25T04:00:00.000Z', model: 'anthropic/claude-opus-5-6', spend: 80, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    { request_id: 'b-d29-astra', startTime: '2026-12-29T04:00:00.000Z', model: 'openai/gpt-6.3-astra', spend: 22, prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  ];
  let budgetNowIso = '2026-12-29T10:00:00.000Z';
  const budgetCollector = createUsageCollector({
    fetchImpl: async (url) => {
      if (String(url).includes('/api/premium-budget')) {
        return {
          ok: true,
          json: async () => ({
            month: '2026-12',
            limit_usd: 1000,
            models: [
              { model: 'gpt-*-astra' },
              { model: 'claude-fable-*' },
              { model: 'claude-opus-*' },
              { model: 'gemini-4-carbon' },
            ],
            channel_resets: remoteResets,
            users: [{ login: 'huxiaojie', limit_usd: remoteLimit }],
          }),
        };
      }
      const parsed = new URL(url);
      const startStr = parsed.searchParams.get('start_date');
      const endStr = parsed.searchParams.get('end_date');
      budgetRanges.push({ start: startStr, end: endStr });
      const start = Date.parse(`${startStr.replace(' ', 'T')}Z`);
      const end = Date.parse(`${endStr.replace(' ', 'T')}Z`);
      const matching = budgetRows.filter((row) => {
        const ts = Date.parse(row.startTime);
        return ts >= start && ts < end;
      });
      return { ok: true, json: async () => ({ total_is_capped: false, total_pages: 1, data: matching }) };
    },
    cacheTtlMs: 0,
    snapshotPath: budgetPath,
    nowProvider: () => new Date(budgetNowIso),
  });
  const budgetCfg = {
    enabled: true, baseUrl: 'https://llmproxy.example', authToken: 'test-token', endUser: 'huxiaojie',
    budgetApiUrl: 'https://xiaozhi.example/dashboard/api/premium-budget',
    monthlyQuotaUsd: 1000, timezone: 'Asia/Shanghai', historyStart: '2026-12-01',
    monthlyStart: {
      'gpt-*-astra': '2026-12-03 19:18',
      'gemini-4-carbon': '2026-12-03 19:18',
      'claude-fable-*': '2026-12-05 00:00',
      'claude-opus-*': '2026-12-05 00:00',
    },
  };
  const budgetFirst = await budgetCollector.refresh(budgetCfg, { force: true });
  assert(budgetFirst.monthToDate.spend === 292 && budgetFirst.history.spend === 292,
    'llmproxy initial sync must include pre-reset rows before remote reset');
  budgetRanges.length = 0;
  budgetNowIso = '2026-12-29T10:03:00.000Z';
  remoteResets = {
    gpt: '2026-12-29T02:34:30+00:00',
    claude: '2026-12-22T03:40:06+00:00',
    gemini: '2026-12-29T02:34:41+00:00',
  };
  remoteLimit = 1200;
  const budgetSecond = await budgetCollector.refresh(budgetCfg, { force: true });
  // b-d20-astra ($120) and b-d22-pre ($30) dropped from monthToDate -> 292 - 150 = 142; history stays 292.
  assert(budgetSecond.monthToDate.spend === 142 && budgetSecond.history.spend === 292,
    `llmproxy remote reset must drop pre-reset rows from monthToDate only (got month=${budgetSecond.monthToDate.spend}, history=${budgetSecond.history.spend})`);
  assert(budgetSecond.monthlyQuotaUsd === 1200, 'llmproxy remote sync must apply personal limit_usd');
  assert(budgetSecond.monthlyStart.some((rule) => rule.match === 'gpt-*-astra' && rule.start === '2026-12-29 10:34:30'),
    'llmproxy remote sync must expose synced channel reset timestamp');
  // Daily buckets rebuild only fetches incremental + boundary slices (22nd & 29th), far fewer than full month.
  assert(budgetRanges.length <= 3, `llmproxy daily bucket rebuild must fetch only incremental + boundary slices (got ${budgetRanges.length})`);
  fs.rmSync(budgetRoot, { recursive: true, force: true });

  const protocolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-llmproxy-protocol-'));
  const protocolConfigDir = path.join(protocolRoot, 'config');
  const protocolSessionsDir = path.join(protocolRoot, 'sessions');
  const protocolLogsDir = path.join(protocolRoot, 'logs');
  const protocolHomeDir = path.join(protocolRoot, 'home');
  for (const dir of [protocolConfigDir, protocolSessionsDir, protocolLogsDir, protocolHomeDir]) mkdirp(dir);
  let protocolFetchCount = 0;
  const protocolRow = {
    request_id: 'protocol-row-1',
    startTime: new Date().toISOString(), model: 'openai/protocol-model', spend: 1.25,
    total_tokens: 2000000, prompt_tokens: 1500000, completion_tokens: 500000,
  };
  const protocolMock = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname === '/spend/logs/v2') protocolFetchCount += 1;
    const startMs = Date.parse(`${(parsed.searchParams.get('start_date') || '').replace(' ', 'T')}Z`);
    const endMs = Date.parse(`${(parsed.searchParams.get('end_date') || '').replace(' ', 'T')}Z`);
    const rowMs = Date.parse(protocolRow.startTime);
    const inRange = (!Number.isFinite(startMs) || rowMs >= startMs)
      && (!Number.isFinite(endMs) || rowMs < endMs);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: inRange ? [protocolRow] : [],
      total_pages: 1,
      total_is_capped: false,
    }));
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

  // Multi-day ledger: Anthropic/OpenAI token semantics, gap checkpoint recovery, key isolation, subscription preservation.
  const ledgerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-apirouter-ledger-'));
  const ledgerPath = path.join(ledgerRoot, 'usage.json');
  let ledgerNowIso = '2026-12-27T12:00:00.000Z';
  let ledgerTotalUsed = 500000;
  let ledgerLogsFail = false;
  let ledgerLogs = [
    {
      request_id: 'r-d1-claude',
      type: 2,
      created_at: Math.floor(Date.parse('2026-12-27T02:00:00.000Z') / 1000),
      model_name: 'claude-opus-5-6',
      quota: 50000,
      prompt_tokens: 10,
      completion_tokens: 1000,
      other: JSON.stringify({
        usage_semantic: 'anthropic',
        cache_tokens: 90000,
        cache_write_tokens: 9990,
        subscription_plan_title: '标准版',
        subscription_total: 1000000,
        subscription_used: 50000,
        subscription_remain: 950000,
        billing_source: 'subscription',
      }),
    },
    {
      request_id: 'r-d1-gpt',
      type: 2,
      created_at: Math.floor(Date.parse('2026-12-27T03:00:00.000Z') / 1000),
      model_name: 'gpt-6.3-astra',
      quota: 50000,
      prompt_tokens: 200000,
      completion_tokens: 5000,
      other: JSON.stringify({ cache_tokens: 150000 }),
    },
    {
      request_id: 'r-d1-err',
      type: 5,
      created_at: Math.floor(Date.parse('2026-12-27T03:05:00.000Z') / 1000),
      model_name: 'claude-opus-5-6',
      quota: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      other: JSON.stringify({ error_code: 'api_error' }),
    },
  ];
  const ledgerCollector = createApirouterUsageCollector({
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/status') {
        return {
          ok: true,
          json: async () => ({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 7.0 } }),
        };
      }
      if (parsed.pathname === '/api/usage/token/') {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              object: 'token_usage',
              name: 'auto_group',
              unlimited_quota: true,
              total_available: 0,
              total_granted: 0,
              total_used: ledgerTotalUsed,
              user_quota: { total_available: 100000, total_used: ledgerTotalUsed },
            },
          }),
        };
      }
      if (ledgerLogsFail) throw new Error('temporary log failure');
      return { ok: true, json: async () => ({ success: true, data: ledgerLogs }) };
    },
    cacheTtlMs: 0,
    snapshotPath: ledgerPath,
    nowProvider: () => new Date(ledgerNowIso),
    logBatchCap: 4,
  });
  const ledgerCfg = { enabled: true, baseUrl: 'https://apirouter.example', authToken: 'sk-key-a', timezone: 'Asia/Shanghai' };
  const day1 = await ledgerCollector.refresh(ledgerCfg, { force: true });
  assert(day1.today.calls === 2 && close(day1.today.spend, 1.4), 'APIRouter ledger must aggregate consume rows and exclude error rows');
  assert(day1.today.promptTokens === 300000 && day1.today.completionTokens === 6000 && day1.today.totalTokens === 306000,
    'APIRouter ledger must normalize Anthropic and OpenAI prompt/cache token semantics');
  assert(day1.today.cacheReadTokens === 240000 && day1.today.cacheWriteTokens === 9990,
    'APIRouter ledger must separate cache read and write tokens');
  assert(day1.today.spendSource === 'logs' && day1.last3Days.isComplete && day1.last7Days.isComplete,
    'APIRouter ledger must mark complete periods when batch is below cap');

  // Failed log poll must preserve previous subscription instead of clearing it.
  ledgerLogsFail = true;
  const preservedSub = await ledgerCollector.refresh(ledgerCfg, { force: true });
  assert(preservedSub.subscription?.title === '标准版', 'APIRouter log failure must preserve previously observed subscription');
  ledgerLogsFail = false;

  // Simulate Day 3 gap (> cap) and verify checkpoint delta recovery: 900000 - 400000 = 500000 -> ¥7.00.
  ledgerNowIso = '2026-12-29T10:00:00.000Z';
  ledgerTotalUsed = 900000;
  ledgerLogs = [6, 7, 8, 9].map((hour, idx) => ({
    request_id: `r-d3-${idx}`,
    type: 2,
    created_at: Math.floor(Date.parse(`2026-12-29T0${hour}:00:00.000Z`) / 1000),
    model_name: 'gpt-6.3-astra',
    quota: 25000,
    prompt_tokens: 50000,
    completion_tokens: 1000,
    other: '{}',
  }));
  const day3 = await ledgerCollector.refresh(ledgerCfg, { force: true });
  assert(day3.last3Days.hasLogGap === true && day3.last3Days.spendSource === 'checkpoint' && close(day3.last3Days.spend, 7.0),
    'APIRouter ledger must recover offline gap spend via total_used checkpoint delta');

  // Switching API key resets ledger cleanly without leaking previous key data.
  ledgerLogs = [];
  ledgerTotalUsed = 0;
  const switchedKey = await ledgerCollector.refresh({ ...ledgerCfg, authToken: 'sk-key-b' }, { force: true });
  assert(switchedKey.last3Days.calls === 0 && switchedKey.last3Days.spend === 0,
    'Switching APIRouter API key must isolate and reset the local ledger');
  fs.rmSync(ledgerRoot, { recursive: true, force: true });
  console.log('APIRouter usage checks passed.');
}

function testGatewayEnv() {
  const parsed = parseEnvFile([
    'export APIROUTER_BASE_URL="https://apirouter.example/v1"',
    'export APIROUTER_API_KEY="apirouter-key"',
    'export LLMPROXY_BASE_URL="https://llmproxy.example/v1"',
    'export LLMPROXY_API_KEY="llmproxy-key"',
    'export MM_MAGPIE_BASE_URL="https://mm.example/v1"',
    'export MM_MAGPIE_API_KEY="mm-magpie-key"',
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
    'export MM_MAGPIE_BASE_URL="https://mm.example/v1"',
    'export MM_MAGPIE_API_KEY="mm-magpie-key"',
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
  assert(JSON.stringify(resolver.resolveGateway('mm_magpie')) === JSON.stringify({
    baseUrl: 'https://mm.example/v1',
    apiKey: 'mm-magpie-key',
  }), 'MM Magpie runtime must use only MM_MAGPIE_* variables');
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
  assert(scopedResolver.resolveAnthropicGateway('mm_magpie').baseUrl === 'https://mm.example', 'MM Magpie Anthropic runtime must strip /v1 from its own base URL');
  assert(scopedResolver.resolveAnthropicGateway('mm_magpie').authToken === 'mm-magpie-key', 'MM Magpie Anthropic runtime must use its own key');
  console.log('Gateway environment checks passed.');
}

function testGatewayRouting() {
  const expected = [
    ['direct-apirouter', 'direct', 'apirouter'],
    ['direct-llmproxy', 'direct', 'llmproxy'],
    ['direct-mm_magpie', 'direct', 'mm_magpie'],
  ];
  for (const [id, transport, upstream] of expected) {
    assert(JSON.stringify(gatewayParts(id)) === JSON.stringify({ gateway: id, transport, upstream }), `Route ${id} must split correctly`);
    assert(normalizeGateway(id) === id, `Route ${id} must survive normalization`);
  }
  assert(normalizeGateway('apirouter') === 'direct-apirouter', 'Legacy apirouter must map to direct-apirouter');
  assert(normalizeGateway('localproxy') === 'direct-apirouter', 'Legacy localproxy must map to direct-apirouter');
  assert(normalizeGateway('proxy-apirouter') === 'direct-apirouter', 'Legacy proxy-apirouter must map to direct-apirouter');
  assert(normalizeGateway('proxy-llmproxy') === 'direct-llmproxy', 'Legacy proxy-llmproxy must map to direct-llmproxy');
  assert(normalizeGateway('proxy-mm_magpie') === 'direct-mm_magpie', 'Legacy proxy-mm_magpie must map to direct-mm_magpie');
  assert(defaultNewSessionGateway('claude') === 'direct-llmproxy',
    'New Claude sessions must default to direct llmproxy');
  assert(defaultNewSessionGateway('codex') === 'direct-llmproxy',
    'New Codex sessions must default to direct llmproxy');
  assert(defaultNewSessionGateway('agy') === '',
    'New Antigravity sessions must default to the CLI default (empty gateway)');

  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const start = appSource.indexOf('  const DEFAULT_NEW_SESSION_GATEWAYS');
  const end = appSource.indexOf('  function defaultNewSessionGateway', start);
  assert(start >= 0 && end > start, 'Browser new-session gateway defaults must be extractable from public/app.js');
  const browserDefaults = new Function(`${appSource.slice(start, end)}\nreturn DEFAULT_NEW_SESSION_GATEWAYS;`)();
  assert(JSON.stringify(browserDefaults) === JSON.stringify(DEFAULT_NEW_SESSION_GATEWAYS),
    'Browser and server new-session gateway defaults must stay aligned');
  assert((appSource.match(/gatewayOptionsHtml\(defaultNewSessionGateway\(targetAgent\),\s*targetAgent\)/g) || []).length === 1,
    'New-session gateway select must use the agent-specific default and filter');
  console.log('Gateway routing checks passed.');
}

function testAntigravityRuntimeErrorClassification() {
  const source = fs.readFileSync(path.join(REPO_DIR, 'server.js'), 'utf8');
  const start = source.indexOf('function classifyAgyRuntimeError(');
  const end = source.indexOf('\nfunction formatRuntimeError(', start);
  assert(start >= 0 && end > start, 'Could not locate Antigravity runtime error classifier');
  const classify = new Function('gatewayLabel', `${source.slice(start, end)}\nreturn classifyAgyRuntimeError;`)(gatewayLabel);

  const disabled = 'Forbidden: Antigravity Native (local agy CLI): {"message":"agy bridge: Google has disabled '
    + 'this account\'s access to Antigravity for violating the Terms of Service (HTTP 403)"}';
  const disabledMessage = classify(disabled, 'direct-mm_magpie');
  assert(/上游账号不可用/.test(disabledMessage)
    && /mm_magpie/.test(disabledMessage)
    && !/直连/.test(disabledMessage)
    && /Google 禁用/.test(disabledMessage),
  `A disabled upstream Antigravity account must be named explicitly (got ${disabledMessage})`);
  assert(!/(?:请检查|请确认).*API Key/.test(disabledMessage),
    `A disabled upstream account must not blame the cc-web API key (got ${disabledMessage})`);

  const quota = 'litellm.RateLimitError: Antigravity account quota exhausted (quota_gate) HTTP 403';
  const quotaMessage = classify(quota, 'direct-mm_magpie');
  assert(/额度或速率限制/.test(quotaMessage),
    `Quota must be classified before generic 403 (got ${quotaMessage})`);

  const unauthorized = 'HTTP 401 authentication failed: invalid API key';
  const unauthorizedMessage = classify(unauthorized, 'direct-mm_magpie');
  assert(/网关鉴权失败/.test(unauthorizedMessage)
    && /mm_magpie/.test(unauthorizedMessage)
    && !/直连/.test(unauthorizedMessage)
    && /该网关对应的 API Key/.test(unauthorizedMessage),
  `A real 401 must identify the selected gateway key (got ${unauthorizedMessage})`);
  assert(!/antigravity\.env/.test(unauthorizedMessage),
    `A selected gateway error must not point at antigravity.env (got ${unauthorizedMessage})`);

  const genericForbidden = 'Forbidden: quota permission denied by policy';
  const genericMessage = classify(genericForbidden, 'direct-mm_magpie');
  assert(/额度或速率限制/.test(genericMessage),
    `Quota wording must retain quota classification (got ${genericMessage})`);
  const forbidden = classify('Forbidden: HTTP 403 permission_error', 'direct-mm_magpie');
  assert(/HTTP 403/.test(forbidden) && /模型权限或上游账号状态/.test(forbidden),
    `A generic 403 must be an upstream permission failure, not an API key failure (got ${forbidden})`);
  assert(!/(?:请检查|请确认).*API Key/.test(forbidden),
    `A generic 403 must not blame the API key (got ${forbidden})`);

  console.log('Antigravity runtime error classification checks passed.');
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
      : upstream === 'mm_magpie'
        ? { baseUrl: 'https://mm.example/v1', apiKey: 'mm-magpie-key' }
        : { baseUrl: 'https://apirouter.example/v1', apiKey: 'apirouter-key' },
    resolveAnthropicGateway: (upstream) => upstream === 'llmproxy'
      ? { baseUrl: 'https://llmproxy.example', authToken: 'llmproxy-token' }
      : upstream === 'mm_magpie'
        ? { baseUrl: 'https://mm.example', authToken: 'mm-magpie-token' }
        : { baseUrl: 'https://apirouter.example', authToken: 'apirouter-token' },
    gatewayParts,
    CLAUDE_PATH: '', CODEX_PATH: '', MODEL_MAP: {},
    loadModelConfig: () => ({}), applyCustomTemplateToSettings: () => {},
    loadCodexConfig: () => ({ gateway: 'direct-apirouter' }),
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
  assert(providerOverride.includes('base_url="https://llmproxy.example/v1"'), 'Codex legacy proxy-llmproxy route must connect directly to llmproxy');
  assert(providerOverride.includes('env_key="LLMPROXY_API_KEY"'),
    'Codex llmproxy route must read the route-specific key, not the shared OPENAI_API_KEY');
  assert(providerOverride.includes('env_http_headers={"X-LiteLLM-End-User-Id"="CODEX_LITELLM_END_USER_ID",'),
    'Codex provider must send the LiteLLM end-user header from the injected environment');
  assert(providerOverride.includes('"X-Client-Hostname"="CODEX_CLIENT_HOSTNAME"}'),
    'Codex provider must send the client hostname from the injected environment');
  assert(providerOverride.includes('capabilities={remote_compaction="unsupported"}'),
    'Codex gateway provider must disable remote compaction: name="OpenAI" would otherwise trigger compaction_trigger');
  assert(spec.env.CODEX_LITELLM_END_USER_ID === 'huxiaojie', 'Codex child process must receive the end-user environment');
  assert(spec.env.CODEX_CLIENT_HOSTNAME === 'test-host', 'Codex child process must receive the client-hostname environment');
  assert(spec.codexProvider === 'ccweb_gateway', 'A new Codex thread must use the ccweb_gateway provider identity');

  const direct = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'direct-apirouter',
  });
  const directProvider = direct.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(directProvider.includes('base_url="https://apirouter.example/v1"'), 'Codex direct route must use apirouter directly');
  assert(directProvider.includes('env_key="APIROUTER_API_KEY"'),
    'Codex apirouter route must read APIROUTER_API_KEY even when the CLI wrapper reloads shared env');

  const legacyProxyApiRouter = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'proxy-apirouter',
  });
  const legacyProxyApiRouterProvider = legacyProxyApiRouter.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(legacyProxyApiRouterProvider.includes('base_url="https://apirouter.example/v1"')
    && legacyProxyApiRouterProvider.includes('env_key="APIROUTER_API_KEY"'),
  'Codex legacy proxy-apirouter threads must connect directly to APIRouter with its route-specific key');

  const directLlmproxy = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'direct-llmproxy',
  });
  const directLlmproxyProvider = directLlmproxy.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(directLlmproxyProvider.includes('base_url="https://llmproxy.example/v1"')
    && directLlmproxyProvider.includes('env_key="LLMPROXY_API_KEY"'),
  'Codex direct-llmproxy threads must use the LLMProxy base URL and route-specific key');

  const directMmMagpie = runtime.buildCodexSpawnSpec({
    model: 'gpt-6.2-sol', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'direct-mm_magpie',
  });
  const directMmMagpieProvider = directMmMagpie.args.find((arg) => arg.startsWith('model_providers.ccweb_gateway={'));
  assert(directMmMagpieProvider.includes('base_url="https://mm.example/v1"')
    && directMmMagpieProvider.includes('env_key="MM_MAGPIE_API_KEY"'),
  'Codex direct-mm_magpie threads must use the MM Magpie base URL and route-specific key');

  runtimeThreadId = 'legacy-localproxy-thread';
  const resumedProxy = runtime.buildCodexSpawnSpec({
    model: 'gpt-6-astra', permissionMode: 'yolo', cwd: '/tmp',
    codexThreadId: runtimeThreadId, codexProvider: 'localproxy', codexGateway: 'proxy-llmproxy',
  });
  assert(resumedProxy.args.includes('model_provider="localproxy"'),
    'Resuming a historical Codex thread must preserve its provider identity');
  const resumedProxyOverride = resumedProxy.args.find((arg) => arg.startsWith('model_providers.localproxy={'));
  assert(resumedProxyOverride?.includes('base_url="https://llmproxy.example/v1"'),
    'A resumed thread must connect directly to the selected route base URL under its historical provider');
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

  const claudeLegacyProxySettingsPath = '/tmp/cc-web-claude-proxy-settings.json';
  const claudeLegacyProxy = runtime.buildClaudeSpawnSpec(
    { model: 'claude-opus', permissionMode: 'yolo', cwd: '/tmp', codexGateway: 'proxy-apirouter' },
    { settingsPath: claudeLegacyProxySettingsPath },
  );
  assert(claudeLegacyProxy.env.ANTHROPIC_BASE_URL === 'https://apirouter.example', 'Claude legacy proxy route must connect directly to apirouter');
  assert(claudeLegacyProxy.env.ANTHROPIC_AUTH_TOKEN === 'apirouter-token', 'Claude route must use the selected upstream token');
  assert(claudeLegacyProxy.args[claudeLegacyProxy.args.indexOf('--settings') + 1] === claudeLegacyProxySettingsPath,
    'Claude --settings must reference a private file instead of embedding credentials in argv');
  assert(!claudeLegacyProxy.args.join(' ').includes('apirouter-token'),
    'Claude auth token must never be exposed through process arguments or spawn logs');
  const claudeLegacyProxySettings = claudeLegacyProxy.settingsEnv;
  assert(claudeLegacyProxySettings.ANTHROPIC_BASE_URL === 'https://apirouter.example',
    'Claude settings must override the wrapper login environment base URL');
  assert(claudeLegacyProxySettings.ANTHROPIC_AUTH_TOKEN === 'apirouter-token',
    'Claude settings must override the wrapper login environment token');
  assert(claudeLegacyProxySettings.ANTHROPIC_CUSTOM_HEADERS.includes('X-LiteLLM-End-User-Id: huxiaojie'),
    'Claude route settings must preserve the LiteLLM end-user header');
  assert(claudeLegacyProxySettings.ANTHROPIC_CUSTOM_HEADERS.includes('X-Client-Hostname: test-host'),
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
  const gateways = ['direct-apirouter', 'direct-llmproxy', 'direct-mm_magpie'];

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
      MM_MAGPIE_BASE_URL: 'https://mm.example/v1',
      MM_MAGPIE_API_KEY: 'mm-magpie-key',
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
        'direct-apirouter': 'https://apirouter.example/v1',
        'direct-llmproxy': 'https://llmproxy.example/v1',
        'direct-mm_magpie': 'https://mm.example/v1',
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
      assert(legacySpawn.args.includes('base_url="https://llmproxy.example/v1"'),
        'Legacy resume must connect directly to the normalized gateway route');

      pages[0].ws.send(JSON.stringify({
        type: 'set_session_gateway', sessionId: legacySessionId, gateway: 'direct-apirouter',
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
      assert(switchedSpawn?.args.includes('base_url="https://apirouter.example/v1"'),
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
  const formatUsageMillions = (value) => {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return '--';
    return `${(amount / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}M`;
  };
  const helpers = new Function('formatUsageMillions', `${source.slice(start, end)}; return { formatApirouterAmount, formatApirouterPeriodSummary, formatApirouterPeriodNote };`)(formatUsageMillions);
  const formatAmount = helpers.formatApirouterAmount;
  assert(formatAmount(null, { currencySymbol: '¥' }) === '--', 'Missing APIRouter amounts must not render as zero');
  assert(formatAmount(undefined, { currencySymbol: '¥' }) === '--', 'Undefined APIRouter amounts must render as unavailable');
  assert(formatAmount(12.5, { currencySymbol: '¥' }) === '¥12.50', 'APIRouter currency amounts must use the configured symbol');
  assert(formatAmount(1250, { currency: 'TOKENS' }) === '1,250 tokens', 'APIRouter token quotas must render as token counts');
  const summaryWithWrite = helpers.formatApirouterPeriodSummary({
    spend: 7, totalTokens: 306000, promptTokens: 300000, completionTokens: 6000,
    cacheReadTokens: 240000, cacheWriteTokens: 10000,
  }, { currencySymbol: '¥' });
  assert(summaryWithWrite.includes('¥7.00') && summaryWithWrite.includes('缓存读 0.24M / 写 0.01M'),
    `APIRouter period summary must include cache read/write breakdown (got ${summaryWithWrite})`);
  assert(helpers.formatApirouterPeriodNote({ spendSource: 'checkpoint', isComplete: true, hasLogGap: true }).includes('累计差值补齐'),
    'APIRouter checkpoint note must explain spend delta recovery');
  assert(helpers.formatApirouterPeriodNote({ spendSource: 'logs_partial', isComplete: false, hasLogGap: false, coveredDays: 2, windowDays: 7 }).includes('2/7 天'),
    'APIRouter partial note must show covered days');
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
    buildContextUsagePayload,
    canSyncClaudeSnapshot,
    estimateClaudeContextUsage,
    estimateMessageBytes,
    extractAgyStepContextTokens,
    inspectClaudeTranscriptContext,
    inspectCodexRolloutContext,
    isOneMillionContext,
    parseAgyAutoCompactOverride,
    resolveAgyEffectiveWindowTokens,
    resolveClaudeWindowTokens,
    shouldPreemptiveCompact,
    sumUsageTokens,
  } = require('../lib/context-usage');
  const {
    createAgyAcpClient,
    getAgyConversationDbStamp,
    locateAgyConversationDb,
    readProcessEnvVar,
    resolveAgyProcessAutoCompactOverride,
  } = require('../lib/agy-acp');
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

  // Codex rollout context inspection (including stopping at compacted boundary)
  const codexRolloutPath = path.join(tempDir, 'codex-rollout.jsonl');
  fs.writeFileSync(codexRolloutPath, [
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 180000, cached_input_tokens: 120000, output_tokens: 500 },
          model_context_window: 258400,
        },
      },
    }),
    JSON.stringify({ type: 'compacted', payload: { message: 'summary' } }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 24500, cached_input_tokens: 12000, output_tokens: 300 },
          model_context_window: 258400,
        },
      },
    }),
    '',
  ].join('\n'));
  const codexSnap = inspectCodexRolloutContext(codexRolloutPath);
  assert(codexSnap?.usageTokens === 24500 && codexSnap?.windowTokens === 258400,
    `inspectCodexRolloutContext must read post-compact last_token_usage and model_context_window (got ${JSON.stringify(codexSnap)})`);

  const codexJustCompactedPath = path.join(tempDir, 'codex-just-compacted.jsonl');
  fs.writeFileSync(codexJustCompactedPath, [
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 190000 }, model_context_window: 258400 },
      },
    }),
    JSON.stringify({ type: 'compacted', payload: { message: 'summary' } }),
    '',
  ].join('\n'));
  assert(inspectCodexRolloutContext(codexJustCompactedPath) === null,
    'inspectCodexRolloutContext must stop at compacted boundary instead of leaking pre-compact tokens');
  assert(inspectCodexRolloutContext(path.join(tempDir, 'missing-codex.jsonl')) === null,
    'inspectCodexRolloutContext must return null for missing rollout');

  // AGY step_update context token extraction & unified payload
  assert(extractAgyStepContextTokens({
    step_type: 'agent_response',
    usage: { input_tokens: 3303, cache_read_tokens: 121479, output_tokens: 3548 },
  }) === 128330, 'extractAgyStepContextTokens must sum input + cache_read + output for agent_response');
  assert(extractAgyStepContextTokens({
    step_type: 'agent_response',
    usage: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 },
  }) === null, 'extractAgyStepContextTokens must skip all-zero placeholder steps');
  assert(extractAgyStepContextTokens({
    step_type: 'checkpoint',
    usage: { input_tokens: 5000, cache_read_tokens: 1000, output_tokens: 100 },
  }) === null, 'extractAgyStepContextTokens must ignore non-agent_response steps');
  assert(resolveClaudeWindowTokens('claude-opus-4-6[1m]', '', null) === 1_000_000, '1M window resolution');
  assert(resolveClaudeWindowTokens('claude-opus-4-6[1m]', '1', null) === 200_000, 'disable1m window resolution');
  const payload = buildContextUsagePayload({ agent: 'agy', usedTokens: 141609, windowTokens: 1048576, source: 'agy_acp' });
  assert(payload.percent === 13.5 && payload.usedTokens === 141609 && payload.windowTokens === 1048576,
    `buildContextUsagePayload percent mismatch: ${JSON.stringify(payload)}`);
  const noWinPayload = buildContextUsagePayload({ agent: 'agy', usedTokens: 5250, windowTokens: null, source: 'agy_live' });
  assert(noWinPayload.percent === null && noWinPayload.usedTokens === 5250,
    'buildContextUsagePayload without window must keep usedTokens and null percent');

  // AGY_CLI_AUTO_COMPACT_OVERRIDE parsing & effective window resolution
  assert(parseAgyAutoCompactOverride('512000', 1048576) === 512000, 'raw token override');
  assert(parseAgyAutoCompactOverride('800K', 1048576) === 800000, 'K suffix override');
  assert(parseAgyAutoCompactOverride('0.5M', 1048576) === 500000, 'M suffix override');
  assert(parseAgyAutoCompactOverride('50%', 1048576) === 524288, 'percentage override');
  assert(parseAgyAutoCompactOverride('50%', null) === null, 'percentage override requires model window');
  assert(parseAgyAutoCompactOverride('900K', 512000) === 512000, 'override must clamp to model window');
  assert(parseAgyAutoCompactOverride('0', 1048576) === null && parseAgyAutoCompactOverride('120%', 1048576) === null,
    'invalid overrides must return null');
  const effWithOverride = resolveAgyEffectiveWindowTokens({ modelWindowTokens: 1048576, autoCompactOverride: '512000' });
  assert(effWithOverride.windowTokens === 512000 && effWithOverride.modelWindowTokens === 1048576 && effWithOverride.isOverridden,
    `effective window with override mismatch: ${JSON.stringify(effWithOverride)}`);
  const effNoOverride = resolveAgyEffectiveWindowTokens({ modelWindowTokens: 1048576, autoCompactOverride: null });
  assert(effNoOverride.windowTokens === 1048576 && !effNoOverride.isOverridden,
    `effective window without override mismatch: ${JSON.stringify(effNoOverride)}`);
  const selfMissingEnv = readProcessEnvVar(process.pid, 'CC_WEB_DEFINITELY_UNSET_ENV_VAR_XYZ');
  if (process.platform === 'linux') {
    assert(selfMissingEnv && selfMissingEnv.found === false && selfMissingEnv.value === null,
      `readProcessEnvVar on Linux must report found:false for unset var (got ${JSON.stringify(selfMissingEnv)})`);
  }
  assert(readProcessEnvVar(999999999, 'PATH') === null, 'readProcessEnvVar must return null for non-existent pid');
  assert(resolveAgyProcessAutoCompactOverride(999999999, { AGY_CLI_AUTO_COMPACT_OVERRIDE: '400K' }) === '400K',
    'resolveAgyProcessAutoCompactOverride must fall back to fallbackEnv when /proc is unreadable');

  // AGY conversation db locator, WAL stamp change detection, and ACP client
  const agyConvDir = path.join(tempDir, 'agy-convs');
  mkdirp(agyConvDir);
  const convId = '11111111-2222-3333-4444-555555555555';
  const dbPath = path.join(agyConvDir, `${convId}.db`);
  fs.writeFileSync(dbPath, 'sqlite-mock');
  assert(locateAgyConversationDb(convId, agyConvDir) === dbPath, 'locateAgyConversationDb must find valid db');
  assert(locateAgyConversationDb('../escape', agyConvDir) === null, 'locateAgyConversationDb must reject path traversal');
  const stamp1 = getAgyConversationDbStamp(convId, agyConvDir);
  fs.writeFileSync(`${dbPath}-wal`, 'wal-delta');
  const stamp2 = getAgyConversationDbStamp(convId, agyConvDir);
  assert(stamp1 && stamp2 && stamp1 !== stamp2, 'getAgyConversationDbStamp must change when WAL updates');

  const acpProbeLog = path.join(tempDir, 'acp-unit.log');
  const acpClient = createAgyAcpClient({
    agyPath: MOCK_AGY,
    getEnv: () => ({
      ...process.env,
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '',
      MOCK_AGY_ACP_USED: '141609',
      MOCK_AGY_ACP_SIZE: '1048576',
      MOCK_AGY_ACP_LOG: acpProbeLog,
    }),
    setModelRetryDelaysMs: [0],
    drainTimeoutMs: 50,
    idleTimeoutMs: 5000,
  });
  try {
    const [p1, p2] = await Promise.all([
      acpClient.probeContextUsage({ conversationId: convId, model: 'gemini-4-hydrogen-medium', cwd: tempDir }),
      acpClient.probeContextUsage({ conversationId: convId, model: 'gemini-4-hydrogen-medium', cwd: tempDir }),
    ]);
    assert(p1?.usedTokens === 141609 && p1?.windowTokens === 1048576 && p1?.autoCompactOverride === null,
      `ACP probe mismatch: ${JSON.stringify(p1)}`);
    assert(p2?.usedTokens === 141609, 'deduped concurrent ACP probe must resolve to same result');
    const probeCalls = fs.readFileSync(acpProbeLog, 'utf8').trim().split('\n').filter(Boolean);
    assert(probeCalls.length === 1, `concurrent identical ACP probes must dedupe to 1 RPC (got ${probeCalls.length})`);
  } finally {
    acpClient.close();
  }

  // Launcher wrapper dynamically exporting AGY_CLI_AUTO_COMPACT_OVERRIDE before exec
  const wrapperAgyPath = path.join(tempDir, 'agy-wrapper.sh');
  fs.writeFileSync(wrapperAgyPath, [
    '#!/bin/sh',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE=512000',
    'export AGY_CLI_AUTO_COMPACT_OVERRIDE',
    `exec "${process.execPath}" "${MOCK_AGY}" "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(wrapperAgyPath, 0o755);
  const wrapperAcpClient = createAgyAcpClient({
    agyPath: wrapperAgyPath,
    getEnv: () => ({
      ...process.env,
      AGY_CLI_AUTO_COMPACT_OVERRIDE: '',
      MOCK_AGY_ACP_USED: '141609',
      MOCK_AGY_ACP_SIZE: '1048576',
    }),
    setModelRetryDelaysMs: [0],
    drainTimeoutMs: 50,
    idleTimeoutMs: 5000,
  });
  try {
    const wp = await wrapperAcpClient.probeContextUsage({ conversationId: convId, model: 'gemini-4-hydrogen-medium', cwd: tempDir });
    assert(wp?.usedTokens === 141609 && wp?.windowTokens === 1048576 && wp?.autoCompactOverride === '512000',
      `ACP wrapper must read effective AGY_CLI_AUTO_COMPACT_OVERRIDE from child /proc environ (got ${JSON.stringify(wp)})`);
  } finally {
    wrapperAcpClient.close();
  }
  const missingAcpClient = createAgyAcpClient({ agyPath: '/nonexistent/agy-missing-bin', failureCooldownMs: 5000 });
  try {
    const missingRes = await missingAcpClient.probeContextUsage({ conversationId: convId, model: 'gemini-4-hydrogen-medium', cwd: tempDir });
    assert(missingRes === null, 'missing agy binary ACP probe must silently return null');
  } finally {
    missingAcpClient.close();
  }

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

  const codexEntry = {
    agent: 'codex', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true,
    codexThreadUsageBaseline: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
  };
  runtime.processCodexEvent(codexEntry, { type: 'thread.started', thread_id: 'recovered-codex-id' }, 'session');
  runtime.processCodexEvent(codexEntry, { type: 'turn.started' }, 'session');
  assert(codexEntry.turnStartedAtMs === undefined,
    'Recovery replay must not stamp Codex turn start with the replay wall time');
  runtime.processCodexEvent(codexEntry, { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }, 'session');
  assert(codexEntry.turnEndedAtMs === undefined,
    'Recovery replay must not stamp Codex turn completion with the replay wall time');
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
  assert(claudeUsageEntry.turnApiDurationMs === null,
    'Claude cumulative API duration without a baseline must not be used as turn duration');

  const claudeTimingEntry = {
    agent: 'claude', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true,
    turnEndedAtMs: 9000, claudeApiDurationBaselineMs: 500,
  };
  runtime.processClaudeEvent(claudeTimingEntry, {
    type: 'result',
    duration_api_ms: 1500,
    usage: { input_tokens: 240, output_tokens: 80 },
  }, 'session');
  assert(claudeTimingEntry.turnApiDurationMs === 1000,
    'Claude cumulative API duration must be reduced by the previous-turn baseline');
  assert(claudeTimingEntry.turnEndedAtMs === 9000,
    'Recovery replay must keep the caller-provided turn end time');

  const codexUsageEntry = { agent: 'codex', ws: null, fullText: '', toolCalls: [], lastError: null, recoveryReplay: true };
  runtime.processCodexEvent(codexUsageEntry, { type: 'turn.started' }, 'session');
  assert(codexUsageEntry.turnStartedAtMs === undefined, 'Codex replay turn start must stay unset');
  runtime.processCodexEvent(codexUsageEntry, { type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 2 } }, 'session');
  assert(codexUsageEntry.turnEndedAtMs === undefined, 'Codex replay turn completion must stay unset');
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
  const noBaselineEntry = { agent: 'codex', ws: null, recoveryReplay: true };
  runtime.processCodexEvent(noBaselineEntry, {
    type: 'turn.completed',
    usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 40 },
  }, 'session');
  assert(noBaselineEntry.lastUsage === null,
    'Codex thread-cumulative usage without a baseline must not be reported as the current turn');

  const entry = {
    agent: 'codex', ws: null, recoveryReplay: false,
    codexThreadUsageBaseline: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
  };
  runtime.processCodexEvent(entry, {
    type: 'turn.completed',
    usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 40 },
  }, 'session');
  assert(entry.lastUsage.input_tokens === 150 && entry.lastUsage.cached_input_tokens === 50 && entry.lastUsage.output_tokens === 40,
    'The first cumulative usage in a Codex process must be the full current turn when baseline is zero');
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
  testAntigravityRuntimeErrorClassification();
  testCodexGatewayHeaderCases();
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
    // mock CLI 的 compact boundary 按 cwd 推导 transcript 路径；目录名必须与 cwd
    // 一致，否则 boundary 写进另一个文件，服务端读不到、运行中护栏会反复中止重放。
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
  await testClaudeInteractiveRequests();
  await testSharedGatewayRouterAndAgyBypass();

  // Static + HTTP-header checks for XSS hardening (Goal 2)
  await testXssHardening();
  await testFilePreviewApi();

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
  await testAutoSessionTitleHardening();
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

  // Antigravity (agy) 三态集成端到端回归
  await testAntigravityIntegration();
  await testAntigravityReviewFixes();
  await testAntigravityReviewRound2Fixes();
  await testPendingRunAndModelSwitchChecks();
  await testReviewRound5Checks();
  await testReviewRound6Checks();
  await testReviewRound7Checks();
  await testReviewRound8Checks();
  await testReviewRound9Checks();
  await testReviewRound10Checks();
  await testReviewRound11Checks();
  await testReviewRound12Checks();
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

async function testFilePreviewApi() {
  const {
    createFilePreviewReader,
    parseFilePreviewTarget,
    detectLanguageAndRenderKind,
  } = require('../lib/file-preview');

  // 1. Pure parser unit checks (backend + frontend parity)
  {
    const f1 = parseFilePreviewTarget('file:///home/u/a%20b/%E4%B8%AD%E6%96%87.md#L10-L20');
    assert(f1 && f1.kind === 'file' && f1.path === '/home/u/a b/中文.md' && f1.lineStart === 10 && f1.lineEnd === 20,
      `file:// URI with encoded Chinese + #L range failed: ${JSON.stringify(f1)}`);

    const f2 = parseFilePreviewTarget('file://localhost/tmp/foo.c#L12C3-L15C8');
    assert(f2 && f2.kind === 'file' && f2.path === '/tmp/foo.c' && f2.lineStart === 12 && f2.lineEnd === 15,
      `file://localhost URI with column range failed: ${JSON.stringify(f2)}`);

    const f3 = parseFilePreviewTarget('/abs/path/server.js:3922:15');
    assert(f3 && f3.kind === 'file' && f3.path === '/abs/path/server.js' && f3.lineStart === 3922 && f3.lineEnd === 3922,
      `abs path :line:col failed: ${JSON.stringify(f3)}`);

    const f4 = parseFilePreviewTarget('./CONFIG.md#鉴权与安全', { baseDir: '/repo/docs' });
    assert(f4 && f4.kind === 'file' && f4.path === '/repo/docs/CONFIG.md' && f4.headingSlug === '鉴权与安全',
      `relative markdown link with baseDir failed: ${JSON.stringify(f4)}`);

    assert(parseFilePreviewTarget('https://example.com/a.c') === null, 'https URL must not parse as file link');
    assert(parseFilePreviewTarget('conversation://abc-123') === null, 'conversation:// must not parse as file link');
    assert(parseFilePreviewTarget('#section-1') === null, 'hash-only anchor must be ignored in chat');
    const h1 = parseFilePreviewTarget('#section-1', { allowHashOnly: true });
    assert(h1 && h1.kind === 'heading' && h1.headingSlug === 'section-1', 'hash-only anchor must resolve inside md drawer');

    const langHtml = detectLanguageAndRenderKind('/x/test.svg');
    assert(langHtml.language === 'xml' && langHtml.renderKind === 'html', 'SVG must map to xml/html sandbox preview');
  }

  // Verify frontend parser + static XSS/clipboard/CSS invariants in public/app.js, public/index.html & public/style.css
  {
    const indexHtml = fs.readFileSync(path.join(REPO_DIR, 'public', 'index.html'), 'utf8');
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const styleCss = fs.readFileSync(path.join(REPO_DIR, 'public', 'style.css'), 'utf8');
    assert(/id="file-preview-drawer"/.test(indexHtml), 'index.html must mount #file-preview-drawer');
    assert(/sandbox=""|setAttribute\('sandbox',\s*''\)/.test(appSource), 'HTML/SVG preview iframe must use sandbox="" without allow-same-origin');
    assert(!/navigator\.clipboard\.writeText/.test(appSource.replace(/function copyTextToClipboard[\s\S]*?\n  \}/, '')),
      'All clipboard copies must go through copyTextToClipboard()');

    const wideRuleMatch = styleCss.match(/\.file-preview-drawer\.is-wide\s*\{([^}]*)\}/);
    assert(wideRuleMatch, 'public/style.css must define .file-preview-drawer.is-wide');
    const wideRuleBody = wideRuleMatch[1];
    assert(/^\s*width\s*:/m.test(wideRuleBody),
      '.file-preview-drawer.is-wide must directly set width instead of relying only on a CSS variable');
    assert(!/--file-preview-width\s*:/.test(wideRuleBody),
      '.file-preview-drawer.is-wide must not redefine --file-preview-width (inline style overrides it)');

    const fnStart = appSource.indexOf('  function safeDecodeLinkComponent(');
    const fnEnd = appSource.indexOf('\n  function formatLinkPreviewText(', fnStart);
    assert(fnStart >= 0 && fnEnd > fnStart, 'Frontend file link parser functions must be extractable');
    const parseFrontend = new Function(`
      const FP_NON_FILE_PROTOCOLS_RE = /^(?:https?|mailto|tel|javascript|data|blob|vscode|vscode-insiders|cursor|conversation|about|chrome|edge|ftp|ftps):/i;
      const FP_TRAILING_LINE_RE = /^(.*?):(\\d+)(?:(?::(\\d+))|(?:-(\\d+)))?$/;
      const FP_HASH_LINE_RE = /^L(\\d+)(?:C\\d+)?(?:-L?(\\d+)(?:C\\d+)?)?$/i;
      const FP_KNOWN_TEXT_EXTS = new Set(['c','cpp','h','hpp','md','html','js','py','json']);
      const FP_KNOWN_TEXT_NAMES = new Set(['makefile','cmakelists.txt','readme']);
      ${appSource.slice(fnStart, fnEnd)}
      return parsePreviewableFileLink;
    `)();
    const p1 = parseFrontend('file:///tmp/demo.c#L20-L30');
    assert(p1 && p1.path === '/tmp/demo.c' && p1.lineStart === 20 && p1.lineEnd === 30, 'Frontend parser must handle file:// #L range');
    const p2 = parseFrontend('../server.js:120', { baseDir: '/repo/docs' });
    assert(p2 && p2.path === '/repo/server.js' && p2.lineStart === 120, 'Frontend parser must resolve relative links against baseDir');
    assert(parseFrontend('https://example.com') === null, 'Frontend parser must ignore https links');
  }

  // 2. Unit check for CC_WEB_PREVIEW_STRICT_CWD=1 & relative fallback behavior
  {
    const strictRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-fp-strict-'));
    const strictHome = path.join(strictRoot, 'home');
    const strictCwd = path.join(strictHome, 'proj');
    const strictOther = path.join(strictHome, 'other');
    const strictKb = path.join(strictHome, 'doc', 'kb', 'knowledge', 'isp', 'hardware');
    mkdirp(strictCwd);
    mkdirp(strictOther);
    mkdirp(strictKb);
    fs.writeFileSync(path.join(strictCwd, 'ok.c'), 'int ok = 1;\n');
    fs.writeFileSync(path.join(strictOther, 'no.c'), 'int no = 1;\n');
    fs.writeFileSync(path.join(strictKb, 'ox05b1s.md'), '# KB ox05b1s\n');
    const reader = createFilePreviewReader({
      configDir: path.join(strictRoot, 'config'),
      repoRoot: strictRoot,
      env: { HOME: strictHome, CC_WEB_PREVIEW_STRICT_CWD: '1' },
    });
    const noCwdRes = await reader.read({ path: path.join(strictCwd, 'ok.c'), session: null });
    assert(!noCwdRes.ok && noCwdRes.status === 403 && noCwdRes.code === 'FORBIDDEN_PATH',
      'STRICT_CWD=1 without valid session cwd must reject');
    const outRes = await reader.read({ path: path.join(strictOther, 'no.c'), session: { cwd: strictCwd } });
    assert(!outRes.ok && outRes.status === 403 && outRes.code === 'FORBIDDEN_PATH',
      'STRICT_CWD=1 outside session cwd must reject');
    const inRes = await reader.read({ path: 'ok.c', session: { cwd: strictCwd } });
    assert(inRes.ok && inRes.file.language === 'c', 'STRICT_CWD=1 inside session cwd must succeed');
    const strictKbRes = await reader.read({ path: 'knowledge/isp/hardware/ox05b1s.md', session: { cwd: strictCwd } });
    assert(!strictKbRes.ok && strictKbRes.status === 404 && strictKbRes.code === 'NOT_FOUND',
      `STRICT_CWD=1 must NOT fall back to $HOME/doc/kb (got ${JSON.stringify(strictKbRes)})`);
    assert(Array.isArray(strictKbRes.meta?.attemptedPaths) && strictKbRes.meta.attemptedPaths.length === 1
      && strictKbRes.meta.attemptedPaths[0] === path.join(strictCwd, 'knowledge/isp/hardware/ox05b1s.md'),
    `STRICT_CWD=1 404 must report attemptedPaths without fallback (got ${JSON.stringify(strictKbRes)})`);
    fs.rmSync(strictRoot, { recursive: true, force: true });
  }

  // 3. Full HTTP E2E checks via GET /api/file-preview
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-file-preview-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workspace = path.join(homeDir, 'workspace');
  const subdir = path.join(workspace, 'subdir');
  const sshDir = path.join(homeDir, '.ssh');
  for (const d of [configDir, sessionsDir, logsDir, homeDir, workspace, subdir, sshDir]) mkdirp(d);

  const localSessionId = 'fp-local-session';
  const remoteSessionId = 'fp-remote-session';
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(sessionsDir, `${localSessionId}.json`), JSON.stringify({
    id: localSessionId, title: 'FP Local', agent: 'claude', taskMode: 'local', cwd: workspace, created: now, updated: now, messages: [],
  }));
  fs.writeFileSync(path.join(sessionsDir, `${remoteSessionId}.json`), JSON.stringify({
    id: remoteSessionId, title: 'FP Remote', agent: 'claude', taskMode: 'remote', sshHostId: 'test-host', cwd: '/remote/work', created: now, updated: now, messages: [],
  }));

  const cFile = path.join(workspace, 'sample.c');
  const cppFile = path.join(workspace, 'sample.cpp');
  const zhMdFile = path.join(workspace, '中文 文档.md');
  const xssHtmlFile = path.join(workspace, 'evil.html');
  const colonFile = path.join(workspace, 'file:12.txt');
  const relPyFile = path.join(subdir, 'rel.py');
  const bigLogFile = path.join(workspace, 'large.log');
  const envFile = path.join(workspace, '.env');
  const envExampleFile = path.join(workspace, '.env.example');
  const sshKeyFile = path.join(sshDir, 'id_rsa');
  const nulBinFile = path.join(workspace, 'nul.dat');
  const pngFile = path.join(workspace, 'pic.png');
  const symlinkAuth = path.join(workspace, 'link-auth.json');
  const symlinkEtc = path.join(workspace, 'link-etc-passwd');
  const kbHardwareDir = path.join(homeDir, 'doc', 'kb', 'knowledge', 'isp', 'hardware');
  const kbInboxDir = path.join(homeDir, 'doc', 'kb', 'inbox', 'isp');
  const wsKnowledgeDir = path.join(workspace, 'knowledge', 'isp');
  const fallbackBaseDir = path.join(homeDir, 'custom-fallback');
  for (const d of [kbHardwareDir, kbInboxDir, wsKnowledgeDir, fallbackBaseDir]) mkdirp(d);
  const kbOxFile = path.join(kbHardwareDir, 'ox05b1s.md');
  const kbSameNameFile = path.join(kbHardwareDir, 'shared.md');
  const wsSameNameFile = path.join(workspace, 'knowledge', 'isp', 'shared.md');
  const kbInboxFile = path.join(kbInboxDir, 'draft-note.md');
  const fallbackOnlyFile = path.join(fallbackBaseDir, 'extra', 'guide.md');
  mkdirp(path.dirname(fallbackOnlyFile));
  fs.writeFileSync(kbOxFile, '# KB ox05b1s\nfallback content\n');
  fs.writeFileSync(kbSameNameFile, '# KB shared\nfrom kb\n');
  fs.writeFileSync(wsSameNameFile, '# Workspace shared\nfrom workspace\n');
  fs.writeFileSync(kbInboxFile, '# Inbox draft\ninbox content\n');
  fs.writeFileSync(fallbackOnlyFile, '# Custom fallback\nextra guide\n');

  fs.writeFileSync(cFile, '#include <stdio.h>\nint main(void) {\n  return 0;\n}\n');
  fs.writeFileSync(cppFile, 'int add(int a, int b) { return a + b; }\n');
  fs.writeFileSync(zhMdFile, '# 标题\n\n第3行\n第4行\n<img src=x onerror=alert(1)>\n<script>window.__xss=1</script>\n');
  fs.writeFileSync(xssHtmlFile, '<!doctype html><html><body><img src=x onerror=alert(1)><script>alert(2)</script><p>safe</p></body></html>');
  fs.writeFileSync(colonFile, 'literal colon file\n');
  fs.writeFileSync(relPyFile, 'def f():\n    return 42\n');
  fs.writeFileSync(envFile, 'SECRET_TOKEN=topsecret\n');
  fs.writeFileSync(envExampleFile, 'PORT=8002\n');
  fs.writeFileSync(sshKeyFile, '-----BEGIN OPENSSH PRIVATE KEY-----\n');
  fs.writeFileSync(nulBinFile, Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));
  fs.writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.symlinkSync(path.join(configDir, 'auth.json'), symlinkAuth);
  fs.symlinkSync('/etc/passwd', symlinkEtc);

  // Build > 256KB log file (approx 400KB, 6000 lines) to test line_window and head_cap with CC_WEB_PREVIEW_MAX_BYTES=65536
  const logLines = [];
  for (let i = 1; i <= 6000; i += 1) {
    logLines.push(`2026-12-08T08:00:00Z INFO line=${i} payload=${'x'.repeat(30)}`);
  }
  fs.writeFileSync(bigLogFile, logLines.join('\n') + '\n');

  const port = await getFreePort();
  const password = 'FilePreview!234';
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
      CC_WEB_TRUSTED_PROXIES: '127.0.0.1',
      CC_WEB_PREVIEW_MAX_BYTES: '65536',
      CC_WEB_PREVIEW_FALLBACK_BASES: fallbackBaseDir,
    }, async () => {
      const { ws, messages, token } = await connectWs(port, password);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
      const authHeaders = { Authorization: `Bearer ${token}` };

      // (1) Unauthenticated -> 401; Banned IP -> 403
      const unauthResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(cFile)}`);
      assert(unauthResp.status === 401, `Unauthenticated /api/file-preview must return 401 (got ${unauthResp.status})`);
      assert(unauthResp.headers.get('cache-control') === 'no-store', '401 response must carry Cache-Control: no-store');

      for (let i = 0; i < 3; i += 1) {
        await new Promise((resolve) => {
          const bws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'X-Forwarded-For': '203.0.113.55' } });
          bws.on('open', () => bws.send(JSON.stringify({ type: 'auth', password: `bad-${i}` })));
          bws.on('message', () => { bws.close(); resolve(); });
          bws.on('error', resolve);
        });
      }
      const bannedResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(cFile)}`, {
        headers: { ...authHeaders, 'X-Forwarded-For': '203.0.113.55' },
      });
      assert(bannedResp.status === 403, `Banned IP /api/file-preview must return 403 (got ${bannedResp.status})`);

      // (2) Normal .c / .cpp / .md (Chinese encoded) / .html / literal colon / relative path / large file window
      const cResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(`${cFile}:3:5`)}&sessionId=${localSessionId}`, { headers: authHeaders });
      const cJson = await cResp.json();
      assert(cResp.status === 200 && cJson.ok && cJson.file.language === 'c' && cJson.file.renderKind === 'code' && cJson.targetLineStart === 3,
        `C file preview failed: ${JSON.stringify(cJson)}`);
      assert(cResp.headers.get('cache-control') === 'no-store', '200 response must carry Cache-Control: no-store');

      const cppResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(cppFile)}`, { headers: authHeaders });
      const cppJson = await cppResp.json();
      assert(cppResp.status === 200 && cppJson.ok && cppJson.file.language === 'cpp', 'C++ file preview failed');

      const zhUri = `file://${encodeURI(zhMdFile)}#L2-L4`;
      const mdResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(zhUri)}`, { headers: authHeaders });
      const mdJson = await mdResp.json();
      assert(mdResp.status === 200 && mdJson.ok && mdJson.file.language === 'markdown' && mdJson.file.renderKind === 'markdown'
        && mdJson.targetLineStart === 2 && mdJson.targetLineEnd === 4 && mdJson.content.includes('onerror=alert(1)'),
      `Chinese encoded .md preview failed: ${JSON.stringify(mdJson)}`);

      const htmlResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(xssHtmlFile)}`, { headers: authHeaders });
      const htmlJson = await htmlResp.json();
      assert(htmlResp.status === 200 && htmlJson.ok && htmlJson.file.language === 'xml' && htmlJson.file.renderKind === 'html',
        'HTML preview metadata failed');
      assert((htmlResp.headers.get('content-type') || '').includes('application/json'), 'API must serve JSON content-type');
      assert(!/'unsafe-inline'/.test((htmlResp.headers.get('content-security-policy') || '').split(';').find((d) => d.includes('script-src')) || ''),
        'API response must carry strict script-src CSP');

      const colonResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(colonFile)}`, { headers: authHeaders });
      const colonJson = await colonResp.json();
      assert(colonResp.status === 200 && colonJson.ok && colonJson.content.includes('literal colon file'),
        'Literal filename containing colon must be opened directly without stripping :12');

      const relResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('subdir/rel.py:2')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const relJson = await relResp.json();
      assert(relResp.status === 200 && relJson.ok && relJson.file.language === 'python' && relJson.targetLineStart === 2,
        `Relative path with session.cwd failed: ${JSON.stringify(relJson)}`);

      const winResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(bigLogFile)}&lineStart=3000`, { headers: authHeaders });
      const winJson = await winResp.json();
      assert(winResp.status === 200 && winJson.ok && winJson.truncated && winJson.truncationReason === 'line_window'
        && winJson.windowStartLine <= 3000 && winJson.windowEndLine >= 3000 && winJson.content.includes('line=3000 '),
      `Large file line_window preview failed: ${JSON.stringify({ ...winJson, content: '<omitted>' })}`);

      const headResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(bigLogFile)}`, { headers: authHeaders });
      const headJson = await headResp.json();
      assert(headResp.status === 200 && headJson.ok && headJson.truncated && headJson.truncationReason === 'head_cap'
        && headJson.windowStartLine === 1 && headJson.content.includes('line=1 '),
      'Large file head_cap preview failed');

      // (3) Sensitive files & symlinks -> 403 FORBIDDEN_PATH; .env.example -> 200
      for (const forbidden of [
        path.join(configDir, 'auth.json'),
        path.join(configDir, 'tokens.json'),
        envFile,
        sshKeyFile,
        '/proc/self/environ',
        symlinkAuth,
        symlinkEtc,
      ]) {
        const fResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(forbidden)}`, { headers: authHeaders });
        const fJson = await fResp.json();
        assert(fResp.status === 403 && fJson.code === 'FORBIDDEN_PATH',
          `Sensitive path ${forbidden} must return 403 FORBIDDEN_PATH (got ${fResp.status} ${JSON.stringify(fJson)})`);
      }

      const exampleResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(envExampleFile)}`, { headers: authHeaders });
      const exampleJson = await exampleResp.json();
      assert(exampleResp.status === 200 && exampleJson.ok && exampleJson.content.includes('PORT=8002'),
        '.env.example must be explicitly allowed');

      // (4) Directory -> 400 IS_DIRECTORY; Binary NUL / ext -> 415 BINARY_FILE; Remote -> 400 REMOTE_SESSION_UNSUPPORTED; Missing -> 404
      const dirResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(subdir)}`, { headers: authHeaders });
      const dirJson = await dirResp.json();
      assert(dirResp.status === 400 && dirJson.code === 'IS_DIRECTORY' && dirJson.meta?.resolvedPath === fs.realpathSync(subdir),
        `Directory must return 400 IS_DIRECTORY (got ${dirResp.status} ${JSON.stringify(dirJson)})`);

      const nulResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(nulBinFile)}`, { headers: authHeaders });
      const nulJson = await nulResp.json();
      assert(nulResp.status === 415 && nulJson.code === 'BINARY_FILE' && nulJson.meta?.totalBytes === 5,
        `NUL binary file must return 415 BINARY_FILE (got ${nulResp.status} ${JSON.stringify(nulJson)})`);

      const pngResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(pngFile)}`, { headers: authHeaders });
      const pngJson = await pngResp.json();
      assert(pngResp.status === 415 && pngJson.code === 'BINARY_FILE',
        `PNG binary extension must return 415 BINARY_FILE (got ${pngResp.status} ${JSON.stringify(pngJson)})`);

      const remoteResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('/remote/only/foo.c')}&sessionId=${remoteSessionId}`, { headers: authHeaders });
      const remoteJson = await remoteResp.json();
      assert(remoteResp.status === 400 && remoteJson.code === 'REMOTE_SESSION_UNSUPPORTED',
        `Remote session missing file must return 400 REMOTE_SESSION_UNSUPPORTED (got ${remoteResp.status} ${JSON.stringify(remoteJson)})`);

      const missingResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent(path.join(workspace, 'missing.c'))}&sessionId=${localSessionId}`, { headers: authHeaders });
      const missingJson = await missingResp.json();
      assert(missingResp.status === 404 && missingJson.code === 'NOT_FOUND',
        `Missing local file must return 404 NOT_FOUND (got ${missingResp.status} ${JSON.stringify(missingJson)})`);
      assert(Array.isArray(missingJson.meta?.attemptedPaths) && missingJson.meta.attemptedPaths.includes(path.join(workspace, 'missing.c')),
        `Missing local file must include attemptedPaths (got ${JSON.stringify(missingJson)})`);

      // (5) Controlled relative-path fallback, cwd priority, sensitive-path termination, and 404 attemptedPaths
      const kbFallbackResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('knowledge/isp/hardware/ox05b1s.md')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const kbFallbackJson = await kbFallbackResp.json();
      assert(kbFallbackResp.status === 200 && kbFallbackJson.ok && kbFallbackJson.file.resolvedPath === fs.realpathSync(kbOxFile) && kbFallbackJson.content.includes('fallback content'),
        `Relative knowledge/ path must fall back to $HOME/doc/kb (got ${kbFallbackResp.status} ${JSON.stringify(kbFallbackJson)})`);

      const inboxFallbackResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('./inbox/isp/draft-note.md')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const inboxFallbackJson = await inboxFallbackResp.json();
      assert(inboxFallbackResp.status === 200 && inboxFallbackJson.ok && inboxFallbackJson.file.resolvedPath === fs.realpathSync(kbInboxFile),
        `Relative ./inbox/ path must fall back to $HOME/doc/kb (got ${inboxFallbackResp.status} ${JSON.stringify(inboxFallbackJson)})`);

      const wsPriorityResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('knowledge/isp/shared.md')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const wsPriorityJson = await wsPriorityResp.json();
      assert(wsPriorityResp.status === 200 && wsPriorityJson.ok && wsPriorityJson.file.resolvedPath === fs.realpathSync(wsSameNameFile) && wsPriorityJson.content.includes('from workspace'),
        `Workspace file must strictly take precedence over $HOME/doc/kb fallback (got ${JSON.stringify(wsPriorityJson)})`);

      const docKbHomeFallbackResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('doc/kb/knowledge/isp/hardware/ox05b1s.md')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const docKbHomeFallbackJson = await docKbHomeFallbackResp.json();
      assert(docKbHomeFallbackResp.status === 200 && docKbHomeFallbackJson.ok && docKbHomeFallbackJson.file.resolvedPath === fs.realpathSync(kbOxFile),
        `Relative doc/kb/... path must fall back to $HOME (got ${docKbHomeFallbackResp.status} ${JSON.stringify(docKbHomeFallbackJson)})`);

      const customFallbackResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('extra/guide.md')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const customFallbackJson = await customFallbackResp.json();
      assert(customFallbackResp.status === 200 && customFallbackJson.ok && customFallbackJson.file.resolvedPath === fs.realpathSync(fallbackOnlyFile),
        `CC_WEB_PREVIEW_FALLBACK_BASES must resolve relative path (got ${customFallbackResp.status} ${JSON.stringify(customFallbackJson)})`);

      const relSensitiveResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('.ssh/nonexistent_key')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const relSensitiveJson = await relSensitiveResp.json();
      assert(relSensitiveResp.status === 403 && relSensitiveJson.code === 'FORBIDDEN_PATH',
        `Relative path hitting sensitive blacklist in fallback base must immediately return 403 FORBIDDEN_PATH (got ${relSensitiveResp.status} ${JSON.stringify(relSensitiveJson)})`);

      const relMissingResp = await fetch(`http://127.0.0.1:${port}/api/file-preview?path=${encodeURIComponent('knowledge/isp/no-such-file.md')}&sessionId=${localSessionId}`, { headers: authHeaders });
      const relMissingJson = await relMissingResp.json();
      assert(relMissingResp.status === 404 && relMissingJson.code === 'NOT_FOUND'
        && Array.isArray(relMissingJson.meta?.attemptedPaths)
        && relMissingJson.meta.attemptedPaths.length >= 3
        && relMissingJson.meta.attemptedPaths[0] === path.join(workspace, 'knowledge/isp/no-such-file.md')
        && relMissingJson.meta.attemptedPaths.includes(path.join(homeDir, 'doc', 'kb', 'knowledge/isp/no-such-file.md')),
      `Missing relative knowledge/ path must return 404 with attemptedPaths (got ${relMissingResp.status} ${JSON.stringify(relMissingJson)})`);

      ws.close();
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('File preview API & security checks passed.');

  // 4. Split Diff parser, DOM renderer, and frontend wiring checks
  {
    const diffView = require('../public/diff-view.js');
    const sampleDiff = [
      'diff --git a/foo.c b/foo.c',
      '--- a/foo.c',
      '+++ b/foo.c',
      '@@ -10,5 +10,4 @@ int main(void) {',
      '   int a = 1;',
      '--- keep-dash-comment',
      '-  int b = 2;',
      '+  int b = 20;',
      '+  int c = 3;',
      '   return a + b;',
    ].join('\n');

    assert(diffView.isDiffContent(sampleDiff, 'diff'), 'Explicit diff language with hunks must pass isDiffContent');
    assert(diffView.isDiffContent(sampleDiff, 'plaintext'), 'Plaintext unified diff must be sniffed by isDiffContent');
    assert(!diffView.isDiffContent('hello world\nno diff here', 'diff'), 'Plain prose inside ```diff must not trigger split diff');
    assert(!diffView.isDiffContent('int x = 1;\nint y = 2;', 'plaintext'), 'Normal plaintext code must not trigger split diff');

    const parsed = diffView.parseUnifiedDiff(sampleDiff, { startRawLine: 100 });
    assert(parsed.fileHeaderCount === 3 && parsed.hunkCount === 1 && parsed.delCount === 2 && parsed.addCount === 2,
      `Unexpected parsed diff counts: ${JSON.stringify(parsed)}`);
    const pairs = parsed.rows.filter((r) => r.type === 'pair');
    assert(pairs.length === 4, `Expected 4 paired rows, got ${pairs.length}`);
    assert(pairs[0].isContext && pairs[0].left.lineNum === 10 && pairs[0].right.lineNum === 10 && pairs[0].left.rawLine === 104,
      `Context row numbering mismatch: ${JSON.stringify(pairs[0])}`);
    // First deleted line inside hunk ("--- keep-dash-comment" -> text "-- keep-dash-comment") pairs with first add
    assert(!pairs[1].isContext && pairs[1].left.text === '-- keep-dash-comment' && pairs[1].right.text === '  int b = 20;',
      `Hunk leading --- line must stay del rather than file header: ${JSON.stringify(pairs[1])}`);
    // Second pair: del "int b = 2;" + add "int c = 3;"
    assert(!pairs[2].isContext && pairs[2].left.lineNum === 12 && pairs[2].right.lineNum === 12,
      `Second paired row numbering mismatch: ${JSON.stringify(pairs[2])}`);

    // Uneven del/add block -> blank filler cell on shorter side
    const uneven = diffView.parseUnifiedDiff('@@ -1,2 +1,1 @@\n-old1\n-old2\n+new1\n');
    const unevenPairs = uneven.rows.filter((r) => r.type === 'pair');
    assert(unevenPairs.length === 2 && unevenPairs[1].left.text === 'old2' && unevenPairs[1].right === null,
      `Uneven hunk must produce null right filler cell: ${JSON.stringify(unevenPairs)}`);

    // Inline word range
    const insertRange = diffView.computeInlineChangeRange('  int b = 2;', '  int b = 20;');
    assert(insertRange && insertRange.oldStart === 11 && insertRange.oldEnd === 11 && insertRange.newStart === 11 && insertRange.newEnd === 12,
      `Inline insert range mismatch: ${JSON.stringify(insertRange)}`);
    const replaceRange = diffView.computeInlineChangeRange('  int b = 2;', '  int b = 3;');
    assert(replaceRange && replaceRange.oldStart === 10 && replaceRange.oldEnd === 11 && replaceRange.newStart === 10 && replaceRange.newEnd === 11,
      `Inline replace range mismatch: ${JSON.stringify(replaceRange)}`);

    // Minimal DOM check for renderSplitDiffElement (default wrap=false dual-pane, setSplitDiffWrap, clickableLineNumbers, XSS safety)
    function makeMockEl(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        attrs: {},
        children: [],
        _text: '',
        title: '',
        setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(child) {
          if (child && child._isFrag) this.children.push(...child.children);
          else this.children.push(child);
          return child;
        },
        replaceChildren(...nodes) {
          this.children = [];
          nodes.forEach((n) => this.appendChild(n));
        },
      };
      Object.defineProperty(el, 'textContent', {
        get() { return this._text; },
        set(v) { this._text = String(v); },
      });
      return el;
    }
    const prevDoc = global.document;
    global.document = {
      createElement: (tag) => makeMockEl(tag),
      createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); } }),
      createTextNode: (t) => ({ _isText: true, textContent: String(t) }),
    };
    try {
      const xssParsed = diffView.parseUnifiedDiff('@@ -1,1 +1,1 @@\n-<img src=x onerror=alert(1)>\n+<img src=y onerror=alert(1)>\n');
      const rendered = diffView.renderSplitDiffElement(xssParsed, {
        wrap: false,
        clickableLineNumbers: true,
        filePath: '/repo/demo.diff',
      });
      assert(rendered.className.includes('cc-diff-wrap-off'), 'Default split diff must apply cc-diff-wrap-off');
      const panesWrap = rendered.children[0];
      assert(panesWrap.className === 'cc-diff-split-panes' && panesWrap.children.length === 2,
        'wrap=false split diff must render two independent side-by-side panes');
      const stickyBar = rendered.children[1];
      assert(stickyBar && stickyBar.className === 'cc-diff-sticky-scroll' && stickyBar.children.length === 2,
        'wrap=false split diff must attach a two-track .cc-diff-sticky-scroll bar');
      const [leftPane, rightPane] = panesWrap.children;
      assert(leftPane.className.includes('cc-diff-pane-left') && rightPane.className.includes('cc-diff-pane-right'),
        'Split panes must include left and right pane classes');
      const leftGrid = leftPane.children[0];
      const rightGrid = rightPane.children[0];
      const leftNumCells = leftGrid.children.filter((c) => c.className.includes('cc-diff-num'));
      const rightNumCells = rightGrid.children.filter((c) => c.className.includes('cc-diff-num'));
      assert(leftNumCells.length === 1 && leftNumCells[0].className.includes('fp-line-num') && leftNumCells[0].dataset.line === '2',
        `Left clickable diff line numbers mismatch: ${JSON.stringify(leftNumCells)}`);
      assert(rightNumCells.length === 1 && rightNumCells[0].className.includes('fp-line-num') && rightNumCells[0].dataset.line === '3',
        `Right clickable diff line numbers mismatch: ${JSON.stringify(rightNumCells)}`);
      const leftCodeSpans = leftGrid.children
        .filter((c) => c.className.includes('cc-diff-code'))
        .map((c) => c.children[0]);
      const rightCodeSpans = rightGrid.children
        .filter((c) => c.className.includes('cc-diff-code'))
        .map((c) => c.children[0]);
      assert(leftCodeSpans.every((s) => s.className === 'cc-diff-text') && rightCodeSpans.every((s) => s.className === 'cc-diff-text'),
        'Split diff lines must render inside span.cc-diff-text rather than <code>');
      assert(leftCodeSpans[0].children.some((part) => part.className === 'cc-diff-word-del' && part.textContent === 'x'),
        'Inline word highlight must wrap changed segment without raw HTML parsing');
      assert(rightCodeSpans[0].children.some((part) => part.className === 'cc-diff-word-add' && part.textContent === 'y'),
        'Right pane inline word highlight must wrap added segment');

      // Toggle wrap=true -> switches to unified 4-column .cc-diff-grid; wrap=false -> back to dual panes
      assert(diffView.setSplitDiffWrap(rendered, true), 'setSplitDiffWrap(true) must succeed');
      assert(!rendered.className.includes('cc-diff-wrap-off') && rendered.children[0].className === 'cc-diff-grid',
        'wrap=true must switch to unified .cc-diff-grid');
      assert(diffView.setSplitDiffWrap(rendered, false), 'setSplitDiffWrap(false) must succeed');
      assert(rendered.className.includes('cc-diff-wrap-off') && rendered.children[0].className === 'cc-diff-split-panes',
        'wrap=false must restore dual .cc-diff-split-panes');
    } finally {
      global.document = prevDoc;
    }

    const indexHtml = fs.readFileSync(path.join(REPO_DIR, 'public', 'index.html'), 'utf8');
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const styleCss = fs.readFileSync(path.join(REPO_DIR, 'public', 'style.css'), 'utf8');
    const diffScriptIdx = indexHtml.indexOf('src="diff-view.js');
    const appScriptIdx = indexHtml.indexOf('src="app.js');
    assert(diffScriptIdx > 0 && appScriptIdx > diffScriptIdx, 'index.html must load diff-view.js before app.js');
    assert(/diff-split-mode/.test(appSource) && /fpDiffWrapEnabled/.test(appSource) && /renderFpDiffSplitView/.test(appSource)
      && /setSplitDiffWrap/.test(appSource),
    'app.js must wire split diff mode for both chat code blocks and file preview');
    assert(/\.cc-diff-num\.fp-line-num\s*\{[^}]*width:\s*auto/s.test(styleCss)
      && /\.cc-diff-split-panes\s*\{/.test(styleCss)
      && /\.messages\s*\{[^}]*--cc-sticky-bottom:\s*-16px;/s.test(styleCss)
      && /\.cc-diff-sticky-scroll\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*var\(--cc-sticky-bottom,\s*0px\)/s.test(styleCss)
      && /\.code-pre-sticky-scroll\s*\{[^}]*position:\s*sticky;[^}]*bottom:\s*var\(--cc-sticky-bottom,\s*0px\)/s.test(styleCss),
    'style.css must define sticky bottom horizontal scrollbars with --cc-sticky-bottom and reset width: auto on .cc-diff-num.fp-line-num');
    console.log('Split diff view checks passed.');
  }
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
      assert(titleApiRequests.every((request) => request.reasoning_effort === 'none'), 'Every title batch should disable reasoning by default');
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

async function testAutoSessionTitleHardening() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-auto-title-hardening-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);
  const password = 'AutoTitleHard!234';
  const port = await getFreePort();

  const jiraSummaries = {
    'LAGSW-10393': '[M57][Sensor][OV2311] 移植 162432/168000 双路驱动改动',
    'LAGSW-10299': '日报样例工单二',
    'LAGSW-10445': '日报样例工单三',
    'LAGSW-10102': 'AWB-001测试统计信息，白点未聚集一处',
    'LAGSW-10282': 'AWBS/AES cpu loading优化',
  };
  const queriedJiraKeys = [];
  const jiraApiServer = http.createServer((req, res) => {
    const match = req.url.match(/^\/rest\/api\/2\/issue\/([^?]+)/);
    const key = match ? decodeURIComponent(match[1]) : '';
    queriedJiraKeys.push(key);
    const summary = jiraSummaries[key];
    if (!summary) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errorMessages: ['Issue Does Not Exist'] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ key, fields: { summary } }));
  });
  await new Promise((resolve, reject) => {
    jiraApiServer.once('error', reject);
    jiraApiServer.listen(0, '127.0.0.1', resolve);
  });
  const jiraApiPort = jiraApiServer.address().port;

  let mode = 'normal';
  const apiBodies = [];
  const apiSessionHeaders = [];
  const titleApiServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      apiBodies.push(parsed);
      const sessHeader = req.headers['x-session-id'] || '';
      apiSessionHeaders.push(sessHeader);

      if (mode === 'reject-reasoning-effort' && (parsed.reasoning_effort || parsed.thinking)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort / thinking' } }));
        return;
      }

      const prompt = parsed.messages?.[0]?.content || '';
      const items = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
      const candidate = items[0] || {};
      const isCondense = /-condense$/.test(sessHeader);
      const isTruncateRetry = /-retry$/.test(sessHeader);

      if (mode === 'truncated-empty' || (mode === 'truncated-recover' && !isTruncateRetry)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens: 4096, completion_tokens_details: { reasoning_tokens: 4096, text_tokens: 0 } },
        }));
        return;
      }

      let title = '搭建日报周报自动化流程与钉钉格式规则';
      if (mode === 'truncated-recover') {
        title = '精简重试恢复的完整标题';
      } else if (mode === 'reject-reasoning-effort') {
        title = '兼容不支持reasoning参数的摘要模型';
      } else if (mode === 'unchanged') {
        title = candidate.oldTitle;
      } else if (mode === 'bare-jira') {
        title = 'LAGSW-10393';
      } else if (mode === 'heal-broken') {
        title = '日报周报自动化构建与多端同步规则';
      } else if (mode === 'jira-chinese-partial') {
        title = 'LAGSW-10102 白点未聚集排查与统计读图指南';
      } else if (mode === 'jira-target-second') {
        title = 'LAGSW-10282 评审补丁与核查';
      } else if (mode === 'jira-unknown-id') {
        title = 'LAGSW-99999 独立核查记录';
      } else if (mode === 'condense-recover') {
        title = isCondense
          ? '长会话多轮迭代压缩后的完整标题'
          : '这是一个明显超过八十字硬上限的冗长会话标题样例把前面几十轮的每一处细碎改动和规则微调全部平铺直叙堆叠在一起用于验证系统必须拒绝过长标题并触发单次精简重试而不是从半个词中间直接硬截断留下残缺末尾';
      } else if (mode === 'condense-still-ellipsis') {
        title = isCondense
          ? '仍然以省略号结尾的不合规标题…'
          : '首次返回就以省略号结尾的不合规标题…';
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify([{ id: candidate.id, title }]) }, finish_reason: 'stop' }],
      }));
    });
  });
  await new Promise((resolve, reject) => {
    titleApiServer.once('error', reject);
    titleApiServer.listen(0, '127.0.0.1', resolve);
  });
  const titleApiPort = titleApiServer.address().port;

  const fixedTs = '2026-12-30T03:00:00.000Z';
  const writeSeedSession = (id, title, titleSource, messages) => {
    const sess = {
      id,
      title,
      titleSource,
      agent: 'codex',
      cwd: workDir,
      permissionMode: 'yolo',
      codexGateway: 'direct-apirouter',
      created: fixedTs,
      updated: fixedTs,
      messages,
    };
    fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify(sess, null, 2));
  };

  // Seed a 6-turn daily-report session (no Jira IDs yet) with a valid auto title
  const reportSessionId = 'hardening-report-session';
  const reportMsgs = [];
  for (let i = 1; i <= 6; i++) {
    reportMsgs.push({ role: 'user', content: `梳理日报周报规范第 ${i} 轮讨论`, timestamp: fixedTs });
    reportMsgs.push({ role: 'assistant', content: `已更新日报周报第 ${i} 轮规范。`, timestamp: fixedTs });
  }
  writeSeedSession(reportSessionId, '搭建日报周报自动化流程与钉钉格式规则', 'auto', reportMsgs);

  // Seed a damaged auto-titled session ending with ellipsis to verify trivial turns still self-heal it
  const brokenSessionId = 'hardening-broken-ellipsis';
  writeSeedSession(brokenSessionId, 'LAGSW-10393 [M57] 移植 162432/168…', 'auto', [
    { role: 'user', content: '整理日报周报流程', timestamp: fixedTs },
    { role: 'assistant', content: '已整理流程。', timestamp: fixedTs },
  ]);

  // Seed a multi-Jira session (two early tickets) to test Chinese partial matching & targeted augmentation
  const multiJiraSessionId = 'hardening-multi-jira';
  writeSeedSession(multiJiraSessionId, 'AWB 白点统计问题分析', 'prompt', [
    { role: 'user', content: '先看 LAGSW-10102 白点未聚集问题，再看 LAGSW-10282 补丁', timestamp: fixedTs },
    { role: 'assistant', content: '已分析两个工单。', timestamp: fixedTs },
  ]);

  try {
    await withServer({
      PORT: String(port),
      CC_WEB_PASSWORD: password,
      CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir,
      CC_WEB_LOGS_DIR: logsDir,
      HOME: homeDir,
      CODEX_LITELLM_END_USER_ID: 'title-hardening-user',
      JIRA_API_TOKEN: 'jira-test-token',
      JIRA_BASE_URL: `http://127.0.0.1:${jiraApiPort}`,
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
    }, async () => {
      const { ws, messages } = await connectWs(port, password);
      await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
      const setSummaryModel = (model) => {
        fs.writeFileSync(path.join(configDir, 'notify.json'), JSON.stringify({
          provider: 'off',
          summary: {
            enabled: false,
            autoTitle: true,
            apiSource: 'custom',
            apiBase: `http://127.0.0.1:${titleApiPort}`,
            apiKey: 'test-key',
            model,
          },
        }, null, 2));
      };
      setSummaryModel('glm-flash-test');

      const sendTurn = async (sessionId, text) => {
        ws.send(JSON.stringify({ type: 'message', text, sessionId, mode: 'yolo', agent: 'codex' }));
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
        await sleep(220);
      };

      // 1) Trivial confirmation turns on valid auto-titled session skip API entirely
      const beforeTrivialCount = apiBodies.length;
      await sendTurn(reportSessionId, '提交推送');
      await sendTurn(reportSessionId, '好的，继续吧！');
      assert(apiBodies.length === beforeTrivialCount, `Trivial followup turns must skip auto-title API (got ${apiBodies.length - beforeTrivialCount} calls)`);

      // 2) Late multi-ticket paste (>=3 Jira IDs in turn 7+ of a >=6-turn session) must not query Jira or pollute jiraIssues
      mode = 'unchanged';
      const beforePasteJira = queriedJiraKeys.length;
      await sendTurn(reportSessionId, '对比昨日日报样例：LAGSW-10393、LAGSW-10299、LAGSW-10445 的格式排版');
      assert(queriedJiraKeys.length === beforePasteJira, `Late multi-ticket paste must not trigger Jira lookups (queried ${queriedJiraKeys.slice(beforePasteJira).join(',')})`);
      const pasteReq = apiBodies[apiBodies.length - 1];
      assert(pasteReq.reasoning_effort === 'none' && pasteReq.thinking?.type === 'disabled', 'Auto-title request must disable reasoning via reasoning_effort and thinking');
      const pastePrompt = pasteReq.messages[0].content;
      const pasteCandidates = JSON.parse(pastePrompt.slice(pastePrompt.lastIndexOf('\n') + 1));
      assert((pasteCandidates[0].jiraIssues || []).length === 0, 'Late multi-ticket paste must keep jiraIssues empty');
      assert(pasteCandidates[0].titleSource === 'auto', 'Existing valid auto title must be marked as auto in prompt');
      assert(JSON.parse(fs.readFileSync(path.join(sessionsDir, `${reportSessionId}.json`), 'utf8')).title === '搭建日报周报自动化流程与钉钉格式规则', 'Unchanged model output must preserve auto title');

      // 3) API 4096 empty truncation retries once with minimal prompt; if still failing, NEVER falls back to Jira
      mode = 'truncated-empty';
      const beforeTruncFailCount = apiBodies.length;
      await sendTurn(reportSessionId, '另外顺便提一下 LAGSW-10393 在日报里的链接样式');
      assert(apiBodies.length - beforeTruncFailCount === 2, `Truncated empty API response must trigger 1 minimal-prompt retry (got ${apiBodies.length - beforeTruncFailCount} calls)`);
      assert(/-retry$/.test(apiSessionHeaders[apiSessionHeaders.length - 1]), 'Truncated empty retry must use -retry session header');
      const afterTruncated = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${reportSessionId}.json`), 'utf8'));
      assert(afterTruncated.title === '搭建日报周报自动化流程与钉钉格式规则', `API failure must never overwrite existing auto title with Jira fallback (got ${afterTruncated.title})`);

      // 3b) Minimal-prompt retry succeeds when first call is truncated empty
      mode = 'truncated-recover';
      await sendTurn(reportSessionId, '补充测试截断后的精简提示词单次重试恢复');
      const afterTruncRecover = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${reportSessionId}.json`), 'utf8'));
      assert(afterTruncRecover.title === '精简重试恢复的完整标题', `Minimal-prompt retry must recover from first-call truncation (got ${afterTruncRecover.title})`);

      // 4) Bare Jira ID returned for an existing auto title must NOT downgrade it
      mode = 'bare-jira';
      await sendTurn(reportSessionId, '调整日报里 LAGSW-10393 的超链接格式');
      const afterBareJira = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${reportSessionId}.json`), 'utf8'));
      assert(afterBareJira.title === '精简重试恢复的完整标题', `Bare Jira ID must not downgrade existing auto title (got ${afterBareJira.title})`);

      // 5) Over-long title triggers one condense retry and never slices mid-word; failed ellipsis retry keeps old title
      mode = 'condense-recover';
      const beforeCondenseCount = apiBodies.length;
      await sendTurn(reportSessionId, '补充跨年归档规则与仓库推送说明');
      assert(apiBodies.length - beforeCondenseCount === 2, `Over-long draft must trigger exactly one condense retry (got ${apiBodies.length - beforeCondenseCount} calls)`);
      assert(/-condense$/.test(apiSessionHeaders[apiSessionHeaders.length - 1]), 'Condense retry must use -condense session header');
      const afterCondense = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${reportSessionId}.json`), 'utf8'));
      assert(afterCondense.title === '长会话多轮迭代压缩后的完整标题', `Condense retry must apply clean title (got ${afterCondense.title})`);

      mode = 'condense-still-ellipsis';
      await sendTurn(reportSessionId, '再调整一次周报模板的缩进');
      const afterBadCondense = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${reportSessionId}.json`), 'utf8'));
      assert(afterBadCondense.title === '长会话多轮迭代压缩后的完整标题', `Ellipsis title must never be persisted (got ${afterBadCondense.title})`);

      // 6) Broken existing auto title ending with ellipsis MUST NOT be skipped by trivial followup throttle
      mode = 'heal-broken';
      await sendTurn(brokenSessionId, '继续');
      const healed = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${brokenSessionId}.json`), 'utf8'));
      assert(healed.title === '日报周报自动化构建与多端同步规则', `Damaged ellipsis title must self-heal even on short turn (got ${healed.title})`);

      // 7) Chinese partial matching in titleIncludesJiraSummary + targeted augmentation + unknown Jira ID
      mode = 'jira-chinese-partial';
      await sendTurn(multiJiraSessionId, '总结白点未聚集的定位结论');
      const afterZhPartial = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${multiJiraSessionId}.json`), 'utf8'));
      assert(afterZhPartial.title === 'LAGSW-10102 白点未聚集排查与统计读图指南', `Chinese partial phrase match must not trigger duplicate Jira prepend (got ${afterZhPartial.title})`);

      mode = 'jira-target-second';
      await sendTurn(multiJiraSessionId, '继续核查第二个工单补丁');
      const afterTargetSecond = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${multiJiraSessionId}.json`), 'utf8'));
      assert(afterTargetSecond.title === 'LAGSW-10282 AWBS/AES cpu loading优化；评审补丁与核查', `Augmentation must target the exact Jira ID in the title (got ${afterTargetSecond.title})`);

      mode = 'jira-unknown-id';
      await sendTurn(multiJiraSessionId, '补充核查独立记录');
      const afterUnknownJira = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${multiJiraSessionId}.json`), 'utf8'));
      assert(afterUnknownJira.title === 'LAGSW-99999 独立核查记录', `Jira ID without fetched summary must be accepted instead of falling back to jiraIssues[0] (got ${afterUnknownJira.title})`);

      // 8) HTTP 400 rejecting reasoning_effort automatically retries without it and caches unsupported status
      setSummaryModel('no-reasoning-model');
      mode = 'reject-reasoning-effort';
      const beforeFallbackIdx = apiBodies.length;
      await sendTurn(multiJiraSessionId, '验证不兼容 reasoning_effort 的模型回退');
      const fallbackPair = apiBodies.slice(beforeFallbackIdx);
      assert(fallbackPair.length === 2, `400 on reasoning_effort must trigger 1 fallback retry (got ${fallbackPair.length})`);
      assert(fallbackPair[0].reasoning_effort === 'none' && fallbackPair[0].thinking?.type === 'disabled' && !('reasoning_effort' in fallbackPair[1]) && !('thinking' in fallbackPair[1]), 'Fallback retry must omit reasoning_effort and thinking');
      const afterFallback = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${multiJiraSessionId}.json`), 'utf8'));
      assert(afterFallback.title === '兼容不支持reasoning参数的摘要模型', `Fallback retry must succeed and update title (got ${afterFallback.title})`);

      mode = 'unchanged';
      const beforeCachedIdx = apiBodies.length;
      await sendTurn(multiJiraSessionId, '验证缓存后直接省略 reasoning_effort');
      const cachedCalls = apiBodies.slice(beforeCachedIdx);
      assert(cachedCalls.length === 1 && !('reasoning_effort' in cachedCalls[0]) && !('thinking' in cachedCalls[0]), 'Cached unsupported model must omit reasoning_effort and thinking on subsequent calls');

      const logEntries = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line));
      assert(logEntries.some((e) => e.event === 'auto_title_skipped' && e.reason === 'trivial_turn'), 'Trivial followup skip must be logged');
      assert(logEntries.some((e) => e.event === 'auto_title_unchanged'), 'Unchanged auto title must be logged as auto_title_unchanged');
      ws.close();
    });
  } finally {
    await new Promise((resolve) => titleApiServer.close(resolve));
    await new Promise((resolve) => jiraApiServer.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Auto session title hardening checks passed.');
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
    assert(afterChoice.messages.some((m) => m.role === 'assistant' && /Claude mock handled.*recover me/.test(m.content || '')), 'Replay must include the assistant reply');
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

async function testAntigravityIntegration() {
  assert(defaultNewSessionGateway('agy') === '', 'agy default gateway must be the CLI default (empty)');
  assert(normalizeGatewayForAgent('agy', 'proxy-apirouter') === 'direct-apirouter', 'agy proxy gateway must normalize to direct');
  const agyTurnStats = createTurnStats({
    agent: 'agy',
    usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 250 },
    durationMs: 2000,
    durationSource: 'process_wall_time',
    usageSource: 'agy_step_usage',
  });
  assert(agyTurnStats && agyTurnStats.cacheHitRate === 0.8, `agy cacheHitRate mismatch: ${agyTurnStats?.cacheHitRate}`);
  assert(agyTurnStats && agyTurnStats.outputTokensPerSecond === 125, `agy outputTokensPerSecond mismatch: ${agyTurnStats?.outputTokensPerSecond}`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir, workDir]) mkdirp(dir);

  const adminSettingsPath = path.join(tempRoot, 'admin_settings.json');
  fs.writeFileSync(adminSettingsPath, JSON.stringify({
    models: {
      list: [
        { modelId: 'gemini-4-hydrogen-medium' },
        { modelId: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
        { modelId: 'gemini-helium-low' },
        { modelId: 'gemini-helium-medium' },
        { modelId: 'gemini-helium-high' },
      ],
    },
  }));

  const password = 'AgyTestPassword!123';
  const port = await getFreePort();
  const acpLogPath = path.join(tempRoot, 'agy-acp.log');
  const acpStatePath = path.join(tempRoot, 'agy-acp-state.json');

  await withServer({
    PORT: String(port),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    AGY_PATH: MOCK_AGY,
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '',
    MOCK_AGY_ACP_LOG: acpLogPath,
    MOCK_AGY_ACP_STATE_FILE: acpStatePath,
    CC_WEB_AGY_ADMIN_SETTINGS_PATH: adminSettingsPath,
    LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
    LLMPROXY_API_KEY: 'sk-mock-llmproxy',
    APIROUTER_BASE_URL: 'https://apirouter.mock.local/v1',
    APIROUTER_API_KEY: 'sk-mock-apirouter',
  }, async () => {
    const { ws, messages, token } = await connectWs(port, password);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');

    ws.send(JSON.stringify({ type: 'list_models' }));
    const modelOpts = await nextMessage(messages, ws, (msg) => msg.type === 'model_options');
    assert(Array.isArray(modelOpts.agyModels) && modelOpts.agyModels.length === 5, 'model_options must include agyModels');
    assert(modelOpts.agyDefaultModel === 'gemini-4-hydrogen-medium', 'agyDefaultModel must match admin_settings first model');
    assert(Array.isArray(modelOpts.agyFamilies) && modelOpts.agyFamilies.length === 3,
      'model_options must group agy variants into base families');
    const carbonFamily = modelOpts.agyFamilies.find((f) => f.value === 'gemini-4-carbon');
    assert(carbonFamily && carbonFamily.label === 'Gemini 4 Carbon'
      && JSON.stringify(carbonFamily.efforts) === JSON.stringify(['high']),
      `agy family must expose only tiers present in the catalog: ${JSON.stringify(carbonFamily)}`);
    const heliumFamily = modelOpts.agyFamilies.find((f) => f.value === 'gemini-helium');
    assert(heliumFamily && heliumFamily.label === 'Gemini Helium'
      && JSON.stringify(heliumFamily.efforts) === JSON.stringify(['low', 'medium', 'high']),
      `agy family must group non gemini-4 families too: ${JSON.stringify(heliumFamily)}`);
    const heliumModel = modelOpts.agyModels.find((m) => m.value === 'gemini-helium-medium');
    assert(heliumModel && heliumModel.label === 'Gemini Helium (Medium)',
      `agy model label must format non gemini-4 families: ${JSON.stringify(heliumModel)}`);
    assert(Array.isArray(modelOpts.agyEfforts) && modelOpts.agyEfforts.join(',') === 'low,medium,high,xhigh',
      'agyEfforts must not include claude-only max');

    // Requesting proxy-apirouter for agy must normalize to direct-apirouter.
    ws.send(JSON.stringify({ type: 'new_session', cwd: workDir, agent: 'agy', mode: 'plan', codexGateway: 'proxy-apirouter' }));
    const created = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'agy');
    const sessionId = created.sessionId;
    assert(created.codexGateway === 'direct-apirouter', `agy proxy gateway should normalize to direct-apirouter, got ${created.codexGateway}`);
    assert(created.model === 'gemini-4-hydrogen-medium', `unexpected agy default model: ${created.model}`);

    // Turn 1: initial message with tool execution & usage (including normal mention of "context window")
    ws.send(JSON.stringify({ type: 'message', text: 'explain context window usage', sessionId, mode: 'plan', agent: 'agy' }));
    const toolStart = await nextMessage(messages, ws, (msg) => msg.type === 'tool_start');
    assert(toolStart.toolUseId === 'agy_step_1' && toolStart.name === 'run_command', 'agy tool_start must use agy_step_<index>');
    assert(toolStart.kind === 'command_execution' && toolStart.meta?.subtitle === 'pwd',
      `agy run_command tool_start must carry command_execution kind and subtitle (got ${JSON.stringify(toolStart)})`);
    const toolEnd = await nextMessage(messages, ws, (msg) => msg.type === 'tool_end' && msg.toolUseId === 'agy_step_1');
    assert(/mock-agy-cwd/.test(toolEnd.result || ''), 'agy tool_end must carry command output');
    const turnStatsMsg = await nextMessage(messages, ws, (msg) => msg.type === 'turn_stats' && msg.sessionId === sessionId);
    assert(turnStatsMsg.stats && turnStatsMsg.stats.cacheHitRate === 0.8, `turnStats cacheHitRate must be 0.8 (got ${turnStatsMsg.stats?.cacheHitRate})`);
    assert(turnStatsMsg.stats.durationSource === 'process_wall_time',
      `agy speed must use the local process wall time, not cumulative result.duration_seconds (got ${turnStatsMsg.stats?.durationSource})`);
    assert(turnStatsMsg.stats.durationMs > 0 && turnStatsMsg.stats.durationMs < 3600000,
      `agy duration must come from this turn's process window (got ${turnStatsMsg.stats?.durationMs})`);
    assert(turnStatsMsg.stats.outputTokensPerSecond > 1,
      `turnStats speed must use the turn process window instead of the cumulative duration_seconds (got ${turnStatsMsg.stats?.outputTokensPerSecond})`);
    assert(turnStatsMsg.stats.usageSource === 'agy_step_usage' && turnStatsMsg.stats.usage.outputTokens === 250,
      `agy turn usage must come from step_update.usage, not cumulative result.usage (got ${JSON.stringify(turnStatsMsg.stats?.usage)})`);
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);

    const afterTurn1 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    assert(afterTurn1.agyConversationId && afterTurn1.agyConversationId.startsWith('agy-'), 'agyConversationId must be persisted');
    assert(afterTurn1.agyContextUsage && afterTurn1.agyContextUsage.usedTokens === 5250 && afterTurn1.agyContextUsage.source === 'agy_live',
      `Turn 1 must persist live agyContextUsage from step_update.usage (got ${JSON.stringify(afterTurn1.agyContextUsage)})`);
    assert(afterTurn1.lastTurnStats && afterTurn1.lastTurnStats.cacheHitRate === 0.8, 'Normal agy reply mentioning "context window" must still persist lastTurnStats');
    assert(Array.isArray(afterTurn1.agyCountedRunIds) && afterTurn1.agyCountedRunIds.length === 1, 'agyCountedRunIds must record counted runId');
    assert(afterTurn1.totalUsage.inputTokens === 5000 && afterTurn1.totalUsage.cachedInputTokens === 4000 && afterTurn1.totalUsage.outputTokens === 250,
      `unexpected agy totalUsage: ${JSON.stringify(afterTurn1.totalUsage)}`);
    assert(afterTurn1.messages.some((m) => m.role === 'assistant'
      && /resume=false/.test(m.content)
      && /gw=https:\/\/apirouter\.mock\.local\b/.test(m.content)),
      'Turn 1 must run without resume and strip /v1 from AGY_LLM_GATEWAY_URL');

    // Switch model + effort via /model (unknown model warns yet allows, known model is quiet)
    ws.send(JSON.stringify({ type: 'message', text: '/model custom-agy-preview medium', sessionId, mode: 'plan', agent: 'agy' }));
    const unknownWarn = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /不在当前 Antigravity 可用列表/.test(msg.message || ''));
    assert(unknownWarn, 'agy /model should warn when model is not in catalog');
    const customChanged = await nextMessage(messages, ws, (msg) => msg.type === 'model_changed' && msg.model === 'custom-agy-preview');
    assert(customChanged.effort === 'medium', 'agy /model should still apply unknown model with effort');

    ws.send(JSON.stringify({ type: 'message', text: '/model gemini-helium high', sessionId, mode: 'plan', agent: 'agy' }));
    const heliumChanged = await nextMessage(messages, ws, (msg) => msg.type === 'model_changed' && msg.model === 'gemini-helium-high');
    assert(heliumChanged.model === 'gemini-helium-high' && heliumChanged.effort === 'high',
      'agy /model must compose tier ids for non gemini-4 families');

    ws.send(JSON.stringify({ type: 'message', text: '/model gemini-4-carbon-high xhigh', sessionId, mode: 'plan', agent: 'agy' }));
    const unsupportedEffort = await nextMessage(messages, ws,
      (msg) => msg.type === 'system_message' && /不支持 effort: xhigh/.test(msg.message || ''));
    assert(unsupportedEffort, 'agy /model must clamp an unsupported effort to a tier the family actually has');
    const modelChanged = await nextMessage(messages, ws, (msg) => msg.type === 'model_changed' && msg.model === 'gemini-4-carbon-high');
    assert(modelChanged.model === 'gemini-4-carbon-high' && modelChanged.effort === 'high',
      'agy /model must keep the model suffix tier when the requested effort is unavailable');

    // Saving Claude model config must NOT touch agy sessions.
    const modelCfgProbe = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    assert(modelCfgProbe.model === 'gemini-4-carbon-high', 'agy model must remain intact before model_config test');

    // /compact must be intercepted without spawning agy
    const logBeforeCompact = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    const spawnCountBefore = logBeforeCompact.split('\n').filter((l) => l.includes('"event":"process_spawn"')).length;
    ws.send(JSON.stringify({ type: 'message', text: '/compact', sessionId, mode: 'plan', agent: 'agy' }));
    const compactTip = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /暂不支持手动/.test(msg.message || ''));
    assert(compactTip, 'agy /compact must return unsupported system_message');
    await sleep(150);
    const logAfterCompact = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8');
    const spawnCountAfter = logAfterCompact.split('\n').filter((l) => l.includes('"event":"process_spawn"')).length;
    assert(spawnCountAfter === spawnCountBefore, 'agy /compact must not spawn child process');

    // /cost must report Token counts
    ws.send(JSON.stringify({ type: 'message', text: '/cost', sessionId, mode: 'plan', agent: 'agy' }));
    const costMsg = await nextMessage(messages, ws, (msg) => msg.type === 'system_message' && /累计 Token/.test(msg.message || ''));
    assert(/输入 5000/.test(costMsg.message), `unexpected /cost output: ${costMsg.message}`);

    // Turn 2 with image attachment: must carry --conversation, --add-dir, --model, --effort, and ANTIGRAVITY_USER_SYNC_DISABLED=1
    const pngBuffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const attachment = await uploadAttachment(port, token, {
      filename: 'tiny.png',
      mime: 'image/png',
      data: pngBuffer,
    });
    assert(attachment?.id, 'attachment upload must succeed for agy');

    ws.send(JSON.stringify({
      type: 'message',
      text: 'describe this image',
      sessionId,
      mode: 'yolo',
      agent: 'agy',
      attachments: [attachment],
    }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
    const afterTurn2 = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    const lastAssistant = afterTurn2.messages[afterTurn2.messages.length - 1];
    assert(/resume=true/.test(lastAssistant.content)
      && /syncDisabled=1/.test(lastAssistant.content)
      && /model=gemini-4-carbon-high/.test(lastAssistant.content)
      // 档位已编码在 --model 后缀里，spawn 不再单独传 --effort
      && /effort=none/.test(lastAssistant.content)
      && /addDir=1/.test(lastAssistant.content)
      && /view_file/.test(lastAssistant.content),
      `Turn 2 assertions failed on content: ${lastAssistant.content}`);
    assert(afterTurn2.totalUsage.inputTokens === 10000 && afterTurn2.totalUsage.outputTokens === 500,
      'Turn 2 must accumulate totalUsage');

    // /goal rewrite check
    ws.send(JSON.stringify({ type: 'message', text: '/goal finish check', sessionId, mode: 'yolo', agent: 'agy' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
    const afterGoal = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
    assert(/Create and persist a durable goal/.test(afterGoal.messages[afterGoal.messages.length - 1].content),
      'agy /goal must rewrite prompt instead of sending raw /goal');

    // Context limit failure on agy must NOT trigger auto-compact
    ws.send(JSON.stringify({ type: 'message', text: 'trigger agy context limit', sessionId, mode: 'yolo', agent: 'agy' }));
    const ctxErr = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/maximum context length/i.test(ctxErr.message || ''), `expected context limit error, got ${ctxErr.message}`);
    const ctxDone = await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
    assert(ctxDone.willContinue === false, 'agy context limit failure must not schedule auto-compact');

    // Upstream Antigravity account disabled by Google: keep the selected gateway in the final error
    // and identify the upstream account instead of blaming the cc-web API key.
    ws.send(JSON.stringify({ type: 'message', text: 'trigger agy upstream disabled', sessionId, mode: 'yolo', agent: 'agy' }));
    const disabledErr = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/Antigravity 上游账号不可用/.test(disabledErr.message || '')
      && /apirouter/.test(disabledErr.message || '')
      && !/直连/.test(disabledErr.message || '')
      && /Google 禁用/.test(disabledErr.message || ''),
    `agy disabled upstream account must surface as an upstream account failure (got ${disabledErr.message})`);
    assert(!/(?:请检查|请确认).*API Key/.test(disabledErr.message || ''),
      `agy disabled upstream account must not ask the user to fix the API key (got ${disabledErr.message})`);
    await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);

    // AGY ACP context usage probe on load_session + dbStamp cache + WAL invalidation + /clear reset
    const agyConvDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirp(agyConvDir);
    const agyDbPath = path.join(agyConvDir, `${afterTurn1.agyConversationId}.db`);
    fs.writeFileSync(agyDbPath, 'sqlite-turn1');
    fs.writeFileSync(acpStatePath, JSON.stringify({ used: 100485, size: 1048576 }));
    messages.length = 0;

    ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    const acpCtx1 = await nextMessage(messages, ws, (msg) => msg.type === 'context_usage'
      && msg.sessionId === sessionId
      && msg.contextUsage?.source === 'agy_acp');
    assert(acpCtx1.contextUsage.usedTokens === 100485
      && acpCtx1.contextUsage.windowTokens === 1048576
      && acpCtx1.contextUsage.percent === 9.6,
      `unexpected AGY ACP context_usage: ${JSON.stringify(acpCtx1.contextUsage)}`);

    // Reload with unchanged db must reuse cached agyContextUsage without spawning another ACP probe
    messages.length = 0;
    ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    const cachedLoad = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    assert(cachedLoad.contextUsage?.percent === 9.6 && cachedLoad.contextUsage?.source === 'agy_acp',
      `cached AGY load_session must return cached contextUsage (got ${JSON.stringify(cachedLoad.contextUsage)})`);
    await sleep(250);
    const acpCallsAfterCacheHit = fs.readFileSync(acpLogPath, 'utf8').trim().split('\n').filter(Boolean);
    assert(acpCallsAfterCacheHit.length === 1,
      `unchanged AGY db must not re-probe ACP (got ${acpCallsAfterCacheHit.length} probes)`);

    // WAL change invalidates dbStamp cache and triggers async ACP refresh
    fs.writeFileSync(`${agyDbPath}-wal`, 'wal-updated-content');
    fs.writeFileSync(acpStatePath, JSON.stringify({ used: 150000, size: 1048576 }));
    messages.length = 0;
    ws.send(JSON.stringify({ type: 'load_session', sessionId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    const acpCtx2 = await nextMessage(messages, ws, (msg) => msg.type === 'context_usage'
      && msg.sessionId === sessionId
      && msg.contextUsage?.usedTokens === 150000);
    assert(acpCtx2.contextUsage.percent === 14.3, `unexpected WAL-refreshed AGY percent: ${JSON.stringify(acpCtx2.contextUsage)}`);
    const acpCallsAfterWal = fs.readFileSync(acpLogPath, 'utf8').trim().split('\n').filter(Boolean);
    assert(acpCallsAfterWal.length === 2, `WAL change must trigger second ACP probe (got ${acpCallsAfterWal.length})`);

    // /clear must reset AGY contextUsage
    messages.length = 0;
    ws.send(JSON.stringify({ type: 'message', text: '/clear', sessionId, mode: 'yolo', agent: 'agy' }));
    const clearedInfo = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
    assert(clearedInfo.contextUsage?.usedTokens === null && clearedInfo.contextUsage?.percent === null,
      `/clear must clear AGY contextUsage (got ${JSON.stringify(clearedInfo.contextUsage)})`);

    ws.close();
  });

  // Launcher-injected AGY_CLI_AUTO_COMPACT_OVERRIDE must dynamically become effective context ceiling
  // (including upgrading sessions cached before override detection was added).
  const ovPort = await getFreePort();
  const ovPolicyFile = path.join(tempRoot, 'agy-auto-compact-policy.txt');
  fs.writeFileSync(ovPolicyFile, '512000\n');
  const ovWrapperPath = path.join(tempRoot, 'agy-policy-wrapper.sh');
  fs.writeFileSync(ovWrapperPath, [
    '#!/bin/sh',
    `if [ -r "${ovPolicyFile}" ]; then`,
    `  AGY_CLI_AUTO_COMPACT_OVERRIDE="$(tr -d '\\r\\n' < "${ovPolicyFile}")"`,
    '  export AGY_CLI_AUTO_COMPACT_OVERRIDE',
    'fi',
    `exec "${process.execPath}" "${MOCK_AGY}" "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(ovWrapperPath, 0o755);

  const legacySessId = crypto.randomUUID();
  const legacyConvId = 'legacy-conv-override-1111';
  const legacyConvDir = path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations');
  mkdirp(legacyConvDir);
  const legacyDbPath = path.join(legacyConvDir, `${legacyConvId}.db`);
  fs.writeFileSync(legacyDbPath, 'sqlite-legacy');
  const legacyStamp = require('../lib/agy-acp').getAgyConversationDbStamp(legacyConvId, legacyConvDir);
  fs.writeFileSync(path.join(sessionsDir, `${legacySessId}.json`), JSON.stringify({
    id: legacySessId,
    title: 'Legacy AGY Cache Upgrade',
    agent: 'agy',
    model: 'gemini-4-carbon-high',
    cwd: workDir,
    agyConversationId: legacyConvId,
    agyContextUsage: {
      usedTokens: 100485,
      windowTokens: 1048576,
      model: 'gemini-4-carbon-high',
      sessionModel: 'gemini-4-carbon-high',
      dbStamp: legacyStamp,
      source: 'agy_acp',
      updatedAt: new Date().toISOString(),
    },
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    messages: [],
  }));
  fs.writeFileSync(acpStatePath, JSON.stringify({ used: 100485, size: 1048576 }));

  await withServer({
    PORT: String(ovPort),
    CC_WEB_PASSWORD: password,
    CC_WEB_CONFIG_DIR: configDir,
    CC_WEB_SESSIONS_DIR: sessionsDir,
    CC_WEB_LOGS_DIR: logsDir,
    HOME: homeDir,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    AGY_PATH: ovWrapperPath,
    AGY_CLI_AUTO_COMPACT_OVERRIDE: '',
    MOCK_AGY_ACP_STATE_FILE: acpStatePath,
    CC_WEB_AGY_ADMIN_SETTINGS_PATH: adminSettingsPath,
    LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
    LLMPROXY_API_KEY: 'sk-mock-llmproxy',
    APIROUTER_BASE_URL: 'https://apirouter.mock.local/v1',
    APIROUTER_API_KEY: 'sk-mock-apirouter',
  }, async () => {
    const { ws, messages } = await connectWs(ovPort, password);
    ws.send(JSON.stringify({ type: 'load_session', sessionId: legacySessId }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === legacySessId);
    const upgraded = await nextMessage(messages, ws, (msg) => msg.type === 'context_usage'
      && msg.sessionId === legacySessId
      && msg.contextUsage?.windowTokens === 512000);
    assert(upgraded.contextUsage.usedTokens === 100485
      && upgraded.contextUsage.modelWindowTokens === 1048576
      && upgraded.contextUsage.autoCompactOverride === '512000'
      && upgraded.contextUsage.percent === 19.6,
      `launcher AGY_CLI_AUTO_COMPACT_OVERRIDE must drive effective percent (got ${JSON.stringify(upgraded.contextUsage)})`);
    ws.close();
  });

  // Check stdin EPIPE resilience & recovery idempotency & missing catalog default model
  const epipeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-epipe-'));
  const epipeCfg = path.join(epipeRoot, 'config');
  const epipeSessions = path.join(epipeRoot, 'sessions');
  const epipeLogs = path.join(epipeRoot, 'logs');
  const epipeHome = path.join(epipeRoot, 'home');
  const epipeWork = path.join(epipeRoot, 'work');
  for (const dir of [epipeCfg, epipeSessions, epipeLogs, epipeHome, epipeWork]) mkdirp(dir);

  // Seed a leftover -run directory with an already-counted runId to verify recoverProcesses does not double-count usage
  const recSessId = crypto.randomUUID();
  const recRunId = 'run-already-counted-1';
  fs.writeFileSync(path.join(epipeSessions, `${recSessId}.json`), JSON.stringify({
    id: recSessId,
    title: 'Recovery Idempotency',
    agent: 'agy',
    created: new Date().toISOString(),
    updated: new Date().toISOString(),
    totalUsage: { inputTokens: 5000, cachedInputTokens: 4000, outputTokens: 250 },
    agyCountedRunIds: [recRunId],
    messages: [],
  }));
  const recRunDir = path.join(epipeSessions, `${recSessId}-run`);
  mkdirp(recRunDir);
  fs.writeFileSync(path.join(recRunDir, 'pid'), '999999');
  fs.writeFileSync(path.join(recRunDir, 'run-id'), recRunId);
  fs.writeFileSync(path.join(recRunDir, 'output.jsonl'), `${JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'agy-rec-1',
      status: 'SUCCESS',
      response: 'recovered reply',
      duration_seconds: 1.0,
      usage: { input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 250 },
    },
  })}\n`);

  const epipePort = await getFreePort();
  const epipePass = 'AgyEpipe!123';
  await withServer({
    PORT: String(epipePort),
    CC_WEB_PASSWORD: epipePass,
    CC_WEB_CONFIG_DIR: epipeCfg,
    CC_WEB_SESSIONS_DIR: epipeSessions,
    CC_WEB_LOGS_DIR: epipeLogs,
    HOME: epipeHome,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    AGY_PATH: '/nonexistent/agy-missing-bin',
    CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(epipeRoot, 'missing_admin_settings.json'),
  }, async () => {
    const recovered = JSON.parse(fs.readFileSync(path.join(epipeSessions, `${recSessId}.json`), 'utf8'));
    assert(recovered.totalUsage.inputTokens === 5000 && recovered.totalUsage.outputTokens === 250,
      `recoverProcesses must not double-count already counted agy runId (got ${JSON.stringify(recovered.totalUsage)})`);

    const { ws, messages } = await connectWs(epipePort, epipePass);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    // Requesting list_models for claude must NOT query missing agy CLI or report agyModelsQueried
    ws.send(JSON.stringify({ type: 'list_models', agent: 'claude' }));
    const claudeOnlyModels = await nextMessage(messages, ws, (msg) => msg.type === 'model_options');
    assert(claudeOnlyModels.agyModelsQueried === false && claudeOnlyModels.agyDefaultModel === '',
      'list_models for claude must skip agy CLI query');

    // When agy catalog is unavailable, new_session must leave model empty rather than hardcoding
    ws.send(JSON.stringify({ type: 'new_session', cwd: epipeWork, agent: 'agy', mode: 'yolo' }));
    const emptyModelSession = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'agy');
    assert(!emptyModelSession.model, `unavailable agy catalog must not hardcode default model, got "${emptyModelSession.model}"`);
    const savedEmpty = JSON.parse(fs.readFileSync(path.join(epipeSessions, `${emptyModelSession.sessionId}.json`), 'utf8'));
    assert(savedEmpty.model === '', `persisted agy session model must be empty when catalog unavailable, got "${savedEmpty.model}"`);
    ws.close();
  });

  // Separate server with MOCK_AGY_EPIPE=1 to verify early child exit on stdin pipe does not crash server
  const epipePort2 = await getFreePort();
  await withServer({
    PORT: String(epipePort2),
    CC_WEB_PASSWORD: epipePass,
    CC_WEB_CONFIG_DIR: epipeCfg,
    CC_WEB_SESSIONS_DIR: epipeSessions,
    CC_WEB_LOGS_DIR: epipeLogs,
    HOME: epipeHome,
    CLAUDE_PATH: MOCK_CLAUDE,
    CODEX_PATH: MOCK_CODEX,
    AGY_PATH: MOCK_AGY,
    MOCK_AGY_EPIPE: '1',
    CC_WEB_AGY_ADMIN_SETTINGS_PATH: adminSettingsPath,
    LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
    LLMPROXY_API_KEY: 'sk-mock-llmproxy',
  }, async () => {
    const { ws, messages } = await connectWs(epipePort2, epipePass);
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    ws.send(JSON.stringify({ type: 'message', text: 'early exit stdin test', agent: 'agy', mode: 'yolo' }));
    const errMsg = await nextMessage(messages, ws, (msg) => msg.type === 'error');
    assert(/Antigravity|early exit|退出码 2/.test(errMsg.message || ''), `expected error message on early agy exit, got ${errMsg.message}`);
    await nextMessage(messages, ws, (msg) => msg.type === 'done');
    // Server must remain alive and responsive after stdin EPIPE
    ws.send(JSON.stringify({ type: 'list_sessions' }));
    await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
    ws.close();
  });

  fs.rmSync(epipeRoot, { recursive: true, force: true });
  fs.rmSync(tempRoot, { recursive: true, force: true });
  console.log('Antigravity integration checks passed.');
}

async function testAntigravityReviewFixes() {
  // 1. Explicit agy gateway missing credentials must fail instead of falling back.
  {
    const makeRuntime = ({ gatewayEnv, fallbackEnv }) => createAgentRuntime({
      processEnv: { HOME: os.tmpdir() },
      CLAUDE_PATH: '',
      CODEX_PATH: '',
      AGY_PATH: MOCK_AGY,
      MODEL_MAP: {},
      loadModelConfig: () => ({}),
      applyCustomTemplateToSettings: () => {},
      loadCodexConfig: () => ({}),
      prepareCodexCustomRuntime: () => null,
      resolveCodexGatewayEnv: (upstream) => gatewayEnv[upstream] || { baseUrl: '', apiKey: '' },
      resolveAnthropicGateway: () => ({ baseUrl: '', authToken: '' }),
      resolveAgyDefaultGateway: () => fallbackEnv || { baseUrl: '', apiKey: '' },
      codexProxyBaseUrl: () => '',
      gatewayParts,
      wsSend: () => {},
      truncateObj: (x) => x,
      sanitizeToolInput: (_, x) => x,
      isInjectedClaudeUserEntry: () => false,
      loadSession: () => null,
      saveSession: () => {},
      setRuntimeSessionId: () => {},
      clearRuntimeSessionId: () => {},
      getRuntimeSessionId: () => null,
    });

    const fallbackAvailable = { baseUrl: 'https://fallback.unit.test', apiKey: 'sk-unit-fallback' };
    for (const upstream of ['llmproxy', 'apirouter']) {
      const gwName = `direct-${upstream}`;
      const missingKey = makeRuntime({
        gatewayEnv: { [upstream]: { baseUrl: `https://${upstream}.unit.test/v1`, apiKey: '' } },
        fallbackEnv: fallbackAvailable,
      }).buildAgySpawnSpec({ agent: 'agy', codexGateway: gwName });
      assert(missingKey.error && missingKey.error.includes(upstream),
        `${gwName} missing apiKey must return error even when fallback is configured`);

      const missingUrl = makeRuntime({
        gatewayEnv: { [upstream]: { baseUrl: '', apiKey: `sk-unit-${upstream}` } },
        fallbackEnv: fallbackAvailable,
      }).buildAgySpawnSpec({ agent: 'agy', codexGateway: gwName });
      assert(missingUrl.error && missingUrl.error.includes(upstream),
        `${gwName} missing baseUrl must return error even when fallback is configured`);

      const okSpec = makeRuntime({
        gatewayEnv: { [upstream]: { baseUrl: `https://${upstream}.unit.test/v1`, apiKey: `sk-unit-${upstream}` } },
        fallbackEnv: fallbackAvailable,
      }).buildAgySpawnSpec({ agent: 'agy', codexGateway: gwName });
      assert(!okSpec.error, `${gwName} with full credentials must succeed`);
      assert(okSpec.env.AGY_LLM_GATEWAY_URL === `https://${upstream}.unit.test`,
        `${gwName} must strip /v1 from AGY_LLM_GATEWAY_URL`);
      assert(okSpec.env.AGY_LLM_GATEWAY_API_KEY === `sk-unit-${upstream}`,
        `${gwName} must inject matching API key`);
      assert(okSpec.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL === 'openai',
        `${gwName} must set openai wire protocol`);
    }

    const implicitFallback = makeRuntime({
      gatewayEnv: {},
      fallbackEnv: fallbackAvailable,
    }).buildAgySpawnSpec({ agent: 'agy', codexGateway: '' });
    assert(!implicitFallback.error && implicitFallback.env.AGY_LLM_GATEWAY_URL === 'https://fallback.unit.test',
      'Empty session gateway may use resolveAgyDefaultGateway fallback');

    const implicitCliDefault = makeRuntime({
      gatewayEnv: {},
      fallbackEnv: { baseUrl: '', apiKey: '' },
    }).buildAgySpawnSpec({ agent: 'agy', codexGateway: '' });
    assert(!implicitCliDefault.error && !implicitCliDefault.env.AGY_LLM_GATEWAY_URL,
      'Empty session gateway without fallback must defer to CLI default without error');
  }

  // 2. Frontend model_options out-of-order merge & empty agy gateway overview label.
  {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const caseStart = appSource.indexOf("case 'model_options': {");
    const caseEnd = appSource.indexOf('case \'resume_generating\':', caseStart);
    assert(caseStart >= 0 && caseEnd > caseStart, 'Could not locate case model_options in public/app.js');
    const caseBody = appSource
      .slice(caseStart, caseEnd)
      .replace("case 'model_options': {", '')
      .replace(/break;\s*\}\s*$/, '');

    const applyModelOptions = new Function(
      'state',
      'msg',
      'updateModelBadge',
      'renderSessionOverview',
      `let { modelCatalog, agyModelsQueried, sessionOverviewOpen } = state;
       ${caseBody}
       return { modelCatalog, agyModelsQueried };`,
    );

    let state = { modelCatalog: null, agyModelsQueried: false, sessionOverviewOpen: false };
    state = {
      ...state,
      ...applyModelOptions(state, {
        models: ['claude-sonnet-4-6'],
        codexModels: [{ value: 'gpt-5.4', label: 'gpt-5.4' }],
        agyModels: [{ value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen' }],
        agyDefaultModel: 'gemini-4-hydrogen-medium',
        agyModelsQueried: true,
      }, () => {}, () => {}),
    };
    assert(state.agyModelsQueried === true && state.modelCatalog.agyModels.length === 1,
      'First queried model_options must populate agyModels');

    // Out-of-order unqueried response arrives afterwards with empty agyModels
    state = {
      ...state,
      ...applyModelOptions(state, {
        models: ['claude-opus-4-6'],
        codexModels: [{ value: 'gpt-5.4', label: 'gpt-5.4' }],
        agyModels: [],
        agyDefaultModel: '',
        agyModelsQueried: false,
      }, () => {}, () => {}),
    };
    assert(state.agyModelsQueried === true, 'agyModelsQueried must stay true');
    assert(state.modelCatalog.agyModels.length === 1 && state.modelCatalog.agyModels[0].value === 'gemini-4-hydrogen-medium',
      'Unqueried model_options must not wipe already queried agyModels');
    assert(state.modelCatalog.agyDefaultModel === 'gemini-4-hydrogen-medium',
      'Unqueried model_options must preserve agyDefaultModel');
    assert(state.modelCatalog.models[0] === 'claude-opus-4-6',
      'Merged model_options must keep fresh non-agy catalog fields');

    const gwStart = appSource.indexOf('function getSessionOverviewGateway(session) {');
    const gwEnd = appSource.indexOf('function getSessionOverviewModel(session) {', gwStart);
    assert(gwStart >= 0 && gwEnd > gwStart, 'Could not locate getSessionOverviewGateway in public/app.js');
    const getGatewayFn = new Function(
      'normalizeAgent',
      'normalizeGatewayForAgent',
      'GATEWAY_LABELS',
      'currentClaudeMode',
      'codexConfigCache',
      `${appSource.slice(gwStart, gwEnd)}\nreturn getSessionOverviewGateway;`,
    )(
      (a) => (a === 'codex' || a === 'agy' ? a : 'claude'),
      normalizeGatewayForAgent,
      {
        'direct-apirouter': 'apirouter',
        'direct-llmproxy': 'llmproxy',
        'direct-mm_magpie': 'mm_magpie',
      },
      'local',
      { gateway: 'direct-apirouter' },
    );
    const emptyAgyOverview = getGatewayFn({ agent: 'agy', codexGateway: '' });
    assert(emptyAgyOverview.label === 'CLI / 默认配置',
      `Empty agy session overview gateway must show CLI / 默认配置, got ${emptyAgyOverview.label}`);
    const explicitAgyOverview = getGatewayFn({ agent: 'agy', codexGateway: 'direct-llmproxy' });
    assert(explicitAgyOverview.label === 'llmproxy',
      `Explicit agy session overview gateway must show llmproxy, got ${explicitAgyOverview.label}`);
  }

  // 3. Async new_session stale view guards under slow `agy models`
  const makeSlowClaudeScript = (dir) => {
    const p = path.join(dir, 'slow-claude.js');
    fs.writeFileSync(p, `#!/usr/bin/env node
const crypto = require('crypto');
let sid = crypto.randomUUID();
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
write({ type: 'system', session_id: sid });
setTimeout(() => write({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'STREAM_PART_1' }] } }), 40);
setTimeout(() => write({ type: 'assistant', session_id: sid, message: { content: [{ type: 'text', text: 'STREAM_PART_2' }] } }), 700);
setTimeout(() => write({ type: 'result', session_id: sid, total_cost_usd: 0 }), 900);
`);
    fs.chmodSync(p, 0o755);
    return p;
  };

  // 3a. Switching back to a streaming session during slow new_session must not hijack view or detach stream
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-stale-load-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const slowClaude = makeSlowClaudeScript(root);
    const port = await getFreePort();
    const pass = 'AgyStaleLoad!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: slowClaude,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'claude', mode: 'yolo' }));
        const claudeInfo = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');
        const claudeSid = claudeInfo.sessionId;

        ws.send(JSON.stringify({ type: 'message', text: 'slow stream', sessionId: claudeSid, agent: 'claude', mode: 'yolo' }));
        await nextMessage(messages, ws, (m) => m.type === 'text_delta' && /STREAM_PART_1/.test(m.text || ''));

        const idxBeforeSlowNew = messages.length;
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'agy', mode: 'yolo' }));
        await sleep(60);
        ws.send(JSON.stringify({ type: 'load_session', sessionId: claudeSid }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === claudeSid);

        // Claude stream must stay attached and finish normally
        await nextMessage(messages, ws, (m) => m.type === 'text_delta' && /STREAM_PART_2/.test(m.text || ''));
        await nextMessage(messages, ws, (m) => m.type === 'done' && m.sessionId === claudeSid);
        await sleep(150);

        const afterMsgs = messages.slice(idxBeforeSlowNew);
        assert(!afterMsgs.some((m) => m.type === 'session_info' && m.agent === 'agy'),
          'Stale agy new_session must not emit session_info after user switched back to Claude session');
        const listsWithAgy = afterMsgs.filter((m) => m.type === 'session_list'
          && Array.isArray(m.sessions) && m.sessions.some((s) => s.agent === 'agy'));
        assert(listsWithAgy.length > 0, 'Stale agy new_session must still save session and refresh session_list');
        const savedFiles = fs.readdirSync(sess).filter((f) => f.endsWith('.json'));
        assert(savedFiles.length === 2, `Expected 2 persisted sessions, got ${savedFiles.length}`);
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3b. detach_view / auto-new message / close during slow new_session
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-stale-detach-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'AgyStaleDetach!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        const idxDetach = messages.length;
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'agy', mode: 'yolo' }));
        await sleep(50);
        ws.send(JSON.stringify({ type: 'detach_view' }));
        await nextMessage(messages, ws, (m) => m.type === 'session_list'
          && Array.isArray(m.sessions) && m.sessions.some((s) => s.agent === 'agy'));
        await sleep(100);
        assert(!messages.slice(idxDetach).some((m) => m.type === 'session_info' && m.agent === 'agy'),
          'detach_view must prevent stale new_session from emitting session_info');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3c. Rapid consecutive new_session / auto-created message supersedes older slow new_session
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-stale-seq-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'AgyStaleSeq!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        const idxStart = messages.length;
        // Slow agy new_session followed immediately by auto-created claude message (no sessionId)
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'agy', mode: 'yolo' }));
        await sleep(50);
        ws.send(JSON.stringify({ type: 'message', text: 'claude auto session wins', agent: 'claude', mode: 'yolo' }));
        const claudeInfo = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');
        await nextMessage(messages, ws, (m) => m.type === 'done' && m.sessionId === claudeInfo.sessionId);
        await nextMessage(messages, ws, (m) => m.type === 'session_list'
          && Array.isArray(m.sessions) && m.sessions.some((s) => s.agent === 'agy'));
        await sleep(100);

        const slice = messages.slice(idxStart);
        assert(!slice.some((m) => m.type === 'session_info' && m.agent === 'agy'),
          'Superseded slow agy new_session must not override subsequent auto-created message session');
        assert(fs.readdirSync(sess).filter((f) => f.endsWith('.json')).length === 2,
          'Both superseded agy session and auto-created claude session must be saved');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3c2. Consecutive new_session calls & genuine uncached slow-query ws close
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-consecutive-close-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'AgyConsecutiveClose!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        // First uncached slow agy new_session closes mid-flight before agy models resolves
        const connClose = await connectWs(port, pass);
        await nextMessage(connClose.messages, connClose.ws, (m) => m.type === 'session_list');
        connClose.ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'agy', mode: 'yolo' }));
        await sleep(60);
        connClose.ws.close();
        await sleep(550);

        const observer = await connectWs(port, pass);
        const listAfterClose = await nextMessage(observer.messages, observer.ws, (m) => m.type === 'session_list');
        assert(listAfterClose.sessions.some((s) => s.agent === 'agy'),
          'Uncached slow new_session whose ws closed mid-flight must still persist and keep server healthy');
        observer.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3c3. Consecutive new_session calls on uncached server: #2 must win over #1
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-consecutive-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'AgyConsecutive!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        const idxConsec = messages.length;
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'agy', mode: 'yolo' }));
        await sleep(30);
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'claude', mode: 'yolo' }));
        const secondInfo = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');
        await nextMessage(messages, ws, (m) => m.type === 'session_list'
          && Array.isArray(m.sessions) && m.sessions.some((s) => s.agent === 'agy'));
        await sleep(100);
        const agyInfos = messages.slice(idxConsec).filter((m) => m.type === 'session_info' && m.agent === 'agy');
        assert(agyInfos.length === 0 && secondInfo.agent === 'claude',
          'Second new_session must win the view over earlier consecutive new_session');
        assert(fs.readdirSync(sess).filter((f) => f.endsWith('.json')).length === 2,
          'Both consecutive sessions must be persisted on disk');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3d. Remote new_session switched away during slow agy models still initializes in background without hijacking view
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-stale-remote-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    fs.writeFileSync(path.join(cfg, 'dev.json'), JSON.stringify({
      ssh: {
        hosts: [{
          id: 'mock-host',
          name: 'Mock Host',
          host: '127.0.0.1',
          port: 22,
          user: 'tester',
          authType: 'key',
          identityFile: '~/.ssh/id_test',
        }],
      },
    }));
    const port = await getFreePort();
    const pass = 'AgyStaleRemote!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'claude', mode: 'yolo' }));
        const baseSession = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');

        const idxBeforeRemote = messages.length;
        ws.send(JSON.stringify({
          type: 'new_session',
          agent: 'agy',
          mode: 'yolo',
          taskMode: 'remote',
          sshHostId: 'mock-host',
          remoteCwd: '/opt/remote-work',
        }));
        await sleep(50);
        ws.send(JSON.stringify({ type: 'load_session', sessionId: baseSession.sessionId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === baseSession.sessionId);

        const listMsg = await nextMessage(messages, ws, (m) => m.type === 'session_list'
          && Array.isArray(m.sessions) && m.sessions.some((s) => s.agent === 'agy'));
        const remoteAgyMeta = listMsg.sessions.find((s) => s.agent === 'agy');
        // Wait for background remote init spawn & completion
        await sleep(900);

        const slice = messages.slice(idxBeforeRemote);
        assert(!slice.some((m) => m.type === 'session_info' && m.agent === 'agy'),
          'Stale remote new_session must not hijack current view');
        assert(!slice.some((m) => m.type === 'text_delta' || m.type === 'tool_start'),
          'Background remote init of stale session must not stream into currently viewed session');

        const logLines = fs.readFileSync(path.join(logs, 'process.log'), 'utf8').split('\n').filter(Boolean);
        assert(logLines.some((l) => l.includes('"event":"process_spawn"') && l.includes('"agent":"agy"')),
          'Stale remote new_session must still trigger remote initialization spawn in background');
        const savedRemote = JSON.parse(fs.readFileSync(path.join(sess, `${remoteAgyMeta.id}.json`), 'utf8'));
        assert(Array.isArray(savedRemote.messages) && savedRemote.messages.some((m) => m.role === 'assistant'),
          'Background remote initialization must persist assistant response on disk');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3e. Auto-created agy message switched away during slow agy models runs in background without hijacking view
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-auto-msg-stale-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'AgyAutoMsgStale!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '450',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'claude', mode: 'yolo' }));
        const baseSession = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');

        const idxBeforeAuto = messages.length;
        ws.send(JSON.stringify({ type: 'message', text: 'auto agy background check', agent: 'agy', mode: 'yolo' }));
        await sleep(50);
        ws.send(JSON.stringify({ type: 'load_session', sessionId: baseSession.sessionId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === baseSession.sessionId);

        const listMsg = await nextMessage(messages, ws, (m) => m.type === 'session_list'
          && Array.isArray(m.sessions) && m.sessions.some((s) => s.agent === 'agy'));
        const autoAgyMeta = listMsg.sessions.find((s) => s.agent === 'agy');
        await sleep(900);

        const slice = messages.slice(idxBeforeAuto);
        assert(!slice.some((m) => m.type === 'session_info' && m.agent === 'agy'),
          'Stale auto-created agy message must not emit session_info after switching away');
        assert(!slice.some((m) => m.type === 'text_delta' || m.type === 'tool_start'),
          'Stale auto-created agy message must not stream into currently viewed session');
        const savedAuto = JSON.parse(fs.readFileSync(path.join(sess, `${autoAgyMeta.id}.json`), 'utf8'));
        assert(Array.isArray(savedAuto.messages) && savedAuto.messages.some((m) => m.role === 'assistant'),
          'Stale auto-created agy message must still complete in background');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3f. Background /loop run during in-flight slow agy new_session must not cancel the new_session viewSeq
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-loop-viewseq-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'AgyLoopViewSeq!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '1300',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
        LLMPROXY_BASE_URL: 'https://llmproxy.mock.local/v1',
        LLMPROXY_API_KEY: 'sk-mock-llmproxy',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');

        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'claude', mode: 'yolo' }));
        const claudeSession = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');
        ws.send(JSON.stringify({ type: 'message', text: '/loop 1s loop-heartbeat', sessionId: claudeSession.sessionId, agent: 'claude' }));
        await nextMessage(messages, ws, (m) => m.type === 'system_message' && /已设置 \/loop/.test(m.message || ''));

        await sleep(400);
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'agy', mode: 'yolo' }));
        // Loop fires ~600ms into the 1300ms agy models delay; new_session must still acquire the view!
        const agyInfo = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'agy', 4000);
        assert(agyInfo && agyInfo.agent === 'agy',
          'Background loop firing during slow new_session must not invalidate new_session viewSeq');

        // Clean up loop before closing
        ws.send(JSON.stringify({ type: 'message', text: '/loop off', sessionId: claudeSession.sessionId, agent: 'claude' }));
        await nextMessage(messages, ws, (m) => m.type === 'system_message' && /已停止/.test(m.message || ''));
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  console.log('Antigravity review fix checks passed.');
}

// 第二轮 review 修复回归：
//   C1 迟到的目录查询不得覆盖已完成的轮次、model_changed 必须带 sessionId
//   C2 欢迎页首条消息在等默认模型期间必须能被 abort，且不能拉起 CLI
//   C3 CLI / 默认配置哨兵（agy 空网关）与非 agy 拒绝
//   C4 `agy models` 子进程不得继承 CC_WEB_PASSWORD
//   S1 纯空白 delta 必须原样进入 segments
//   S2 normalizeSession 必须把 agyCountedRunIds 落成 []
async function testAntigravityReviewRound2Fixes() {
  const makeReviewRuntime = () => createAgentRuntime({
    processEnv: {
      HOME: os.tmpdir(),
      CC_WEB_PASSWORD: 'unit-secret-password',
      CLAUDECODE: '1',
      CLAUDE_CODE: '1',
      PATH: '/usr/bin',
    },
    CLAUDE_PATH: '',
    CODEX_PATH: '',
    AGY_PATH: MOCK_AGY,
    MODEL_MAP: {},
    loadModelConfig: () => ({}),
    applyCustomTemplateToSettings: () => {},
    loadCodexConfig: () => ({}),
    prepareCodexCustomRuntime: () => ({ mode: 'local' }),
    resolveCodexGatewayEnv: () => ({ baseUrl: 'https://unit.test/v1', apiKey: 'sk-unit' }),
    resolveAnthropicGateway: () => ({ baseUrl: '', authToken: '' }),
    resolveAgyDefaultGateway: () => ({ baseUrl: '', apiKey: '' }),
    codexProxyBaseUrl: () => '',
    gatewayParts,
    wsSend: () => {},
    truncateObj: (x) => x,
    sanitizeToolInput: (_, x) => x,
    isInjectedClaudeUserEntry: () => false,
    loadSession: () => null,
    saveSession: () => {},
    setRuntimeSessionId: () => {},
    clearRuntimeSessionId: () => {},
    getRuntimeSessionId: () => null,
  });

  // 1. CLI / 默认配置哨兵与 agy 默认值
  {
    assert(CLI_DEFAULT_GATEWAY === 'cli-default', 'CLI default gateway sentinel must be cli-default');
    assert(defaultNewSessionGateway('agy') === '', 'agy new-session default must be the empty CLI-default value');
    assert(normalizeGatewayForAgent('agy', CLI_DEFAULT_GATEWAY) === '',
      'agy cli-default must normalize to the empty persisted value');
    assert(normalizeGatewayForAgent('agy', '') === '', 'agy empty gateway must stay empty');
    assert(normalizeGatewayForAgent('agy', 'proxy-llmproxy') === 'direct-llmproxy',
      'agy proxy gateway must normalize to its direct route');
    assert(normalizeGatewayForAgent('agy', 'direct-apirouter') === 'direct-apirouter',
      'agy explicit direct gateway must survive normalization');
  }

  // 2. 子进程环境清理（C4）
  {
    const runtime = makeReviewRuntime();
    const baseEnv = {
      HOME: os.tmpdir(),
      CC_WEB_PASSWORD: 'unit-secret-password',
      CLAUDECODE: '1',
      CLAUDE_CODE: '1',
      PATH: '/usr/bin',
    };
    const cleanEnv = runtime.sanitizeAgentChildEnv(baseEnv);
    assert(!Object.prototype.hasOwnProperty.call(cleanEnv, 'CC_WEB_PASSWORD'),
      'sanitizeAgentChildEnv must delete CC_WEB_PASSWORD');
    assert(!Object.prototype.hasOwnProperty.call(cleanEnv, 'CLAUDECODE')
      && !Object.prototype.hasOwnProperty.call(cleanEnv, 'CLAUDE_CODE'),
      'sanitizeAgentChildEnv must delete Claude Code session markers');
    assert(cleanEnv.CC_WEB_SESSION === '1', 'sanitizeAgentChildEnv must set CC_WEB_SESSION');
    assert(cleanEnv.PATH === '/usr/bin', 'sanitizeAgentChildEnv must keep unrelated env');
    assert(baseEnv.CC_WEB_PASSWORD === 'unit-secret-password',
      'sanitizeAgentChildEnv must not mutate the caller env');

    const agySpec = runtime.buildAgySpawnSpec({ agent: 'agy', codexGateway: '', model: 'gemini-unit' });
    assert(!agySpec.error, `buildAgySpawnSpec must not error for CLI-default gateway: ${agySpec.error}`);
    assert(!Object.prototype.hasOwnProperty.call(agySpec.env, 'CC_WEB_PASSWORD'),
      'buildAgySpawnSpec must reuse sanitizeAgentChildEnv');
    assert(agySpec.env.CC_WEB_SESSION === '1', 'buildAgySpawnSpec must mark CC_WEB_SESSION');

    const heliumSpec = runtime.buildAgySpawnSpec({ agent: 'agy', codexGateway: '', model: 'gemini-helium', effort: 'high' });
    const heliumModelIdx = heliumSpec.args.indexOf('--model');
    assert(heliumModelIdx >= 0 && heliumSpec.args[heliumModelIdx + 1] === 'gemini-helium-high',
      `buildAgySpawnSpec must compose tier suffix for non gemini-4 families: ${JSON.stringify(heliumSpec.args)}`);
    const orchestratorSpec = runtime.buildAgySpawnSpec({
      agent: 'agy', codexGateway: '', model: 'gemini-pro-orchestrator-neon', effort: 'high',
    });
    const orchestratorModelIdx = orchestratorSpec.args.indexOf('--model');
    assert(orchestratorModelIdx >= 0 && orchestratorSpec.args[orchestratorModelIdx + 1] === 'gemini-pro-orchestrator-neon',
      `buildAgySpawnSpec must not append tier suffix to orchestrator models: ${JSON.stringify(orchestratorSpec.args)}`);

    const codexSpec = runtime.buildCodexSpawnSpec({ agent: 'codex', codexGateway: 'direct-apirouter', model: 'gpt-unit' });
    assert(!codexSpec.error, `buildCodexSpawnSpec must not error in unit env: ${codexSpec.error}`);
    assert(!Object.prototype.hasOwnProperty.call(codexSpec.env, 'CC_WEB_PASSWORD'),
      'buildCodexSpawnSpec must reuse sanitizeAgentChildEnv');
  }

  // 3. S1：纯空白 delta 必须原样落进 fullText 与 segments
  {
    const runtime = makeReviewRuntime();
    const entry = { agent: 'agy', ws: null, fullText: '', toolCalls: [], segments: [], lastError: null, recoveryReplay: true };
    for (const delta of ['One', ' ', 'two', '\n\n', 'Three']) {
      runtime.processAgyEvent(entry, {
        event: 'step_update',
        step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: delta },
      }, 'session');
    }
    assert(entry.fullText === 'One two\n\nThree', `agy fullText must keep whitespace deltas, got ${JSON.stringify(entry.fullText)}`);
    const textSegments = entry.segments.filter((segment) => segment.type === 'text');
    assert(entry.segments.length === 1 && textSegments.length === 1,
      `whitespace deltas must stay in one text segment, got ${JSON.stringify(entry.segments)}`);
    assert(textSegments[0].content === 'One two\n\nThree',
      `agy segments must preserve whitespace, got ${JSON.stringify(textSegments[0].content)}`);
  }

  // 3b. agy 的 result.usage 是会话累计值；本轮用量只能按 step_update.usage 累加
  {
    const runtime = makeReviewRuntime();
    const entry = { agent: 'agy', ws: null, fullText: '', toolCalls: [], segments: [], lastError: null, recoveryReplay: true };
    runtime.processAgyEvent(entry, {
      event: 'step_update',
      step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response',
        usage: { input_tokens: 100, cache_read_tokens: 400, output_tokens: 20 } },
    }, 'session');
    // 同一步重复上报必须去重
    runtime.processAgyEvent(entry, {
      event: 'step_update',
      step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response',
        usage: { input_tokens: 100, cache_read_tokens: 400, output_tokens: 20 } },
    }, 'session');
    runtime.processAgyEvent(entry, {
      event: 'step_update',
      step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response',
        usage: { input_tokens: 50, cache_read_tokens: 0, output_tokens: 30 } },
    }, 'session');
    assert(entry.lastUsage.input_tokens === 550 && entry.lastUsage.cached_input_tokens === 400 && entry.lastUsage.output_tokens === 50,
      `agy turn usage must sum distinct steps (got ${JSON.stringify(entry.lastUsage)})`);
    // result.usage 的累计值不能覆盖或追加到本轮用量
    runtime.processAgyEvent(entry, {
      event: 'result',
      result: { status: 'SUCCESS', usage: { input_tokens: 999999, cache_read_tokens: 888888, output_tokens: 777777 } },
    }, 'session');
    assert(entry.lastUsage.output_tokens === 50 && entry.usageSource === 'agy_step_usage',
      `result.usage must not replace agy step usage (got ${JSON.stringify(entry.lastUsage)}, source=${entry.usageSource})`);
  }

  // 4. 前端：C1 model_changed 按 sessionId 归属 / C3 agy 才有 CLI 默认选项
  {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');

    const caseStart = appSource.indexOf("case 'model_changed': {");
    const caseEnd = appSource.indexOf("case 'effort_changed':", caseStart);
    assert(caseStart >= 0 && caseEnd > caseStart, 'Could not locate case model_changed in public/app.js');
    const caseBody = appSource
      .slice(caseStart, caseEnd)
      .replace("case 'model_changed': {", '')
      .replace(/break;\s*\}\s*$/, '');
    const applyModelChanged = new Function(
      'state',
      'msg',
      'updateCachedSession',
      'syncSessionOverviewMetadata',
      'updateModelBadge',
      `let { currentSessionId, currentModel, currentEffort } = state;
       ${caseBody}
       return { currentSessionId, currentModel, currentEffort };`,
    );

    const cacheWrites = [];
    let badgeUpdates = 0;
    const updateCachedSession = (sessionId, mutator) => {
      const snapshot = { model: '', effort: '' };
      mutator(snapshot);
      cacheWrites.push({ sessionId, ...snapshot });
    };
    const overviewWrites = [];
    const syncSessionOverviewMetadata = (sessionId, metadata) => overviewWrites.push({ sessionId, ...metadata });

    const stateA = { currentSessionId: 'session-a', currentModel: 'old-model', currentEffort: '' };
    const afterOther = applyModelChanged(stateA, { model: 'new-model', effort: 'high', sessionId: 'session-b' },
      updateCachedSession, syncSessionOverviewMetadata, () => { badgeUpdates += 1; });
    assert(cacheWrites.length === 1 && cacheWrites[0].sessionId === 'session-b'
      && cacheWrites[0].model === 'new-model' && cacheWrites[0].effort === 'high',
      'Delayed model_changed must update its own session cache');
    assert(overviewWrites.length === 1 && overviewWrites[0].sessionId === 'session-b',
      'Delayed model_changed must update its own overview metadata');
    assert(afterOther.currentModel === 'old-model' && badgeUpdates === 0,
      'model_changed addressed to another session must not touch the visible model badge');

    const afterCurrent = applyModelChanged(stateA, { model: 'new-model', effort: 'high', sessionId: 'session-a' },
      updateCachedSession, syncSessionOverviewMetadata, () => { badgeUpdates += 1; });
    assert(afterCurrent.currentModel === 'new-model' && afterCurrent.currentEffort === 'high' && badgeUpdates === 1,
      'model_changed for the current session must update the badge');

    // 空 sessionId 表示 /model 是在欢迎页执行的：即便当前已经打开别的会话，
    // 这条回执也不该改它的徽标（第四轮 review P2）。
    const afterWelcome = applyModelChanged(stateA, { model: 'welcome-model', sessionId: '' },
      updateCachedSession, syncSessionOverviewMetadata, () => { badgeUpdates += 1; });
    assert(afterWelcome.currentModel === 'old-model' && badgeUpdates === 1 && cacheWrites.length === 2,
      'model_changed without sessionId must not touch an open session badge');

    const optionsStart = appSource.indexOf('  function gatewayOptionsHtml(selected, agent = currentAgent) {');
    const optionsEnd = appSource.indexOf('  let currentSessionRunning = false;', optionsStart);
    assert(optionsStart >= 0 && optionsEnd > optionsStart, 'Could not locate gatewayOptionsHtml in public/app.js');
    const normStart = appSource.indexOf('  function normalizeGatewayForAgent(agent, value) {');
    const normEnd = appSource.indexOf('  function gatewayOptionsHtml(', normStart);
    assert(normStart >= 0 && normEnd > normStart, 'Could not locate normalizeGatewayForAgent in public/app.js');
    const uiNormalizeAgent = (a) => (a === 'codex' || a === 'agy' ? a : 'claude');
    const uiNormalizeGateway = (value) => {
      const raw = String(value || '').trim();
      return ['proxy-apirouter', 'proxy-llmproxy', 'direct-apirouter', 'direct-llmproxy', 'direct-mm_magpie'].includes(raw)
        ? raw
        : 'direct-apirouter';
    };
    const uiNormalizeGatewayForAgent = new Function(
      'normalizeAgent',
      'normalizeGateway',
      'CLI_DEFAULT_GATEWAY',
      `${appSource.slice(normStart, normEnd)}\nreturn normalizeGatewayForAgent;`,
    )(uiNormalizeAgent, uiNormalizeGateway, CLI_DEFAULT_GATEWAY);
    const gatewayOptionsHtml = new Function(
      'normalizeAgent',
      'normalizeGatewayForAgent',
      'GATEWAY_OPTIONS',
      'CLI_DEFAULT_GATEWAY',
      `${appSource.slice(optionsStart, optionsEnd)}\nreturn gatewayOptionsHtml;`,
    )(
      uiNormalizeAgent,
      uiNormalizeGatewayForAgent,
      [
        ['direct-apirouter', 'apirouter'],
        ['direct-llmproxy', 'llmproxy'],
        ['direct-mm_magpie', 'mm_magpie'],
      ],
      CLI_DEFAULT_GATEWAY,
    );
    const agyOptions = gatewayOptionsHtml('', 'agy');
    assert(agyOptions.includes(`value="${CLI_DEFAULT_GATEWAY}" selected`) && agyOptions.includes('CLI / 默认配置'),
      `agy gateway options must offer CLI / 默认配置 by default, got ${agyOptions}`);
    assert(!agyOptions.includes('proxy-'), 'agy gateway options must not offer proxy routes');
    const codexOptions = gatewayOptionsHtml('', 'codex');
    assert(!codexOptions.includes(CLI_DEFAULT_GATEWAY),
      'Non-agy gateway options must not offer the CLI default sentinel');
    assert(codexOptions.includes('value="direct-mm_magpie"'),
      'Codex gateway options must include direct-mm_magpie');
  }

  // 5. C1 + C3 + C4 + S2：慢目录查询下的 /model、CLI 默认切换与目录查询环境
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-review2-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const probePath = path.join(root, 'agy-models-env-probe.txt');
    const presetId = 'agy-review2-preset';
    fs.writeFileSync(path.join(sess, `${presetId}.json`), JSON.stringify({
      id: presetId,
      title: 'Agy review round 2',
      titleSource: 'prompt',
      created: '2026-11-30T00:00:00.000Z',
      updated: '2026-11-30T00:00:00.000Z',
      agent: 'agy',
      model: 'gemini-4-hydrogen-medium',
      codexGateway: '',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: work,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'AgyReviewRound2!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        // 目录查询故意放慢：修复前 /model 会 await 它，回来时整份写回旧 session
        MOCK_AGY_MODELS_DELAY_MS: '1200',
        MOCK_AGY_MODELS_ENV_PROBE: probePath,
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({ type: 'load_session', sessionId: presetId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === presetId);

        // S2：预置文件没有 agyCountedRunIds，任意一次保存都必须补成 []
        ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: presetId, gateway: 'direct-llmproxy' }));
        const firstGateway = await nextMessage(messages, ws, (m) => m.type === 'session_gateway' && m.sessionId === presetId);
        assert(firstGateway.codexGateway === 'direct-llmproxy',
          `agy must accept an explicit gateway, got ${JSON.stringify(firstGateway.codexGateway)}`);
        // C3：切回 CLI / 默认配置必须落成空字符串
        ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: presetId, gateway: CLI_DEFAULT_GATEWAY }));
        const secondGateway = await nextMessage(messages, ws, (m) => m.type === 'session_gateway' && m.sessionId === presetId);
        assert(secondGateway.codexGateway === '',
          `agy must be able to switch back to CLI / 默认配置, got ${JSON.stringify(secondGateway.codexGateway)}`);
        const afterGatewaySave = JSON.parse(fs.readFileSync(path.join(sess, `${presetId}.json`), 'utf8'));
        assert(Array.isArray(afterGatewaySave.agyCountedRunIds) && afterGatewaySave.agyCountedRunIds.length === 0,
          'normalizeSession must persist agyCountedRunIds as [] when the field is missing');

        // C1：/model 立即生效，紧接着的一轮不能被迟到的目录查询覆盖
        ws.send(JSON.stringify({ type: 'message', text: '/model gemini-4-carbon-high high', sessionId: presetId, mode: 'yolo', agent: 'agy' }));
        const changed = await nextMessage(messages, ws, (m) => m.type === 'model_changed' && m.model === 'gemini-4-carbon-high');
        assert(changed.sessionId === presetId,
          `model_changed must carry its own sessionId, got ${JSON.stringify(changed.sessionId)}`);
        assert(changed.effort === 'high', `model_changed effort mismatch: ${JSON.stringify(changed.effort)}`);

        ws.send(JSON.stringify({ type: 'message', text: 'turn after model switch', sessionId: presetId, mode: 'yolo', agent: 'agy' }));
        await nextMessage(messages, ws, (m) => m.type === 'text_delta' && /turn after model switch/.test(m.text || ''), 20000);
        await nextMessage(messages, ws, (m) => m.type === 'done' && m.sessionId === presetId, 20000);
        // 熬过目录查询延迟，确认没有迟到的整份写回
        await sleep(1600);
        const savedSession = JSON.parse(fs.readFileSync(path.join(sess, `${presetId}.json`), 'utf8'));
        assert(savedSession.model === 'gemini-4-carbon-high' && savedSession.effort === 'high',
          `model/effort must survive a late catalog query (model=${savedSession.model}, effort=${savedSession.effort})`);
        assert(savedSession.messages.some((m) => m.role === 'assistant' && /turn after model switch/.test(m.content || '')),
          'A late /model write must not overwrite the finished turn');
        assert(savedSession.messages.some((m) => m.role === 'assistant' && /model=gemini-4-carbon-high/.test(m.content || '')),
          'agy spawn must use the newly switched model');

        // C4：`agy models` 子进程必须复用同一套环境清理
        ws.send(JSON.stringify({ type: 'list_models' }));
        await nextMessage(messages, ws, (m) => m.type === 'model_options', 20000);
        await waitForFile(probePath, 5000);
        assert(fs.readFileSync(probePath, 'utf8') === 'absent',
          'agy models execFile must not inherit CC_WEB_PASSWORD');

        // C3：非 agy 会话不能切到 CLI / 默认配置
        ws.send(JSON.stringify({ type: 'new_session', cwd: work, agent: 'claude', mode: 'yolo' }));
        const claudeInfo = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');
        ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: claudeInfo.sessionId, gateway: CLI_DEFAULT_GATEWAY }));
        await nextMessage(messages, ws, (m) => m.type === 'error' && /只有 Antigravity/.test(m.message || ''), 10000);
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 6. C2：欢迎页首条消息在等默认模型期间 abort 必须生效且不拉起 CLI
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-pending-abort-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    for (const d of [cfg, sess, logs, home, work]) mkdirp(d);
    const logPath = path.join(logs, 'process.log');
    const readSpawnCount = () => (fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
      : 0);

    const port = await getFreePort();
    const pass = 'AgyPendingAbort!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '1200',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        const spawnCountBefore = readSpawnCount();
        const idxStart = messages.length;

        ws.send(JSON.stringify({ type: 'message', text: 'welcome message aborted before spawn', agent: 'agy', mode: 'yolo' }));
        await sleep(250);
        ws.send(JSON.stringify({ type: 'abort' }));
        const doneMsg = await nextMessage(messages, ws, (m) => m.type === 'done', 10000);
        assert(doneMsg.sessionId === '' && doneMsg.willContinue === false,
          `Aborted pending run must finish with an empty done, got ${JSON.stringify(doneMsg)}`);
        const slice = messages.slice(idxStart);
        assert(!slice.some((m) => m.type === 'session_info'),
          'Aborted first message must not create a session');
        assert(!slice.some((m) => m.type === 'text_delta' || m.type === 'tool_start' || m.type === 'tool_end'),
          'Aborted pending run must not stream any output');
        await sleep(300);
        assert(readSpawnCount() === spawnCountBefore,
          'Aborted pending run must never spawn the CLI');
        assert(fs.readdirSync(sess).filter((f) => f.endsWith('.json')).length === 0,
          'Aborted first message must not persist a session');

        // 服务仍然健康：随后的首条消息正常完成
        ws.send(JSON.stringify({ type: 'message', text: 'after abort works', agent: 'agy', mode: 'yolo' }));
        const afterDone = await nextMessage(messages, ws, (m) => m.type === 'done' && m.sessionId, 20000);
        assert(afterDone.sessionId, 'Server must stay healthy after a cancelled pending run');
        const createdSession = JSON.parse(fs.readFileSync(path.join(sess, `${afterDone.sessionId}.json`), 'utf8'));
        assert(createdSession.messages.some((m) => m.role === 'assistant' && /after abort works/.test(m.content || '')),
          'Message after a cancelled pending run must complete normally');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  console.log('Antigravity review round 2 checks passed.');
}

// 第三轮 review 修复回归：
//   P1-1 abort 后同一 ws 又发新请求，旧请求已记下的取消不能被新 token 遮掉
//   P1-2 取消回包只回给仍停留在发起请求视图的 ws；前端 done 按会话归属
//   P2-1 Claude /model 等目录期间网关被切换，必须按新网关重新校验
//   P2-2 Claude /model 等目录期间目标会话被删除，不能回成功
async function testPendingRunAndModelSwitchChecks() {
  const normalizeAgentForTest = (agent) => (agent === 'codex' || agent === 'agy' ? agent : 'claude');
  // 从 app.js 抽出真实的 case 'done' 处理器，供单元用例与服务端 e2e 回包共用。
  const loadDoneHandler = () => {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const doneStart = appSource.indexOf("case 'done':");
    const doneEnd = appSource.indexOf("case 'system_message': {", doneStart);
    const clearStart = appSource.indexOf('function clearPendingCreationRequestsForAgent');
    const clearEnd = appSource.indexOf('function takePendingGoalForSession', clearStart);
    assert(doneStart >= 0 && doneEnd > doneStart && clearStart >= 0 && clearEnd > clearStart,
      'Could not locate case done in public/app.js');
    return new Function(
      'state',
      'msg',
      'normalizeAgent',
      'finishGenerating',
      'tryDispatchQueuedMessage',
      'updateGoalBar',
      'pauseMessageQueueForSession',
      'invalidateSessionCache',
      'openSession',
      `let currentSessionId = state.currentSessionId;\nlet currentAgent = state.currentAgent;
let activeTurnRequestId = state.activeTurnRequestId || '';
let activeTurnContext = state.activeTurnContext || null;
let pendingGoalForNewSession = state.pendingGoalForNewSession || null;
let pendingGoalRequestId = state.pendingGoalRequestId || null;
const pendingCreationRequests = state.pendingCreationRequests || new Map();
const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();
${appSource.slice(clearStart, clearEnd)}
switch (msg.type) {\n${appSource.slice(doneStart, doneEnd)}\n}
return { pendingGoalForNewSession, pendingGoalRequestId, pendingCreationRequests, welcomeQueueRequestByAgent };`,
    );
  };

  // 1. P1-1：abort 后立刻发新请求（Map 里的 token 被替换），旧请求仍须取消
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-pending-replace-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const logPath = path.join(logs, 'process.log');
    const readSpawnCount = () => (fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
      : 0);

    const port = await getFreePort();
    const pass = 'PendingReplace!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '1200',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        const spawnsBefore = readSpawnCount();

        ws.send(JSON.stringify({ type: 'message', text: 'old request must stay cancelled', agent: 'agy', mode: 'yolo' }));
        await sleep(250);
        ws.send(JSON.stringify({ type: 'abort' }));
        // 不等旧请求收尾就发新请求：pendingRuns 里的 token 被替换
        ws.send(JSON.stringify({ type: 'message', text: 'new request must win', agent: 'agy', mode: 'yolo' }));

        const doneMsg = await nextMessage(messages, ws, (m) => m.type === 'done' && m.sessionId, 20000);
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${doneMsg.sessionId}.json`), 'utf8'));
        assert(saved.messages.some((m) => m.role === 'assistant' && /new request must win/.test(m.content || '')),
          'The request sent after abort must complete normally');
        assert(!JSON.stringify(messages).includes('old request must stay cancelled')
          && !JSON.stringify(saved.messages).includes('old request must stay cancelled'),
          'A request cancelled before its replacement must never reach the CLI');
        assert(readSpawnCount() - spawnsBefore === 1,
          `Only the surviving request may spawn the CLI, got ${readSpawnCount() - spawnsBefore} spawns`);
        assert(fs.readdirSync(sess).filter((f) => f.endsWith('.json')).length === 1,
          'A request cancelled before its replacement must not create its own session');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 2. P1-2：abort 后切走视图，取消回包不能发到新页面
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-pending-viewswitch-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const logPath = path.join(logs, 'process.log');
    const readSpawnCount = () => (fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
      : 0);

    const port = await getFreePort();
    const pass = 'PendingViewSwitch!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '1200',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        const spawnsBefore = readSpawnCount();

        ws.send(JSON.stringify({ type: 'message', text: 'pending request on welcome view', agent: 'agy', mode: 'yolo' }));
        await sleep(250);
        ws.send(JSON.stringify({ type: 'abort' }));
        // 立刻切到新会话：视图序号前进，旧请求已不可能再回包
        ws.send(JSON.stringify({ type: 'new_session', cwd: home, agent: 'agy', mode: 'yolo' }));
        const info = await nextMessage(messages, ws, (m) => m.type === 'session_info');
        await sleep(1400);
        assert(!messages.some((m) => m.type === 'done'),
          'A cancelled pending run must not send a stale done after the view switched');
        assert(readSpawnCount() === spawnsBefore,
          'A cancelled pending run must not spawn after the view switched');

        // 新视图仍然可用
        ws.send(JSON.stringify({ type: 'message', text: 'new view still works', sessionId: info.sessionId, agent: 'agy', mode: 'yolo' }));
        await nextMessage(messages, ws, (m) => m.type === 'done' && m.sessionId === info.sessionId, 20000);
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 3. 前端：done 按会话归属收尾（真实欢迎页的 currentSessionId 是 null）
  {
    const runDone = loadDoneHandler();
    const calls = [];
    const finishGenerating = (sessionId) => calls.push(['finish', sessionId]);
    const tryDispatchQueuedMessage = (sessionId) => calls.push(['dispatch', sessionId]);
    const run = (state, msg) => {
      calls.length = 0;
      runDone(state, msg, normalizeAgentForTest, finishGenerating, tryDispatchQueuedMessage,
        () => {}, () => {}, () => {}, () => {});
      return calls.slice();
    };

    let result = run({ currentSessionId: 'session-b', currentAgent: 'claude' }, { type: 'done', sessionId: 'session-a' });
    assert(result.length === 0, 'done for another session must not finish the current view');

    result = run({ currentSessionId: 'session-b', currentAgent: 'claude' }, { type: 'done', sessionId: 'session-b' });
    assert(result.length === 2 && result[0][0] === 'finish' && result[0][1] === 'session-b' && result[1][0] === 'dispatch',
      'done for the current session must finish and dispatch for that session');

    // 真实欢迎页：currentSessionId 在 resetChatView 里被置成 null，而不是 ''
    result = run({ currentSessionId: null, currentAgent: 'agy' }, { type: 'done', sessionId: '', agent: 'agy' });
    assert(result.length === 2 && result[0][0] === 'finish' && result[0][1] === '' && result[1][0] === 'dispatch',
      'done for the real welcome view must restore the send button');

    // 切到另一 Agent 的欢迎页时前端不发 detach_view，旧 Agent 的取消回包会照样到达
    result = run({ currentSessionId: null, currentAgent: 'claude' }, { type: 'done', sessionId: '', agent: 'agy' });
    assert(result.length === 0, 'done from another agent welcome page must not finish the current welcome view');

    // 旧服务端不带 agent 时，空 sessionId 仍按欢迎页收尾
    result = run({ currentSessionId: null, currentAgent: 'claude' }, { type: 'done', sessionId: '' });
    assert(result.length === 2, 'done without agent must still finish the welcome view');

    result = run({ currentSessionId: 'session-b', currentAgent: 'claude' }, { type: 'done', sessionId: '', agent: 'claude' });
    assert(result.length === 0, 'done without a session must not finish a real session view');

    // P2/S5：欢迎页请求在会话落成前被取消，已取消的 Goal 不能留给下一次新会话
    const goalBarUpdates = [];
    const runWithGoal = (state, msg) => {
      calls.length = 0;
      goalBarUpdates.length = 0;
      return runDone(
        state,
        msg,
        normalizeAgentForTest,
        (sessionId) => calls.push(['finish', sessionId]),
        (sessionId) => calls.push(['dispatch', sessionId]),
        () => goalBarUpdates.push('update'),
        () => {}, () => {}, () => {},
      );
    };

    // 带 requestId：只清这次请求，并清掉绑定在它上面的 Goal
    let pendingCreationRequests = new Map([
      ['new-1', { agent: 'agy', queueOwned: true }],
      ['new-2', { agent: 'agy', queueOwned: false }],
    ]);
    let goalOutcome = runWithGoal(
      {
        currentSessionId: null,
        currentAgent: 'agy',
        pendingGoalForNewSession: { active: true },
        pendingGoalRequestId: 'new-1',
        pendingCreationRequests,
      },
      { type: 'done', sessionId: '', agent: 'agy', requestId: 'new-1' },
    );
    assert(goalOutcome.pendingGoalForNewSession === null && goalOutcome.pendingGoalRequestId === null,
      'Cancelling the owning welcome-page request must drop its goal state');
    assert(!goalOutcome.pendingCreationRequests.has('new-1'),
      'The cancelled request must be removed from the pending creations');
    assert(goalOutcome.pendingCreationRequests.has('new-2'),
      'Another pending creation request must survive a cancelled request');
    assert(goalBarUpdates.length === 1, 'Clearing the cancelled goal must refresh the goal bar');

    // requestId 不匹配：只消费该请求，Goal 留给自己的请求
    pendingCreationRequests = new Map([
      ['new-1', { agent: 'agy', queueOwned: true }],
      ['new-2', { agent: 'agy', queueOwned: false }],
    ]);
    goalOutcome = runWithGoal(
      {
        currentSessionId: null,
        currentAgent: 'agy',
        pendingGoalForNewSession: { active: true },
        pendingGoalRequestId: 'new-1',
        pendingCreationRequests,
      },
      { type: 'done', sessionId: '', agent: 'agy', requestId: 'new-2' },
    );
    assert(goalOutcome.pendingGoalForNewSession !== null && goalOutcome.pendingGoalRequestId === 'new-1',
      'A done for another creation request must not clear the goal');
    assert(!goalOutcome.pendingCreationRequests.has('new-2') && goalOutcome.pendingCreationRequests.has('new-1'),
      'A done for another creation request must only consume that request');
    assert(goalBarUpdates.length === 0, 'Keeping the goal must not refresh the goal bar');

    // 旧版回执没有 requestId：按 Agent 兜底，只清该 Agent 的待建请求
    pendingCreationRequests = new Map([
      ['new-1', { agent: 'agy', queueOwned: true }],
      ['new-c', { agent: 'claude', queueOwned: true }],
    ]);
    goalOutcome = runWithGoal(
      {
        currentSessionId: null,
        currentAgent: 'agy',
        pendingGoalForNewSession: { active: true },
        pendingGoalRequestId: 'new-1',
        pendingCreationRequests,
      },
      { type: 'done', sessionId: '', agent: 'agy' },
    );
    assert(goalOutcome.pendingGoalForNewSession === null,
      'A legacy cancelled done must still drop the welcome-page goal');
    assert(!goalOutcome.pendingCreationRequests.has('new-1') && goalOutcome.pendingCreationRequests.has('new-c'),
      'The legacy fallback must only clear the pending creations of that agent');
    assert(goalBarUpdates.length === 1, 'The legacy fallback must refresh the goal bar');

    goalOutcome = runWithGoal(
      { currentSessionId: 'session-b', currentAgent: 'claude', pendingGoalForNewSession: { active: true } },
      { type: 'done', sessionId: 'session-b', agent: 'claude' },
    );
    assert(goalOutcome.pendingGoalForNewSession !== null,
      'A done for a real session must not clear a welcome-page goal state');

    goalOutcome = runWithGoal(
      { currentSessionId: null, currentAgent: 'claude', pendingGoalForNewSession: { active: true } },
      { type: 'done', sessionId: '', agent: 'agy' },
    );
    assert(goalOutcome.pendingGoalForNewSession !== null,
      'A stale done from another agent welcome page must not clear the current goal state');
  }

  // 4. P1：AGY 欢迎页点停止，服务端回 done('' + agent)，前端按欢迎页收尾
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-agy-welcome-abort-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const logPath = path.join(logs, 'process.log');
    const readSpawnCount = () => (fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
      : 0);

    const port = await getFreePort();
    const pass = 'AgyWelcomeAbort!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '1200',
        CC_WEB_AGY_ADMIN_SETTINGS_PATH: path.join(root, 'missing_admin_settings.json'),
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        const spawnsBefore = readSpawnCount();

        ws.send(JSON.stringify({ type: 'message', text: 'stop on agy welcome', agent: 'agy', mode: 'yolo' }));
        await sleep(250);
        ws.send(JSON.stringify({ type: 'abort' }));

        const done = await nextMessage(messages, ws, (m) => m.type === 'done', 15000);
        assert(done.sessionId === '',
          `A cancelled welcome-page run must report an empty sessionId (got ${JSON.stringify(done.sessionId)})`);
        assert(done.agent === 'agy', 'The cancelled welcome-page done must name the agent');
        assert(done.willContinue === false, 'The cancelled welcome-page done must not continue');
        assert(!messages.some((m) => m.type === 'error'), 'Stopping before launch must not surface an error');
        assert(readSpawnCount() === spawnsBefore, 'A cancelled welcome-page run must not spawn the CLI');
        assert(fs.readdirSync(sess).filter((f) => f.endsWith('.json')).length === 0,
          'A request cancelled before session creation must not create a session file');

        // 用刚收到的真实回包跑一遍前端处理器：欢迎页的生成态必须收尾
        const runDone = loadDoneHandler();
        const calls = [];
        runDone(
          { currentSessionId: null, currentAgent: 'agy' },
          done,
          normalizeAgentForTest,
          (sessionId) => calls.push(['finish', sessionId]),
          (sessionId) => calls.push(['dispatch', sessionId]),
          undefined,
          () => {},
          () => {},
          () => {},
        );
        assert(calls.length === 2 && calls[0][0] === 'finish' && calls[0][1] === '',
          'The real done receipt must restore the send button on the welcome page');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 5. P2：/model 在旧网关被拒，但等待期间切到的新网关支持该模型，应按新网关成功
  {
    const startModelServer = (models, delayMs) => new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        if (!req.url.startsWith('/v1/models')) {
          res.statusCode = 404;
          res.end('{}');
          return;
        }
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
        }, delayMs);
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });

    const apirouterServer = await startModelServer(['claude-shared-model'], 1200);
    const llmproxyServer = await startModelServer(['claude-shared-model', 'claude-only-llmproxy'], 300);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-model-gateway-accept-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const presetId = 'claude-gateway-accept';
    fs.writeFileSync(path.join(sess, `${presetId}.json`), JSON.stringify({
      id: presetId,
      title: 'Gateway switch makes the model valid',
      titleSource: 'prompt',
      created: '2026-11-30T00:00:00.000Z',
      updated: '2026-11-30T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'ModelGatewayAccept!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({ type: 'load_session', sessionId: presetId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === presetId);

        ws.send(JSON.stringify({ type: 'message', text: '/model claude-only-llmproxy', sessionId: presetId, agent: 'claude', mode: 'yolo' }));
        // 目录查询还在等 apirouter（该模型不在其中）：切到 llmproxy（该模型可用）
        await sleep(150);
        ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: presetId, gateway: 'direct-llmproxy' }));
        const gatewayReceipt = await nextMessage(messages, ws, (m) => m.type === 'session_gateway' && m.sessionId === presetId);
        assert(gatewayReceipt.codexGateway === 'direct-llmproxy', 'Gateway switch must land before the model check returns');
        assert(!messages.some((m) => m.type === 'model_changed'),
          'The old gateway must not report a model switch before the recheck');

        const changed = await nextMessage(messages, ws,
          (m) => m.type === 'model_changed' && m.sessionId === presetId, 15000);
        assert(changed.model === 'claude-only-llmproxy', 'The model must switch once the current gateway supports it');
        assert(changed.agent === 'claude', 'model_changed must name the agent');
        assert(!messages.some((m) => m.type === 'system_message' && /不在当前路由/.test(m.message || '')),
          'A rejection from the old gateway must not be reported after the gateway changed');
        const savedSession = JSON.parse(fs.readFileSync(path.join(sess, `${presetId}.json`), 'utf8'));
        assert(savedSession.model === 'claude-only-llmproxy' && savedSession.codexGateway === 'direct-llmproxy',
          `Session must keep the new model and gateway (model=${savedSession.model}, gateway=${savedSession.codexGateway})`);
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      apirouterServer.server.close();
      llmproxyServer.server.close();
    }
  }

  // 6. P2：用户点停止时，迟到的模型校验失败不能把页面切成“任务出错”
  {
    const started = http.createServer((req, res) => {
      if (!req.url.startsWith('/v1/models')) {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-shared-model' }] }));
      }, 1200);
    });
    await new Promise((resolve) => started.listen(0, '127.0.0.1', resolve));
    const modelPort = started.address().port;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-stop-during-model-check-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const logPath = path.join(logs, 'process.log');
    const readSpawnCount = () => (fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
      : 0);

    const presetId = 'claude-stop-during-check';
    fs.writeFileSync(path.join(sess, `${presetId}.json`), JSON.stringify({
      id: presetId,
      title: 'Stop during model validation',
      titleSource: 'prompt',
      created: '2026-11-30T00:00:00.000Z',
      updated: '2026-11-30T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-missing-model',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'StopDuringModel!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({ type: 'load_session', sessionId: presetId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === presetId);
        const spawnsBefore = readSpawnCount();

        ws.send(JSON.stringify({ type: 'message', text: 'must be stopped during the model check', sessionId: presetId, agent: 'claude', mode: 'yolo' }));
        await sleep(200);
        ws.send(JSON.stringify({ type: 'abort' }));

        const done = await nextMessage(messages, ws, (m) => m.type === 'done', 15000);
        assert(done.sessionId === presetId, 'The cancelled run must finish with its session id');
        assert(!messages.some((m) => m.type === 'error'),
          'A user abort must take precedence over a late model validation failure');
        assert(readSpawnCount() === spawnsBefore, 'A cancelled run must not spawn the CLI');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      started.close();
    }
  }

  // 7. 前端：欢迎页发出的 /model、/effort 回执不能改到已打开的其他会话徽标
  {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const modelStart = appSource.indexOf("case 'model_changed': {");
    const modelEnd = appSource.indexOf("case 'model_options': {", modelStart);
    assert(modelStart >= 0 && modelEnd > modelStart, 'Could not locate case model_changed in public/app.js');
    const runModelChange = new Function(
      'state',
      'msg',
      'normalizeAgent',
      'updateCachedSession',
      'syncSessionOverviewMetadata',
      'updateModelBadge',
      `let currentSessionId = state.currentSessionId;
let currentAgent = state.currentAgent;
let currentModel = state.currentModel || '';
let currentEffort = state.currentEffort || '';
switch (msg.type) {
${appSource.slice(modelStart, modelEnd)}
}
return { currentModel, currentEffort };`,
    );
    const cachedUpdates = [];
    const updateCachedSession = (sessionId) => cachedUpdates.push(sessionId);
    const syncSessionOverviewMetadata = () => {};
    const updateModelBadge = () => {};
    const run = (state, msg) => {
      cachedUpdates.length = 0;
      return runModelChange(state, msg, normalizeAgentForTest, updateCachedSession, syncSessionOverviewMetadata, updateModelBadge);
    };

    // /model 在 Claude 欢迎页执行，目录查询期间打开了会话 A
    let result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude', currentModel: 'opus', currentEffort: 'low' },
      { type: 'model_changed', model: 'claude-x', effort: 'high', sessionId: '', agent: 'claude' },
    );
    assert(result.currentModel === 'opus' && result.currentEffort === 'low',
      'A welcome-page model reply must not touch another session badge');
    assert(cachedUpdates.length === 0, 'A welcome-page model reply must not update another session cache');

    // 仍停在同一个 Agent 的欢迎页：正常更新徽标
    result = run(
      { currentSessionId: null, currentAgent: 'claude' },
      { type: 'model_changed', model: 'claude-x', effort: 'high', sessionId: '', agent: 'claude' },
    );
    assert(result.currentModel === 'claude-x' && result.currentEffort === 'high',
      'A welcome-page model reply must update the same-agent welcome badge');

    // 已切到另一个 Agent 的欢迎页：不更新
    result = run(
      { currentSessionId: null, currentAgent: 'agy', currentModel: 'agy-model' },
      { type: 'model_changed', model: 'claude-x', sessionId: '', agent: 'claude' },
    );
    assert(result.currentModel === 'agy-model' && result.currentEffort === '',
      'A welcome-page model reply must not update another agent welcome badge');

    // /effort 与 /model 同口径
    result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude', currentEffort: 'low' },
      { type: 'effort_changed', effort: 'high', sessionId: '', agent: 'claude' },
    );
    assert(result.currentEffort === 'low' && cachedUpdates.length === 0,
      'A welcome-page effort reply must not touch another session');

    // 真实会话的回执仍然生效
    result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude' },
      { type: 'model_changed', model: 'claude-y', sessionId: 'session-a', agent: 'claude' },
    );
    assert(result.currentModel === 'claude-y' && cachedUpdates.length === 1 && cachedUpdates[0] === 'session-a',
      'A model reply for the open session must still update its badge and cache');
  }

  // 8. P2-1：/model 等待目录期间切网关，必须按新网关重新校验
  {
    const startModelServer = (models, delayMs) => new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        if (!req.url.startsWith('/v1/models')) {
          res.statusCode = 404;
          res.end('{}');
          return;
        }
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
        }, delayMs);
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });

    const llmproxyServer = await startModelServer(['claude-shared-model', 'claude-only-llmproxy'], 1200);
    const apirouterServer = await startModelServer(['claude-shared-model'], 300);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-model-gateway-swap-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const presetId = 'claude-gateway-swap';
    fs.writeFileSync(path.join(sess, `${presetId}.json`), JSON.stringify({
      id: presetId,
      title: 'Gateway swap during model check',
      titleSource: 'prompt',
      created: '2026-11-30T00:00:00.000Z',
      updated: '2026-11-30T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-llmproxy',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'ModelGatewaySwap!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({ type: 'load_session', sessionId: presetId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === presetId);

        ws.send(JSON.stringify({ type: 'message', text: '/model claude-only-llmproxy', sessionId: presetId, agent: 'claude', mode: 'yolo' }));
        // 目录查询还在等：把会话网关切到 apirouter（该模型不在其中）
        await sleep(150);
        ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: presetId, gateway: 'direct-apirouter' }));
        const gatewayReceipt = await nextMessage(messages, ws, (m) => m.type === 'session_gateway' && m.sessionId === presetId);
        assert(gatewayReceipt.codexGateway === 'direct-apirouter', 'Gateway switch must land before the model check returns');

        const rejected = await nextMessage(messages, ws,
          (m) => m.type === 'system_message' && /不在当前路由/.test(m.message || ''), 15000);
        assert(/claude-only-llmproxy/.test(rejected.message), 'Rejection must name the requested model');
        assert(!messages.some((m) => m.type === 'model_changed' && m.sessionId === presetId),
          'A model validated against the old gateway must not be reported as switched');
        const savedSession = JSON.parse(fs.readFileSync(path.join(sess, `${presetId}.json`), 'utf8'));
        assert(savedSession.model === 'claude-shared-model' && savedSession.codexGateway === 'direct-apirouter',
          `Session must keep its model and the new gateway (model=${savedSession.model}, gateway=${savedSession.codexGateway})`);
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      llmproxyServer.server.close();
      apirouterServer.server.close();
    }
  }

  // 9. P2-2：/model 等待目录期间目标会话被删除，不能回成功
  {
    const started = http.createServer((req, res) => {
      if (!req.url.startsWith('/v1/models')) {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-slow-check' }] }));
      }, 1200);
    });
    await new Promise((resolve) => started.listen(0, '127.0.0.1', resolve));
    const modelPort = started.address().port;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-model-deleted-target-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);

    const port = await getFreePort();
    const pass = 'ModelDeletedTarget!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelPort}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({ type: 'new_session', cwd: home, agent: 'claude', mode: 'yolo' }));
        const info = await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.agent === 'claude');

        ws.send(JSON.stringify({ type: 'message', text: '/model claude-slow-check', sessionId: info.sessionId, agent: 'claude', mode: 'yolo' }));
        await sleep(150);
        ws.send(JSON.stringify({ type: 'delete_session', sessionId: info.sessionId }));
        await nextMessage(messages, ws,
          (m) => m.type === 'system_message' && /目标会话已不存在/.test(m.message || ''), 15000);
        assert(!messages.some((m) => m.type === 'model_changed'),
          'A deleted target session must not receive a model_changed success');
        assert(!messages.some((m) => m.type === 'system_message' && /模型已切换为/.test(m.message || '')),
          'A deleted target session must not report a successful model switch');
        assert(!fs.existsSync(path.join(sess, `${info.sessionId}.json`)), 'Deleted session must stay deleted');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      started.close();
    }
  }

  console.log('Pending run and model switch review checks passed.');
}

// 第五轮 review 回归：
//   1. /loop 到点时手动消息还在等模型目录 → 必须跳过；abort 后手动消息不得启动
//   2. 标签 A 的迟到取消只清理自己登记的压缩状态，不能抹掉标签 B 的压缩重放
//   3. 切网关等待校验期间新增的历史不能被旧快照覆盖；期间删除的会话不能写回
//   4. 欢迎页队列按 Agent 分开，只有登记过的待建会话才接收
//   5. 真实导航入口（切 Agent 欢迎页 / 打开缓存会话）在有待建请求时发 detach_view
async function testReviewRound5Checks() {
  const normalizeAgentForTest = (agent) => (agent === 'codex' || agent === 'agy' ? agent : 'claude');
  const startModelServer = (models, delayMs) => new Promise((resolve) => {
    let requests = 0;
    const server = http.createServer((req, res) => {
      if (!req.url.startsWith('/v1/models')) {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      // 用例靠它确认“某个请求已经进入等待模型目录的窗口”，
      // 而不是靠固定 sleep 猜时序。
      requests += 1;
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      }, delayMs);
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      getRequests: () => requests,
    }));
  });
  const writeClaudePreset = (sessionsDir, id, fields = {}) => {
    fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify({
      id,
      title: id,
      titleSource: 'prompt',
      created: '2026-11-30T00:00:00.000Z',
      updated: '2026-11-30T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      ...fields,
    }, null, 2));
  };
  const makeSpawnCounter = (logPath) => () => (fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
    : 0);

  // 1. P1：手动消息等待 Claude 模型目录时 /loop 到点；旧代码只查 activeProcesses，
  //    会启动 loop 并覆盖同一 WS 的待启动 token，abort 只取消 loop，手动消息照样启动。
  {
    const modelServer = await startModelServer(['claude-shared-model'], 4000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-loop-vs-pending-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const readSpawnCount = makeSpawnCounter(path.join(logs, 'process.log'));
    const sessionId = 'claude-loop-vs-pending';
    writeClaudePreset(sess, sessionId, { cwd: home });

    const port = await getFreePort();
    const pass = 'LoopVsPending!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(messages, ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        const spawnsBefore = readSpawnCount();

        ws.send(JSON.stringify({ type: 'message', text: '/loop 1s loop tick', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(messages, ws, (m) => m.type === 'system_message' && /已设置 \/loop/.test(m.message || ''));
        ws.send(JSON.stringify({ type: 'message', text: 'manual message must wait for the model catalog', sessionId, agent: 'claude', mode: 'yolo' }));
        // 手动消息要等模型目录 4s；/loop 在 1s 后到点，必须视为会话仍在忙
        const skipped = await nextMessage(messages, ws,
          (m) => m.type === 'system_message' && /已跳过本轮/.test(m.message || ''), 8000);
        assert(/当前任务仍在运行/.test(skipped.message || ''), 'The loop must report that the session is still busy');
        ws.send(JSON.stringify({ type: 'abort' }));
        ws.send(JSON.stringify({ type: 'message', text: '/loop off', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(messages, ws,
          (m) => m.type === 'system_message' && /已停止当前会话的 \/loop/.test(m.message || ''));

        const done = await nextMessage(messages, ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 15000);
        assert(done.willContinue === false, 'A cancelled manual run must finish without continuation');
        assert(!messages.some((m) => m.type === 'system_message' && /正在执行周期提示/.test(m.message || '')),
          'The loop must not start while a manual run is still waiting for the model catalog');
        assert(readSpawnCount() - spawnsBefore === 0,
          'Neither the skipped loop nor the cancelled manual message may spawn the CLI');
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(!saved.messages.some((m) => m.role === 'user' && /manual message must wait/.test(m.content || '')),
          'A manual message cancelled during the model check must stay out of history');
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      modelServer.server.close();
    }
  }

  // 2. P1：标签 A 的迟到取消按会话 ID 删压缩状态，会抹掉标签 B 在同一会话刚写入的
  //    预防压缩重放；取消只能清理本次请求拥有的那份。
  {
    const apirouterServer = await startModelServer(['claude-shared-model'], 2500);
    const llmproxyServer = await startModelServer(['claude-shared-model'], 600);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-compact-owner-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    const projectCwd = path.join(root, 'project');
    for (const d of [cfg, sess, logs, home, projectCwd]) mkdirp(d);
    const readSpawnCount = makeSpawnCounter(path.join(logs, 'process.log'));
    const transcriptId = 'claude-compact-owner-transcript';
    createFakeClaudeHistory(home, {
      sessionId: transcriptId,
      projectDirName: 'tmp-project-compact-owner',
      prompt: 'High water prompt',
      answer: 'High water answer',
      cwd: projectCwd,
      usage: { input_tokens: 150000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 10000, output_tokens: 500 },
    });
    const sessionId = 'claude-compact-owner';
    writeClaudePreset(sess, sessionId, { cwd: projectCwd, claudeSessionId: transcriptId });

    const port = await getFreePort();
    const pass = 'CompactOwner!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        // 本用例只验证压缩状态归属：高水位 fixture 会让运行中水位护栏也介入，
        // 而 mock 的 compact boundary 不写回同一份 fixture，水位不会下降。
        CC_WEB_MIDRUN_GUARD: '0',
        MOCK_CLAUDE_COMPACT_DELAY_MS: '3000',
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const tabA = await connectWs(port, pass);
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'session_list');
        tabA.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);

        const tabB = await connectWs(port, pass);
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_list');
        tabB.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        const spawnsBefore = readSpawnCount();

        // A 的消息卡在 apirouter 模型目录（2.5s）；B 把会话切到 llmproxy（600ms 校验）
        tabA.ws.send(JSON.stringify({ type: 'message', text: 'late cancelled message from tab A', sessionId, agent: 'claude', mode: 'yolo' }));
        await sleep(100);
        tabB.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId, gateway: 'direct-llmproxy' }));
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_gateway' && m.sessionId === sessionId);
        // A 点停止：取消在 A 自己的模型校验返回之前落地
        tabA.ws.send(JSON.stringify({ type: 'abort' }));
        // B 发消息触发预防压缩（4s）；A 的迟到检查点约在 2.5s 返回
        tabB.ws.send(JSON.stringify({ type: 'message', text: 'compact owner replay prompt', sessionId, agent: 'claude', mode: 'yolo' }));

        const doneA = await nextMessage(tabA.messages, tabA.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 15000);
        assert(doneA.willContinue === false, 'The cancelled tab A run must finish without continuation');
        const replay = await nextMessage(tabB.messages, tabB.ws,
          (m) => m.type === 'text_delta' && /compact owner replay prompt/.test(m.text || ''), 20000);
        assert(/compact owner replay prompt/.test(replay.text || ''),
          'Tab B original message must be replayed after its preemptive compact');
        await nextMessage(tabB.messages, tabB.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId && m.willContinue === false, 20000);

        assert(readSpawnCount() - spawnsBefore === 2,
          `Tab B must spawn compact + replay exactly twice (got ${readSpawnCount() - spawnsBefore})`);
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        const replayedUserCount = saved.messages
          .filter((m) => m.role === 'user' && m.content === 'compact owner replay prompt').length;
        assert(replayedUserCount === 1,
          `The replayed message must be recorded exactly once (got ${replayedUserCount})`);
        assert(!saved.messages.some((m) => m.role === 'user' && /late cancelled message from tab A/.test(m.content || '')),
          "Tab A's cancelled message must stay out of history");
        tabA.ws.close();
        tabB.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      apirouterServer.server.close();
      llmproxyServer.server.close();
    }
  }

  // 3. P1（基线遗留）：切网关等待校验期间，另一个标签页新增的历史不能被旧快照覆盖；
  //    等待期间被删除的会话不能被写回。
  {
    const apirouterServer = await startModelServer(['claude-shared-model'], 150);
    const llmproxyServer = await startModelServer(['claude-shared-model'], 1500);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-gateway-writeback-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const sessionAdd = 'claude-gateway-reload';
    const sessionDel = 'claude-gateway-deleted';
    writeClaudePreset(sess, sessionAdd, { cwd: home });
    writeClaudePreset(sess, sessionDel, { cwd: home });

    const port = await getFreePort();
    const pass = 'GatewayWriteback!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const switcher = await connectWs(port, pass);
        await nextMessage(switcher.messages, switcher.ws, (m) => m.type === 'session_list');
        const writer = await connectWs(port, pass);
        await nextMessage(writer.messages, writer.ws, (m) => m.type === 'session_list');

        switcher.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: sessionAdd, gateway: 'direct-llmproxy' }));
        switcher.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId: sessionDel, gateway: 'direct-llmproxy' }));

        // 校验在途（1.5s）：另一个标签页给 add 追加一轮历史，并删除 del
        await sleep(200);
        writer.ws.send(JSON.stringify({ type: 'message', text: 'history written during gateway switch', sessionId: sessionAdd, agent: 'claude', mode: 'yolo' }));
        writer.ws.send(JSON.stringify({ type: 'delete_session', sessionId: sessionDel }));
        await nextMessage(writer.messages, writer.ws,
          (m) => m.type === 'done' && m.sessionId === sessionAdd, 15000);

        const addReceipt = await nextMessage(switcher.messages, switcher.ws,
          (m) => m.type === 'session_gateway' && m.sessionId === sessionAdd, 15000);
        assert(addReceipt.codexGateway === 'direct-llmproxy', 'The gateway switch must still land');
        await nextMessage(switcher.messages, switcher.ws,
          (m) => m.type === 'error' && /会话已被删除/.test(m.message || ''), 15000);

        const savedAdd = JSON.parse(fs.readFileSync(path.join(sess, `${sessionAdd}.json`), 'utf8'));
        assert(savedAdd.codexGateway === 'direct-llmproxy', 'The saved session must carry the new gateway');
        assert(savedAdd.messages.some((m) => m.role === 'user' && m.content === 'history written during gateway switch'),
          'Gateway writeback must keep history appended while the model check was in flight');
        assert(savedAdd.messages.some((m) => m.role === 'assistant' && /history written during gateway switch/.test(m.content || '')),
          'Gateway writeback must keep the assistant reply appended during the check');
        assert(!fs.existsSync(path.join(sess, `${sessionDel}.json`)),
          'A session deleted during the gateway check must not be written back');
        switcher.ws.close();
        writer.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      apirouterServer.server.close();
      llmproxyServer.server.close();
    }
  }

  // 4. S3：欢迎页队列绑定到发起它的创建请求，另一个创建请求（同 Agent 弹窗、
  //    另一个 Agent、打开历史会话）都不能接走。
  {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const helperStart = appSource.indexOf('function nextCreationRequestId');
    const helperEnd = appSource.indexOf('function queuePreview', helperStart);
    const migrateStart = appSource.indexOf('function migratePendingMessageQueue');
    const migrateEnd = appSource.indexOf('function pauseActiveMessageQueue', migrateStart);
    assert(helperStart >= 0 && helperEnd > helperStart && migrateStart >= 0 && migrateEnd > migrateStart,
      'Could not locate welcome queue helpers in public/app.js');
    const makeQueueRuntime = new Function('state', 'normalizeAgent',
      "const PENDING_NEW_SESSION_QUEUE = '__pending_new_session__';\n"
      + 'let currentSessionId = state.currentSessionId;\n'
      + 'let currentAgent = state.currentAgent;\n'
      + 'const messageQueues = state.messageQueues;\n'
      + 'const pausedMessageQueues = state.pausedMessageQueues;\n'
      + 'const pendingCreationRequests = state.pendingCreationRequests;\n'
      + 'const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();\n'
      + 'let pendingGoalForNewSession = state.pendingGoalForNewSession || null;\n'
      + 'let pendingGoalRequestId = state.pendingGoalRequestId || null;\n'
      + 'let creationRequestSeq = 0;\n'
      + `${appSource.slice(helperStart, helperEnd)}\n`
      + `${appSource.slice(migrateStart, migrateEnd)}\n`
      + 'return { getPendingNewSessionQueueKey, getActiveMessageQueueKey, migratePendingMessageQueue, '
      + 'registerPendingCreationRequest, takePendingGoalForSession };');

    const messageQueues = new Map();
    const pausedMessageQueues = new Map();
    const pendingCreationRequests = new Map();
    const runtime = makeQueueRuntime({
      currentAgent: 'agy',
      currentSessionId: null,
      messageQueues,
      pausedMessageQueues,
      pendingCreationRequests,
    }, normalizeAgentForTest);

    assert(runtime.getPendingNewSessionQueueKey('agy') === '__pending_new_session__:agy',
      'Each agent welcome page must own a separate queue key');
    assert(runtime.getActiveMessageQueueKey() === '__pending_new_session__:agy',
      'The welcome page must read the queue of its own agent');
    // 队列条目带发起请求的 id：迁移只取自己请求排下的那条。
    const welcomeRequestId = runtime.registerPendingCreationRequest('agy', { queueOwned: true });
    const modalRequestId = runtime.registerPendingCreationRequest('agy', { queueOwned: false });
    messageQueues.set('__pending_new_session__:agy', [{ text: 'agy welcome draft', requestId: welcomeRequestId }]);

    // 同一 Agent 的另一个创建请求（弹窗新建）不能接手欢迎页队列
    runtime.migratePendingMessageQueue('agy-modal', 'agy', modalRequestId);
    assert(!messageQueues.has('agy-modal'), 'Another creation request must not take over the welcome queue');
    assert((messageQueues.get('__pending_new_session__:agy') || []).length === 1,
      'The original welcome queue must stay with its owning request');
    assert(!pendingCreationRequests.has(modalRequestId),
      'A fulfilled creation request must be consumed by its own session_info');
    assert(pendingCreationRequests.has(welcomeRequestId),
      'Another request completing must leave the owning request pending');

    // 另一个 Agent 的新会话只接自己的队列
    const claudeRequestId = runtime.registerPendingCreationRequest('claude', { queueOwned: true });
    messageQueues.set('__pending_new_session__:claude', [{ text: 'claude welcome draft', requestId: claudeRequestId }]);
    runtime.migratePendingMessageQueue('claude-new', 'claude', claudeRequestId);
    assert(messageQueues.get('claude-new')?.[0]?.text === 'claude welcome draft',
      'A new session must receive the queue of its own agent');
    assert((messageQueues.get('__pending_new_session__:agy') || []).length === 1,
      "Another agent's new session must not touch the agy queue");

    // 未登记的请求 id（打开历史会话）不接收欢迎页队列
    runtime.migratePendingMessageQueue('agy-history', 'agy', 'new-history-open');
    assert(!messageQueues.has('agy-history'), 'Opening a cached history session must not take over the welcome queue');

    // 发起请求自己的 session_info 才迁移队列（含暂停状态）
    pausedMessageQueues.set('__pending_new_session__:agy', '等待会话创建');
    runtime.migratePendingMessageQueue('agy-new', 'agy', welcomeRequestId);
    assert(!messageQueues.has('__pending_new_session__:agy'), 'The welcome queue must move to the created session');
    assert(messageQueues.get('agy-new')?.[0]?.text === 'agy welcome draft', 'The moved queue must keep its items');
    assert(pausedMessageQueues.get('agy-new') === '等待会话创建', 'The paused state must move with the queue');
    assert(!pendingCreationRequests.has(welcomeRequestId), 'Migrating the queue must consume the owning request');
  }

  // 5. S4 / S5 / Standards：从弹窗提交开始（不再手工预填待建标记），再走
  //    「切 Agent 欢迎页」与「打开强缓存会话」两种真实导航；迟到的 session_info
  //    不能抢回页面，切页时也要把该请求的 /goal 一起收尾。
  {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const helperStart = appSource.indexOf('function nextCreationRequestId');
    const helperEnd = appSource.indexOf('function queuePreview', helperStart);
    const syncStart = appSource.indexOf('function syncViewForAgent');
    const syncEnd = appSource.indexOf('function getSessionLoadLabel', syncStart);
    const cachedStart = appSource.indexOf('function showCachedSession');
    const cachedEnd = appSource.indexOf('function openSession(', cachedStart);
    const submitStart = appSource.indexOf('function submitNewSessionRequest');
    const submitEnd = appSource.indexOf('function showNewSessionModal', submitStart);
    assert(helperStart >= 0 && helperEnd > helperStart
      && syncStart >= 0 && syncEnd > syncStart
      && cachedStart >= 0 && cachedEnd > cachedStart
      && submitStart >= 0 && submitEnd > submitStart,
      'Could not locate navigation handlers in public/app.js');
    const makeViewRuntime = new Function(
      'state',
      'normalizeAgent',
      'saveComposerDraft',
      'setCurrentAgent',
      'renderSessionList',
      'getSessionMeta',
      'highlightActiveSession',
      'resetChatView',
      'getLastSessionForAgent',
      'openSession',
      'send',
      'buildCachedSessionSnapshot',
      'clearSessionLoading',
      'touchSessionCache',
      'applySessionSnapshot',
      "const PENDING_NEW_SESSION_QUEUE = '__pending_new_session__';\n"
      + 'let currentSessionId = state.currentSessionId;\n'
      + 'let currentAgent = state.currentAgent;\n'
      + 'let isGenerating = state.isGenerating;\n'
      + 'const messageQueues = state.messageQueues || new Map();\n'
      + 'const pausedMessageQueues = state.pausedMessageQueues || new Map();\n'
      + 'const pendingCreationRequests = state.pendingCreationRequests;\n'
      + 'const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();\n'
      + 'let pendingGoalForNewSession = state.pendingGoalForNewSession || null;\n'
      + 'let pendingGoalRequestId = state.pendingGoalRequestId || null;\n'
      + 'let pendingComposerDraftMigration = null;\n'
      + 'let creationRequestSeq = 0;\n'
      + `${appSource.slice(helperStart, helperEnd)}\n`
      + `${appSource.slice(syncStart, syncEnd)}\n`
      + `${appSource.slice(cachedStart, cachedEnd)}\n`
      + `${appSource.slice(submitStart, submitEnd)}\n`
      + 'return {\n'
      + '  syncViewForAgent, showCachedSession, submitNewSessionRequest, registerPendingCreationRequest,\n'
      + '  takePendingGoalForSession,\n'
      + '  armPendingGoal(goal) { pendingGoalForNewSession = goal; },\n'
      + '  adoptPendingGoalRequest(requestId) { if (pendingGoalForNewSession) pendingGoalRequestId = requestId; },\n'
      + '  snapshot: () => ({\n'
      + '    pendingCount: pendingCreationRequests.size,\n'
      + '    goal: pendingGoalForNewSession,\n'
      + '    goalRequestId: pendingGoalRequestId,\n'
      + '    draft: pendingComposerDraftMigration,\n'
      + '  }),\n'
      + '};',
    );

    const makeRuntime = (state, sessionMetas = {}) => {
      const sent = [];
      const runtime = makeViewRuntime(
        state,
        normalizeAgentForTest,
        () => {},
        () => {},
        () => {},
        (sessionId) => sessionMetas[sessionId] || null,
        () => {},
        () => {},
        () => '',
        () => {},
        (msg) => sent.push(msg),
        (sessionId) => ({ sessionId, messages: [] }),
        () => {},
        () => {},
        () => {},
      );
      return { runtime, sent };
    };
    // 与 sendMessage 在欢迎页发首条消息时相同的两步：登记请求 → 把 Goal 绑到该请求。
    const sendWelcomePrompt = (runtime, goal = null) => {
      if (goal) runtime.armPendingGoal(goal);
      const requestId = runtime.registerPendingCreationRequest('agy', { queueOwned: true });
      runtime.adoptPendingGoalRequest(requestId);
      return requestId;
    };
    const makeState = (extra = {}) => ({
      currentSessionId: null,
      currentAgent: 'agy',
      isGenerating: false,
      pendingCreationRequests: new Map(),
      messageQueues: new Map(),
      pausedMessageQueues: new Map(),
      ...extra,
    });

    // A. 弹窗提交：requestId 随 new_session 发出，并登记为待建请求（不接管队列）
    let state = makeState();
    let { runtime, sent } = makeRuntime(state);
    const modalRequestId = runtime.submitNewSessionRequest({
      agent: 'agy',
      mode: 'yolo',
      taskMode: 'local',
      cwd: '/tmp/agy-project',
      codexGateway: 'direct-apirouter',
    });
    const newSessionMsg = sent.find((m) => m.type === 'new_session');
    assert(newSessionMsg && newSessionMsg.requestId === modalRequestId,
      'The modal submission must register a creation request id and send it');
    assert(state.pendingCreationRequests.get(modalRequestId)?.queueOwned === false,
      'The modal request must not own the welcome page queue');
    assert(state.pendingCreationRequests.get(modalRequestId)?.agent === 'agy',
      'The modal request must remember its agent');

    // B. 导航一：切到另一个 Agent 的欢迎页必须摘挂载并清空待建请求
    runtime.syncViewForAgent('claude', { preserveCurrent: false, loadLast: false });
    assert(sent.some((m) => m.type === 'detach_view'),
      'Switching away after the modal submission must detach the old view');
    assert(runtime.snapshot().pendingCount === 0,
      'Switching agents must clear the pending creation requests');

    // C. 导航二：直接打开强缓存会话同样要摘挂载
    state = makeState();
    ({ runtime, sent } = makeRuntime(state));
    runtime.submitNewSessionRequest({
      agent: 'agy',
      mode: 'yolo',
      taskMode: 'local',
      cwd: '/tmp/agy-project',
      codexGateway: 'direct-apirouter',
    });
    assert(runtime.showCachedSession('cached-1') === true, 'A cached session must be shown');
    assert(sent.some((m) => m.type === 'detach_view'),
      'Opening a cached session after the modal submission must detach the old view');
    assert(runtime.snapshot().pendingCount === 0,
      'Opening a cached session must clear the pending creation requests');

    // D. 没有待建请求的空闲欢迎页切页不发 detach_view（避免误伤）
    state = makeState();
    ({ runtime, sent } = makeRuntime(state));
    runtime.syncViewForAgent('claude', { preserveCurrent: false, loadLast: false });
    assert(!sent.some((m) => m.type === 'detach_view'),
      'Switching between idle welcome pages must not send detach_view');

    // E. S5：切页要把被取消的 Goal 一起收尾
    state = makeState();
    ({ runtime, sent } = makeRuntime(state));
    sendWelcomePrompt(runtime, { active: true, prompt: 'cancelled agy goal' });
    assert(runtime.snapshot().goalRequestId === [...state.pendingCreationRequests.keys()][0],
      'The cancelled goal must be bound to the request that will send it');
    runtime.syncViewForAgent('claude', { preserveCurrent: false, loadLast: false });
    assert(sent.some((m) => m.type === 'detach_view'), 'Leaving the page must detach the pending view');
    assert(runtime.snapshot().goal === null && runtime.snapshot().goalRequestId === null,
      'Leaving the page must also drop the cancelled goal');

    // F. S5：Goal 只向发起它的创建请求迁移
    state = makeState();
    ({ runtime, sent } = makeRuntime(state));
    const goalRequestId = sendWelcomePrompt(runtime, { active: true, prompt: 'owning goal' });
    const otherRequestId = runtime.registerPendingCreationRequest('agy', { queueOwned: false });
    assert(runtime.takePendingGoalForSession('session-other', otherRequestId) === null,
      'Another creation request must not take over the goal');
    assert(runtime.snapshot().goal?.prompt === 'owning goal',
      'The goal must stay with its own request');
    const takenGoal = runtime.takePendingGoalForSession('session-own', goalRequestId);
    assert(takenGoal?.prompt === 'owning goal', 'The owning request must receive its goal');
    assert(runtime.snapshot().goal === null && runtime.snapshot().goalRequestId === null,
      'Transferring the goal must clear the pending alias');
  }

  console.log('Review round 5 checks passed.');
}

async function testReviewRound6Checks() {
  const startModelServer = (models, delayMs) => new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (!req.url.startsWith('/v1/models')) {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      }, delayMs);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
  const writeClaudePreset = (sessionsDir, id, fields = {}) => {
    fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify({
      id,
      title: id,
      titleSource: 'prompt',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      ...fields,
    }, null, 2));
  };
  const makeSpawnCounter = (logPath) => () => (fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
    : 0);

  // 1. S1：切网关校验在途时，另一个标签页把模型改成只在原网关可用的模型。
  //    旧代码拿“旧模型在目标网关通过”的结论直接写回最新会话，保存了
  //    “新模型 + 不支持它的目标网关”，下一条普通消息会被路由校验拒绝。
  {
    const apirouterServer = await startModelServer(['claude-shared-model', 'claude-apirouter-only'], 100);
    const llmproxyServer = await startModelServer(['claude-shared-model'], 1500);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-gateway-model-race-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const sessionId = 'claude-gateway-model-race';
    writeClaudePreset(sess, sessionId, { cwd: home });

    const port = await getFreePort();
    const pass = 'GatewayModelRace!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const switcher = await connectWs(port, pass);
        await nextMessage(switcher.messages, switcher.ws, (m) => m.type === 'session_list');
        const modeler = await connectWs(port, pass);
        await nextMessage(modeler.messages, modeler.ws, (m) => m.type === 'session_list');

        // 切网关开始校验（llmproxy 1.5s）
        switcher.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId, gateway: 'direct-llmproxy' }));
        await sleep(200);
        // 等待期间另一个标签页切到只在 APIRouter 可用的模型（校验 0.1s）
        modeler.ws.send(JSON.stringify({ type: 'message', text: '/model claude-apirouter-only', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(modeler.messages, modeler.ws,
          (m) => m.type === 'model_changed' && m.model === 'claude-apirouter-only', 15000);

        // 切网关必须按新模型重新校验 llmproxy，并被拒绝
        const settle = await nextMessage(switcher.messages, switcher.ws,
          (m) => (m.type === 'error' && m.message) || m.type === 'session_gateway', 20000);
        assert(settle.type === 'error',
          `The gateway switch must not save an unvalidated model combination (got ${settle.type})`);
        assert(/claude-apirouter-only/.test(settle.message || '') && /llmproxy/.test(settle.message || ''),
          'The rejection must name the model and the target route');

        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(saved.codexGateway === 'direct-apirouter',
          `The original gateway must be kept (got ${saved.codexGateway})`);
        assert(saved.model === 'claude-apirouter-only',
          `The model changed during the switch must be preserved (got ${saved.model})`);
        switcher.ws.close();
        modeler.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      apirouterServer.server.close();
      llmproxyServer.server.close();
    }
  }

  // 2. S2：/loop 周期提示先进入待启动窗口（等模型目录），手动发送随后到。
  //    旧代码手动入口只查 activeProcesses，同一会话会叠出第二个进程。
  {
    const modelServer = await startModelServer(['claude-shared-model'], 3000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-loop-then-manual-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const readSpawnCount = makeSpawnCounter(path.join(logs, 'process.log'));
    const sessionId = 'claude-loop-then-manual';
    writeClaudePreset(sess, sessionId, { cwd: home });

    const port = await getFreePort();
    const pass = 'LoopThenManual!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const tabA = await connectWs(port, pass);
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'session_list');
        tabA.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        const tabB = await connectWs(port, pass);
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_list');
        tabB.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        const spawnsBefore = readSpawnCount();

        tabA.ws.send(JSON.stringify({ type: 'message', text: '/loop 1s loop tick while pending', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'system_message' && /已设置 \/loop/.test(m.message || ''));
        // 1s 后 loop 到点：先发周期提示，再进入待启动（等 3s 模型目录）
        await nextMessage(tabA.messages, tabA.ws,
          (m) => m.type === 'system_message' && /正在执行周期提示/.test(m.message || ''), 10000);
        // 此时手动消息从另一个标签页发到同一会话，必须视为忙
        tabB.ws.send(JSON.stringify({ type: 'message', text: 'manual message while loop waits for catalog', sessionId, agent: 'claude', mode: 'yolo' }));
        const busy = await nextMessage(tabB.messages, tabB.ws,
          (m) => (m.type === 'error' && m.message) || m.type === 'done', 10000);
        assert(busy.type === 'error' && /正在处理中/.test(busy.message || ''),
          `A manual send must be rejected while the loop tick is still starting (got ${busy.type}: ${busy.message || ''})`);

        // 取消仍在等待的 loop 轮次并停掉 loop
        tabA.ws.send(JSON.stringify({ type: 'abort' }));
        tabA.ws.send(JSON.stringify({ type: 'message', text: '/loop off', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(tabA.messages, tabA.ws,
          (m) => m.type === 'system_message' && /已停止当前会话的 \/loop/.test(m.message || ''));
        const done = await nextMessage(tabA.messages, tabA.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 20000);
        assert(done.willContinue === false, 'The cancelled loop tick must finish without continuation');

        assert(readSpawnCount() - spawnsBefore === 0,
          `The manual message must not spawn a second CLI (got ${readSpawnCount() - spawnsBefore})`);
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(!saved.messages.some((m) => m.role === 'user' && /manual message while loop waits/.test(m.content || '')),
          'The rejected manual message must stay out of history');
        tabA.ws.close();
        tabB.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      modelServer.server.close();
    }
  }

  console.log('Review round 6 checks passed.');
}

async function testReviewRound7Checks() {
  const startModelServer = (models, delayMs) => new Promise((resolve) => {
    let requests = 0;
    const server = http.createServer((req, res) => {
      if (!req.url.startsWith('/v1/models')) {
        res.statusCode = 404;
        res.end('{}');
        return;
      }
      requests += 1;
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
      }, delayMs);
    });
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      getRequests: () => requests,
    }));
  });
  const makeSpawnCounter = (logPath) => () => (fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split('\n').filter((line) => line.includes('"event":"process_spawn"')).length
    : 0);
  const readSpawnLines = (logPath, sessionIdPrefix) => (fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').trim().split('\n')
      .filter((line) => line.includes('"event":"process_spawn"') && line.includes(sessionIdPrefix))
    : []);

  // 1. F1：后台 /loop 到点时没有页面挂载（getSessionSocket 取不到 WS）。
  //    旧代码 beginPendingRun 无 ws 直接返回 null，占用根本没登记，另一条普通
  //    消息在等模型目录的窗口里再发一次就会拉起第二个 CLI，两个进程共用
  //    output.jsonl。这里让模型目录慢 3s，确认等待期间的 /loop off 也保住了。
  {
    const modelServer = await startModelServer(['claude-shared-model'], 3000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-loop-detached-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const readSpawnCount = makeSpawnCounter(path.join(logs, 'process.log'));
    const sessionId = 'claude-loop-detached';
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'loop detached',
      titleSource: 'prompt',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'LoopDetached!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const page = await connectWs(port, pass);
        await nextMessage(page.messages, page.ws, (m) => m.type === 'session_list');
        page.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(page.messages, page.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        page.ws.send(JSON.stringify({
          type: 'message', text: '/loop 1s detached loop tick', sessionId, agent: 'claude', mode: 'yolo',
        }));
        await nextMessage(page.messages, page.ws, (m) => m.type === 'system_message' && /已设置 \/loop/.test(m.message || ''));
        // 设置后立刻摘掉页面挂载：1s 后到点的 tick 会在没有页面 WS 的情况下启动，
        // 覆盖“后台 /loop 没有 getSessionSocket 也要按 sessionId 占用”的分支。
        page.ws.send(JSON.stringify({ type: 'detach_view' }));
        const modelRequestsBefore = modelServer.getRequests();
        await waitForCondition(() => modelServer.getRequests() > modelRequestsBefore,
          'The detached loop tick must request the model catalog without a page WS', 10000);
        const spawnsBefore = readSpawnCount();

        const other = await connectWs(port, pass);
        await nextMessage(other.messages, other.ws, (m) => m.type === 'session_list');
        other.ws.send(JSON.stringify({
          type: 'message', text: 'manual message while detached loop waits', sessionId, agent: 'claude', mode: 'yolo',
        }));
        const busy = await nextMessage(other.messages, other.ws,
          (m) => (m.type === 'error' && m.message) || m.type === 'done', 10000);
        assert(busy.type === 'error' && /正在处理中/.test(busy.message || ''),
          `A detached loop tick must still hold the session (got ${busy.type}: ${busy.message || ''})`);

        // 等待窗口里停掉 loop：占用收尾时不能把这份更新写回成旧的 loop 配置。
        other.ws.send(JSON.stringify({ type: 'message', text: '/loop off', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(other.messages, other.ws,
          (m) => m.type === 'system_message' && /已停止当前会话的 \/loop/.test(m.message || ''));

        await waitForCondition(() => readSpawnCount() - spawnsBefore === 1, 'The detached loop tick must spawn exactly one CLI', 20000);
        await sleep(1200);
        assert(readSpawnCount() - spawnsBefore === 1,
          `The manual message must not spawn a second CLI (got ${readSpawnCount() - spawnsBefore})`);
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(saved.loop === null,
          `The /loop off issued during the tick must survive the run writeback (got ${JSON.stringify(saved.loop)})`);
        assert(!saved.messages.some((m) => m.role === 'user' && /manual message while detached loop waits/.test(m.content || '')),
          'The rejected manual message must stay out of history');
        page.ws.close();
        other.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      modelServer.server.close();
    }
  }

  // 2. F2：欢迎页队列按发起请求的 requestId 归属。服务端目录无效的错误回执
  //    必须带 requestId，前端只清这一次请求；A 正常的 session_info 也要能拿到
  //    自己排下的 A2，不能落到后来首条消息 B 的会话上。
  {
    const normalizeAgentForTest = (agent) => (agent === 'codex' || agent === 'agy' ? agent : 'claude');
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const helperStart = appSource.indexOf('function nextCreationRequestId');
    const helperEnd = appSource.indexOf('function queuePreview', helperStart);
    const migrateStart = appSource.indexOf('function migratePendingMessageQueue');
    const migrateEnd = appSource.indexOf('function pauseActiveMessageQueue', migrateStart);
    assert(helperStart >= 0 && helperEnd > helperStart && migrateStart >= 0 && migrateEnd > migrateStart,
      'Could not locate welcome queue helpers in public/app.js');
    const makeQueueRuntime = new Function('state', 'normalizeAgent',
      "const PENDING_NEW_SESSION_QUEUE = '__pending_new_session__';\n"
      + 'let currentSessionId = state.currentSessionId;\n'
      + 'let currentAgent = state.currentAgent;\n'
      + 'const messageQueues = state.messageQueues;\n'
      + 'const pausedMessageQueues = state.pausedMessageQueues;\n'
      + 'const pendingCreationRequests = state.pendingCreationRequests;\n'
      + 'const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();\n'
      + 'let pendingGoalForNewSession = state.pendingGoalForNewSession || null;\n'
      + 'let pendingGoalRequestId = state.pendingGoalRequestId || null;\n'
      + 'let creationRequestSeq = 0;\n'
      + `${appSource.slice(helperStart, helperEnd)}\n`
      + `${appSource.slice(migrateStart, migrateEnd)}\n`
      + 'return { getPendingNewSessionQueueKey, migratePendingMessageQueue, registerPendingCreationRequest, '
      + 'clearPendingCreationRequests };');
    const messageQueues = new Map();
    const pausedMessageQueues = new Map();
    const pendingCreationRequests = new Map();
    const runtime = makeQueueRuntime({
      currentAgent: 'agy',
      currentSessionId: null,
      messageQueues,
      pausedMessageQueues,
      pendingCreationRequests,
    }, normalizeAgentForTest);

    // 发 A（请求 r1），排 A2，然后切页再回到 AGY 发 B（请求 r3）。
    const requestA = runtime.registerPendingCreationRequest('agy', { queueOwned: true });
    messageQueues.set('__pending_new_session__:agy', [{ text: 'A2 queued for A', requestId: requestA }]);
    runtime.clearPendingCreationRequests();
    const requestB = runtime.registerPendingCreationRequest('agy', { queueOwned: true });

    // B 的会话先落成：不能接走 r1 排下的 A2。
    runtime.migratePendingMessageQueue('session-B', 'agy', requestB);
    assert(!messageQueues.get('session-B'),
      "The later first message's session must not execute another request's queued prompt");
    assert((messageQueues.get('__pending_new_session__:agy') || [])[0]?.text === 'A2 queued for A',
      'The queued prompt must stay on the welcome page until its own session is created');

    // A 的会话落成（页面已切走时请求登记被清过，这里用仍持有条目的场景验证迁移：
    // 同一 requestId 的条目才随会话走）。
    const requestA2 = runtime.registerPendingCreationRequest('agy', { queueOwned: true });
    messageQueues.set('__pending_new_session__:agy', [
      { text: 'A2 owned again', requestId: requestA2 },
      { text: 'stale from cleared request', requestId: requestA },
    ]);
    runtime.migratePendingMessageQueue('session-A', 'agy', requestA2);
    assert(messageQueues.get('session-A')?.[0]?.text === 'A2 owned again',
      'The owning request must receive exactly its own queued prompt');
    assert((messageQueues.get('session-A') || []).length === 1,
      'Another request\'s queued prompt must not migrate into this session');
    assert((messageQueues.get('__pending_new_session__:agy') || [])[0]?.text === 'stale from cleared request',
      'Items owned by a cleared request must stay on the welcome page');
  }

  // 3. F2 服务端：目录无效的 new_session 错误必须回带 requestId。
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-badcwd-requestid-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const port = await getFreePort();
    const pass = 'BadCwdRequestId!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (m) => m.type === 'session_list');
        ws.send(JSON.stringify({
          type: 'new_session', agent: 'agy', cwd: path.join(root, 'missing-dir'), mode: 'yolo', requestId: 'new-test-42',
        }));
        const err = await nextMessage(messages, ws, (m) => m.type === 'error' && /工作目录不存在/.test(m.message || ''));
        assert(err.requestId === 'new-test-42',
          `The cwd rejection must echo the creation request id (got ${err.requestId})`);
        ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 4. F3：普通消息在等旧网关模型目录期间，另一个标签页已经切了网关并改了
  //    模型（界面已提示成功）。收尾重读后不能把这三项覆盖回旧值。
  {
    const apirouterServer = await startModelServer(['claude-shared-model'], 1500);
    // 切网关时会话模型仍是 claude-shared-model，目标网关必须也能解析它，
    // 否则切换本身会被模型校验拒掉，走不到“收尾覆盖”这一段。
    const llmproxyServer = await startModelServer(['claude-shared-model', 'claude-llm-model'], 100);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-message-snapshot-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const sessionId = 'claude-message-snapshot';
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'message snapshot',
      titleSource: 'prompt',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'MessageSnapshot!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const sender = await connectWs(port, pass);
        await nextMessage(sender.messages, sender.ws, (m) => m.type === 'session_list');
        const switcher = await connectWs(port, pass);
        await nextMessage(switcher.messages, switcher.ws, (m) => m.type === 'session_list');
        sender.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(sender.messages, sender.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);

        // 发送开始等 APIRouter 模型目录（1.5s）。
        sender.ws.send(JSON.stringify({
          type: 'message', text: 'prompt sent while catalog loads', sessionId, agent: 'claude', mode: 'yolo',
        }));
        await sleep(200);
        // 等待期间另一个标签页切到 llmproxy（100ms）、改模型、改 effort。
        switcher.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId, gateway: 'direct-llmproxy' }));
        await nextMessage(switcher.messages, switcher.ws,
          (m) => m.type === 'session_gateway' && m.sessionId === sessionId, 15000);
        switcher.ws.send(JSON.stringify({ type: 'message', text: '/model claude-llm-model', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(switcher.messages, switcher.ws,
          (m) => m.type === 'model_changed' && m.model === 'claude-llm-model', 15000);
        switcher.ws.send(JSON.stringify({ type: 'message', text: '/effort high', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(switcher.messages, switcher.ws,
          (m) => m.type === 'effort_changed' && m.effort === 'high', 15000);

        const done = await nextMessage(sender.messages, sender.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 20000);
        assert(done.type === 'done', 'The message must still complete after the switch');
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(saved.codexGateway === 'direct-llmproxy',
          `The gateway switched during the catalog wait must survive the writeback (got ${saved.codexGateway})`);
        assert(saved.model === 'claude-llm-model',
          `The model switched during the catalog wait must survive the writeback (got ${saved.model})`);
        assert(saved.effort === 'high',
          `The effort switched during the catalog wait must survive the writeback (got ${saved.effort})`);
        assert(saved.messages.some((m) => m.role === 'user' && m.content === 'prompt sent while catalog loads'),
          'The sent prompt must still be persisted');
        sender.ws.close();
        switcher.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      apirouterServer.server.close();
      llmproxyServer.server.close();
    }
  }

  // 5. F4：/compact 在会话占用检查阶段被拒后，不能留下压缩标记去影响下一条
  //    普通消息的收尾（否则普通消息也会收到「上下文压缩完成」并把成本扣成 0）。
  {
    const modelServer = await startModelServer(['claude-shared-model'], 2500);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-compact-rejected-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const readSpawnCount = makeSpawnCounter(path.join(logs, 'process.log'));
    const sessionId = 'claude-compact-rejected';
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'compact rejected',
      titleSource: 'prompt',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-shared-model',
      codexGateway: 'direct-apirouter',
      // /compact 要求会话已建立运行时上下文，所以要预置 claudeSessionId；
      // 对应的原生 transcript 必须真实存在，否则普通消息会先被缺失预检拦住。
      claudeSessionId: 'claude-runtime-compact-rejected',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));
    createFakeClaudeHistory(home, {
      sessionId: 'claude-runtime-compact-rejected',
      projectDirName: 'tmp-project-compact-rejected',
      prompt: 'earlier prompt',
      answer: 'earlier answer',
      cwd: home,
    });

    const port = await getFreePort();
    const pass = 'CompactRejected!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        // 普通轮必须有非零成本，否则观察不到“被拒绝的 /compact 把它扣成 0”。
        MOCK_CLAUDE_RESULT_COST: '0.001',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const tab = await connectWs(port, pass);
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_list');
        tab.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        const spawnsBefore = readSpawnCount();

        // 先让一条普通消息占住会话的待启动窗口（模型目录 2.5s）。
        tab.ws.send(JSON.stringify({
          type: 'message', text: 'ordinary prompt holding the pending window', sessionId, agent: 'claude', mode: 'yolo',
        }));
        await sleep(200);
        // 此时 /compact 必须被「正在处理中」拒绝，且不留压缩标记。
        tab.ws.send(JSON.stringify({ type: 'message', text: '/compact', sessionId, agent: 'claude', mode: 'yolo' }));
        const rejected = await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'system_message' && /正在处理中/.test(m.message || ''), 10000);
        assert(rejected, 'A /compact issued during the pending window must be rejected');

        const done = await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 20000);
        assert(done.type === 'done', 'The ordinary message must still complete');
        // 普通消息的收尾不得按压缩轮处理。
        await sleep(300);
        assert(!tab.messages.some((m) => m.type === 'system_message' && /上下文压缩完成/.test(m.message || '')),
          'A rejected /compact must not turn the ordinary turn into a compact completion');
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(Number(saved.totalCost || 0) > 0,
          `The ordinary turn must keep its cost (got ${saved.totalCost})`);
        assert(readSpawnCount() - spawnsBefore === 1,
          `Only the ordinary message may spawn the CLI (got ${readSpawnCount() - spawnsBefore})`);
        tab.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      modelServer.server.close();
    }
  }

  // 6. F5：最初模型不支持目标网关，等待期间另一个标签页换成一个两个网关都
  //    支持的模型。旧代码拿旧模型的失败结论直接返回，合法切换被误拒。
  {
    const apirouterServer = await startModelServer(['claude-shared-model'], 100);
    const llmproxyServer = await startModelServer(['claude-shared-model'], 1500);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-gateway-stale-reject-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const sessionId = 'claude-gateway-stale-reject';
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'stale reject',
      titleSource: 'prompt',
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-apirouter-only',
      codexGateway: 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));

    const port = await getFreePort();
    const pass = 'GatewayStaleReject!123';
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        ANTHROPIC_CUSTOM_MODEL_OPTION: '',
        APIROUTER_BASE_URL: `http://127.0.0.1:${apirouterServer.port}/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${llmproxyServer.port}/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const switcher = await connectWs(port, pass);
        await nextMessage(switcher.messages, switcher.ws, (m) => m.type === 'session_list');
        const modeler = await connectWs(port, pass);
        await nextMessage(modeler.messages, modeler.ws, (m) => m.type === 'session_list');

        // 切网关：llmproxy 校验 1.5s，此时模型 claude-apirouter-only 不在 llmproxy。
        switcher.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId, gateway: 'direct-llmproxy' }));
        await sleep(200);
        // 等待期间换成两边都有的模型（APIRouter 校验 100ms）。
        modeler.ws.send(JSON.stringify({ type: 'message', text: '/model claude-shared-model', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(modeler.messages, modeler.ws,
          (m) => m.type === 'model_changed' && m.model === 'claude-shared-model', 15000);

        const settle = await nextMessage(switcher.messages, switcher.ws,
          (m) => (m.type === 'error' && m.message) || m.type === 'session_gateway', 20000);
        assert(settle.type === 'session_gateway',
          `A switch revalidated against the new model must succeed (got ${settle.type}: ${settle.message || ''})`);
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        assert(saved.codexGateway === 'direct-llmproxy',
          `The revalidated switch must be saved (got ${saved.codexGateway})`);
        assert(saved.model === 'claude-shared-model',
          `The model chosen during the switch must be kept (got ${saved.model})`);
        switcher.ws.close();
        modeler.ws.close();
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      apirouterServer.server.close();
      llmproxyServer.server.close();
    }
  }

  // 9. R1 前端：带 requestId 且 isRunning 的快照保留生成态（停止按钮），
  //    没有该标记的快照仍然重置。
  {
    const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
    const fnStart = appSource.indexOf('function resolveSnapshotGenerating');
    const fnEnd = appSource.indexOf('function applySessionSnapshot', fnStart);
    assert(fnStart >= 0 && fnEnd > fnStart, 'Could not locate resolveSnapshotGenerating in public/app.js');
    const resolveSnapshotGenerating = new Function(
      `${appSource.slice(fnStart, fnEnd)}; return resolveSnapshotGenerating;`)();
    const kept = resolveSnapshotGenerating(
      { sessionId: 'new-session-id', isRunning: true },
      { keepGenerating: true },
      { isGenerating: true, currentSessionId: null },
    );
    assert(kept.keepGenerating === true && kept.preserveStreaming === false,
      'A pending first turn snapshot must keep the generating state (stop button visible)');
    const reset = resolveSnapshotGenerating(
      { sessionId: 'other-session', isRunning: true },
      { keepGenerating: false },
      { isGenerating: true, currentSessionId: null },
    );
    assert(reset.keepGenerating === false,
      'A snapshot without keepGenerating must not keep another request running');
  }

  console.log('Review round 7 checks passed.');
}

async function testReviewRound8Checks() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');

  const writeCodexSession = (sess, home, sessionId, gateway) => {
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'round 8 codex',
      titleSource: 'prompt',
      created: '2026-12-02T00:00:00.000Z',
      updated: '2026-12-02T00:00:00.000Z',
      agent: 'codex',
      model: 'gpt-5.5',
      codexGateway: gateway,
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
    }, null, 2));
  };

  const readSpawns = (logPath, sessionId) => {
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((entry) => entry?.event === 'process_spawn' && entry.sessionId === sessionId.slice(0, 8));
  };

  // 1. R8-5：输入框已有 3 张图 + 队列项 2 张时取回，必须报错并整条保留；
  //    2 张 + 2 张（正好 4 张）才允许取回，附件带 reuse 放回输入框。
  {
    const start = appSource.indexOf('function reclaimQueuedMessage');
    const end = appSource.indexOf('function renderMessageQueue', start);
    assert(start >= 0 && end > start, 'Could not locate reclaimQueuedMessage in public/app.js');
    const errors = [];
    const queue = new Map([['queue-key', [{
      id: 'queued-1',
      text: 'queued text',
      attachments: [{ id: 'att-4' }, { id: 'att-5' }],
    }]]]);
    const msgInput = { value: '', focus() {} };
    const api = new Function(
      'messageQueues', 'pendingAttachments', 'uploadingAttachments', 'appendError', 'msgInput',
      'renderPendingAttachments', 'cleanupMessageQueue', 'renderMessageQueue', 'autoResize',
      `${appSource.slice(start, end)}
return { reclaimQueuedMessage, getAttachments: () => pendingAttachments, setAttachments: (value) => { pendingAttachments = value; } };`,
    )(queue, [{ id: 'att-1' }, { id: 'att-2' }, { id: 'att-3' }], [],
      (message) => errors.push(message), msgInput, () => {}, () => {}, () => {}, () => {});

    api.reclaimQueuedMessage('queue-key', 'queued-1');
    assert(errors.length === 1 && /超过 4 张/.test(errors[0] || ''),
      'Reclaiming 2 images into a 3-image composer must be rejected');
    assert((queue.get('queue-key') || []).length === 1,
      'A rejected reclaim must keep the queued item in the queue');
    assert(api.getAttachments().length === 3,
      'A rejected reclaim must not change the composer attachments');

    api.setAttachments([{ id: 'att-1' }, { id: 'att-2' }]);
    api.reclaimQueuedMessage('queue-key', 'queued-1');
    assert((queue.get('queue-key') || []).length === 0,
      'A reclaim that fits the 4-image limit must remove the queued item');
    const joined = api.getAttachments();
    assert(joined.length === 4 && joined.slice(2).every((item) => item.reuse === true),
      'Reclaimed images must join the composer with reuse markers');
    assert(msgInput.value === 'queued text', 'A reclaimed message text must move back into the composer');
  }

  // 2. S8-2：turn.started / turn.completed 同批读取时窗口为 0ms，速度必须回退到
  //    进程时长，而不是算出 0 并让前端显示 `--`。
  {
    const serverSource = fs.readFileSync(path.join(REPO_DIR, 'server.js'), 'utf8');
    const start = serverSource.indexOf('function completedTurnStats');
    const end = serverSource.indexOf('function firstChangedMessageIndex', start);
    assert(start >= 0 && end > start, 'Could not locate completedTurnStats in server.js');
    const { createTurnStats } = require('../lib/turn-stats');
    const normalizeAgent = (agent) => (
      agent === 'claude' || agent === 'codex' || agent === 'agy' ? agent : 'claude'
    );
    const completedTurnStats = new Function('normalizeAgent', 'createTurnStats',
      `${serverSource.slice(start, end)}\nreturn completedTurnStats;`)(normalizeAgent, createTurnStats);
    const stats = completedTurnStats({
      agent: 'codex',
      lastUsage: { input_tokens: 8, output_tokens: 120 },
      startedAtMs: 1000,
      turnStartedAtMs: 5000,
      turnEndedAtMs: 5000,
    }, 5000);
    assert(stats, 'A completed codex turn with usage must produce turn stats');
    assert(stats.durationMs === 4000,
      `A 0ms turn window must fall back to the process window (got ${stats.durationMs})`);
    assert(stats.durationSource === 'process_wall_time',
      `The fallback duration source must be process_wall_time (got ${stats.durationSource})`);
    assert(stats.outputTokensPerSecond > 0,
      'The fallback duration must yield a measurable token rate instead of 0');
  }

  // 3. R8-3 / R8-4 前端分支：busy 错误只提示、不结束当前轮；取消/启动失败
  //    必须丢弃含临时用户气泡的缓存快照。
  {
    const busyIndex = appSource.indexOf("if (msg.reason === 'busy') {");
    assert(busyIndex >= 0, 'The error handler must ignore a busy rejection');
    const resetIndex = appSource.indexOf('if (msg.resetHistory)', busyIndex);
    assert(resetIndex > busyIndex,
      'The busy branch must return before the generic error path clears the running turn');
    assert(/if \(msg\.cancelled && doneSessionId && !staleCancelledInView\) \{[\s\S]{0,300}invalidateSessionCache\(doneSessionId\)/.test(appSource),
      'A cancelled turn must invalidate the cached snapshot containing its temporary user bubble');
    assert(/if \(msg\.resetHistory\) \{[\s\S]{0,2200}invalidateSessionCache\(errorSessionId\)/.test(appSource),
      'A failed spawn (resetHistory) must invalidate the cached snapshot containing its temporary user bubble');
  }

  // 6. R8-2：自动 /compact 还在飞行中时 /clear，旧的重放标记必须一起清掉；
  //    清空后发的新消息正常完成，不能再出现清空前提示的重放。
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-round8-clear-compact-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const logPath = path.join(logs, 'process.log');
    const port = await getFreePort();
    const pass = 'Round8ClearCompact!123';
    const sessionId = 'round8-clear-compact';
    const claudeSessionId = 'round8-clear-compact-transcript';
    const mockStatePath = path.join(os.tmpdir(), `cc-web-mock-claude-${claudeSessionId}.json`);
    try { fs.unlinkSync(mockStatePath); } catch {}
    // 自动压缩续跑前会先检查 --resume 指向的原生 transcript；首条消息直接触发
    // 超限时 mock 不写 transcript，续跑会被恢复弹窗拦截。预置一份让它通过预检。
    createFakeClaudeHistory(home, {
      sessionId: claudeSessionId,
      projectDirName: 'tmp-round8-clear-compact',
      prompt: 'pre-clear transcript prompt',
      answer: 'pre-clear transcript answer',
      cwd: home,
    });
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: 'round 8 clear compact',
      titleSource: 'prompt',
      created: '2026-12-02T00:00:00.000Z',
      updated: '2026-12-02T00:00:00.000Z',
      agent: 'claude',
      model: 'claude-sonnet-5-5',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
      claudeSessionId,
    }, null, 2));
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: cfg,
        CC_WEB_SESSIONS_DIR: sess,
        CC_WEB_LOGS_DIR: logs,
        HOME: home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        // 让自动 /compact 停留在飞行中，给 /clear 留出稳定的时间窗口。
        MOCK_CLAUDE_COMPACT_DELAY_MS: '5000',
      }, async () => {
        const tab = await connectWs(port, pass);
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_list');
        tab.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'session_info' && m.sessionId === sessionId, 20000);
        tab.ws.send(JSON.stringify({
          type: 'message',
          text: 'trigger claude context limit',
          sessionId,
          agent: 'claude',
          mode: 'yolo',
        }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'system_message' && /自动执行 \/compact/.test(m.message || ''), 20000);
        await waitForCondition(() => readSpawns(logPath, sessionId).length >= 2,
          'The auto compact process must be spawned and still in flight', 20000);

        tab.ws.send(JSON.stringify({
          type: 'message', text: '/clear', sessionId, agent: 'claude', mode: 'yolo',
        }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'session_info' && m.sessionId === sessionId
            && Array.isArray(m.messages) && m.messages.length === 0, 20000);

        tab.ws.send(JSON.stringify({
          type: 'message', text: 'fresh prompt after clear', sessionId, agent: 'claude', mode: 'yolo',
        }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'text_delta' && /fresh prompt after clear/.test(m.text || ''), 20000);
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 30000);
        await sleep(600);

        assert(!tab.messages.some((m) => (
          m.type === 'text_delta' && /trigger claude context limit/.test(m.text || '')
        )), '/clear must drop the pre-clear prompt waiting to be replayed');
        assert(!tab.messages.some((m) => (
          m.type === 'system_message' && /已自动按压缩计划继续执行/.test(m.message || '')
        )), '/clear must not let the old auto-compact chain resume after the clear');
        assert(readSpawns(logPath, sessionId).length === 3,
          `After /clear only the new message may spawn (expected fail+compact+new = 3, got ${readSpawns(logPath, sessionId).length})`);
        const saved = JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'));
        const userTexts = (saved.messages || []).filter((m) => m.role === 'user').map((m) => m.content);
        assert(userTexts.length === 1 && userTexts[0] === 'fresh prompt after clear',
          `The cleared session must only contain the new user message (got ${JSON.stringify(userTexts)})`);
        tab.ws.close();
      });
    } finally {
      try { fs.unlinkSync(mockStatePath); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  console.log('Review round 8 checks passed.');
}

async function testReviewRound9Checks() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');

  const writeSession = (sess, home, sessionId, fields) => {
    // fields.gateway 只用来填真实的会话字段 codexGateway；不能把 gateway 这个
    // 不存在的键也写进会话文件，否则用例同时写了两份路由来源。
    const { gateway, ...rest } = fields;
    fs.writeFileSync(path.join(sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: `round 9 ${fields.agent}`,
      titleSource: 'prompt',
      created: '2026-12-02T00:00:00.000Z',
      updated: '2026-12-02T00:00:00.000Z',
      model: fields.agent === 'codex' ? 'gpt-5.5' : 'claude-model-one',
      codexGateway: gateway,
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: home,
      ...rest,
    }, null, 2));
  };

  const readSpawns = (logPath, sessionId) => {
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((entry) => entry?.event === 'process_spawn' && entry.sessionId === sessionId.slice(0, 8));
  };

  const readSavedSession = (sess, sessionId) => (
    JSON.parse(fs.readFileSync(path.join(sess, `${sessionId}.json`), 'utf8'))
  );

  const startProxyServer = async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-round9-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    const port = await getFreePort();
    return {
      root, cfg, sess, logs, home, port, logPath: path.join(logs, 'process.log'),
    };
  };

  // 1. R9-6：上传中的图片同样占 4 张上限。2 张已就绪 + 1 张上传中时取回 2 张
  //    必须报错并保留队列项；上传完成后也不会出现界面 5 张、服务端只发 4 张。
  {
    const start = appSource.indexOf('function reclaimQueuedMessage');
    const end = appSource.indexOf('function renderMessageQueue', start);
    assert(start >= 0 && end > start, 'Could not locate reclaimQueuedMessage in public/app.js');
    const errors = [];
    const queue = new Map([['uploading-key', [{
      id: 'queued-uploading-1',
      text: 'queued uploading text',
      attachments: [{ id: 'att-4' }, { id: 'att-5' }],
    }]]]);
    const msgInput = { value: '', focus() {} };
    const api = new Function(
      'messageQueues', 'pendingAttachments', 'uploadingAttachments', 'appendError', 'msgInput',
      'renderPendingAttachments', 'cleanupMessageQueue', 'renderMessageQueue', 'autoResize',
      `${appSource.slice(start, end)}
return { reclaimQueuedMessage, getAttachments: () => pendingAttachments };`,
    )(queue, [{ id: 'att-1' }, { id: 'att-2' }], [{ id: 'att-uploading' }],
      (message) => errors.push(message), msgInput, () => {}, () => {}, () => {}, () => {});

    api.reclaimQueuedMessage('uploading-key', 'queued-uploading-1');
    assert(errors.length === 1 && /超过 4 张/.test(errors[0] || ''),
      'Reclaiming 2 images while 1 is still uploading must be rejected');
    assert((queue.get('uploading-key') || []).length === 1,
      'A reclaim rejected because of an in-flight upload must keep the queued item');
    assert(api.getAttachments().length === 2,
      'A rejected reclaim must not change the ready attachments');
  }

  // 2. S9-2：有 usage 但缺轮次开始/结束时间时，不能把 Number(null)=0 当成起点；
  //    4 秒的进程必须记录 4000ms 并给出正常速度。
  {
    const serverSource = fs.readFileSync(path.join(REPO_DIR, 'server.js'), 'utf8');
    const start = serverSource.indexOf('function completedTurnStats');
    const end = serverSource.indexOf('function firstChangedMessageIndex', start);
    assert(start >= 0 && end > start, 'Could not locate completedTurnStats in server.js');
    const { createTurnStats } = require('../lib/turn-stats');
    const normalizeAgent = (agent) => (
      agent === 'claude' || agent === 'codex' || agent === 'agy' ? agent : 'claude'
    );
    const completedTurnStats = new Function('normalizeAgent', 'createTurnStats',
      `${serverSource.slice(start, end)}\nreturn completedTurnStats;`)(normalizeAgent, createTurnStats);
    const stats = completedTurnStats({
      agent: 'codex',
      lastUsage: { input_tokens: 9, output_tokens: 160 },
      startedAtMs: 1000,
      turnStartedAtMs: null,
      turnEndedAtMs: null,
    }, 5000);
    assert(stats, 'A completed turn with usage must still produce stats without turn timestamps');
    assert(stats.durationMs === 4000,
      `Missing turn timestamps must fall back to the 4s process window (got ${stats.durationMs})`);
    assert(stats.durationSource === 'process_wall_time',
      `Missing turn timestamps must use process_wall_time (got ${stats.durationSource})`);
    assert(stats.outputTokensPerSecond > 0,
      'A 4s process window must yield a measurable token rate instead of a 1970-based value');
  }

  // 3. R9-1 / R9-5：前端必须用待启动快照拉起生成态，并让 busy 回执按 requestId
  //    只撤销被拒的那次请求；停止按钮与草稿都不能被同一会话里正在跑的另一轮带走。
  {
    assert(/if \(msg\.isRunning === true && !isGenerating\) startGenerating\(\);/.test(appSource),
      'A pending session snapshot must start the generating state on an idle page');
    const sendIndex = appSource.indexOf("} else {\n      // 已有会话也带 requestId");
    assert(sendIndex >= 0,
      'A message for an existing session must generate a requestId');
    assert(/activeTurnRequestId = requestId;/.test(appSource),
      'Sending a message must bind the current turn requestId');
    assert(/const requestId = newClientRequestId\(\);\s*\n\s*activeTurnRequestId = requestId;/.test(appSource),
      'Dispatching a queued message must also bind a requestId');
    assert(/if \(rejectedRequestId[\s\S]{0,220}rejectedRequestId === activeTurnRequestId \|\| rejectedRequestId === localPendingRequestId\)/.test(appSource),
      'A busy rejection must only be consumed by the request that produced it');
    assert(/if \(msg\.reason === 'busy'\) \{[\s\S]{0,2600}invalidateSessionCache\(msg\.sessionId\)[\s\S]{0,240}openSession\(msg\.sessionId, \{ forceSync: true, blocking: false \}\)/.test(appSource),
      'A busy rejection for this turn must drop the optimistic bubble by invalidating and reloading');
    const finishStart = appSource.indexOf('function finishGenerating');
    const finishEnd = appSource.indexOf('function scheduleRender', finishStart);
    assert(/activeTurnRequestId = '';/.test(appSource.slice(finishStart, finishEnd)),
      'finishGenerating must clear the active turn requestId');
  }

  // 慢速模型目录：Claude 的网关/模型校验会 await 这份目录，用来制造可控的
  // 「请求已占用会话、CLI 尚未启动」窗口，比依赖代理 10 秒启动超时稳定。
  const startSlowModelServer = async (delayMs) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url);
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-model-one' }, { id: 'claude-model-two' }] }));
      }, delayMs);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: server.address().port,
      requests,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  };

  // 4. R9-2：同一 WS 从待启动的 A 切到同样待启动的 B，在 B 点停止只能取消 B；
  //    A 在窗口结束后仍须正常启动。
  {
    const env = await startProxyServer();
    const modelServer = await startSlowModelServer(4000);
    const sessionA = 'r9aborta-pending-session';
    const sessionB = 'r9abortb-pending-session';
    writeSession(env.sess, env.home, sessionA, { agent: 'claude', gateway: 'direct-apirouter' });
    writeSession(env.sess, env.home, sessionB, { agent: 'claude', gateway: 'direct-apirouter' });
    const pass = 'Round9PendingAbort!123';
    try {
      await withServer({
        PORT: String(env.port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: 'http://127.0.0.1:1/llmproxy/v1',
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        // S10-1 / S11-1：两个页面各自提交 A、B；A 的页面再切到 B 后点停止，
        // 用来验证停止归属按“当前挂载会话”而不是“该 WS 上残留的旧 token”。
        const tabA = await connectWs(env.port, pass);
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'session_list');
        tabA.ws.send(JSON.stringify({ type: 'load_session', sessionId: sessionA }));
        await nextMessage(tabA.messages, tabA.ws, (m) => m.type === 'session_info' && m.sessionId === sessionA);
        tabA.ws.send(JSON.stringify({ type: 'message', text: 'pending A', sessionId: sessionA, agent: 'claude', mode: 'yolo' }));
        await sleep(300);

        const tabB = await connectWs(env.port, pass);
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_list');
        tabB.ws.send(JSON.stringify({ type: 'load_session', sessionId: sessionB }));
        await nextMessage(tabB.messages, tabB.ws, (m) => m.type === 'session_info' && m.sessionId === sessionB);
        tabB.ws.send(JSON.stringify({ type: 'message', text: 'pending B', sessionId: sessionB, agent: 'claude', mode: 'yolo' }));
        await sleep(300);

        // A 的页面切到 B：WS 上还留着 A 的待启动 token，但当前挂载会话是 B。
        tabA.ws.send(JSON.stringify({ type: 'load_session', sessionId: sessionB }));
        const tabASwitch = await nextMessage(tabA.messages, tabA.ws,
          (m) => m.type === 'session_info' && m.sessionId === sessionB);
        assert(tabASwitch.isRunning === true,
          'Switching to the pending session must keep the stop button available');
        tabA.ws.send(JSON.stringify({ type: 'abort' }));
        const doneB = await nextMessage(tabA.messages, tabA.ws,
          (m) => m.type === 'done' && m.sessionId === sessionB, 30000);
        assert(doneB.cancelled === true,
          'Stopping from a page switched to B must cancel B, not the stale token of A');
        const doneBOnTabB = await nextMessage(tabB.messages, tabB.ws,
          (m) => m.type === 'done' && m.sessionId === sessionB, 30000);
        assert(doneBOnTabB.cancelled === true,
          'Every page mounted on B must receive the cancelled terminal state');

        // A 启动时页面正停在 B，本轮输出不会回填到当前页；用 spawn 与落盘历史
        // 判断它没有被 B 的停止连带取消。
        await waitForCondition(() => {
          if (readSpawns(env.logPath, sessionA).length !== 1) return false;
          try {
            return readSavedSession(env.sess, sessionA).messages.some((m) => m.role === 'assistant');
          } catch { return false; }
        }, 'Session A must still spawn and finish after B is cancelled', 30000);
        const savedA = readSavedSession(env.sess, sessionA);
        assert(savedA.messages.some((m) => m.role === 'user' && m.content === 'pending A'),
          'Stopping B must not cancel the pending request of session A');
        const spawnA = readSpawns(env.logPath, sessionA);
        const spawnB = readSpawns(env.logPath, sessionB);
        assert(spawnA.length === 1,
          `Session A must still spawn after B is cancelled (got ${spawnA.length})`);
        assert(spawnB.length === 0,
          `Session B must not spawn after its stop (got ${spawnB.length})`);
        assert(!tabB.messages.some((m) => m.type === 'done' && m.sessionId === sessionB && !m.cancelled),
          'Session B must not end with a normal done after being cancelled');
        tabA.ws.close();
        tabB.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 5. R9-3 / R9-4：断开后在新页面打开待启动会话，既要看到该轮用户消息，
  //    又要能收到取消终态；另一轮不取消时，重连页面要能继续收到回答且消息不重复。
  {
    const env = await startProxyServer();
    const modelServer = await startSlowModelServer(5000);
    const cancelSess = 'round9-cancel-reconnect';
    const proceedSess = 'round9-proceed-reconnect';
    writeSession(env.sess, env.home, cancelSess, { agent: 'claude', gateway: 'direct-apirouter' });
    writeSession(env.sess, env.home, proceedSess, { agent: 'claude', gateway: 'direct-llmproxy' });
    const pass = 'Round9Reconnect!123';
    // S10-1：断线后的停止走真实按钮回调，不再由测试直接发 abort。
    const abortStart = appSource.indexOf("abortBtn.addEventListener('click', () => {");
    const arrowStart = appSource.indexOf('() => {', abortStart);
    const arrowEnd = appSource.indexOf('\n  });', arrowStart);
    assert(abortStart >= 0 && arrowStart > abortStart && arrowEnd > arrowStart,
      'Could not locate the abort button click handler in public/app.js');
    const clickAbort = new Function('pauseActiveMessageQueue', 'send',
      appSource.slice(arrowStart + '() => {'.length, arrowEnd));
    try {
      await withServer({
        PORT: String(env.port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const first = await connectWs(env.port, pass);
        await nextMessage(first.messages, first.ws, (m) => m.type === 'session_list');
        first.ws.send(JSON.stringify({ type: 'load_session', sessionId: cancelSess }));
        await nextMessage(first.messages, first.ws, (m) => m.type === 'session_info' && m.sessionId === cancelSess);
        first.ws.send(JSON.stringify({ type: 'message', text: 'pending cancel across reconnect', sessionId: cancelSess, agent: 'claude', mode: 'yolo' }));
        await sleep(300);
        first.ws.close();

        const second = await connectWs(env.port, pass);
        await nextMessage(second.messages, second.ws, (m) => m.type === 'session_list');
        second.ws.send(JSON.stringify({ type: 'load_session', sessionId: cancelSess }));
        const cancelInfo = await nextMessage(second.messages, second.ws,
          (m) => m.type === 'session_info' && m.sessionId === cancelSess);
        assert(cancelInfo.isRunning === true,
          'A reconnected page must still see the pending session as running');
        assert((cancelInfo.messages || []).some((m) => m.role === 'user' && m.content === 'pending cancel across reconnect'),
          'A reconnected page must receive the user message of the in-flight turn');
        clickAbort(() => {}, (payload) => second.ws.send(JSON.stringify(payload)));
        const cancelDone = await nextMessage(second.messages, second.ws,
          (m) => m.type === 'done' && m.sessionId === cancelSess, 30000);
        assert(cancelDone.cancelled === true,
          'The reconnected page must receive the cancelled terminal state');
        assert(readSpawns(env.logPath, cancelSess).length === 0,
          'A cancel issued from the reconnected page must prevent the CLI spawn');

        second.ws.send(JSON.stringify({ type: 'load_session', sessionId: proceedSess }));
        await nextMessage(second.messages, second.ws, (m) => m.type === 'session_info' && m.sessionId === proceedSess);
        second.ws.send(JSON.stringify({ type: 'message', text: 'pending proceed across reconnect', sessionId: proceedSess, agent: 'claude', mode: 'yolo' }));
        await sleep(300);
        second.ws.close();

        const third = await connectWs(env.port, pass);
        await nextMessage(third.messages, third.ws, (m) => m.type === 'session_list');
        third.ws.send(JSON.stringify({ type: 'load_session', sessionId: proceedSess }));
        const proceedInfo = await nextMessage(third.messages, third.ws,
          (m) => m.type === 'session_info' && m.sessionId === proceedSess);
        assert((proceedInfo.messages || []).some((m) => m.role === 'user' && m.content === 'pending proceed across reconnect'),
          'A page reconnected while the turn is pending must see the user message');

        await nextMessage(third.messages, third.ws,
          (m) => m.type === 'done' && m.sessionId === proceedSess, 30000);
        assert(readSpawns(env.logPath, proceedSess).length === 1,
          'The proceeding turn must spawn once after the model check resolves');
        const saved = readSavedSession(env.sess, proceedSess);
        const users = (saved.messages || []).filter((m) => m.role === 'user');
        assert(users.length === 1 && users[0].content === 'pending proceed across reconnect',
          `The persisted history must contain exactly one copy of the user message (got ${JSON.stringify(users.map((m) => m.content))})`);
        third.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 6. R9-7：Claude 等模型目录校验期间通过 /model 切到新模型并切网关，本轮仍须按
  //    提交时的网关和模型启动；磁盘保留新选择，供下一轮使用。
  {
    const env = await startProxyServer();
    const modelServer = await startSlowModelServer(1500);
    const sessionId = 'round9-claude-route-snapshot';
    const nativeId = 'r9-route-claude-native';
    const nativeDir = path.join(env.home, '.claude', 'projects',
      path.resolve(env.home).replace(/^\//, '').replace(/\//g, '-'));
    mkdirp(nativeDir);
    fs.writeFileSync(path.join(nativeDir, `${nativeId}.jsonl`), `${JSON.stringify({
      type: 'user', sessionId: nativeId, cwd: env.home, message: { role: 'user', content: 'seed' },
    })}\n`);
    writeSession(env.sess, env.home, sessionId, {
      agent: 'claude', gateway: 'direct-apirouter', claudeSessionId: nativeId,
    });
    const settingsDump = path.join(env.root, 'claude-settings-dump.jsonl');
    const pass = 'Round9ClaudeRoute!123';
    try {
      await withServer({
        PORT: String(env.port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_CLAUDE_SETTINGS_DUMP: settingsDump,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const tab = await connectWs(env.port, pass);
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_list');
        tab.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        tab.ws.send(JSON.stringify({ type: 'message', text: 'claude route snapshot', sessionId, agent: 'claude', mode: 'yolo' }));
        await waitForCondition(() => modelServer.requests.length >= 1,
          'The Claude turn must reach the slow model catalog check', 15000);

        tab.ws.send(JSON.stringify({ type: 'message', text: '/model claude-model-two', sessionId, agent: 'claude' }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'model_changed' && m.model === 'claude-model-two', 15000);
        tab.ws.send(JSON.stringify({ type: 'set_session_gateway', sessionId, gateway: 'direct-llmproxy' }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'session_gateway' && m.sessionId === sessionId, 15000);

        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 30000);

        const spawns = readSpawns(env.logPath, sessionId);
        assert(spawns.length === 1, `The Claude turn must spawn exactly once (got ${spawns.length})`);
        const args = String(spawns[0].args || '');
        assert(args.includes('claude-model-one'),
          `The in-flight turn must keep the model chosen at submit time (args: ${args})`);
        assert(!args.includes('claude-model-two'),
          `A model switched while waiting must not leak into the current turn (args: ${args})`);
        assert(args.includes('--settings'),
          `A direct-routed Claude turn must keep its settings file (args: ${args})`);

        const saved = readSavedSession(env.sess, sessionId);
        assert(saved.model === 'claude-model-two',
          `The new model choice must stay persisted on disk (got ${saved.model})`);
        assert(saved.codexGateway === 'direct-llmproxy',
          `The new gateway choice must stay persisted on disk (got ${saved.codexGateway})`);

        const dumpLines = fs.readFileSync(settingsDump, 'utf8').trim().split('\n').filter(Boolean)
          .map((line) => JSON.parse(line));
        assert(dumpLines.length === 1,
          `The first round must dump exactly one settings snapshot (got ${dumpLines.length})`);
        const firstUrl = String(dumpLines[0].settings?.env?.ANTHROPIC_BASE_URL || '');
        assert(firstUrl.includes(`/apirouter`),
          `The first round must use the direct apirouter URL (got ${firstUrl})`);

        tab.ws.send(JSON.stringify({ type: 'message', text: 'claude route snapshot second', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 30000);
        const spawns2 = readSpawns(env.logPath, sessionId);
        assert(spawns2.length === 2, `The second round must spawn once (got ${spawns2.length})`);
        assert(spawns2[1].model === 'claude-model-two',
          `process_spawn must log the model actually passed to the CLI (got ${spawns2[1].model})`);
        assert(String(spawns2[1].args || '').includes('claude-model-two'),
          `The second round must pass the new model to the CLI (args: ${spawns2[1].args})`);
        assert(!String(spawns[0].args || '').includes('--model claude-model-two'),
          `The first round must not pass the newly chosen model to the CLI (args: ${spawns[0].args})`);
        const dumpLines2 = fs.readFileSync(settingsDump, 'utf8').trim().split('\n').filter(Boolean)
          .map((line) => JSON.parse(line));
        assert(dumpLines2.length === 2,
          `The second round must dump a second settings snapshot (got ${dumpLines2.length})`);
        const secondUrl = String(dumpLines2[1].settings?.env?.ANTHROPIC_BASE_URL || '');
        assert(secondUrl.includes(`/llmproxy`),
          `The second round must use the direct llmproxy URL (got ${secondUrl})`);
        assert(spawns[0].model === 'claude-model-one',
          `The first round must log the pinned old model (got ${spawns[0].model})`);
        tab.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  console.log('Review round 9 checks passed.');
}

async function testReviewRound10Checks() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');
  const serverSource = fs.readFileSync(path.join(REPO_DIR, 'server.js'), 'utf8');

  const mkEnv = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-round10-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    return { root, cfg, sess, logs, home, logPath: path.join(logs, 'process.log') };
  };

  const writeSession = (env, sessionId, fields) => {
    const { gateway, ...rest } = fields;
    fs.writeFileSync(path.join(env.sess, `${sessionId}.json`), JSON.stringify({
      id: sessionId,
      title: `round 10 ${fields.agent}`,
      titleSource: 'prompt',
      created: '2026-12-02T00:00:00.000Z',
      updated: '2026-12-02T00:00:00.000Z',
      model: fields.model || 'claude-model-one',
      codexGateway: gateway || 'direct-apirouter',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: env.home,
      ...rest,
    }, null, 2));
  };

  const readSavedSession = (env, sessionId) => (
    JSON.parse(fs.readFileSync(path.join(env.sess, `${sessionId}.json`), 'utf8'))
  );

  const readSpawnLog = (env) => {
    if (!fs.existsSync(env.logPath)) return [];
    return fs.readFileSync(env.logPath, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((entry) => entry?.event === 'process_spawn');
  };

  const readSpawns = (env, sessionId) => (
    readSpawnLog(env).filter((entry) => entry.sessionId === sessionId.slice(0, 8))
  );

  const findSessionWithText = (env, text) => {
    for (const name of fs.readdirSync(env.sess)) {
      if (!name.endsWith('.json')) continue;
      try {
        const session = JSON.parse(fs.readFileSync(path.join(env.sess, name), 'utf8'));
        if ((session.messages || []).some((m) => m.role === 'user' && String(m.content || '').includes(text))) {
          return session;
        }
      } catch {}
    }
    return null;
  };

  const startSlowModelServer = async (delayMs) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url);
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-model-one' }, { id: 'claude-model-two' }] }));
      }, delayMs);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: server.address().port,
      requests,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  };

  // 1. R10-1：短会话带未读标记时打开，待启动消息只能出现在快照里，不能提前
  //    落盘；取消后 0 条，正常完成后 1 条，快照计数不重复。
  {
    const env = mkEnv();
    const modelServer = await startSlowModelServer(3000);
    const cancelSess = 'r10-short-cancel';
    const completeSess = 'r10-short-complete';
    const oldHistory = [
      { role: 'user', content: 'old question', timestamp: '2026-12-02T00:00:00.000Z' },
      { role: 'assistant', content: 'old answer', timestamp: '2026-12-02T00:00:01.000Z' },
    ];
    writeSession(env, cancelSess, { agent: 'claude', messages: oldHistory, hasUnread: true });
    // 用另一个上游，避免模型目录缓存让这一轮直接跳过等待窗口。
    writeSession(env, completeSess, { agent: 'claude', messages: oldHistory, hasUnread: true, gateway: 'direct-llmproxy' });
    const pass = 'Round10ShortHistory!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const sender = await connectWs(port, pass);
        await nextMessage(sender.messages, sender.ws, (m) => m.type === 'session_list');
        // 不先 load：会话保留 hasUnread，随后另一个页面打开时才走到清未读的保存。
        sender.ws.send(JSON.stringify({
          type: 'message', text: 'pending cancel short', sessionId: cancelSess, agent: 'claude', mode: 'yolo',
        }));
        await sleep(300);

        const opener = await connectWs(port, pass);
        await nextMessage(opener.messages, opener.ws, (m) => m.type === 'session_list');
        opener.ws.send(JSON.stringify({ type: 'load_session', sessionId: cancelSess }));
        const cancelInfo = await nextMessage(opener.messages, opener.ws,
          (m) => m.type === 'session_info' && m.sessionId === cancelSess);
        assert(cancelInfo.historyTotal === 3,
          `A short session with one pending message must count 3 history entries (got ${cancelInfo.historyTotal})`);
        assert(cancelInfo.historyBuffered === 3,
          `The snapshot must contain the pending message exactly once (got ${cancelInfo.historyBuffered})`);
        opener.ws.send(JSON.stringify({ type: 'abort' }));
        const cancelled = await nextMessage(opener.messages, opener.ws,
          (m) => m.type === 'done' && m.sessionId === cancelSess, 30000);
        assert(cancelled.cancelled === true, 'The short-session pending turn must be cancelled');

        const savedCancel = readSavedSession(env, cancelSess);
        assert(!savedCancel.messages.some((m) => m.role === 'user' && String(m.content).includes('pending cancel short')),
          'Opening an unread short session must not persist the pending user message');
        assert(savedCancel.messages.length === oldHistory.length,
          `A cancelled short-session turn must keep only the old history (got ${savedCancel.messages.length})`);
        assert(savedCancel.hasUnread === false,
          'Opening the session must still clear the unread flag');

        const sender2 = await connectWs(port, pass);
        await nextMessage(sender2.messages, sender2.ws, (m) => m.type === 'session_list');
        sender2.ws.send(JSON.stringify({
          type: 'message', text: 'pending complete short', sessionId: completeSess, agent: 'claude', mode: 'yolo',
        }));
        await sleep(300);
        const opener2 = await connectWs(port, pass);
        await nextMessage(opener2.messages, opener2.ws, (m) => m.type === 'session_list');
        opener2.ws.send(JSON.stringify({ type: 'load_session', sessionId: completeSess }));
        const completeInfo = await nextMessage(opener2.messages, opener2.ws,
          (m) => m.type === 'session_info' && m.sessionId === completeSess);
        assert(completeInfo.historyTotal === 3,
          `A completed short session must count its pending message once (got ${completeInfo.historyTotal})`);
        await nextMessage(sender2.messages, sender2.ws,
          (m) => m.type === 'done' && m.sessionId === completeSess, 30000);

        const savedComplete = readSavedSession(env, completeSess);
        const userMessages = savedComplete.messages.filter((m) => m.role === 'user');
        assert(userMessages.length === 2,
          `A completed short-session turn must append exactly one user message (got ${userMessages.length})`);
        assert(userMessages.filter((m) => String(m.content).includes('pending complete short')).length === 1,
          'The completed turn must persist the pending message exactly once');
        sender.ws.close();
        opener.ws.close();
        sender2.ws.close();
        opener2.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 2. R10-2：欢迎页的 agy 正在等模型目录时，同一页面切到另一个待启动会话并
  //    点停止，只能取消当前会话；agy 请求仍要启动。
  {
    const env = mkEnv();
    const modelServer = await startSlowModelServer(4000);
    const pendingSess = 'r10-agy-view-switch';
    writeSession(env, pendingSess, { agent: 'claude' });
    const pass = 'Round10AgySwitch!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_AGY_MODELS_DELAY_MS: '4000',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: 'http://127.0.0.1:1/llmproxy/v1',
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const welcome = await connectWs(port, pass);
        await nextMessage(welcome.messages, welcome.ws, (m) => m.type === 'session_list');
        welcome.ws.send(JSON.stringify({
          type: 'message', text: 'welcome agy pending', agent: 'agy', mode: 'yolo',
        }));
        await sleep(300);

        const other = await connectWs(port, pass);
        await nextMessage(other.messages, other.ws, (m) => m.type === 'session_list');
        other.ws.send(JSON.stringify({ type: 'load_session', sessionId: pendingSess }));
        await nextMessage(other.messages, other.ws,
          (m) => m.type === 'session_info' && m.sessionId === pendingSess);
        other.ws.send(JSON.stringify({
          type: 'message', text: 'pending view switch', sessionId: pendingSess, agent: 'claude', mode: 'yolo',
        }));
        await sleep(300);

        // 同一个页面从欢迎页切到 pendingSess 后点停止：pendingRuns 上仍是那个
        // 没有会话 ID 的 agy token，不能因此把 agy 取消。
        welcome.ws.send(JSON.stringify({ type: 'load_session', sessionId: pendingSess }));
        await nextMessage(welcome.messages, welcome.ws,
          (m) => m.type === 'session_info' && m.sessionId === pendingSess);
        welcome.ws.send(JSON.stringify({ type: 'abort' }));
        const done = await nextMessage(welcome.messages, welcome.ws,
          (m) => m.type === 'done' && m.sessionId === pendingSess, 30000);
        assert(done.cancelled === true,
          'Stopping while viewing the pending session must cancel that session');

        await waitForCondition(() => {
          const agySpawns = readSpawnLog(env).filter((entry) => entry.agent === 'agy');
          return agySpawns.length === 1 && Boolean(findSessionWithText(env, 'welcome agy pending'));
        }, 'The welcome-page agy turn must still spawn after the other session is stopped', 30000);
        assert(readSpawns(env, pendingSess).length === 0,
          'The pending session stopped from the switched view must not spawn');
        welcome.ws.close();
        other.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 3. R10-3：同一会话开在两个标签页时，取消要通知两个页面；原连接断开后
  //    模型校验失败也要送到新页面。
  {
    const env = mkEnv();
    const modelServer = await startSlowModelServer(4000);
    const sharedSess = 'r10-two-tabs-cancel';
    const failSess = 'r10-model-check-fail';
    writeSession(env, sharedSess, { agent: 'claude' });
    // 失败用例换一个还没查过的上游，避免模型目录缓存让校验立刻返回。
    writeSession(env, failSess, { agent: 'claude', model: 'claude-unknown-model', gateway: 'direct-llmproxy' });
    const pass = 'Round10TwoTabs!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const tab1 = await connectWs(port, pass);
        await nextMessage(tab1.messages, tab1.ws, (m) => m.type === 'session_list');
        tab1.ws.send(JSON.stringify({ type: 'load_session', sessionId: sharedSess }));
        await nextMessage(tab1.messages, tab1.ws,
          (m) => m.type === 'session_info' && m.sessionId === sharedSess);
        tab1.ws.send(JSON.stringify({
          type: 'message', text: 'pending shared cancel', sessionId: sharedSess, agent: 'claude', mode: 'yolo',
        }));
        await sleep(300);

        const tab2 = await connectWs(port, pass);
        await nextMessage(tab2.messages, tab2.ws, (m) => m.type === 'session_list');
        tab2.ws.send(JSON.stringify({ type: 'load_session', sessionId: sharedSess }));
        const tab2Info = await nextMessage(tab2.messages, tab2.ws,
          (m) => m.type === 'session_info' && m.sessionId === sharedSess);
        assert(tab2Info.isRunning === true,
          'The second tab must see the pending session as running');

        tab1.ws.send(JSON.stringify({ type: 'abort' }));
        const done1 = await nextMessage(tab1.messages, tab1.ws,
          (m) => m.type === 'done' && m.sessionId === sharedSess, 30000);
        const done2 = await nextMessage(tab2.messages, tab2.ws,
          (m) => m.type === 'done' && m.sessionId === sharedSess, 30000);
        assert(done1.cancelled === true && done2.cancelled === true,
          'Cancelling must notify every tab mounted on the same pending session');

        // 模型校验失败发生在原连接断开之后：新页面必须收到终态和 resetHistory。
        const failingTab = await connectWs(port, pass);
        await nextMessage(failingTab.messages, failingTab.ws, (m) => m.type === 'session_list');
        failingTab.ws.send(JSON.stringify({ type: 'load_session', sessionId: failSess }));
        await nextMessage(failingTab.messages, failingTab.ws,
          (m) => m.type === 'session_info' && m.sessionId === failSess);
        failingTab.ws.send(JSON.stringify({
          type: 'message', text: 'pending model check fail', sessionId: failSess, agent: 'claude', mode: 'yolo',
        }));
        await sleep(200);
        failingTab.ws.close();

        const reconnected = await connectWs(port, pass);
        await nextMessage(reconnected.messages, reconnected.ws, (m) => m.type === 'session_list');
        reconnected.ws.send(JSON.stringify({ type: 'load_session', sessionId: failSess }));
        await nextMessage(reconnected.messages, reconnected.ws,
          (m) => m.type === 'session_info' && m.sessionId === failSess);
        const error = await nextMessage(reconnected.messages, reconnected.ws,
          (m) => m.type === 'error' && /模型/.test(m.message || ''), 30000);
        assert(error.resetHistory === true,
          'A model-check failure before persisting must tell the reconnected page to reload history');
        assert(readSpawns(env, failSess).length === 0,
          'A rejected model must never spawn the CLI');
        tab1.ws.close();
        tab2.ws.close();
        reconnected.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 4. R10-4 至 R10-7 的前端行为；R10-8 的服务端固定顺序。
  {
    assert(/const staleDone = Boolean\(/.test(appSource)
      && /if \(!staleDone\) \{/.test(appSource),
      'A late done must be ignored when its requestId does not match the active turn');
    const staleStart = appSource.indexOf('if (!staleDone) {');
    const staleEnd = appSource.indexOf('break;', staleStart);
    const staleBlock = appSource.slice(staleStart, staleEnd);
    assert(/finishGenerating\(doneSessionId(?:,|\))/.test(staleBlock)
      && /tryDispatchQueuedMessage\(doneSessionId, \{ authoritativeIdle: true \}\)/.test(staleBlock),
      'A stale done must not end the new turn or dispatch the queue');

    assert(/function requeueRejectedMessage/.test(appSource)
      && /context\.source === 'queue'/.test(appSource)
      && /requeueRejectedMessage\(context\)/.test(appSource),
      'A busy rejection must be returned by its source instead of overwriting the composer');
    const requeueStart = appSource.indexOf('function requeueRejectedMessage');
    const requeueEnd = appSource.indexOf('function enqueueMessage', requeueStart);
    assert(requeueStart >= 0 && requeueEnd > requeueStart,
      'Could not locate requeueRejectedMessage in public/app.js');
    const queue = new Map();
    const requeue = new Function(
      'messageQueues', 'currentSessionId', 'getActiveMessageQueueKey', 'renderMessageQueue',
      'currentMode', 'currentAgent',
      `${appSource.slice(requeueStart, requeueEnd)}\nreturn requeueRejectedMessage;`,
    )(queue, 'session-b', () => 'session-b', () => {}, 'yolo', 'claude');
    requeue({
      sessionId: 'session-a', text: 'rejected A', attachments: [{ id: 'att-a' }], mode: 'plan', agent: 'codex',
    });
    assert((queue.get('session-a') || []).length === 1
      && queue.get('session-a')[0].text === 'rejected A',
      'A busy rejection from session A must return to session A, even when viewing session B');
    assert(!queue.has('session-b'),
      'A busy rejection from session A must not leak into the session B queue');

    const resendStart = appSource.indexOf("pushPromptHistory(normalizedText);\n    if (isGenerating || currentSessionRunning)");
    assert(resendStart >= 0, 'Could not locate the resend path in public/app.js');
    const resendBlock = appSource.slice(resendStart, resendStart + 4000);
    assert(/const requestId = newClientRequestId\(\);/.test(resendBlock)
      && /requestId,\n    \}\);/.test(resendBlock),
      'Resending a history message must bind and send a requestId');
    assert(/pendingAttachments\.length \+ uploadingAttachments\.length \+ files\.length > 4/.test(appSource),
      'The upload picker must count in-flight uploads against the 4-image limit');

    const roundCapture = serverSource.indexOf('const roundGateway = fixedRoute');
    const modelCheck = serverSource.indexOf('validateClaudeModelForRoute(session, roundModel, roundGateway)');
    assert(roundCapture >= 0 && modelCheck > roundCapture,
      'The gateway/model must be pinned before the first async model-directory check');
    assert(/async function validateClaudeModelForRoute\(session, model = session\?\.model, gateway = session\?\.codexGateway\)/.test(serverSource),
      'The model check must accept the pinned gateway instead of re-reading the session');
  }

  console.log('Review round 10 checks passed.');
}

async function testReviewRound11Checks() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');

  const mkEnv = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-round11-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    return { root, cfg, sess, logs, home, logPath: path.join(logs, 'process.log') };
  };

  const writeSession = (env, sessionId, fields) => {
    const { gateway, ...rest } = fields;
    const session = {
      id: sessionId,
      title: `round 11 ${fields.agent}`,
      titleSource: 'prompt',
      created: '2026-12-02T00:00:00.000Z',
      updated: '2026-12-02T00:00:00.000Z',
      model: fields.model || 'claude-model-one',
      codexGateway: gateway || '',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: env.home,
      ...rest,
    };
    fs.writeFileSync(path.join(env.sess, `${sessionId}.json`), JSON.stringify(session, null, 2));
    return session;
  };

  const readSavedSession = (env, sessionId) => (
    JSON.parse(fs.readFileSync(path.join(env.sess, `${sessionId}.json`), 'utf8'))
  );

  const readSpawns = (env, sessionId) => {
    if (!fs.existsSync(env.logPath)) return [];
    return fs.readFileSync(env.logPath, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((entry) => entry?.event === 'process_spawn' && entry.sessionId === sessionId.slice(0, 8));
  };

  const startSlowModelServer = async (delayMs) => {
    const server = http.createServer((req, res) => {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-model-one' }, { id: 'claude-model-two' }] }));
      }, delayMs);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: server.address().port,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  };

  // 1. S11-2：用真实 done 处理分支验证迟到终态，不再只匹配源码。
  {
    const doneStart = appSource.indexOf("case 'done':");
    const doneEnd = appSource.indexOf("case 'system_message': {", doneStart);
    const clearStart = appSource.indexOf('function clearPendingCreationRequestsForAgent');
    const clearEnd = appSource.indexOf('function takePendingGoalForSession', clearStart);
    assert(doneStart >= 0 && doneEnd > doneStart && clearStart >= 0 && clearEnd > clearStart,
      'Could not locate the done handler for the round-11 behavior test');
    const runDone = new Function(
      'state', 'msg', 'normalizeAgent', 'finishGenerating', 'tryDispatchQueuedMessage',
      'updateGoalBar', 'pauseMessageQueueForSession', 'invalidateSessionCache', 'openSession',
      `let currentSessionId = state.currentSessionId;
let currentAgent = state.currentAgent;
let activeTurnRequestId = state.activeTurnRequestId || '';
let activeTurnContext = state.activeTurnContext || null;
let localPendingRequestId = state.localPendingRequestId || '';
let pendingGoalForNewSession = state.pendingGoalForNewSession || null;
let pendingGoalRequestId = state.pendingGoalRequestId || null;
const pendingCreationRequests = state.pendingCreationRequests || new Map();
const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();
${appSource.slice(clearStart, clearEnd)}
switch (msg.type) {
${appSource.slice(doneStart, doneEnd)}
}
return {};`,
    );
    const calls = [];
    const run = (state, msg) => {
      calls.length = 0;
      runDone(
        state, msg, (agent) => agent,
        (sessionId) => calls.push(['finish', sessionId]),
        (sessionId) => calls.push(['dispatch', sessionId]),
        () => {},
        (sessionId) => calls.push(['pause', sessionId]),
        () => {}, () => {},
      );
      return calls.slice();
    };

    // 上一轮的 cancelled done 迟到：requestId 不匹配，不能结束新一轮或派发队列。
    let result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude', activeTurnRequestId: 'new-turn' },
      { type: 'done', sessionId: 'session-a', requestId: 'old-turn', cancelled: true, willContinue: false },
    );
    assert(result.length === 0,
      `A late done from the previous turn must be ignored (got ${JSON.stringify(result)})`);

    // 当前这一轮被取消：先暂停队列，再收尾；暂停按会话而不是当前页。
    result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude', activeTurnRequestId: 'new-turn' },
      { type: 'done', sessionId: 'session-a', requestId: 'new-turn', cancelled: true, willContinue: false },
    );
    assert(result.some((entry) => entry[0] === 'finish' && entry[1] === 'session-a'),
      'The cancelled current turn must restore the send button');
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === 'session-a'),
      'A cancelled turn must pause its session queue before dispatching');
    assert(result.some((entry) => entry[0] === 'dispatch' && entry[1] === 'session-a'),
      'The queue dispatch attempt must still run; the paused flag blocks it');

    // 欢迎页取消：按 Agent 的欢迎页队列暂停，sessionId 为空。
    result = run(
      { currentSessionId: null, currentAgent: 'agy', activeTurnRequestId: 'welcome-turn' },
      { type: 'done', sessionId: '', agent: 'agy', requestId: 'welcome-turn', cancelled: true, willContinue: false },
    );
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === ''),
      'A cancelled welcome-page turn must pause the agent welcome queue');
  }

  // 2. S11-2：真实 resetHistory 分支——新建会话按 requestId 结束生成态，
  //    已有会话按 sessionId 重载，别的请求的回执不能误收当前页。
  {
    const start = appSource.indexOf('if (msg.resetHistory) {');
    // 分支内部新增了 stale 判断的 `break;`，不能取第一个 break 作为结尾。
    const end = appSource.indexOf('// 弹窗新建会话', start);
    assert(start >= 0 && end > start, 'Could not locate the resetHistory error branch');
    const runReset = new Function(
      'state', 'msg', 'deps',
      `let currentSessionId = state.currentSessionId;
let currentAgent = state.currentAgent;
let activeTurnRequestId = state.activeTurnRequestId || '';
let localPendingRequestId = state.localPendingRequestId || '';
let pendingGoalForNewSession = state.pendingGoalForNewSession || null;
let pendingGoalRequestId = state.pendingGoalRequestId || null;
let pendingClaudeRecoveryUi = state.pendingClaudeRecoveryUi || null;
const pendingCreationRequests = state.pendingCreationRequests || new Map();
const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();
const { updateGoalBar, pauseMessageQueueForSession, invalidateSessionCache, finishGenerating, openSession } = deps;
switch (0) { default:
${appSource.slice(start, end)}
}
return {};`,
    );
    const calls = [];
    const deps = {
      updateGoalBar: () => {},
      pauseMessageQueueForSession: (sessionId) => calls.push(['pause', sessionId]),
      invalidateSessionCache: (sessionId) => calls.push(['invalidate', sessionId]),
      finishGenerating: (sessionId) => calls.push(['finish', sessionId]),
      openSession: (sessionId) => calls.push(['open', sessionId]),
    };
    const run = (state, msg) => {
      calls.length = 0;
      runReset(state, msg, deps);
      return calls.slice();
    };

    // 新建会话尚未发 session_info：sessionId 为空，只能按 requestId 收尾。
    let result = run(
      { currentSessionId: null, currentAgent: 'claude', activeTurnRequestId: 'req-new' },
      { type: 'error', resetHistory: true, sessionId: '', requestId: 'req-new', message: '模型不可用' },
    );
    assert(result.some((entry) => entry[0] === 'finish'),
      'A welcome-page failure with a matching requestId must restore the send button');
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === ''),
      'A welcome-page failure must pause the welcome queue');

    // requestId 不匹配：不能收掉当前页正在等的那一轮。
    result = run(
      { currentSessionId: null, currentAgent: 'claude', activeTurnRequestId: 'req-new' },
      { type: 'error', resetHistory: true, sessionId: '', requestId: 'req-other', message: '模型不可用' },
    );
    assert(!result.some((entry) => entry[0] === 'finish'),
      'A failure receipt for another request must not finish the current turn');

    // 已有会话：按 sessionId 重载并暂停该会话队列。
    result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude', activeTurnRequestId: 'req-a' },
      { type: 'error', resetHistory: true, sessionId: 'session-a', requestId: 'req-a', message: '代理未就绪' },
    );
    assert(result.some((entry) => entry[0] === 'finish' && entry[1] === 'session-a')
      && result.some((entry) => entry[0] === 'open' && entry[1] === 'session-a'),
      'A failure in the open session must reload it and restore the send button');
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === 'session-a'),
      'A failure in the open session must pause its queue');
  }

  // 3. R11-3：busy 归还条件的行为测试（会话归属 + 输入框 + 上传中图片）。
  {
    const start = appSource.indexOf('function canRestoreRejectedToComposer');
    const end = appSource.indexOf('function requeueRejectedMessage', start);
    assert(start >= 0 && end > start, 'Could not locate canRestoreRejectedToComposer');
    const makeCanRestore = new Function(
      'currentSessionId', 'msgInput', 'pendingAttachments', 'uploadingAttachments',
      `${appSource.slice(start, end)}\nreturn canRestoreRejectedToComposer;`,
    );
    const canRestore = (view, draft, pending, uploading, contextSessionId) => (
      makeCanRestore(view, { value: draft }, pending, uploading)({ sessionId: contextSessionId })
    );
    assert(canRestore('session-a', '', [], [], 'session-a') === true,
      'An empty composer in the originating session may take the rejected message back');
    assert(canRestore('session-b', '', [], [], 'session-a') === false,
      'A rejection from session A must not be restored into session B');
    assert(canRestore('session-a', 'draft', [], [], 'session-a') === false,
      'An existing draft must not be overwritten by the rejected message');
    assert(canRestore('session-a', '', [], [{}], 'session-a') === false,
      'An in-flight upload must force the rejected message back into the queue');
  }

  // 4. R11-1 / R11-2：失败回执带齐会话与请求标识；重连快照带当前轮次标识。
  {
    const env = mkEnv();
    const modelServer = await startSlowModelServer(3000);
    const errorSess = 'r11-error-identity';
    const turnSess = 'r11-turn-identity';
    writeSession(env, errorSess, { agent: 'claude', model: 'claude-unknown-model', gateway: 'direct-apirouter' });
    writeSession(env, turnSess, { agent: 'claude', model: 'claude-model-one', gateway: 'direct-apirouter' });
    const pass = 'Round11Identity!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        // R11-2：待启动期间重连，快照要带当前轮次的 requestId。放在错误用例之前，
        // 让模型目录请求仍处于 3s 慢响应窗口，而不是已被 5 分钟缓存命中。
        const sender = await connectWs(port, pass);
        await nextMessage(sender.messages, sender.ws, (m) => m.type === 'session_list');
        sender.ws.send(JSON.stringify({
          type: 'message', text: 'pending turn identity', sessionId: turnSess, agent: 'claude', mode: 'yolo', requestId: 'req-r11-turn',
        }));
        await sleep(300);
        const observer = await connectWs(port, pass);
        await nextMessage(observer.messages, observer.ws, (m) => m.type === 'session_list');
        observer.ws.send(JSON.stringify({ type: 'load_session', sessionId: turnSess }));
        const info = await nextMessage(observer.messages, observer.ws,
          (m) => m.type === 'session_info' && m.sessionId === turnSess);
        assert(info.isRunning === true, 'A reconnected page must see the pending turn as running');
        assert(info.turnRequestId === 'req-r11-turn',
          `The snapshot must carry the pending turn id (got ${JSON.stringify(info.turnRequestId)})`);
        observer.ws.send(JSON.stringify({ type: 'abort' }));
        const cancelled = await nextMessage(observer.messages, observer.ws,
          (m) => m.type === 'done' && m.sessionId === turnSess, 30000);
        assert(cancelled.cancelled === true && cancelled.requestId === 'req-r11-turn',
          'The cancelled terminal state must carry the same turn id');

        // R11-1：模型校验失败的报错回执要带齐请求与会话标识，便于前端收尾。
        const tab = await connectWs(port, pass);
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_list');
        tab.ws.send(JSON.stringify({ type: 'load_session', sessionId: errorSess }));
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_info' && m.sessionId === errorSess);
        tab.ws.send(JSON.stringify({
          type: 'message', text: 'model rejected', sessionId: errorSess, agent: 'claude', mode: 'yolo', requestId: 'req-r11-error',
        }));
        const error = await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'error' && /模型/.test(m.message || ''), 30000);
        assert(error.requestId === 'req-r11-error',
          `The failure receipt must echo the request id (got ${JSON.stringify(error.requestId)})`);
        assert(error.sessionId === errorSess,
          `The failure receipt must name the session (got ${JSON.stringify(error.sessionId)})`);
        assert(error.resetHistory === true, 'The failure receipt must request a history reload');
        tab.ws.close();
        sender.ws.close();
        observer.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 5. R11-5：旧会话继承全局网关时，等待模型目录期间改全局默认，本轮仍用
  //    提交时的有效路由（实际 CLI URL 与模型），下一轮才用新默认。
  {
    const env = mkEnv();
    const modelServer = await startSlowModelServer(3000);
    const sessionId = 'r11-inherit-route';
    const nativeId = 'r11-inherit-native';
    const nativeDir = path.join(env.home, '.claude', 'projects',
      path.resolve(env.home).replace(/^\//, '').replace(/\//g, '-'));
    mkdirp(nativeDir);
    fs.writeFileSync(path.join(nativeDir, `${nativeId}.jsonl`), `${JSON.stringify({
      type: 'user', sessionId: nativeId, cwd: env.home, message: { role: 'user', content: 'seed' },
    })}\n`);
    writeSession(env, sessionId, { agent: 'claude', model: 'claude-model-one', claudeSessionId: nativeId });
    fs.writeFileSync(path.join(env.cfg, 'codex.json'), JSON.stringify({ gateway: 'direct-apirouter' }));
    const settingsDump = path.join(env.root, 'claude-settings-dump.jsonl');
    const pass = 'Round11InheritRoute!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        MOCK_CLAUDE_SETTINGS_DUMP: settingsDump,
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const tab = await connectWs(port, pass);
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_list');
        tab.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tab.messages, tab.ws, (m) => m.type === 'session_info' && m.sessionId === sessionId);
        tab.ws.send(JSON.stringify({ type: 'message', text: 'inherit route first', sessionId, agent: 'claude', mode: 'yolo' }));
        await sleep(500);

        // 目录查询还在进行：改全局默认网关，并把磁盘上的会话模型改成新值。
        fs.writeFileSync(path.join(env.cfg, 'codex.json'), JSON.stringify({ gateway: 'direct-llmproxy' }));
        const onDisk = readSavedSession(env, sessionId);
        onDisk.model = 'claude-model-two';
        fs.writeFileSync(path.join(env.sess, `${sessionId}.json`), JSON.stringify(onDisk, null, 2));

        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 30000);
        const spawns = readSpawns(env, sessionId);
        assert(spawns.length === 1, `The first round must spawn once (got ${spawns.length})`);
        assert(String(spawns[0].args || '').includes('claude-model-one'),
          `The first round must keep the inherited old model (args: ${spawns[0].args})`);
        assert(!String(spawns[0].args || '').includes('claude-model-two'),
          `A global switch while waiting must not leak into the current round (args: ${spawns[0].args})`);
        const dump1 = fs.readFileSync(settingsDump, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
        assert(dump1.length === 1, `The first round must write one settings file (got ${dump1.length})`);
        const url1 = String(dump1[0].settings?.env?.ANTHROPIC_BASE_URL || '');
        assert(url1.includes('/apirouter'),
          `The first round must use the resolved old global route (got ${url1})`);

        // 第二轮按新的全局默认与新模型启动。
        tab.ws.send(JSON.stringify({ type: 'message', text: 'inherit route second', sessionId, agent: 'claude', mode: 'yolo' }));
        await nextMessage(tab.messages, tab.ws,
          (m) => m.type === 'done' && m.sessionId === sessionId, 30000);
        const spawns2 = readSpawns(env, sessionId);
        assert(spawns2.length === 2, `The second round must spawn once (got ${spawns2.length})`);
        assert(String(spawns2[1].args || '').includes('claude-model-two'),
          `The second round must use the new model (args: ${spawns2[1].args})`);
        const dump2 = fs.readFileSync(settingsDump, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
        assert(dump2.length === 2, `The second round must write a second settings file (got ${dump2.length})`);
        const url2 = String(dump2[1].settings?.env?.ANTHROPIC_BASE_URL || '');
        assert(url2.includes('/llmproxy'),
          `The second round must follow the new global route (got ${url2})`);
        assert(!readSavedSession(env, sessionId).codexGateway,
          'An inherited session must keep codexGateway empty on disk for the next round');
        tab.ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  console.log('Review round 11 checks passed.');
}

async function testReviewRound12Checks() {
  const appSource = fs.readFileSync(path.join(REPO_DIR, 'public', 'app.js'), 'utf8');

  const mkEnv = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-round12-'));
    const cfg = path.join(root, 'config');
    const sess = path.join(root, 'sessions');
    const logs = path.join(root, 'logs');
    const home = path.join(root, 'home');
    for (const d of [cfg, sess, logs, home]) mkdirp(d);
    return { root, cfg, sess, logs, home, logPath: path.join(logs, 'process.log') };
  };

  const writeSession = (env, sessionId, fields) => {
    const { gateway, ...rest } = fields;
    const session = {
      id: sessionId,
      title: `round 12 ${fields.agent}`,
      titleSource: 'prompt',
      created: '2026-12-03T00:00:00.000Z',
      updated: '2026-12-03T00:00:00.000Z',
      agent: fields.agent,
      model: fields.model || null,
      codexGateway: gateway || '',
      permissionMode: 'yolo',
      totalCost: 0,
      totalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      messages: [],
      cwd: env.home,
      ...rest,
    };
    fs.writeFileSync(path.join(env.sess, `${sessionId}.json`), JSON.stringify(session, null, 2));
    return session;
  };

  const readSavedSession = (env, sessionId) => (
    JSON.parse(fs.readFileSync(path.join(env.sess, `${sessionId}.json`), 'utf8'))
  );

  const readSpawns = (env, sessionId) => {
    if (!fs.existsSync(env.logPath)) return [];
    return fs.readFileSync(env.logPath, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((entry) => entry?.event === 'process_spawn' && entry.sessionId === sessionId.slice(0, 8));
  };

  const startModelServer = async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-model-one' }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      port: server.address().port,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  };

  // 1. R12-6 / R12-5：真实 done 分支按会话和轮次处理取消与失败回执；
  //    页面已切到 B 时 A 的取消仍暂停 A，本页刚发出的请求不被快照覆盖。
  {
    const doneStart = appSource.indexOf("case 'done': {");
    const doneEnd = appSource.indexOf("case 'system_message': {", doneStart);
    const clearStart = appSource.indexOf('function clearPendingCreationRequestsForAgent');
    const clearEnd = appSource.indexOf('function takePendingGoalForSession', clearStart);
    assert(doneStart >= 0 && doneEnd > doneStart && clearStart >= 0 && clearEnd > clearStart,
      'Could not locate the done handler for the round-12 behavior test');
    const runDone = new Function(
      'state', 'msg', 'deps',
      `let currentSessionId = state.currentSessionId;
let currentAgent = state.currentAgent;
let activeTurnRequestId = state.activeTurnRequestId || '';
let activeTurnContext = state.activeTurnContext || null;
let localPendingRequestId = state.localPendingRequestId || '';
let localPendingRequestSessionId = state.localPendingRequestSessionId || '';
let pendingGoalForNewSession = state.pendingGoalForNewSession || null;
let pendingGoalRequestId = state.pendingGoalRequestId || null;
const pendingCreationRequests = state.pendingCreationRequests || new Map();
const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();
const { finishGenerating, tryDispatchQueuedMessage, updateGoalBar, pauseMessageQueueForSession, invalidateSessionCache, openSession } = deps;
${appSource.slice(clearStart, clearEnd)}
switch (0) { default:
${appSource.slice(doneStart, doneEnd)}
}
return {};`,
    );
    const calls = [];
    const deps = {
      finishGenerating: (sessionId) => calls.push(['finish', sessionId]),
      tryDispatchQueuedMessage: (sessionId) => calls.push(['dispatch', sessionId]),
      updateGoalBar: () => {},
      pauseMessageQueueForSession: (sessionId) => calls.push(['pause', sessionId]),
      invalidateSessionCache: (sessionId) => calls.push(['invalidate', sessionId]),
      openSession: (sessionId) => calls.push(['open', sessionId]),
    };
    const run = (state, msg) => {
      calls.length = 0;
      runDone(state, msg, deps);
      return calls.slice();
    };

    // 页面已切到 B：A 的取消仍要暂停 A 的队列并失效缓存，但不能收 B 的生成态。
    let result = run(
      { currentSessionId: 'session-b', currentAgent: 'claude', activeTurnRequestId: 'turn-b' },
      { type: 'done', sessionId: 'session-a', requestId: 'turn-a', cancelled: true, willContinue: false },
    );
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === 'session-a'),
      `A cancel delivered while viewing B must still pause A (got ${JSON.stringify(result)})`);
    assert(!result.some((entry) => entry[0] === 'finish' || entry[0] === 'dispatch'),
      'A cancel delivered while viewing B must not finish or dispatch B');

    // 同一会话里上一轮的取消迟到：不动新轮，也不暂停新队列。
    result = run(
      { currentSessionId: 'session-a', currentAgent: 'claude', activeTurnRequestId: 'turn-new' },
      { type: 'done', sessionId: 'session-a', requestId: 'turn-old', cancelled: true, willContinue: false },
    );
    assert(!result.some((entry) => entry[0] === 'pause' || entry[0] === 'finish'),
      'A stale cancel in the same session must not pause or finish the new turn');

    // 本页刚发出、快照尚未确认的请求（localPending）被取消时仍要收尾。
    result = run(
      {
        currentSessionId: 'session-a', currentAgent: 'claude',
        activeTurnRequestId: 'turn-snapshot', localPendingRequestId: 'turn-local',
        localPendingRequestSessionId: 'session-a',
      },
      { type: 'done', sessionId: 'session-a', requestId: 'turn-local', cancelled: true, willContinue: false },
    );
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === 'session-a')
      && result.some((entry) => entry[0] === 'finish' && entry[1] === 'session-a'),
      `The local pending request's own cancel must pause and finish it (got ${JSON.stringify(result)})`);
  }

  // 2. R12-5：真实 resetHistory 分支——本页刚发出的请求被快照改成观察另一轮后，
  //    仍要按 localPendingRequestId 认领自己的失败回执。
  {
    const start = appSource.indexOf('if (msg.resetHistory) {');
    // 分支内部新增了 stale 判断的 `break;`，不能取第一个 break 作为结尾。
    const end = appSource.indexOf('// 弹窗新建会话', start);
    assert(start >= 0 && end > start, 'Could not locate the resetHistory error branch');
    const runReset = new Function(
      'state', 'msg', 'deps',
      `let currentSessionId = state.currentSessionId;
let currentAgent = state.currentAgent;
let activeTurnRequestId = state.activeTurnRequestId || '';
let localPendingRequestId = state.localPendingRequestId || '';
let localPendingRequestSessionId = state.localPendingRequestSessionId || '';
let pendingGoalForNewSession = state.pendingGoalForNewSession || null;
let pendingGoalRequestId = state.pendingGoalRequestId || null;
let pendingClaudeRecoveryUi = state.pendingClaudeRecoveryUi || null;
const pendingCreationRequests = state.pendingCreationRequests || new Map();
const welcomeQueueRequestByAgent = state.welcomeQueueRequestByAgent || new Map();
const { updateGoalBar, pauseMessageQueueForSession, invalidateSessionCache, finishGenerating, openSession } = deps;
switch (0) { default:
${appSource.slice(start, end)}
}
return {};`,
    );
    const calls = [];
    const deps = {
      updateGoalBar: () => {},
      pauseMessageQueueForSession: (sessionId) => calls.push(['pause', sessionId]),
      invalidateSessionCache: (sessionId) => calls.push(['invalidate', sessionId]),
      finishGenerating: (sessionId) => calls.push(['finish', sessionId]),
      openSession: (sessionId) => calls.push(['open', sessionId]),
    };
    const run = (state, msg) => {
      calls.length = 0;
      runReset(state, msg, deps);
      return calls.slice();
    };

    let result = run(
      {
        currentSessionId: 'session-a', currentAgent: 'claude',
        activeTurnRequestId: 'turn-snapshot', localPendingRequestId: 'turn-local',
        localPendingRequestSessionId: 'session-a',
      },
      { type: 'error', resetHistory: true, sessionId: 'session-a', requestId: 'turn-local', message: '启动失败' },
    );
    assert(result.some((entry) => entry[0] === 'pause' && entry[1] === 'session-a')
      && result.some((entry) => entry[0] === 'finish' && entry[1] === 'session-a'),
      `A failure for the local pending request must pause and finish it (got ${JSON.stringify(result)})`);

    result = run(
      {
        currentSessionId: 'session-a', currentAgent: 'claude',
        activeTurnRequestId: 'turn-new', localPendingRequestId: 'turn-local',
        localPendingRequestSessionId: 'session-a',
      },
      { type: 'error', resetHistory: true, sessionId: 'session-a', requestId: 'turn-old', message: '旧失败' },
    );
    assert(!result.some((entry) => entry[0] === 'pause' || entry[0] === 'finish'),
      'A stale failure receipt in the same session must not pause or finish the new turn');
  }

  // 3. R12-2：A 的恢复提示在切到 B 后到达，不能结束 B 的生成态或弹窗。
  {
    const start = appSource.indexOf("case 'claude_recovery_required': {");
    const end = appSource.indexOf("case 'claude_recovery_settled':", start);
    assert(start >= 0 && end > start, 'Could not locate the claude_recovery_required handler');
    const runRecovery = new Function(
      'state', 'msg', 'deps',
      `let currentSessionId = state.currentSessionId;
let pendingClaudeRecoveryUi = state.pendingClaudeRecoveryUi || null;
const msgInput = { value: '' };
const pendingAttachments = [];
const scheduleComposerDraftSave = () => {};
const renderPendingAttachments = () => {};
const autoResize = () => {};
const { send, finishGenerating, showClaudeRecoveryModal } = deps;
switch (0) { default:
${appSource.slice(start, end)}
}
return {};`,
    );
    const calls = [];
    const deps = {
      send: (msg) => calls.push(['send', msg.type || '']),
      finishGenerating: (sessionId) => calls.push(['finish', sessionId]),
      showClaudeRecoveryModal: (msg) => calls.push(['modal', msg.sessionId]),
    };
    const run = (state, msg) => {
      calls.length = 0;
      runRecovery(state, msg, deps);
      return calls.slice();
    };

    let result = run(
      { currentSessionId: 'session-b' },
      { type: 'claude_recovery_required', sessionId: 'session-a', recoveryToken: 'tok-a' },
    );
    assert(result.length === 0,
      `A recovery prompt for another session must be ignored (got ${JSON.stringify(result)})`);

    result = run(
      { currentSessionId: 'session-a' },
      { type: 'claude_recovery_required', sessionId: 'session-a', recoveryToken: 'tok-a' },
    );
    assert(result.some((entry) => entry[0] === 'finish' && entry[1] === 'session-a')
      && result.some((entry) => entry[0] === 'modal' && entry[1] === 'session-a'),
      'A recovery prompt for the open session must finish its turn and open the modal');
  }

  // 4. R12-4：session_info 不能把本页刚发出、尚未回执的请求覆盖成快照里的轮次。
  {
    assert(/localPendingForThisView/.test(appSource),
      'session_info must keep local pending requests separate from the observed turn');
    const snapshotStart = appSource.indexOf("case 'session_info':");
    const snapshotEnd = appSource.indexOf('// 只有发起创建请求的那次 session_info', snapshotStart);
    const snapshotSource = appSource.slice(snapshotStart, snapshotEnd);
    assert(/turnRequestId[\s\S]{0,200}if \(!localPendingForThisView\)/.test(snapshotSource),
      'The snapshot turn id must not overwrite a local pending request');
    assert(/localPendingRequestId[\s\S]{0,200}localPendingRequestSessionId/.test(snapshotSource),
      'The local pending check must compare both the request id and its session');
  }

  // 5. R12-7：压缩与重放沿用空模型/固定路由，而不是退回磁盘上的下一轮配置。
  {
    const serverSource = fs.readFileSync(path.join(REPO_DIR, 'server.js'), 'utf8');
    assert(/const roundModel = fixedRoute \? fixedRoute\.model : session\.model;/.test(serverSource),
      'The round snapshot must keep the fixed model, including the empty (CLI default) value');
    assert(/pendingCompactRetries\.set\(sessionId,[\s\S]{0,400}fixedRoute: entry\.fixedRoute \|\| null/.test(serverSource),
      'A mid-run compact retry must carry the fixed route into the replay');
    assert(/fixedRoute: retry\.fixedRoute \|\| null/.test(serverSource)
      || /fixedRoute: pendingCompactRetries\.get\(sessionId\)\?\.fixedRoute/.test(serverSource),
      'Compact and replay calls must pass the fixed route down');
  }

  // 6. R12-1：agy 空网关不继承 Codex 全局默认，实际使用 antigravity.env 的地址。
  {
    const env = mkEnv();
    const modelServer = await startModelServer();
    const agyBase = `http://127.0.0.1:${modelServer.port}/antigravity`;
    mkdirp(path.join(env.home, '.agents'));
    fs.writeFileSync(path.join(env.home, '.agents', 'antigravity.env'),
      `ANTIGRAVITY_GEMINI_BASE_URL=${agyBase}/v1\nANTIGRAVITY_GEMINI_API_KEY=sk-agy-default\n`);
    const pass = 'Round12AgyDefault!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
        ws.send(JSON.stringify({ type: 'new_session', agent: 'agy', cwd: env.home, mode: 'yolo' }));
        const info = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'agy');
        let text = '';
        const errors = [];
        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'text_delta') text += msg.text || '';
            if (msg.type === 'error') errors.push(msg.message || '');
          } catch {}
        });
        ws.send(JSON.stringify({
          type: 'message', text: 'agy default route', sessionId: info.sessionId, agent: 'agy', mode: 'yolo',
        }));
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === info.sessionId, 30000);
        assert(text.includes(`gw=${agyBase}`),
          `An empty agy route must use antigravity.env instead of the Codex default (got text=${JSON.stringify(text)} errors=${JSON.stringify(errors)} spawns=${readSpawns(env, info.sessionId).length})`);
        assert(readSpawns(env, info.sessionId).length === 1,
          'The default agy request must still spawn the CLI');
        ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 7. R12-3 / R12-10：同一 token 在所有挂载页结算；恢复重放沿用原 requestId。
  {
    const env = mkEnv();
    const slowClaudePath = path.join(env.root, 'slow-claude.js');
    fs.writeFileSync(slowClaudePath, `#!/usr/bin/env node
const crypto = require('crypto');
const args = process.argv.slice(2);
const resumeIndex = args.indexOf('--resume');
const sessionId = resumeIndex >= 0 && args[resumeIndex + 1] ? args[resumeIndex + 1] : crypto.randomUUID();
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
write({ type: 'system', session_id: sessionId });
write({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: 'RECOVERY_REPLAY_STARTED' }] } });
setTimeout(() => write({ type: 'result', session_id: sessionId, total_cost_usd: 0 }), 4000);
`);
    fs.chmodSync(slowClaudePath, 0o755);
    const sessionId = 'r12-recovery-settle';
    writeSession(env, sessionId, {
      agent: 'claude',
      claudeSessionId: '01a1dead-dead-7ade-8bad-000000000012',
      messages: [{ role: 'user', content: 'preserved history', timestamp: '2026-12-03T00:00:00.000Z' }],
      importedFrom: 'mock-project',
    });
    const pass = 'Round12Recovery!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: slowClaudePath,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
      }, async () => {
        const tabA = await connectWs(port, pass);
        const tabB = await connectWs(port, pass);
        await nextMessage(tabA.messages, tabA.ws, (msg) => msg.type === 'session_list');
        await nextMessage(tabB.messages, tabB.ws, (msg) => msg.type === 'session_list');
        tabA.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        tabB.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tabA.messages, tabA.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
        await nextMessage(tabB.messages, tabB.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);

        tabA.ws.send(JSON.stringify({
          type: 'message', text: 'recover shared token', sessionId, agent: 'claude', mode: 'yolo', requestId: 'req-r12-first',
        }));
        const recoveryA = await nextMessage(tabA.messages, tabA.ws,
          (msg) => msg.type === 'claude_recovery_required' && msg.sessionId === sessionId);
        const recoveryB = await nextMessage(tabB.messages, tabB.ws,
          (msg) => msg.type === 'claude_recovery_required' && msg.sessionId === sessionId);
        assert(recoveryA.recoveryToken === recoveryB.recoveryToken,
          'Both pages must receive the same recovery token');

        // 一页取消：两页都收到结算，另一页手里的 token 随即失效。
        tabA.ws.send(JSON.stringify({
          type: 'claude_recovery_choice', recoveryToken: recoveryA.recoveryToken, sessionId, action: 'cancel',
        }));
        const settledA = await nextMessage(tabA.messages, tabA.ws,
          (msg) => msg.type === 'claude_recovery_settled' && msg.recoveryToken === recoveryA.recoveryToken);
        const settledB = await nextMessage(tabB.messages, tabB.ws,
          (msg) => msg.type === 'claude_recovery_settled' && msg.recoveryToken === recoveryA.recoveryToken);
        assert(settledA.action === 'cancelled' && settledB.action === 'cancelled',
          'A cancel must settle the shared token on every page');
        tabB.ws.send(JSON.stringify({
          type: 'claude_recovery_choice', recoveryToken: recoveryA.recoveryToken, sessionId, action: 'new_context',
        }));
        const expired = await nextMessage(tabB.messages, tabB.ws,
          (msg) => msg.type === 'error' && /恢复选项已过期/.test(msg.message || ''));
        assert(expired && readSpawns(env, sessionId).length === 0,
          'A consumed token must not start the CLI from another page');

        // 重新发送：这次一页恢复，另一页收到同一个结算并关闭弹窗。
        tabA.ws.send(JSON.stringify({
          type: 'message', text: 'recover shared token', sessionId, agent: 'claude', mode: 'yolo', requestId: 'req-r12-replay',
        }));
        const recoveryA2 = await nextMessage(tabA.messages, tabA.ws,
          (msg) => msg.type === 'claude_recovery_required' && msg.sessionId === sessionId);
        await nextMessage(tabB.messages, tabB.ws,
          (msg) => msg.type === 'claude_recovery_required' && msg.recoveryToken === recoveryA2.recoveryToken);
        tabB.ws.send(JSON.stringify({
          type: 'claude_recovery_choice', recoveryToken: recoveryA2.recoveryToken, sessionId, action: 'new_context',
        }));
        const settledReplay = await nextMessage(tabA.messages, tabA.ws,
          (msg) => msg.type === 'claude_recovery_settled' && msg.recoveryToken === recoveryA2.recoveryToken);
        assert(settledReplay.action === 'recovered',
          'A recovery must settle the shared token on every page');

        // R12-10：重放期间的新快照仍标识本轮原 requestId。
        const observer = await connectWs(port, pass);
        await nextMessage(observer.messages, observer.ws, (msg) => msg.type === 'session_list');
        observer.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        const snapshot = await nextMessage(observer.messages, observer.ws,
          (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
        assert(snapshot.isRunning === true && snapshot.turnRequestId === 'req-r12-replay',
          `The replay snapshot must keep the original turn id (got ${JSON.stringify(snapshot.turnRequestId)})`);
        // observer 的 load_session 会把运行中会话的输出重绑到它自己，因此 done 落在 observer。
        await nextMessage(observer.messages, observer.ws,
          (msg) => msg.type === 'done' && msg.sessionId === sessionId, 30000);
        await nextMessage(tabA.messages, tabA.ws,
          (msg) => msg.type === 'background_done' && msg.sessionId === sessionId, 30000);
        await nextMessage(tabB.messages, tabB.ws,
          (msg) => msg.type === 'background_done' && msg.sessionId === sessionId, 30000);
        assert(readSpawns(env, sessionId).length === 1,
          `The recovery replay must spawn exactly once (got ${readSpawns(env, sessionId).length})`);
        tabA.ws.close();
        tabB.ws.close();
        observer.ws.close();
      });
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 8. R12-8：CLI 不存在时所有挂载页收到同一个失败终态，历史撤回未执行的消息。
  {
    const env = mkEnv();
    const sessionId = 'r12-spawn-missing';
    writeSession(env, sessionId, { agent: 'claude', model: 'claude-model-one', messages: [] });
    const pass = 'Round12Spawn!123';
    const port = await getFreePort();
    const missingClaude = path.join(env.root, 'no-such-claude');
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: missingClaude,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        APIROUTER_BASE_URL: 'http://127.0.0.1:1/apirouter/v1',
        APIROUTER_API_KEY: 'sk-api-unit',
      }, async () => {
        const tabA = await connectWs(port, pass);
        const tabB = await connectWs(port, pass);
        await nextMessage(tabA.messages, tabA.ws, (msg) => msg.type === 'session_list');
        await nextMessage(tabB.messages, tabB.ws, (msg) => msg.type === 'session_list');
        tabA.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        tabB.ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(tabA.messages, tabA.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
        await nextMessage(tabB.messages, tabB.ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);

        tabA.ws.send(JSON.stringify({
          type: 'message', text: 'never executed', sessionId, agent: 'claude', mode: 'yolo', requestId: 'req-r12-spawn',
        }));
        const errorA = await nextMessage(tabA.messages, tabA.ws,
          (msg) => msg.type === 'error' && /Claude CLI/.test(msg.message || ''), 30000);
        const errorB = await nextMessage(tabB.messages, tabB.ws,
          (msg) => msg.type === 'error' && /Claude CLI/.test(msg.message || ''), 30000);
        assert(errorA.sessionId === sessionId && errorB.sessionId === sessionId,
          'Every mounted page must receive the failed start for its own session');
        assert(errorA.resetHistory === true && errorB.resetHistory === true,
          'A start failure must ask every page to reload the history');
        await sleep(300);
        const saved = readSavedSession(env, sessionId);
        assert(!saved.messages.some((m) => m.role === 'user' && m.content === 'never executed'),
          'The never-executed user message must be withdrawn from disk');
        tabA.ws.close();
        tabB.ws.close();
      });
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  // 9. R12-9：Claude 走 custom 模板时不等待未使用的 Codex 托管代理。
  {
    const env = mkEnv();
    const modelServer = await startModelServer();
    const sessionId = 'r12-custom-template';
    writeSession(env, sessionId, {
      agent: 'claude',
      model: 'claude-model-one',
      gateway: 'proxy-apirouter',
      messages: [],
    });
    mkdirp(path.join(env.home, '.claude'));
    fs.writeFileSync(path.join(env.cfg, 'model.json'), JSON.stringify({
      mode: 'custom',
      activeTemplate: 'tpl',
      templates: [{
        name: 'tpl',
        apiKey: 'sk-template-unit',
        apiBase: `http://127.0.0.1:${modelServer.port}/custom-template`,
      }],
    }));
    const pass = 'Round12Template!123';
    const port = await getFreePort();
    try {
      await withServer({
        PORT: String(port),
        CC_WEB_PASSWORD: pass,
        CC_WEB_CONFIG_DIR: env.cfg,
        CC_WEB_SESSIONS_DIR: env.sess,
        CC_WEB_LOGS_DIR: env.logs,
        HOME: env.home,
        CLAUDE_PATH: MOCK_CLAUDE,
        CODEX_PATH: MOCK_CODEX,
        AGY_PATH: MOCK_AGY,
        CC_WEB_CODEX_PROXY_DISABLED: '1',
        APIROUTER_BASE_URL: `http://127.0.0.1:${modelServer.port}/apirouter/v1`,
        APIROUTER_API_KEY: 'sk-api-unit',
        LLMPROXY_BASE_URL: `http://127.0.0.1:${modelServer.port}/llmproxy/v1`,
        LLMPROXY_API_KEY: 'sk-llm-unit',
      }, async () => {
        const { ws, messages } = await connectWs(port, pass);
        await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
        ws.send(JSON.stringify({ type: 'load_session', sessionId }));
        await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.sessionId === sessionId);
        ws.send(JSON.stringify({
          type: 'message', text: 'template route', sessionId, agent: 'claude', mode: 'yolo',
        }));
        const done = await nextMessage(messages, ws,
          (msg) => msg.type === 'done' && msg.sessionId === sessionId, 30000);
        assert(done && readSpawns(env, sessionId).length === 1,
          'A custom-template Claude turn must start even when the Codex proxy is disabled');
        const settingsPath = path.join(env.home, '.claude', 'settings.json');
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert(String(settings?.env?.ANTHROPIC_BASE_URL || '').includes('/custom-template'),
          `The custom template address must be applied (got ${settings?.env?.ANTHROPIC_BASE_URL})`);
        ws.close();
      });
    } finally {
      await modelServer.close();
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  }

  console.log('Review round 12 checks passed.');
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
        // 已取消的待启动请求不再占用会话：abort 后用户立即重发不必等待旧请求
        // 从路由校验返回；旧请求在下一个检查点自行收尾并回 done。
        await nextMessage(messages, ws, (msg) => msg.type === 'session_list'
          && msg.sessions.some((item) => item.id === sessionId && !item.isRunning));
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

async function testClaudeInteractiveRequests() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-claude-interactive-'));
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const homeDir = path.join(tempRoot, 'home');
  for (const dir of [configDir, sessionsDir, logsDir, homeDir]) mkdirp(dir);
  const sessionId = 'claude-interactive';
  fs.writeFileSync(path.join(sessionsDir, `${sessionId}.json`), JSON.stringify({
    id: sessionId,
    agent: 'claude',
    cwd: tempRoot,
    permissionMode: 'default',
    messages: [],
  }));
  const port = await getFreePort();
  const password = 'ClaudeInteractive!234';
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
    }, async () => {
      const { ws, messages } = await connectWs(port, password);
      const send = (type, fields = {}) => ws.send(JSON.stringify({ type, ...fields }));
      try {
        // 1) AskUserQuestion：请求转发、重新挂载后重发、应答回写与继续同轮
        send('message', { sessionId, text: 'trigger claude ask user question' });
        const askReq = await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_request' && msg.sessionId === sessionId && msg.kind === 'ask_user_question'
        ));
        assert(askReq.requestId === 'ctl_mock_ask_1' && askReq.toolName === 'AskUserQuestion',
          `Unexpected ask interaction payload: ${JSON.stringify(askReq)}`);
        assert(askReq.input?.questions?.[0]?.question === '选哪个选项？',
          'AskUserQuestion input questions must pass through to the frontend');

        send('load_session', { sessionId });
        await nextMessage(messages, ws, (msg) => msg.type === 'resume_generating' && msg.sessionId === sessionId);
        const replayedAsk = await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_request' && msg.requestId === askReq.requestId
        ));
        assert(replayedAsk.kind === 'ask_user_question', 'Pending interaction must be replayed after reload');

        send('interactive_response', {
          sessionId,
          requestId: askReq.requestId,
          behavior: 'allow',
          answers: { '选哪个选项？': 'A' },
        });
        const askResolved = await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_resolved' && msg.requestId === askReq.requestId
        ));
        assert(askResolved.ok === true, 'AskUserQuestion response must resolve successfully');
        const askAnswer = await nextMessage(messages, ws, (msg) => (
          msg.type === 'text_delta' && /ASK_ANSWER:/.test(msg.text || '')
        ));
        assert(/"选哪个选项？":"A"/.test(askAnswer.text), `Unexpected ask answer continuation: ${askAnswer.text}`);
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);

        // mock 不写原生 transcript；补一份，后续 resume 轮次才不会触发 transcript 缺失恢复。
        const storedAfterAsk = JSON.parse(fs.readFileSync(path.join(sessionsDir, `${sessionId}.json`), 'utf8'));
        assert(storedAfterAsk.claudeSessionId, 'Claude interactive turn must persist the CLI session id');
        const nativeDir = path.join(
          homeDir, '.claude', 'projects',
          path.resolve(tempRoot).replace(/^\//, '-').replace(/\//g, '-'),
        );
        mkdirp(nativeDir);
        fs.writeFileSync(path.join(nativeDir, `${storedAfterAsk.claudeSessionId}.jsonl`), `${JSON.stringify({
          type: 'user',
          sessionId: storedAfterAsk.claudeSessionId,
          cwd: tempRoot,
          message: { role: 'user', content: 'trigger claude ask user question' },
        })}\n`);

        const spawnLog = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
          .split('\n').filter(Boolean).map((line) => {
            try { return JSON.parse(line); } catch { return null; }
          })
          .find((entry) => entry?.event === 'process_spawn' && entry.sessionId === sessionId.slice(0, 8));
        assert(spawnLog?.args.includes('--input-format stream-json'),
          'Claude spawn must use stream-json input for interactive control');
        assert(spawnLog?.args.includes('--permission-prompt-tool stdio'),
          'Claude spawn must enable permission-prompt-tool stdio');

        // 2) 权限确认：允许后同轮继续
        send('message', { sessionId, text: 'trigger claude permission confirm' });
        const permAllowReq = await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_request' && msg.sessionId === sessionId && msg.kind === 'permission'
        ));
        assert(permAllowReq.toolName === 'Bash' && permAllowReq.input?.command === 'rm -rf important.txt',
          `Unexpected permission payload: ${JSON.stringify(permAllowReq)}`);
        send('interactive_response', { sessionId, requestId: permAllowReq.requestId, behavior: 'allow' });
        await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_resolved' && msg.requestId === permAllowReq.requestId && msg.ok === true
        ));
        const allowedText = await nextMessage(messages, ws, (msg) => (
          msg.type === 'text_delta' && /PERMISSION_RESULT:/.test(msg.text || '')
        ));
        assert(/PERMISSION_RESULT:allow/.test(allowedText.text), `Allow path must continue the turn: ${allowedText.text}`);
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);

        // 3) 权限确认：拒绝后同轮继续并带回拒绝结果
        send('message', { sessionId, text: 'trigger claude permission confirm' });
        const permDenyReq = await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_request' && msg.sessionId === sessionId && msg.kind === 'permission'
        ));
        send('interactive_response', {
          sessionId,
          requestId: permDenyReq.requestId,
          behavior: 'deny',
          message: '不要删除',
        });
        await nextMessage(messages, ws, (msg) => (
          msg.type === 'interactive_resolved' && msg.requestId === permDenyReq.requestId && msg.ok === true
        ));
        const deniedText = await nextMessage(messages, ws, (msg) => (
          msg.type === 'text_delta' && /PERMISSION_RESULT:/.test(msg.text || '')
        ));
        assert(/PERMISSION_RESULT:deny/.test(deniedText.text), `Deny path must continue the turn: ${deniedText.text}`);
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === sessionId);
      } finally {
        ws.close();
      }
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Claude interactive request checks passed.');
}

async function testSharedGatewayRouterAndAgyBypass() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-web-shared-router-'));
  const homeDir = path.join(tempRoot, 'home');
  const agentsDir = path.join(homeDir, '.agents');
  const routerDir = path.join(homeDir, 'Tools', 'orca-gateway-router');
  const configDir = path.join(tempRoot, 'config');
  const sessionsDir = path.join(tempRoot, 'sessions');
  const logsDir = path.join(tempRoot, 'logs');
  const workDir = path.join(tempRoot, 'work');
  for (const dir of [homeDir, agentsDir, routerDir, configDir, sessionsDir, logsDir, workDir]) mkdirp(dir);

  const dataToken = 'shared-router-test-token-0600';
  const tokenFile = path.join(routerDir, 'data-token');
  fs.writeFileSync(tokenFile, `${dataToken}\n`, { mode: 0o600 });

  // 1) gateway-env.js: apirouter.env fallback and replace-me filtering
  fs.writeFileSync(path.join(agentsDir, 'codex.env'), [
    'APIROUTER_BASE_URL="https://apirouter.example/v1"',
    'APIROUTER_API_KEY="replace-me"',
    'LLMPROXY_BASE_URL="https://llmproxy.example/v1"',
    'LLMPROXY_OPENAI_API_KEY="team-llmproxy-key"',
  ].join('\n'));
  fs.writeFileSync(path.join(agentsDir, 'apirouter.env'), 'OPENAI_API_KEY="sk-from-apirouter-env"\n');
  const envResolver = createGatewayEnvResolver({ env: { HOME: homeDir } });
  assert(envResolver.resolveGateway('apirouter').apiKey === 'sk-from-apirouter-env',
    'gateway-env must fall back to ~/.agents/apirouter.env when APIROUTER_API_KEY is placeholder');
  assert(envResolver.resolveGateway('llmproxy').apiKey === 'team-llmproxy-key',
    'gateway-env must fall back to LLMPROXY_OPENAI_API_KEY when LLMPROXY_API_KEY is unset');
  assert(envResolver.resolveAnthropicGateway('apirouter').authToken === 'sk-from-apirouter-env',
    'gateway-env Anthropic apirouter route must also read ~/.agents/apirouter.env fallback');

  // 2) gateway-router-client.js probe states + mock shared router HTTP server
  const routerRequests = [];
  let advertiseStateless = true;
  const mockRouter = http.createServer((req, res) => {
    routerRequests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', client: req.headers['x-gateway-client'] || '' });
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        service: 'orca-gateway-router',
        version: '1.5.0',
        stateless_route: advertiseStateless,
        data_auth_required: true,
      }));
      return;
    }
    if (req.url === '/route/mm_magpie/codex/v1/models') {
      if (req.headers.authorization !== `Bearer ${dataToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'openai/gpt-6.3-astra' }, { id: 'claude-sonnet-5' }] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise((resolve, reject) => {
    mockRouter.once('error', reject);
    mockRouter.listen(0, '127.0.0.1', resolve);
  });
  const routerPort = mockRouter.address().port;
  const routerBaseUrl = `http://127.0.0.1:${routerPort}`;

  try {
    const disabledClient = createGatewayRouterClient({ env: { CC_WEB_GATEWAY_ROUTER_URL: 'off', HOME: homeDir } });
    assert((await disabledClient.probe()).available === false, 'CC_WEB_GATEWAY_ROUTER_URL=off must disable shared router');

    const missingTokClient = createGatewayRouterClient({
      env: { CC_WEB_GATEWAY_ROUTER_URL: routerBaseUrl, HOME: path.join(tempRoot, 'empty-home') },
    });
    const missingTokRes = await missingTokClient.probe();
    assert(missingTokRes.available === false && missingTokRes.reason === 'missing_token',
      `Missing data-token must fall back cleanly (got ${JSON.stringify(missingTokRes)})`);

    advertiseStateless = false;
    const unsupportedClient = createGatewayRouterClient({ env: { CC_WEB_GATEWAY_ROUTER_URL: routerBaseUrl, HOME: homeDir } });
    assert((await unsupportedClient.probe()).reason === 'unsupported', 'Router without stateless_route must not be used');
    advertiseStateless = true;

    const okClient = createGatewayRouterClient({ env: { CC_WEB_GATEWAY_ROUTER_URL: routerBaseUrl, HOME: homeDir } });
    const okRes = await okClient.probe();
    assert(okRes.available === true && okRes.dataToken === dataToken,
      `Shared router probe must succeed with 0600 data-token (got ${JSON.stringify(okRes)})`);

    // 3) Agent runtime unit checks: Claude/Codex/AGY shared router URLs + AGY managed wrapper bypass
    const runtime = createAgentRuntime({
      processEnv: {
        HOME: homeDir,
        USER: 'huxiaojie',
        HOSTNAME: 'devbox.local',
        CODEX_LITELLM_END_USER_ID: 'huxiaojie',
        CODEX_CLIENT_HOSTNAME: 'devbox',
      },
      CLAUDE_PATH: '/opt/claude-code/bin/claude',
      CODEX_PATH: '/opt/codex/bin/codex',
      AGY_PATH: '/opt/antigravity/bin/agy',
      AGY_REAL_PATH: '/opt/antigravity/cli/current/bin/agy',
      fsExistsSync: (p) => p === '/opt/antigravity/cli/current/bin/agy',
      MODEL_MAP: {},
      loadModelConfig: () => ({ mode: 'local' }),
      applyCustomTemplateToSettings: () => {},
      loadCodexConfig: () => ({ mode: 'local', gateway: 'direct-llmproxy' }),
      prepareCodexCustomRuntime: () => ({ mode: 'local' }),
      resolveCodexGatewayEnv: (upstream) => ({ baseUrl: `https://${upstream}.example/v1`, apiKey: `real-${upstream}-key` }),
      resolveAnthropicGateway: (upstream) => ({ baseUrl: `https://${upstream}.example`, authToken: `real-${upstream}-tok` }),
      resolveAgyDefaultGateway: () => ({ baseUrl: '', apiKey: '' }),
      gatewayParts,
      wsSend: () => {},
      truncateObj: (x) => x,
      sanitizeToolInput: (_, x) => x,
      isInjectedClaudeUserEntry: () => false,
      loadSession: () => null,
      saveSession: () => {},
      setRuntimeSessionId: () => {},
      clearRuntimeSessionId: () => {},
      getRuntimeSessionId: () => null,
    });

    const claudeShared = runtime.buildClaudeSpawnSpec(
      { id: 'sess-c1', model: 'claude-sonnet-5', permissionMode: 'yolo', cwd: workDir, codexGateway: 'direct-apirouter' },
      { settingsPath: path.join(tempRoot, 'claude-settings.json'), sharedRouter: okRes },
    );
    assert(claudeShared.viaSharedRouter === true, 'Claude spawn must mark viaSharedRouter=true');
    assert(claudeShared.settingsEnv.ANTHROPIC_BASE_URL === `${routerBaseUrl}/route/apirouter/claude`,
      `Claude must route via stateless /route/apirouter/claude (got ${claudeShared.settingsEnv.ANTHROPIC_BASE_URL})`);
    assert(claudeShared.settingsEnv.ANTHROPIC_AUTH_TOKEN === dataToken,
      'Claude settings file must hold local data-token rather than real upstream key');
    assert(claudeShared.settingsEnv.ANTHROPIC_CUSTOM_HEADERS.includes('X-Gateway-Client: cc-web'),
      'Claude shared router headers must identify cc-web client');
    assert(claudeShared.env.NO_PROXY.includes('127.0.0.1') && claudeShared.env.NO_PROXY.includes('localhost'),
      'Claude shared router spawn must bypass proxy for loopback');

    const codexShared = runtime.buildCodexSpawnSpec(
      { id: 'sess-x1', model: 'gpt-6.3-astra', permissionMode: 'yolo', cwd: workDir, codexGateway: 'direct-mm_magpie' },
      { sharedRouter: okRes },
    );
    assert(codexShared.viaSharedRouter === true, 'Codex spawn must mark viaSharedRouter=true');
    const codexProviderArg = codexShared.args.find((a) => a.startsWith('model_providers.ccweb_gateway={'));
    assert(codexProviderArg.includes(`base_url="${routerBaseUrl}/route/mm_magpie/codex/v1"`),
      `Codex must route via /route/mm_magpie/codex/v1 (got ${codexProviderArg})`);
    assert(codexProviderArg.includes('supports_websockets=false') && codexProviderArg.includes('request_max_retries=6'),
      'Codex shared router provider must disable websockets and set request_max_retries=6');
    assert(codexProviderArg.includes('env_key="CC_WEB_GATEWAY_ROUTER_TOKEN"')
      && codexShared.env.CC_WEB_GATEWAY_ROUTER_TOKEN === dataToken,
      'Codex shared router spawn must pass data-token via CC_WEB_GATEWAY_ROUTER_TOKEN');
    assert(codexShared.env.NO_PROXY.includes('127.0.0.1'), 'Codex shared router spawn must bypass proxy for loopback');

    const agySharedMm = runtime.buildAgySpawnSpec(
      { id: 'sess-a1', agent: 'agy', model: 'gemini-4-neon-high', permissionMode: 'yolo', cwd: workDir, codexGateway: 'direct-mm_magpie' },
      { sharedRouter: okRes },
    );
    assert(agySharedMm.viaSharedRouter === true && agySharedMm.bypassedAgyWrapper === true,
      'AGY explicit gateway must use shared router and bypass /opt/antigravity/bin/agy wrapper');
    assert(agySharedMm.command === '/opt/antigravity/cli/current/bin/agy',
      `AGY explicit gateway must exec real binary directly (got ${agySharedMm.command})`);
    assert(agySharedMm.env.AGY_LLM_GATEWAY_URL === `${routerBaseUrl}/route/mm_magpie/agy`
      && agySharedMm.env.AGY_LLM_GATEWAY_API_KEY === dataToken,
      'AGY shared router env must target /route/mm_magpie/agy with data-token');
    assert(!agySharedMm.env.AGY_CLI_AUTO_COMPACT_OVERRIDE,
      'AGY mm_magpie route must not inject llmproxy/apirouter auto-compact override');
    const agyHeaders = JSON.parse(agySharedMm.env.AGY_LLM_GATEWAY_HEADERS);
    assert(agyHeaders['X-Gateway-Client'] === 'cc-web' && agyHeaders['X-LiteLLM-End-User-Id'] === 'huxiaojie',
      'AGY bypass must preserve attribution headers and set X-Gateway-Client');

    const agyDirectLlm = runtime.buildAgySpawnSpec(
      { id: 'sess-a2', agent: 'agy', model: 'gemini-4-neon-high', permissionMode: 'yolo', cwd: workDir, codexGateway: 'direct-llmproxy' },
      { sharedRouter: { available: false }, agyAutoCompactOverride: '512000' },
    );
    assert(agyDirectLlm.bypassedAgyWrapper === true && agyDirectLlm.command === '/opt/antigravity/cli/current/bin/agy',
      'AGY direct explicit gateway must also bypass /opt/antigravity/bin/agy to prevent apirouter overwrite');
    assert(agyDirectLlm.env.AGY_LLM_GATEWAY_URL === 'https://llmproxy.example'
      && agyDirectLlm.env.AGY_LLM_GATEWAY_API_KEY === 'real-llmproxy-key'
      && agyDirectLlm.env.AGY_CLI_AUTO_COMPACT_OVERRIDE === '512000',
      'AGY direct llmproxy route must preserve selected URL, key, and auto-compact override');

    const agyCliDefault = runtime.buildAgySpawnSpec(
      { id: 'sess-a3', agent: 'agy', model: 'gemini-4-neon-high', permissionMode: 'yolo', cwd: workDir, codexGateway: '' },
      { sharedRouter: okRes },
    );
    assert(agyCliDefault.command === '/opt/antigravity/bin/agy' && !agyCliDefault.viaSharedRouter,
      'AGY cli-default (empty gateway) must keep managed wrapper and defer to CLI defaults');

    // 4) End-to-end server.js check with shared router enabled
    const port = await getFreePort();
    const password = 'SharedRouter!234';
    await withServer({
      PORT: String(port),
      CC_WEB_PASSWORD: password,
      CC_WEB_CONFIG_DIR: configDir,
      CC_WEB_SESSIONS_DIR: sessionsDir,
      CC_WEB_LOGS_DIR: logsDir,
      HOME: homeDir,
      CLAUDE_PATH: MOCK_CLAUDE,
      CODEX_PATH: MOCK_CODEX,
      AGY_PATH: MOCK_AGY,
      CC_WEB_GATEWAY_ROUTER_URL: routerBaseUrl,
      APIROUTER_BASE_URL: 'https://apirouter.example/v1',
      APIROUTER_API_KEY: 'apirouter-key',
      LLMPROXY_BASE_URL: 'https://llmproxy.example/v1',
      LLMPROXY_API_KEY: 'llmproxy-key',
      MM_MAGPIE_BASE_URL: 'https://mm.example/v1',
      MM_MAGPIE_API_KEY: 'mm-magpie-key',
    }, async () => {
      const { ws, messages } = await connectWs(port, password);
      try {
        await nextMessage(messages, ws, (msg) => msg.type === 'session_list');
        // Trigger list_models for mm_magpie -> should fetch via /route/mm_magpie/codex/v1/models with data-token
        ws.send(JSON.stringify({ type: 'list_models', agent: 'codex', gateway: 'direct-mm_magpie', seq: 77 }));
        const modelOpts = await nextMessage(messages, ws, (msg) => msg.type === 'model_options' && msg.seq === 77);
        assert(modelOpts.gateway === 'mm_magpie', `Expected mm_magpie gateway in model_options, got ${modelOpts.gateway}`);
        assert(routerRequests.some((r) => r.url === '/route/mm_magpie/codex/v1/models' && r.auth === `Bearer ${dataToken}`),
          'fetchGatewayModels must use shared router /route/mm_magpie/codex/v1/models with Bearer data-token');

        // Spawn a Codex session on direct-mm_magpie and verify process_spawn uses shared router
        ws.send(JSON.stringify({
          type: 'new_session', agent: 'codex', cwd: workDir, mode: 'yolo', codexGateway: 'direct-mm_magpie',
        }));
        const info = await nextMessage(messages, ws, (msg) => msg.type === 'session_info' && msg.agent === 'codex');
        ws.send(JSON.stringify({
          type: 'message', text: 'shared router codex turn', sessionId: info.sessionId, mode: 'yolo', agent: 'codex',
        }));
        await nextMessage(messages, ws, (msg) => msg.type === 'done' && msg.sessionId === info.sessionId);

        const spawnEv = fs.readFileSync(path.join(logsDir, 'process.log'), 'utf8')
          .split('\n').filter(Boolean)
          .map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .find((item) => item?.event === 'process_spawn' && item.sessionId === info.sessionId.slice(0, 8));
        assert(spawnEv?.viaSharedRouter === true, 'Server spawn log must record viaSharedRouter=true');
        assert(spawnEv.args.includes(`base_url="${routerBaseUrl}/route/mm_magpie/codex/v1"`),
          `Server Codex spawn must route through shared router (got ${spawnEv.args})`);
        assert(spawnEv.args.includes('supports_websockets=false'),
          'Server Codex shared-router spawn must pass supports_websockets=false');
      } finally {
        ws.close();
      }
    });
  } finally {
    mockRouter.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log('Shared gateway router & AGY wrapper bypass checks passed.');
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
