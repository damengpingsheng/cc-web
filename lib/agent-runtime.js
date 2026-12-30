const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  estimateMessageBytes,
  extractAgyStepContextTokens,
  inspectClaudeTranscriptContext,
  isOneMillionContext,
  isValidMainChainAssistantUsage,
  sumUsageTokens,
} = require('./context-usage');
const { buildSharedRouteUrl } = require('./gateway-router-client');
const {
  mergeTurnUsage,
  normalizeTurnUsage,
  subtractAccumulatedValue,
  subtractTurnUsage,
  sumTurnUsage,
  turnUsageToRaw,
} = require('./turn-stats');

const DEFAULT_AGY_MANAGED_WRAPPER = '/opt/antigravity/bin/agy';
const DEFAULT_AGY_REAL_BINARY = '/opt/antigravity/cli/current/bin/agy';
const DEFAULT_AGY_GATEWAY_MODELS = 'gemini-4-neon-medium,gemini-4-neon-low,gemini-4-neon-high,gemini-4-neon-xhigh,gemini-4-hydrogen-medium,gemini-4-hydrogen-low,gemini-4-hydrogen-high,gemini-4-hydrogen-xhigh,gemini-helium-medium,gemini-helium-low,gemini-helium-high,gemini-helium-xhigh,gemini-4-carbon-medium,gemini-4-carbon-low,gemini-4-carbon-high,gemini-pro-orchestrator-neon,gemini-pro-orchestrator,gemini-pro-orchestrator-argon';

function appendNoProxy(env, entries) {
  const existing = String(env.NO_PROXY || env.no_proxy || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set(existing);
  for (const entry of entries) {
    const val = String(entry || '').trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    existing.push(val);
  }
  const joined = existing.join(',');
  if (joined) {
    env.NO_PROXY = joined;
    env.no_proxy = joined;
  }
}

function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\\"\r\n]/g, '_');
}

/**
 * Claude / Codex 运行时适配器（工厂模式，约 458 行）。
 *
 * 工厂 createAgentRuntime(deps) 注入路径/模型配置/会话读写等依赖，
 * 返回 5 个函数：buildClaudeSpawnSpec / buildCodexSpawnSpec /
 * processClaudeEvent / processCodexEvent / processRuntimeEvent。
 *
 * 双 Agent 行为不对称，所有差异在此实现：
 *   - 权限模式映射：default/plan/yolo → 各自 CLI 参数（详见 docs/ARCHITECTURE.md）
 *   - resume 语义：claude --resume vs codex exec resume
 *   - 附件注入：Claude stream-json stdin vs Codex --image
 *   - 模型 spec 拆分：Codex 支持 gpt-5.4(high) 形式，拆为 --model + -c model_reasoning_effort
 *   - ⚠ Codex plan + resume 顺序：-s read-only 必须 push 到 resume 前
 *
 * 事件归一化：原始 Claude/Codex 事件 → 统一 text_delta/tool_start/tool_end/usage/cost/system_message
 *
 * 详细差异表见 docs/ARCHITECTURE.md "Agent 适配层差异"。
 */
function createAgentRuntime(deps) {
  const {
    processEnv,
    CLAUDE_PATH,
    CODEX_PATH,
    AGY_PATH,
    AGY_REAL_PATH = DEFAULT_AGY_REAL_BINARY,
    fsExistsSync = fs.existsSync,
    MODEL_MAP,
    loadModelConfig,
    applyCustomTemplateToSettings,
    loadCodexConfig,
    prepareCodexCustomRuntime,
    resolveCodexGatewayEnv,
    resolveAnthropicGateway,
    resolveAgyDefaultGateway,
    gatewayParts,
    wsSend,
    truncateObj,
    sanitizeToolInput,
    isInjectedClaudeUserEntry,
    loadSession,
    saveSession,
    setRuntimeSessionId,
    getRuntimeSessionId,
    onContextCheck,
    locateClaudeSessionJsonl,
    resolveClaudeContextSettings,
    onClaudeControlRequest,
  } = deps;

  const onContextCheckCallback = typeof onContextCheck === 'function' ? onContextCheck : null;
  const onClaudeControlRequestCallback = typeof onClaudeControlRequest === 'function'
    ? onClaudeControlRequest
    : null;
  const resolveClaudeJsonlPath = typeof locateClaudeSessionJsonl === 'function' ? locateClaudeSessionJsonl : () => null;

  const routeGatewayParts = typeof gatewayParts === 'function' ? gatewayParts : () => ({
    gateway: 'direct-apirouter', transport: 'direct', upstream: 'apirouter',
  });
  const resolveGateway = typeof resolveCodexGatewayEnv === 'function'
    ? resolveCodexGatewayEnv
    : () => ({ baseUrl: '', apiKey: '' });
  const resolveMessagesGateway = typeof resolveAnthropicGateway === 'function'
    ? resolveAnthropicGateway
    : () => ({ baseUrl: '', authToken: '' });
  const resolveAgyFallbackGateway = typeof resolveAgyDefaultGateway === 'function'
    ? resolveAgyDefaultGateway
    : () => ({ baseUrl: '', apiKey: '' });

  const MAX_FULL_TEXT_CHARS = 2 * 1024 * 1024; // 2M UTF-16 code units
  const MAX_TOOL_CALLS = 200;
  // 压缩续接摘要的固定开场白。stream-json 的 user 事件只输出合并后的 isSynthetic，
  // 不透传 isCompactSummary，实时通道只能按这句话认出摘要。
  const COMPACT_SUMMARY_PREFIX = /^This session is being continued from a previous conversation/;

  // 千分位格式化 token 数（93 158 → "93,158"）；非有限数返回 null
  function formatTokenCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function appendFullText(entry, text) {
    if (!text) return;
    const remaining = MAX_FULL_TEXT_CHARS - entry.fullText.length;
    if (remaining <= 0) {
      entry.fullTextTruncated = true;
      return;
    }
    if (text.length <= remaining) {
      entry.fullText += text;
    } else {
      // Avoid splitting a surrogate pair at the boundary
      let end = remaining;
      if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
        end -= 1;
      }
      entry.fullText += text.slice(0, end);
      entry.fullTextTruncated = true;
    }
  }

  function appendRuntimeTextSegment(entry, text) {
    // 原样保存每一个 delta：纯空白也是模型输出的一部分，历史分段按 segments 渲染，
    // 若在这里过滤空白，落盘的段落会把 "One two\n\nThree" 拼成 "OnetwoThree"。
    if (!text) return;
    if (!Array.isArray(entry.segments)) entry.segments = [];
    const previous = entry.segments[entry.segments.length - 1];
    if (previous?.type === 'text') previous.content += text;
    else entry.segments.push({ type: 'text', content: text });
  }

  function appendRuntimeToolSegment(entry, toolCall) {
    if (!toolCall) return;
    if (!Array.isArray(entry.segments)) entry.segments = [];
    const previous = entry.segments[entry.segments.length - 1];
    if (previous?.type === 'tools') previous.toolCalls.push(toolCall);
    else entry.segments.push({ type: 'tools', toolCalls: [toolCall] });
  }

  // Claude 2.1.311 emits one assistant event per completed content block. All
  // blocks of one model response share message.id, while their usage can be a
  // partial snapshot. Keep the largest snapshot per id, then sum distinct model
  // responses. result.usage supersedes this fallback because it is the final
  // turn aggregate.
  function captureClaudeUsage(entry, event) {
    const rawUsage = event?.message?.usage || event?.usage;
    if (!rawUsage || typeof rawUsage !== 'object') return;
    const messageId = String(event?.message?.id || event?.uuid || 'claude-response');
    if (!(entry.claudeUsageByMessageId instanceof Map)) entry.claudeUsageByMessageId = new Map();
    const previous = entry.claudeUsageByMessageId.get(messageId);
    entry.claudeUsageByMessageId.set(messageId, mergeTurnUsage(previous, rawUsage));
    if (!entry.claudeUsageFromResult) {
      entry.lastUsage = turnUsageToRaw(sumTurnUsage(entry.claudeUsageByMessageId.values()));
    }
  }

  // Claude CLI 的 result.duration_api_ms 是 costLedger.totalAPIDuration()，即整个
  // CLI 进程/会话累计的 API 耗时，不是本轮。本轮耗时只能用上一轮结束时的累计值
  // 做基线求差；全新上下文从 0 起算；对不上基线（旧会话、/clear、换上下文）时
  // 标记无效，由进程墙钟兜底。收到 result 已能确认本轮结束，end 时间在这里打点；
  // 回放时不重新打点，由调用方用输出文件 mtime。
  function markClaudeResult(entry, event) {
    entry.turnEndedAtMs = entry.recoveryReplay ? entry.turnEndedAtMs : Date.now();
    const hasDurationField = event?.duration_api_ms !== undefined && event?.duration_api_ms !== null;
    const duration = Number(event?.duration_api_ms ?? event?.durationApiMs);
    if (hasDurationField && Number.isFinite(duration) && duration >= 0) {
      entry.apiDurationMs = duration;
      const baseline = entry.claudeFreshContext
        ? 0
        : (Number.isFinite(entry.claudeApiDurationBaselineMs) ? entry.claudeApiDurationBaselineMs : null);
      entry.turnApiDurationMs = subtractAccumulatedValue(duration, baseline);
      entry.claudeApiDurationBaselineMs = duration;
      return true;
    }
    entry.turnApiDurationMs = null;
    return false;
  }

  function applyClaudeResult(entry, event) {
    const hasUsage = event?.usage && typeof event.usage === 'object';
    if (hasUsage) {
      entry.lastUsage = event.usage;
      entry.claudeUsageFromResult = true;
    }
    if (event?.is_error === true) {
      entry.claudeResultIsError = true;
      const errText = typeof event.result === 'string' && event.result.trim()
        ? event.result.trim()
        : (Array.isArray(event.errors) && event.errors.length ? String(event.errors[0] || '').trim() : '');
      if (errText && !entry.lastError) {
        entry.lastError = errText;
      }
    }
  }

  /** 决定注入给 Claude CLI 的 CLAUDE_CODE_AUTO_COMPACT_WINDOW；返回 null 表示不注入 */
  function resolveClaudeAutoCompactWindow(session, env) {
    if (env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) return null;
    if (env.DISABLE_AUTO_COMPACT && env.DISABLE_AUTO_COMPACT !== '0' && env.DISABLE_AUTO_COMPACT !== 'false') {
      return null;
    }
    const override = processEnv.CC_WEB_CLAUDE_AUTOCOMPACT_WINDOW;
    if (override !== undefined && String(override).trim() !== '') {
      const parsed = parseInt(override, 10);
      if (parsed === 0) return null;
      if (Number.isFinite(parsed) && parsed > 0) return String(parsed);
    }
    const context = typeof resolveClaudeContextSettings === 'function'
      ? resolveClaudeContextSettings(session, env)
      : { model: session?.model || env.ANTHROPIC_MODEL, disable1m: env.CLAUDE_CODE_DISABLE_1M_CONTEXT, autoCompactWindow: null };
    if (Number.isFinite(context.autoCompactWindow) && context.autoCompactWindow > 0) {
      return String(context.autoCompactWindow);
    }
    return isOneMillionContext(context.model, context.disable1m) ? '800000' : '200000';
  }

  /**
   * 子进程统一的环境清理：删除 cc-web 自身的密码与 Claude Code 会话标记，
   * 再标记「这一轮来自 cc-web」。所有拉起 CLI 的入口（三个 spawn builder、
   * `agy models` 目录查询）必须复用它，避免任一路径把 CC_WEB_PASSWORD 透传给子进程。
   */
  function sanitizeAgentChildEnv(baseEnv = processEnv) {
    const env = { ...baseEnv };
    delete env.CC_WEB_PASSWORD;
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE;
    env.CC_WEB_SESSION = '1';
    return env;
  }

  /**
   * 构建 Claude CLI spawn 命令参数。
   *
   * 基础参数：-p --output-format stream-json --verbose --input-format stream-json
   *   --permission-prompt-tool stdio（开启回合内交互：AskUserQuestion 与权限确认经
   *   control_request / control_response 在 stdout/stdin 双向传递）
   * 权限模式：default/plan/yolo → --permission-mode / --dangerously-skip-permissions
   * Resume：--resume <claudeSessionId>
   * 输入：用户消息与附件统一走 stream-json stdin
   * 环境清理：删除 ANTHROPIC_* / CLAUDECODE / CLAUDE_CODE
   *
   * @param {object} session
   * @param {object} options - 含 attachments / mode / cwd 等
   */
  function buildClaudeSpawnSpec(session, options = {}) {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--input-format', 'stream-json',
      '--permission-prompt-tool', 'stdio',
    ];
    const permMode = session.permissionMode || 'yolo';
    switch (permMode) {
      case 'yolo':
        args.push('--dangerously-skip-permissions');
        break;
      case 'plan':
        args.push('--permission-mode', 'plan');
        break;
      case 'default':
        args.push('--permission-mode', 'default');
        break;
    }
    const modelCfg = loadModelConfig();
    let localSettings = null;
    let usingSharedRouter = false;
    if (modelCfg.mode !== 'custom') {
      const codexConfig = loadCodexConfig();
      const route = routeGatewayParts(session.gateway || session.codexGateway || codexConfig.gateway);
      const sharedRouter = options.sharedRouter;
      const sharedBaseUrl = sharedRouter?.available
        ? buildSharedRouteUrl(sharedRouter.baseUrl, route.upstream, 'claude')
        : '';
      let upstreamBase = '';
      let authToken = '';
      if (sharedBaseUrl) {
        usingSharedRouter = true;
        upstreamBase = sharedBaseUrl;
        authToken = sharedRouter.dataToken || 'ccweb-router-token';
      } else {
        const gatewayEnv = resolveMessagesGateway(route.upstream);
        upstreamBase = gatewayEnv.baseUrl;
        authToken = gatewayEnv.authToken;
        if (!authToken) {
          return { error: `Claude ${route.upstream} 网关缺少认证 token，请检查 APIROUTER_* / LLMPROXY_* / MM_MAGPIE_* 配置。` };
        }
        if (!upstreamBase) {
          return { error: `Claude ${route.upstream} 网关缺少 base URL，请检查 APIROUTER_BASE_URL / LLMPROXY_BASE_URL / MM_MAGPIE_BASE_URL。` };
        }
      }
      if (!options.settingsPath) {
        return { error: 'Claude 运行目录缺少 per-spawn settings 文件路径。' };
      }
      const settingsEnv = {
        ANTHROPIC_BASE_URL: upstreamBase,
        ANTHROPIC_AUTH_TOKEN: authToken,
      };
      const customHeaders = [
        processEnv.ANTHROPIC_CUSTOM_HEADERS,
        processEnv.CODEX_LITELLM_END_USER_ID ? `X-LiteLLM-End-User-Id: ${processEnv.CODEX_LITELLM_END_USER_ID}` : '',
        processEnv.CODEX_CLIENT_HOSTNAME ? `X-Client-Hostname: ${processEnv.CODEX_CLIENT_HOSTNAME}` : '',
        usingSharedRouter ? 'X-Gateway-Client: cc-web' : '',
        usingSharedRouter && session.id ? `X-Gateway-Session-Id: ${session.id}` : '',
      ].filter(Boolean).join('\n');
      if (customHeaders) settingsEnv.ANTHROPIC_CUSTOM_HEADERS = customHeaders;
      localSettings = settingsEnv;
      // Never put credentials in argv: spawn args are logged and visible in ps.
      args.push('--settings', options.settingsPath);
    }
    if (session.claudeSessionId) {
      args.push('--resume', session.claudeSessionId);
    }
    if (session.model) {
      args.push('--model', session.model);
    }
    // 思考强度。未设置时不传，交由 CLI 用默认值。
    if (session.effort) {
      args.push('--effort', session.effort);
    }

    const env = sanitizeAgentChildEnv(processEnv);
    // 标记「这一轮是 cc-web 拉起来的」，供子进程里的 Claude Code hooks 判断环境。
    // 依据：cc-web 是「一条用户消息 = 一个一次性 claude -p 进程」，回合收尾进程即退出，
    // 用 run_in_background 起的命令会随之被 kill，所以 hook 只在置位时收紧后台任务用法；
    // 终端里的交互会话不带这个标记，不受影响。
    env.CC_WEB_SESSION = '1';
    // codex2api 的容器账号池只放行交互式入口，sdk-cli 会被拒到空的非容器池。
    // -p 模式下 CLI 会把 cli 改写成 sdk-cli，只有 sdk-ts 等 SDK 入口能原样透传到 UA。
    env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts';
    // 认证与网关配置通过 --settings 明确传给 CLI。CLI 入口会重新加载
    // ~/.agents/*.env，仅设置父进程环境会被入口脚本覆盖成默认 llmproxy。
    const ANTHROPIC_ENV_KEEP = new Set([
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_CUSTOM_HEADERS',
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    ]);
    for (const k of Object.keys(env)) {
      if (k.startsWith('ANTHROPIC_') && !ANTHROPIC_ENV_KEEP.has(k)) delete env[k];
    }

    if (modelCfg.mode === 'custom' && modelCfg.activeTemplate) {
      const tpl = (modelCfg.templates || []).find((t) => t.name === modelCfg.activeTemplate);
      if (tpl) applyCustomTemplateToSettings(tpl);
    }

    if (localSettings) {
      env.ANTHROPIC_BASE_URL = localSettings.ANTHROPIC_BASE_URL;
      env.ANTHROPIC_AUTH_TOKEN = localSettings.ANTHROPIC_AUTH_TOKEN;
      env.ANTHROPIC_CUSTOM_HEADERS = localSettings.ANTHROPIC_CUSTOM_HEADERS || '';
      delete env.ANTHROPIC_API_KEY;
      if (usingSharedRouter) {
        appendNoProxy(env, ['127.0.0.1', 'localhost']);
        localSettings.NO_PROXY = env.NO_PROXY;
        localSettings.no_proxy = env.no_proxy;
      }
    }

    const autoCompactWindow = resolveClaudeAutoCompactWindow(session, env);
    if (autoCompactWindow) {
      env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = autoCompactWindow;
      if (localSettings) {
        localSettings.CLAUDE_CODE_AUTO_COMPACT_WINDOW = autoCompactWindow;
      }
    }

    return {
      command: CLAUDE_PATH,
      args,
      env,
      cwd: session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd(),
      parser: 'claude',
      stdinFormat: 'claude-stream-json',
      mode: permMode,
      resume: !!session.claudeSessionId,
      settingsEnv: localSettings,
      settingsPath: localSettings ? options.settingsPath : '',
      viaSharedRouter: usingSharedRouter,
    };
  }

  /**
   * 构建 Codex CLI spawn 命令参数。
   *
   * 基础参数：exec --json --skip-git-repo-check
   * 权限模式：default=--full-auto / plan=-s read-only / yolo=--dangerously-bypass-approvals-and-sandbox
   * Resume：exec resume <runtimeId> -
   * ⚠ plan + resume 顺序：-s read-only 必须在 resume 子命令前（CLI 限制）
   * 模型 spec 拆分：gpt-5.4(high) → --model gpt-5.4 -c model_reasoning_effort="high"
   *   支持等级：medium / high / xhigh
   * 附件：逐个追加 --image <path>
   * 环境清理：按 runtimeConfig 设 CODEX_HOME / OPENAI_API_KEY
   *
   * @param {object} session
   * @param {object} options
   */
  function buildCodexSpawnSpec(session, options = {}) {
    const codexConfig = loadCodexConfig();
    const runtimeConfig = prepareCodexCustomRuntime(codexConfig, session);
    if (runtimeConfig?.error) {
      return { error: runtimeConfig.error };
	    }
	    const runtimeId = getRuntimeSessionId(session);
	    const args = ['exec'];
	    args.push('--json', '--skip-git-repo-check');

	    // Every local-mode route uses a private provider name: the managed
	    // provider table cannot be changed reliably with -c, and using one table
	    // keeps direct/proxy switching independent from ~/.codex/config.toml.
	    const route = routeGatewayParts(session.gateway || session.codexGateway || codexConfig.gateway);
	    const sharedRouter = options.sharedRouter;
	    const sharedBaseUrl = (runtimeConfig.mode === 'local' && sharedRouter?.available)
	      ? buildSharedRouteUrl(sharedRouter.baseUrl, route.upstream, 'codex', '/v1')
	      : '';
	    const usingSharedRouter = Boolean(sharedBaseUrl);
	    const gatewayEnv = usingSharedRouter ? { baseUrl: sharedBaseUrl, apiKey: sharedRouter.dataToken || 'ccweb-router-token' } : resolveGateway(route.upstream);
	    // A Codex thread keeps the provider identity recorded in its session_meta.
	    // The transport selected for this turn may change, so only reuse the name;
	    // the injected provider table below always uses the current route's URL.
	    const requestedProvider = runtimeId ? String(session.codexProvider || '').trim() : '';
	    const codexProvider = /^[A-Za-z0-9_-]+$/.test(requestedProvider)
	      ? requestedProvider
	      : 'ccweb_gateway';
	    const directEnvKeyName = route.upstream === 'llmproxy'
	      ? 'LLMPROXY_API_KEY' : route.upstream === 'mm_magpie'
	        ? 'MM_MAGPIE_API_KEY' : 'APIROUTER_API_KEY';
	    if (runtimeConfig.mode === 'local') {
	      if (!usingSharedRouter && !gatewayEnv.apiKey) {
	        return { error: `Codex ${route.upstream} 网关缺少 API key，请检查 APIROUTER_API_KEY / LLMPROXY_API_KEY / MM_MAGPIE_API_KEY。` };
	      }
	      if (!gatewayEnv.baseUrl) {
	        return { error: `Codex ${route.upstream} 网关缺少 base URL，请检查 APIROUTER_BASE_URL / LLMPROXY_BASE_URL / MM_MAGPIE_BASE_URL。` };
	      }
	      const providerBaseUrl = gatewayEnv.baseUrl;
	      const envKeyName = usingSharedRouter ? 'CC_WEB_GATEWAY_ROUTER_TOKEN' : directEnvKeyName;
	      const httpHeadersToml = usingSharedRouter
	        ? '{"X-LiteLLM-End-User-Id"="CODEX_LITELLM_END_USER_ID","X-Client-Hostname"="CODEX_CLIENT_HOSTNAME","X-Gateway-Client"="CC_WEB_GATEWAY_CLIENT","X-Gateway-Session-Id"="CC_WEB_GATEWAY_SESSION_ID"}'
	        : '{"X-LiteLLM-End-User-Id"="CODEX_LITELLM_END_USER_ID","X-Client-Hostname"="CODEX_CLIENT_HOSTNAME"}';
	      const transportOpts = usingSharedRouter ? 'supports_websockets=false,request_max_retries=6,' : 'request_max_retries=6,';
	      args.push(
	        '-c', `model_provider=${JSON.stringify(codexProvider)}`,
	        // Codex enables Remote Compaction v2 whenever the provider name is
	        // exactly "OpenAI". That mode appends a `compaction_trigger` input
	        // item, which the Responses→Chat Completions proxy cannot convert,
	        // so auto-compaction would fail the whole turn once the context
	        // passes `model_auto_compact_token_limit`. Declare the capability
	        // unsupported so Codex summarizes locally instead.
	        '-c', `model_providers.${codexProvider}={name="OpenAI",`
	          + `base_url=${JSON.stringify(providerBaseUrl)},wire_api="responses",`
	          + `requires_openai_auth=false,${transportOpts}env_key="${envKeyName}",`
	          + `env_http_headers=${httpHeadersToml},`
	          + 'capabilities={remote_compaction="unsupported"}}',
	      );
	    }

	    const permMode = session.permissionMode || 'yolo';
	    // `-s/--sandbox` is an option for `codex exec`, but not for `codex exec resume`.
	    // When resuming, it must appear before the `resume` subcommand, otherwise Codex CLI errors
	    // with: "unexpected argument '-s' found".
	    if (runtimeId && permMode === 'plan') {
	      args.push('-s', 'read-only');
	    }
	    // cc-web UI supports "gpt-5.4(high)" style selection, but Codex CLI expects:
	    // - model: "gpt-5.4"
	    // - reasoning effort: config key `model_reasoning_effort = "high"`
	    const rawModel = session.model ? String(session.model).trim() : '';
	    const modelMatch = rawModel.match(/^(.*)\((low|medium|high|xhigh|max|ultra)\)\s*$/i);
	    const modelEffort = modelMatch ? String(modelMatch[2] || '').trim().toLowerCase() : '';
	    if (modelEffort) {
	      // Use TOML string literal to avoid parsing ambiguity.
	      // Like the provider `-c`s above, this must precede the `resume` subcommand:
	      // Codex 0.160.1's exec-resume branch replaces the exec-level `-c` overrides
	      // with the resume-level ones whenever `resume` carries its own `-c`, silently
	      // dropping the provider overrides and falling back to config.toml's
	      // model_provider (traffic then bypasses the configured gateway).
	      args.push('-c', `model_reasoning_effort="${modelEffort}"`);
	    }
	    if (runtimeId) args.push('resume');
	    switch (permMode) {
	      case 'yolo':
	        args.push('--dangerously-bypass-approvals-and-sandbox');
	        break;
	      case 'plan':
	        if (!runtimeId) args.push('-s', 'read-only');
	        break;
	      case 'default':
	      default:
	        args.push('--full-auto');
        break;
    }

    const effectiveModel = session.model;
    if (effectiveModel) {
      if (modelMatch) {
        const base = String(modelMatch[1] || '').trim();
        if (base) args.push('--model', base);
      } else {
        args.push('--model', rawModel);
      }
    }
    if (Array.isArray(options.attachments)) {
      for (const attachment of options.attachments) {
        if (attachment?.path) args.push('--image', attachment.path);
      }
    }
    if (runtimeId) {
      args.push(runtimeId, '-');
    } else {
      if (session.cwd) args.push('-C', session.cwd);
      args.push('-');
    }

    const env = sanitizeAgentChildEnv(processEnv);
    if (runtimeConfig?.homeDir) {
      env.CODEX_HOME = runtimeConfig.homeDir;
    }
    if (runtimeConfig?.mode === 'custom') {
      env.OPENAI_API_KEY = runtimeConfig.apiKey;
      delete env.OPENAI_BASE_URL;
    } else if (runtimeConfig?.mode === 'local') {
      delete env.OPENAI_BASE_URL;
      if (usingSharedRouter) {
        env.CC_WEB_GATEWAY_ROUTER_TOKEN = gatewayEnv.apiKey;
        env.CC_WEB_GATEWAY_CLIENT = 'cc-web';
        env.CC_WEB_GATEWAY_SESSION_ID = String(session.id || '');
        appendNoProxy(env, ['127.0.0.1', 'localhost']);
      } else if (gatewayEnv.apiKey && !env[directEnvKeyName]) {
        env[directEnvKeyName] = gatewayEnv.apiKey;
      }
    }
    env.CODEX_LITELLM_END_USER_ID = String(
      env.CODEX_LITELLM_END_USER_ID || processEnv.LOGNAME || processEnv.USER || '',
    );
    env.CODEX_CLIENT_HOSTNAME = String(
      env.CODEX_CLIENT_HOSTNAME || (processEnv.HOSTNAME || '').split('.')[0] || '',
    );

    return {
      command: CODEX_PATH,
      args,
      env,
      cwd: session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd(),
      parser: 'codex',
      mode: permMode,
      resume: !!runtimeId,
      codexRuntimeKey: runtimeConfig?.runtimeKey || '',
      codexHomeDir: runtimeConfig?.homeDir || '',
      codexProvider: runtimeConfig.mode === 'custom' ? 'openai_compat' : codexProvider,
      viaSharedRouter: usingSharedRouter,
    };
  }

  // agy 的档位以模型 ID 后缀为准；它没有 claude 的 max，也不接受 --effort
  // 与带后缀的 --model 同时出现（两者不一致时 CLI 直接拒绝启动）。
  const AGY_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);

  function composeAgyModelId(model, effort) {
    const raw = String(model || '').trim();
    const level = String(effort || '').trim().toLowerCase();
    const m = raw.match(/^(gemini-(?:[0-9][a-z0-9.]*-)?[a-z][a-z0-9]*)(?:-(?:low|medium|high|xhigh))?$/i);
    if (!m || !AGY_EFFORT_LEVELS.has(level)) return raw;
    return `${m[1].toLowerCase()}-${level}`;
  }

  /**
   * 构建 Antigravity (`agy`) CLI spawn 命令参数。
   *
   * 固定使用 `--input-format stream-json --output-format stream-json -p=""`，
   * 由调用方通过 stdin 写入单行 `{"event":"user",...}` NDJSON 后关闭 stdin。
   */
  function buildAgySpawnSpec(session, options = {}) {
    const runtimeId = getRuntimeSessionId(session);
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '-p='];
    const permMode = session.permissionMode || 'yolo';
    switch (permMode) {
      case 'yolo':
        args.push('--dangerously-skip-permissions');
        break;
      case 'plan':
        args.push('--mode', 'plan');
        break;
      case 'default':
      default:
        args.push('--mode', 'accept-edits');
        break;
    }

    if (runtimeId) {
      args.push('--conversation', runtimeId);
    }
    const model = composeAgyModelId(session.model, session.effort);
    if (model) {
      args.push('--model', model);
    }

    if (Array.isArray(options.attachments) && options.attachments.length > 0) {
      const seenDirs = new Set();
      for (const attachment of options.attachments) {
        if (!attachment?.path) continue;
        const dir = path.dirname(attachment.path);
        if (dir && !seenDirs.has(dir)) {
          seenDirs.add(dir);
          args.push('--add-dir', dir);
        }
      }
    }

    const env = sanitizeAgentChildEnv(processEnv);
    if (runtimeId) {
      env.ANTIGRAVITY_USER_SYNC_DISABLED = '1';
    }

    const requestedGateway = String(session.gateway || session.codexGateway || '').trim();
    let usingSharedRouter = false;
    let resolvedUpstream = '';
    if (requestedGateway) {
      const route = routeGatewayParts(requestedGateway);
      resolvedUpstream = route.upstream;
      const sharedRouter = options.sharedRouter;
      const sharedBaseUrl = sharedRouter?.available
        ? buildSharedRouteUrl(sharedRouter.baseUrl, route.upstream, 'agy')
        : '';
      if (sharedBaseUrl) {
        usingSharedRouter = true;
        env.AGY_LLM_GATEWAY_URL = sharedBaseUrl;
        env.AGY_LLM_GATEWAY_API_KEY = sharedRouter.dataToken || 'ccweb-router-token';
        env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai';
      } else {
        const gatewayEnv = resolveGateway(route.upstream);
        const baseUrl = String(gatewayEnv.baseUrl || '').replace(/\/v1\/?$/i, '');
        if (baseUrl && gatewayEnv.apiKey) {
          env.AGY_LLM_GATEWAY_URL = baseUrl;
          env.AGY_LLM_GATEWAY_API_KEY = gatewayEnv.apiKey;
          env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai';
        } else {
          const envHint = route.upstream === 'llmproxy'
            ? 'LLMPROXY_API_KEY / LLMPROXY_BASE_URL'
            : route.upstream === 'mm_magpie'
              ? 'MM_MAGPIE_API_KEY / MM_MAGPIE_BASE_URL'
              : 'APIROUTER_API_KEY / APIROUTER_BASE_URL';
          return { error: `Antigravity ${route.upstream} 网关缺少 API key 或 base URL，请检查 ${envHint}。` };
        }
      }
    } else {
      const fallbackEnv = resolveAgyFallbackGateway();
      if (fallbackEnv.baseUrl && fallbackEnv.apiKey) {
        env.AGY_LLM_GATEWAY_URL = fallbackEnv.baseUrl;
        env.AGY_LLM_GATEWAY_API_KEY = fallbackEnv.apiKey;
        env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = 'openai';
      }
    }

    // /opt/antigravity/bin/agy reloads /opt/agents/load-env.sh and unconditionally
    // overwrites AGY_LLM_GATEWAY_URL / AGY_LLM_GATEWAY_API_KEY to apirouter whenever
    // ~/.agents/apirouter.env is present without use-llmproxy-gateway. When the
    // session explicitly picks a gateway, bypass the managed shell wrapper and run
    // the real binary directly while preserving the wrapper's non-routing defaults.
    let command = AGY_PATH || 'agy';
    const bypassManagedAgyWrapper = Boolean(
      requestedGateway
      && command === DEFAULT_AGY_MANAGED_WRAPPER
      && AGY_REAL_PATH
      && fsExistsSync(AGY_REAL_PATH),
    );
    if (bypassManagedAgyWrapper) {
      command = AGY_REAL_PATH;
    }

    if (requestedGateway) {
      const endUser = sanitizeHeaderValue(
        env.ANTIGRAVITY_LITELLM_END_USER_ID || env.CODEX_LITELLM_END_USER_ID || processEnv.USER || processEnv.LOGNAME || 'unknown',
      );
      const clientHost = sanitizeHeaderValue(
        env.CODEX_CLIENT_HOSTNAME || (processEnv.HOSTNAME || os.hostname() || 'unknown').split('.')[0],
      );
      let existingHeaders = {};
      if (env.AGY_LLM_GATEWAY_HEADERS) {
        try {
          const parsed = JSON.parse(env.AGY_LLM_GATEWAY_HEADERS);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            existingHeaders = { ...parsed };
          }
        } catch {}
      }
      if (!existingHeaders['X-LiteLLM-End-User-Id']) existingHeaders['X-LiteLLM-End-User-Id'] = endUser;
      if (!existingHeaders['X-Client-Hostname']) existingHeaders['X-Client-Hostname'] = clientHost;
      if (usingSharedRouter) {
        existingHeaders['X-Gateway-Client'] = 'cc-web';
        if (session.id) existingHeaders['X-Gateway-Session-Id'] = String(session.id);
      }
      env.AGY_LLM_GATEWAY_HEADERS = JSON.stringify(existingHeaders);
      env.AGY_LLM_GATEWAY_MODELS = env.AGY_LLM_GATEWAY_MODELS || DEFAULT_AGY_GATEWAY_MODELS;
      env.AGY_LLM_GATEWAY_TIER_PRO = env.AGY_LLM_GATEWAY_TIER_PRO || 'gemini-4-neon-high';
      env.AGY_LLM_GATEWAY_TIER_FLASH = env.AGY_LLM_GATEWAY_TIER_FLASH || 'gemini-helium-high';
      env.AGY_LLM_GATEWAY_TIER_FLASH_LITE = env.AGY_LLM_GATEWAY_TIER_FLASH_LITE || 'gemini-helium-medium';
      env.AGY_CLI_DISABLE_AUTO_UPDATE = env.AGY_CLI_DISABLE_AUTO_UPDATE || 'true';
      env.GEMINI_API_KEY = env.AGY_LLM_GATEWAY_API_KEY;
      env.GOOGLE_GEMINI_BASE_URL = env.AGY_LLM_GATEWAY_URL;
      if (
        !env.AGY_CLI_AUTO_COMPACT_OVERRIDE
        && (resolvedUpstream === 'llmproxy' || resolvedUpstream === 'apirouter')
      ) {
        const overrideVal = String(options.agyAutoCompactOverride || '512000').trim();
        if (overrideVal) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = overrideVal;
      }
      appendNoProxy(env, [
        '127.0.0.1',
        'localhost',
        'play.googleapis.com',
        '.aixin-chip.com',
        '.axera-tech.com',
        '10.0.0.0/8',
      ]);
    }

    return {
      command,
      args,
      env,
      cwd: session.cwd || processEnv.HOME || processEnv.USERPROFILE || process.cwd(),
      parser: 'agy',
      mode: permMode,
      resume: !!runtimeId,
      stdinFormat: 'agy-stream-json',
      viaSharedRouter: usingSharedRouter,
      bypassedAgyWrapper: bypassManagedAgyWrapper,
    };
  }

  function codexToolName(item) {
    switch (item?.type) {
      case 'command_execution':
        return 'CommandExecution';
      case 'mcp_tool_call':
        return 'McpToolCall';
      case 'file_change':
        return 'FileChange';
      case 'reasoning':
        return 'Reasoning';
      default:
        return item?.type || 'CodexItem';
    }
  }

  function codexToolInput(item) {
    if (!item) return null;
    if (item.type === 'command_execution') return { command: item.command || '' };
    return truncateObj(item, 500);
  }

  function codexToolMeta(item) {
    if (!item) return null;
    switch (item.type) {
      case 'command_execution':
        return {
          kind: 'command_execution',
          title: 'Shell Command',
          subtitle: item.command || '',
          exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
          status: item.status || null,
        };
      case 'mcp_tool_call':
        return {
          kind: 'mcp_tool_call',
          title: 'MCP Tool',
          subtitle: item.tool_name || item.name || item.server_name || '',
          status: item.status || null,
        };
      case 'file_change':
        return {
          kind: 'file_change',
          title: 'File Change',
          subtitle: item.path || item.file_path || '',
          status: item.status || null,
        };
      case 'reasoning':
        return {
          kind: 'reasoning',
          title: 'Reasoning',
          subtitle: typeof item.text === 'string' ? item.text.slice(0, 120) : '',
          status: item.status || null,
        };
      default:
        return {
          kind: item.type || 'codex_item',
          title: codexToolName(item),
          subtitle: '',
          status: item.status || null,
        };
    }
  }

  function codexToolResult(item) {
    if (!item) return '';
    if (typeof item.aggregated_output === 'string' && item.aggregated_output) return item.aggregated_output;
    if (typeof item.text === 'string' && item.text) return item.text;
    return JSON.stringify(truncateObj(item, 1200));
  }

  function ensureCodexToolCall(entry, item) {
    let tc = entry.toolCalls.find((t) => t.id === item.id);
    if (tc) {
      tc.name = codexToolName(item);
      tc.kind = item.type || tc.kind || null;
      tc.meta = codexToolMeta(item) || tc.meta || null;
      if (tc.input == null) tc.input = codexToolInput(item);
      return tc;
    }
    tc = {
      name: codexToolName(item),
      id: item.id,
      kind: item.type || null,
      meta: codexToolMeta(item),
      input: codexToolInput(item),
      done: false,
    };
    appendRuntimeToolSegment(entry, tc);
    if (entry.toolCalls.length < MAX_TOOL_CALLS) entry.toolCalls.push(tc);
    else entry.toolCallsTruncated = true;
    wsSend(entry.ws, {
      type: 'tool_start',
      name: tc.name,
      toolUseId: item.id,
      input: tc.input,
      kind: tc.kind,
      meta: tc.meta,
    });
    return tc;
  }

  // tool_result 回传 → tool_end。cli 2.1.x 实测把 tool_result 放在 type:'user' 事件里，
  // 更早的版本混在 assistant 的 content 里，两处共用这段。
  function emitClaudeToolEnd(entry, block) {
    const resultText = typeof block.content === 'string'
      ? block.content
      : Array.isArray(block.content)
        ? block.content.map((c) => c.text || '').join('\n')
        : (JSON.stringify(block.content) ?? '');
    const tc = entry.toolCalls.find((t) => t.id === block.tool_use_id);
    if (tc) {
      tc.done = true;
      tc.result = resultText.slice(0, 2000);
    }
    wsSend(entry.ws, { type: 'tool_end', toolUseId: block.tool_use_id, result: resultText.slice(0, 2000) });
  }

  // user 事件的 content 既可能是裸字符串（压缩摘要、hook 注入）也可能是 text block 数组，
  // 形态随 CLI 版本变，两种都要取得出文本。
  function claudeUserEventText(event) {
    const raw = event.message?.content;
    if (typeof raw === 'string') return raw.trim();
    if (!Array.isArray(raw)) return '';
    return raw
      .filter((b) => b?.type === 'text' && b.text)
      .map((b) => b.text)
      .join('\n')
      .trim();
  }

  /**
   * 归一化 Claude stream-json 事件为 cc-web 统一事件。
   *
   * 映射：
   *   assistant.text → text_delta + appendFullText
   *   assistant.tool_use → tool_start
   *   user.tool_result → tool_end
   *   result → 累加 cost
   *   user 且 isSynthetic → system_message（按内容分流 compact_summary / goal_feedback / hook_feedback）
   *
   * 工具调用上限 MAX_TOOL_CALLS = 200。
   * appendFullText 做 2M UTF-16 code units 截断并避免切代理对。
   *
   * @param {object} entry - activeProcesses Map 中的运行时条目
   * @param {object} event - 原始 Claude 事件
   * @param {string} sessionId
   */
  function processClaudeEvent(entry, event, sessionId) {
    if (!event || !event.type) return;
    const guard = entry.contextGuard || null;

    switch (event.type) {
      case 'system': {
        if (event.session_id) {
          if (entry.recoveryReplay) {
            entry.recoveredRuntimeSessionId = entry.recoveredRuntimeSessionId || event.session_id;
          } else {
            const session = loadSession(sessionId);
            if (session && (!entry.claudeFreshContext || !session.claudeSessionId)) {
              session.claudeSessionId = event.session_id;
              saveSession(session);
            }
            if (guard && !guard.claudeJsonlPath) {
              const p = resolveClaudeJsonlPath(event.session_id);
              if (p) guard.claudeJsonlPath = p;
            }
          }
        }
        // compact 事件透传（P1）。Claude CLI stream-json stdout 实测形态（cli 2.1.145）：
        //   { type:'system', subtype:'compact_boundary',
        //     compact_metadata:{ trigger:'manual'|'auto', pre_tokens:N, post_tokens:M, duration_ms:D },
        //     uuid, session_id }
        // 落盘 transcript jsonl 则是 camelCase compactMetadata.{preTokens,postTokens}——两种都防御式兼容。
        if (event.subtype === 'compact_boundary') {
          const meta = event.compact_metadata || event.compactMetadata || null;
          const preStr = formatTokenCount(meta?.pre_tokens ?? meta?.preTokens);
          const postTokens = Number(meta?.post_tokens ?? meta?.postTokens);
          const postStr = formatTokenCount(meta?.post_tokens ?? meta?.postTokens);
          if (guard) {
            guard.liveUsageTokens = Number.isFinite(postTokens) && postTokens > 0 ? postTokens : 0;
            guard.baseSegmentBytes = 0;
            guard.deltaSegmentBytes = 0;
            if (!entry.guardReplay) {
              guard.diskSyncedSegmentBytes = 0;
              guard.diskSyncedUsageTokens = 0;
              // A second boundary before disk catches up needs a newer baseline;
              // otherwise the first boundary could be mistaken for the second.
              if (guard.diskSyncAfterBoundary) {
                const current = inspectClaudeTranscriptContext(guard.claudeJsonlPath);
                guard.lastDiskBoundaryOffset = current?.lastCompactLineOffset ?? null;
              }
              guard.diskSyncAfterBoundary = event.uuid
                ? { uuid: event.uuid }
                : { afterOffset: guard.lastDiskBoundaryOffset };
            }
            if (guard.graceTimer) {
              clearTimeout(guard.graceTimer);
              guard.graceTimer = null;
            }
            guard.pendingTrigger = null;
          }
          const message = preStr && postStr
            ? `◎ 上下文已压缩（前 ${preStr} → 后 ${postStr} tokens）`
            : '◎ 上下文已压缩';
          wsSend(entry.ws, { type: 'system_message', kind: 'compact', message });
        }
        break;
      }

      case 'assistant': {
        captureClaudeUsage(entry, event);
        if (guard && !entry.recoveryReplay) {
          if (event.session_id && !guard.claudeJsonlPath) {
            const p = resolveClaudeJsonlPath(event.session_id);
            if (p) guard.claudeJsonlPath = p;
          }
          if (isValidMainChainAssistantUsage(event)) {
            const stepTokens = sumUsageTokens(event.message?.usage);
            if (stepTokens !== null) guard.liveUsageTokens = stepTokens;
          }
          if (event.message !== undefined) {
            guard.deltaSegmentBytes += estimateMessageBytes(event.message);
          }
        }
        const content = event.message?.content;
        if (!Array.isArray(content)) {
          if (guard && !entry.recoveryReplay) onContextCheckCallback?.(sessionId, entry, 'assistant');
          break;
        }

        for (const block of content) {
          if (block.type === 'text' && block.text) {
            appendRuntimeTextSegment(entry, block.text);
            appendFullText(entry, block.text);
            wsSend(entry.ws, { type: 'text_delta', text: block.text }, true);
          } else if (block.type === 'tool_use') {
            if (guard && !entry.recoveryReplay && block.id) guard.inFlightToolIds.add(block.id);
            const toolInput = sanitizeToolInput(block.name, block.input);
            const tc = { name: block.name, id: block.id, input: toolInput, done: false };
            appendRuntimeToolSegment(entry, tc);
            if (entry.toolCalls.length < MAX_TOOL_CALLS) entry.toolCalls.push(tc);
            else entry.toolCallsTruncated = true;
            wsSend(entry.ws, { type: 'tool_start', name: block.name, toolUseId: block.id, input: tc.input });
          } else if (block.type === 'tool_result') {
            // 旧版 CLI 会把 tool_result 混在 assistant content 里，保留兼容。
            emitClaudeToolEnd(entry, block);
            if (guard && !entry.recoveryReplay && block.tool_use_id) {
              guard.inFlightToolIds.delete(block.tool_use_id);
            }
          }
        }

        if (event.session_id && !entry.recoveryReplay) {
          const session = loadSession(sessionId);
          if (session && !session.claudeSessionId) {
            session.claudeSessionId = event.session_id;
            saveSession(session);
          }
        }
        if (guard && !entry.recoveryReplay) {
          onContextCheckCallback?.(sessionId, entry, 'assistant');
        }
        break;
      }

      case 'result': {
        // stream-json 输入在 stdin 保持打开时，CLI 输出 result 后仍会等待下一条消息；
        // 收尾这轮时关闭 stdin，让 CLI 正常退出。
        if (typeof entry.closeClaudeStdin === 'function') entry.closeClaudeStdin();
        markClaudeResult(entry, event);
        applyClaudeResult(entry, event);
        if (entry.recoveryReplay) {
          if (event.session_id) entry.recoveredRuntimeSessionId = entry.recoveredRuntimeSessionId || event.session_id;
          entry.lastCost = event.total_cost_usd || null;
          break;
        }
        const session = loadSession(sessionId);
        if (session) {
          // “新上下文”轮次只接受第一个新 ID；后续事件反复携带旧 ID 时不能把已失效
          // 的 resume 句柄重新写回。真实 CLI 的 system 事件先于 result，mock 也保持该顺序。
          if (event.session_id && (!entry.claudeFreshContext || !session.claudeSessionId)) {
            session.claudeSessionId = event.session_id;
          }
          if (Number.isFinite(entry.apiDurationMs)) {
            session.claudeApiDurationBaselineMs = entry.apiDurationMs;
          }
          if (event.total_cost_usd) session.totalCost = (session.totalCost || 0) + event.total_cost_usd;
          saveSession(session);
        }
        entry.lastCost = event.total_cost_usd || null;
        if (entry.ws && event.total_cost_usd !== undefined) {
          wsSend(entry.ws, { type: 'cost', costUsd: session?.totalCost || 0 }, true);
        }
        break;
      }

      case 'control_request': {
        // --permission-prompt-tool stdio 下，AskUserQuestion 与权限确认先发
        // control_request（request.subtype = can_use_tool），由宿主回 control_response。
        if (onClaudeControlRequestCallback) onClaudeControlRequestCallback(sessionId, entry, event);
        break;
      }

      case 'user': {
        // 工具结果。cli 2.1.x 实测 tool_result 只出现在 type:'user' 事件里（该事件另带
        // tool_use_result 字段），assistant 事件里从不出现——漏接这里工具卡片会一直停在
        // running 的闪烁小点，且历史消息的 tc.result 永远是空的。
        const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
        const toolResults = blocks.filter((b) => b?.type === 'tool_result' && b.tool_use_id);
        if (toolResults.length > 0) {
          if (guard && !entry.recoveryReplay && event.message !== undefined) {
            guard.deltaSegmentBytes += estimateMessageBytes(event.message);
          }
          for (const block of toolResults) {
            emitClaudeToolEnd(entry, block);
            if (guard && !entry.recoveryReplay && block.tool_use_id) {
              guard.inFlightToolIds.delete(block.tool_use_id);
            }
          }
          if (guard && !entry.recoveryReplay && guard.inFlightToolIds.size === 0) {
            onContextCheckCallback?.(sessionId, entry, 'tool_end');
          }
          break;
        }

        // CLI-injected synthetic messages (e.g. /goal evaluator's Stop hook feedback).
        // Real user messages enter via stdin and are not echoed back as stream-json user events.
        // ⚠ isSynthetic 是 isMeta || isVisibleInTranscriptOnly || isCompactSummary 的并集，
        // stdout 不透传具体来源，只能按内容再分流：压缩续接摘要要走折叠卡片，
        // caveat / local-command 这类注入条目根本不该出现在对话里。
        if (!event.isSynthetic) break;
        const text = claudeUserEventText(event);
        if (!text) break;
        if (COMPACT_SUMMARY_PREFIX.test(text)) {
          wsSend(entry.ws, { type: 'system_message', kind: 'compact_summary', message: text });
          break;
        }
        if (isInjectedClaudeUserEntry(event, text)) break;
        wsSend(entry.ws, {
          type: 'system_message',
          kind: /^Stop hook feedback:/.test(text) ? 'goal_feedback' : 'hook_feedback',
          message: text,
        });
        break;
      }
    }
  }

  /**
   * 归一化 Codex JSON 事件为 cc-web 统一事件。
   *
   * 映射：
   *   item.started（非 agent_message）→ ensureCodexToolCall → tool_start
   *   item.completed agent_message → text_delta
   *   item.completed 其他 → tool_end
   *   item.* compaction / context_compaction → system_message（压缩提示，不当工具调用渲染）
   *   turn.completed → usage
   *   turn.failed / error → entry.lastError
   *   "Reconnecting..." → system_message
   *
   * Codex item 类型 → 工具名映射在 codexToolName：
   *   command_execution / mcp_tool_call / file_change / reasoning
   *
   * @param {object} entry
   * @param {object} event
   * @param {string} sessionId
   */
  function processCodexEvent(entry, event, sessionId) {
    if (!event || !event.type) return;
    const guard = entry.contextGuard || null;

    switch (event.type) {
      case 'thread.started': {
        if (!event.thread_id) break;
        if (entry.recoveryReplay) {
          entry.recoveredRuntimeSessionId = entry.recoveredRuntimeSessionId || event.thread_id;
          break;
        }
        const session = loadSession(sessionId);
        if (session) {
          const previousRuntimeId = typeof getRuntimeSessionId === 'function'
            ? getRuntimeSessionId(session)
            : session.codexThreadId;
          // 新线程的累计用量从 0 开始，不能沿用旧线程的基线。
          if (previousRuntimeId && previousRuntimeId !== event.thread_id) {
            entry.codexThreadUsageBaseline = turnUsageToRaw(normalizeTurnUsage(null));
          }
          setRuntimeSessionId(session, event.thread_id);
          if (entry.codexHomeDir) session.codexHomeDir = entry.codexHomeDir;
          if (entry.codexRuntimeKey) session.codexRuntimeKey = entry.codexRuntimeKey;
          if (entry.codexProvider) session.codexProvider = entry.codexProvider;
          saveSession(session);
        }
        break;
      }

      case 'turn.started': {
        // 回放时这些事件早已发生，统一打 Date.now() 会把整段历史压成几毫秒，
        // 算出几千 tok/s 的假速度；回放不记时间，让收尾回退到进程墙钟或文件 mtime。
        if (entry.recoveryReplay) break;
        entry.turnStartedAtMs = Date.now();
        break;
      }

      case 'item.started': {
        const item = event.item;
        if (!item || !item.id || item.type === 'agent_message') break;
        // Codex 压缩产物（codex cli 0.146 为 compaction / context_compaction 类型 item，
        // 不带 pre/post token 数）：不当工具调用渲染，item.completed 时统一提示（P1）
        if (item.type === 'compaction' || item.type === 'context_compaction') break;
        if (item.type !== 'reasoning') entry.codexLastOutputWasText = false;
        ensureCodexToolCall(entry, item);
        if (guard && !entry.recoveryReplay && item.type !== 'reasoning') {
          guard.inFlightToolIds.add(item.id);
        }
        break;
      }

      case 'item.completed': {
        const item = event.item;
        if (!item || !item.id) break;
        if (item.type === 'compaction' || item.type === 'context_compaction') {
          if (guard && !entry.recoveryReplay) {
            guard.liveUsageTokens = 0;
            guard.baseSegmentBytes = 0;
            guard.deltaSegmentBytes = 0;
            if (guard.graceTimer) {
              clearTimeout(guard.graceTimer);
              guard.graceTimer = null;
            }
            guard.pendingTrigger = null;
          }
          wsSend(entry.ws, { type: 'system_message', kind: 'compact', message: '◎ 上下文已压缩' });
          break;
        }
        if (item.type === 'agent_message') {
          if (item.text) {
            appendRuntimeTextSegment(entry, item.text);
            appendFullText(entry, item.text);
            wsSend(entry.ws, { type: 'text_delta', text: item.text }, true);
            entry.codexLastOutputWasText = true;
            if (guard && !entry.recoveryReplay) {
              guard.deltaSegmentBytes += Buffer.byteLength(item.text, 'utf8');
            }
          }
          break;
        }
        if (item.type !== 'reasoning') entry.codexLastOutputWasText = false;
        const tc = ensureCodexToolCall(entry, item);
        const fullResultText = codexToolResult(item);
        const resultText = fullResultText.slice(0, 2000);
        tc.done = true;
        tc.result = resultText;
        wsSend(entry.ws, {
          type: 'tool_end',
          toolUseId: item.id,
          result: resultText,
          kind: tc.kind,
          meta: tc.meta,
        });
        if (guard && !entry.recoveryReplay) {
          guard.inFlightToolIds.delete(item.id);
          if (fullResultText) guard.deltaSegmentBytes += Buffer.byteLength(fullResultText, 'utf8');
          if (guard.inFlightToolIds.size === 0) {
            onContextCheckCallback?.(sessionId, entry, 'tool_end');
          }
        }
        break;
      }

      case 'turn.completed': {
        // 缺 turn.started 时不能把起点补成当前时间：同一个时间戳会算出 0ms 或 2ms
        // 窗口，速度被放大到几千 tok/s。留空让收尾逻辑回退到进程墙钟或标记不可用。
        if (!entry.recoveryReplay) entry.turnEndedAtMs = Date.now();
        const turnDuration = Number(event.duration_ms ?? event.durationMs);
        if (Number.isFinite(turnDuration) && turnDuration >= 0) entry.turnDurationMs = turnDuration;
        const cumulativeUsage = event.usage || null;
        // turn.completed.usage 是线程累计值，只有拿到本轮之前的累计基线才能求差。
        // 没有基线时不能把它当本轮用量（会导致速度和输入 token 严重虚高）。
        const usage = cumulativeUsage
          ? (entry.codexThreadUsageBaseline
            ? subtractTurnUsage(cumulativeUsage, entry.codexThreadUsageBaseline)
            : null)
          : null;
        if (cumulativeUsage) {
          entry.codexThreadUsageBaseline = normalizeTurnUsage(cumulativeUsage);
          entry.codexCumulativeUsage = cumulativeUsage;
        }
        entry.lastUsage = usage ? turnUsageToRaw(usage) : null;
        entry.usageSource = usage ? 'codex_thread_delta' : null;
        if (entry.recoveryReplay) break;
        const session = loadSession(sessionId);
        if (session && cumulativeUsage) {
          session.totalUsage = {
            inputTokens: cumulativeUsage.input_tokens || 0,
            cachedInputTokens: cumulativeUsage.cached_input_tokens || 0,
            outputTokens: cumulativeUsage.output_tokens || 0,
          };
          saveSession(session);
          wsSend(entry.ws, { type: 'usage', totalUsage: session.totalUsage }, true);
        }
        break;
      }

      case 'turn.failed': {
        const message = event.error?.message || 'Codex 任务失败';
        entry.lastError = message;
        break;
      }

      case 'error':
        if (event.message) {
          if (/^Reconnecting\.\.\./.test(event.message)) {
            wsSend(entry.ws, { type: 'system_message', message: event.message });
          } else {
            entry.lastError = event.message;
          }
        }
        break;
    }
  }

  // agy 的 result.usage 是整段会话累计值，不能当本轮用量。只有 step_update.usage
  // 才是单步增量：按 step_index 保存每一步的最新 usage，再求和得到本轮用量。
  // input_tokens 不含缓存命中，按 session.totalUsage 口径把 cache_read_tokens 并入 inputTokens。
  function accumulateAgyStepUsage(entry, step) {
    if (!(entry.agyStepUsageByStep instanceof Map)) entry.agyStepUsageByStep = new Map();
    const key = step.step_index != null ? String(step.step_index) : `anon:${entry.agyStepUsageByStep.size + 1}`;
    const usage = step.usage || {};
    const cached = Number(usage.cache_read_tokens) || 0;
    entry.agyStepUsageByStep.set(key, {
      inputTokens: (Number(usage.input_tokens) || 0) + cached,
      cachedInputTokens: cached,
      outputTokens: Number(usage.output_tokens) || 0,
    });
    const turnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    for (const item of entry.agyStepUsageByStep.values()) {
      turnUsage.inputTokens += item.inputTokens;
      turnUsage.cachedInputTokens += item.cachedInputTokens;
      turnUsage.outputTokens += item.outputTokens;
    }
    entry.agyStepUsage = turnUsage;
    entry.lastUsage = turnUsageToRaw(turnUsage);
    entry.usageSource = 'agy_step_usage';
  }

  /**
   * 归一化 Antigravity (`agy`) stream-json 事件为 cc-web 统一事件。
   *
   * 映射：
   *   init → 持久化 agyConversationId
   *   step_update (agent_response) → text_delta + appendFullText
   *   step_update (tool ACTIVE/DONE) → tool_start / tool_end（以 step_index 合成稳定 ID）
   *   step_update.usage → 按步累加为本轮用量（result.usage 是会话累计值，不使用）
   *   result → 兜底回填正文与异常捕获、持久化本轮用量
   */
  function processAgyEvent(entry, event, sessionId) {
    if (!event || !event.event) return;

    switch (event.event) {
      case 'init': {
        const convId = event.conversation_id;
        if (!convId) break;
        if (entry.recoveryReplay) {
          entry.recoveredRuntimeSessionId = entry.recoveredRuntimeSessionId || convId;
        } else {
          const session = loadSession(sessionId);
          if (session && (!entry.agyFreshContext || !getRuntimeSessionId(session))) {
            setRuntimeSessionId(session, convId);
            saveSession(session);
          }
        }
        break;
      }

      case 'step_update': {
        const step = event.step_update;
        if (!step) break;
        // agy 的 result.usage 是整段会话累计值，只有 step_update.usage 才是单步增量。
        // 按 step_index 去重累加，得到本轮真实用量。
        if (step.usage && typeof step.usage === 'object') {
          accumulateAgyStepUsage(entry, step);
          const stepContextTokens = extractAgyStepContextTokens(step);
          if (stepContextTokens !== null && entry.contextGuard) {
            entry.contextGuard.liveUsageTokens = stepContextTokens;
            if (!entry.recoveryReplay) {
              onContextCheckCallback?.(sessionId, entry, 'agy_step_usage');
            }
          }
        }
        if (step.step_type === 'agent_response') {
          if (typeof step.text_delta === 'string' && step.text_delta) {
            appendRuntimeTextSegment(entry, step.text_delta);
            appendFullText(entry, step.text_delta);
            wsSend(entry.ws, { type: 'text_delta', text: step.text_delta }, true);
          }
          break;
        }
        if (step.step_type === 'tool') {
          if (!entry.agySeenToolSteps) entry.agySeenToolSteps = new Set();
          const stepIdx = step.step_index != null ? step.step_index : (entry.toolCalls.length + 1);
          const toolUseId = `agy_step_${stepIdx}`;
          const toolName = step.tool_name || step.tool_info?.name || 'Tool';
          const rawParams = step.tool_info?.parameters ?? step.tool_info?.input ?? null;
          const sanitizedInput = rawParams != null ? sanitizeToolInput(toolName, rawParams) : null;
          const toolKind = toolName === 'run_command' ? 'command_execution' : null;
          const commandSubtitle = toolKind
            ? String(rawParams?.CommandLine || rawParams?.command || '').trim()
            : '';
          const toolMeta = (toolKind && commandSubtitle) ? { subtitle: commandSubtitle } : null;

          if (!entry.agySeenToolSteps.has(toolUseId)) {
            entry.agySeenToolSteps.add(toolUseId);
            const tc = {
              name: toolName,
              id: toolUseId,
              input: sanitizedInput,
              ...(toolKind ? { kind: toolKind } : {}),
              ...(toolMeta ? { meta: toolMeta } : {}),
              done: false,
            };
            appendRuntimeToolSegment(entry, tc);
            if (entry.toolCalls.length < MAX_TOOL_CALLS) entry.toolCalls.push(tc);
            else entry.toolCallsTruncated = true;
            wsSend(entry.ws, {
              type: 'tool_start',
              name: toolName,
              toolUseId,
              input: sanitizedInput,
              ...(toolKind ? { kind: toolKind } : {}),
              ...(toolMeta ? { meta: toolMeta } : {}),
            });
          }

          if (step.state === 'DONE' || step.state === 'ERROR' || step.state === 'CANCELLED') {
            const rawOutput = step.tool_info?.output ?? step.tool_info?.error ?? '';
            const resultText = (typeof rawOutput === 'string' ? rawOutput : (JSON.stringify(rawOutput) ?? '')).slice(0, 2000);
            const tc = entry.toolCalls.find((t) => t.id === toolUseId);
            if (tc) {
              tc.done = true;
              tc.result = resultText;
            }
            wsSend(entry.ws, {
              type: 'tool_end',
              toolUseId,
              result: resultText,
              ...(tc?.kind ? { kind: tc.kind } : {}),
              ...(tc?.meta ? { meta: tc.meta } : {}),
            });
          }
        }
        break;
      }

      case 'result': {
        const res = event.result || {};
        // agy 的 result.duration_seconds 是从会话创建起累计的时长，不是本轮耗时；
        // 本轮速度改用进程侧记录的起止墙钟（见 completedTurnStats 的 process_wall_time）。
        if (!entry.recoveryReplay) {
          if (!entry.turnStartedAtMs) entry.turnStartedAtMs = entry.startedAtMs || Date.now();
          entry.turnEndedAtMs = Date.now();
        }
        if (res.conversation_id) {
          if (entry.recoveryReplay) {
            entry.recoveredRuntimeSessionId = entry.recoveredRuntimeSessionId || res.conversation_id;
          } else {
            const session = loadSession(sessionId);
            if (session && !getRuntimeSessionId(session)) {
              setRuntimeSessionId(session, res.conversation_id);
              saveSession(session);
            }
          }
        }
        if (typeof res.response === 'string' && res.response && !String(entry.fullText || '').trim()) {
          appendRuntimeTextSegment(entry, res.response);
          appendFullText(entry, res.response);
          wsSend(entry.ws, { type: 'text_delta', text: res.response }, true);
        }
        if ((res.status && res.status !== 'SUCCESS') || res.error || res.finished_reason === 'error') {
          entry.lastError = res.error?.message || res.error || `Antigravity 返回异常状态: ${res.status || res.finished_reason}`;
        }
        // result.usage 是整段会话累计值，不能作为本轮用量；本轮用量已从
        // step_update.usage 按步累加得到。
        const stepUsage = entry.agyStepUsage;
        if (!entry.recoveryReplay && stepUsage) {
          const session = loadSession(sessionId);
          if (session) {
            const countedIds = Array.isArray(session.agyCountedRunIds) ? session.agyCountedRunIds : [];
            if (!entry.runId || !countedIds.includes(entry.runId)) {
              const prev = session.totalUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
              session.totalUsage = {
                inputTokens: (prev.inputTokens || 0) + stepUsage.inputTokens,
                cachedInputTokens: (prev.cachedInputTokens || 0) + stepUsage.cachedInputTokens,
                outputTokens: (prev.outputTokens || 0) + stepUsage.outputTokens,
              };
              if (entry.runId) {
                session.agyCountedRunIds = [...countedIds.slice(-31), entry.runId];
              }
              saveSession(session);
            }
            wsSend(entry.ws, { type: 'usage', totalUsage: session.totalUsage }, true);
          }
        }
        break;
      }
    }
  }

  /**
   * 按 entry.agent 分派到对应运行时事件处理器。
   *
   * @param {object} entry
   * @param {object} event
   * @param {string} sessionId
   */
  function processRuntimeEvent(entry, event, sessionId) {
    switch (entry.agent) {
      case 'codex':
        processCodexEvent(entry, event, sessionId);
        break;
      case 'agy':
        processAgyEvent(entry, event, sessionId);
        break;
      case 'claude':
      default:
        processClaudeEvent(entry, event, sessionId);
        break;
    }
  }

  return {
    sanitizeAgentChildEnv,
    buildClaudeSpawnSpec,
    buildCodexSpawnSpec,
    buildAgySpawnSpec,
    processClaudeEvent,
    processCodexEvent,
    processAgyEvent,
    processRuntimeEvent,
  };
}

module.exports = { createAgentRuntime };
