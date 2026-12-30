/**
 * cc-web 前端客户端（约 5175 行，单文件 IIFE）。
 *
 * 顶层组织（区间为近似值，随重构漂移）：
 *   1-141     常量 + 全局状态 + DOM 缓存
 *   160-634   主题 / 通知子页 / Dev 子页（GitHub repos + SSH hosts）
 *   636-798   session LRU 缓存
 *   799-1043  附件与图片上传
 *   1044-1448 agent/session 视图切换 + marked/hljs 配置
 *   1449-1870 socket 通信 + handleServerMessage（无 default）
 *   1870-2500 流式渲染（flushRender / renderMarkdown / createMsgElement）
 *             + tool 渲染（command_execution/reasoning/file_change/mcp_tool_call/AskUserQuestion 分流）
 *   2500-2700 Goal 状态机 + 系统消息 + 错误
 *   2700-2960 session 列表 + 侧栏手势
 *   2960-3140 斜杠菜单 + Model/Mode picker
 *   3140-3220 sendMessage
 *   3691-4453 设置面板（含模板编辑 / Codex Profile / Claude 本地配置 modal）
 *   4659-5100 新建会话 modal + Native/Codex 导入 modal
 *
 * 协议契约：服务端→客户端消息统一在 handleServerMessage 处理；
 * 客户端→服务端消息见 server.js switch + auth 分支。
 * 详见 docs/PROTOCOL.md。
 *
 * 安全注意：renderMarkdown 经 DOMPurify sanitize + decorateCodeBlocks DOM API 注入受信任 UI。
 * 详细架构与契约见 docs/。
 */
// === CC-Web Frontend ===
(function () {
  'use strict';

  const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  const RENDER_DEBOUNCE = 100;
  const LLMPROXY_USAGE_REFRESH_INTERVAL = 20 * 60 * 1000;
  const PAGE_TITLE_SUFFIX = 'CC-Web';
  const DEFAULT_SESSION_TITLE = '新会话';

  const SLASH_COMMANDS = [
    { cmd: '/clear', desc: '清除当前会话' },
    { cmd: '/model', desc: '查看/切换模型（含思考强度）' },
    { cmd: '/effort', desc: '查看/切换思考强度' },
    { cmd: '/mode', desc: '查看/切换权限模式' },
    { cmd: '/cost', desc: '查看会话费用' },
    { cmd: '/compact', desc: '压缩上下文' },
    { cmd: '/init', desc: '生成/更新 Agent 指南文件' },
    { cmd: '/goal', desc: '建立并持续维护目标' },
    { cmd: '/loop', desc: '定期执行提示（如 /loop 10m 检查状态）' },
    { cmd: '/github', desc: 'GitHub 操作（读取开发者配置后执行）' },
    { cmd: '/ssh', desc: 'SSH 远程操作（读取开发者配置后执行）' },
    { cmd: '/cf', desc: 'Cloudflare API 操作（读取开发者配置后执行）' },
    { cmd: '/help', desc: '显示帮助' },
  ];

  const MODE_LABELS = {
    default: '默认',
    plan: 'Plan',
    yolo: 'YOLO',
  };

  const AGENT_LABELS = {
    claude: 'Claude',
    codex: 'Codex',
    agy: 'Antigravity',
  };

  const DEFAULT_AGENT = 'claude';
  const SESSION_CACHE_LIMIT = 4;
  const SESSION_CACHE_MAX_WEIGHT = 1_500_000;
  const SIDEBAR_SWIPE_TRIGGER = 72;
  const SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT = 42;

  // 网关不可用时的兜底候选。正常情况下由服务端 model_options 动态覆盖。
  const MODEL_OPTIONS = [
    { value: 'opus', label: 'Opus', desc: '最强大，1M 上下文' },
    { value: 'sonnet', label: 'Sonnet', desc: '平衡性能，1M 上下文' },
    { value: 'haiku', label: 'Haiku', desc: '最快速，适合简单任务' },
  ];

  // claude CLI --effort 的合法取值（服务端会用 CLI 权威列表覆盖）
  const EFFORT_OPTIONS = [
    { value: 'default', label: '默认', desc: '清除设置，不传 --effort，由 CLI 决定' },
    { value: 'low', label: 'low', desc: '最省 token，适合简单改动' },
    { value: 'medium', label: 'medium', desc: '中等推理强度' },
    { value: 'high', label: 'high', desc: '较强推理，日常复杂任务' },
    { value: 'xhigh', label: 'xhigh', desc: '更强推理，跨文件重构/排障' },
    { value: 'max', label: 'max', desc: '最强推理，最慢最贵' },
  ];

  // agy 没有 max，档位必须落在模型 ID 后缀里，因此不提供「默认（不传）」这一项。
  const AGY_EFFORT_OPTIONS = [
    { value: 'low', label: 'low', desc: '最省 token，适合简单改动' },
    { value: 'medium', label: 'medium', desc: '中等推理强度（agy 默认档）' },
    { value: 'high', label: 'high', desc: '较强推理，日常复杂任务' },
    { value: 'xhigh', label: 'xhigh', desc: '最强推理，跨文件重构/排障' },
  ];

  const MODE_PICKER_OPTIONS = [
    { value: 'yolo', label: 'YOLO', desc: '跳过所有权限检查' },
    { value: 'plan', label: 'Plan', desc: '执行前需确认计划' },
    { value: 'default', label: '默认', desc: '标准权限审批' },
  ];

  const THEME_OPTIONS = [
    {
      value: 'washi',
      label: 'Washi Warm',
      desc: '暖纸色与朱砂点缀，保留当前熟悉的 CC-Web 气质。',
      swatches: ['#faf6f0', '#f2ebe2', '#c0553a', '#5d8a54'],
    },
    {
      value: 'coolvibe',
      label: 'CoolVibe Light',
      desc: '保留 CoolVibe 的青色科技感，但改成更干净的浅色工作台。',
      swatches: ['#f7fbfc', '#eef7f9', '#0891b2', '#ffffff'],
    },
    {
      value: 'editorial',
      label: 'Editorial Sand',
      desc: '更明亮的留白和更克制的棕色强调，像编辑台一样安静。',
      swatches: ['#f6f1e8', '#efe8dc', '#8b5e3c', '#2f4b45'],
    },
  ];

  const SEND_SHORTCUT_STORAGE_KEY = 'cc-web-send-shortcut';
  const COMPOSER_DRAFTS_STORAGE_KEY = 'cc-web-composer-drafts';
  const SEND_SHORTCUT_OPTIONS = [
    { value: 'enter', label: 'Enter 发送（Shift+Enter 换行）', summary: 'Enter 发送' },
    { value: 'ctrl-enter', label: 'Ctrl+Enter 发送（Enter 换行）', summary: 'Ctrl+Enter 发送' },
  ];

  // --- State ---
  let ws = null;
  let authToken = localStorage.getItem('cc-web-token');
  let currentSessionId = null;
  let sessions = [];
  let groups = []; // [{ id, name }] 分组列表（服务端 group_list 同步）
  // 收起的分组（含 ''=未分组）：localStorage 记忆，点击组头切换
  const COLLAPSED_GROUPS_KEY = 'cc-web-collapsed-groups';
  let collapsedGroups = new Set(JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_KEY) || '[]'));
  // 侧栏定位标记：只在「切回本标签页 / 打开或切换会话」时置位，由下一次
  // renderSessionList 消费。普通 session_list 刷新（任务完成、改名、归组）
  // 不碰滚动位置，避免用户正在翻列表时被拽回当前会话。
  let pendingSidebarReveal = false;
  function toggleGroupCollapse(groupKey) {
    if (collapsedGroups.has(groupKey)) collapsedGroups.delete(groupKey);
    else collapsedGroups.add(groupKey);
    localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...collapsedGroups]));
    renderSessionList();
  }
  let sessionCache = new Map();
  let isGenerating = false;
  // 本页最近一次发送的请求 id。busy 回包带回同一个 id 时，才能确定被拒的是
  // 这次尝试，从而只收掉它自己的生成态，不影响同会话里另一条仍在跑的请求。
  let activeTurnRequestId = '';
  // 本页刚发出、还没收到任何回执的请求 id。它和 activeTurnRequestId 分开记：
  // 弱缓存打开会话时，服务端快照可能先把 activeTurnRequestId 改成正在观察的
  // 另一轮；busy 回执仍要按这个 id 认出「本页这次被拒的请求」。
  let localPendingRequestId = '';
  let localPendingRequestSessionId = '';
  // 当前这一轮是哪个入口发出的、发往哪个会话：busy 回执要按来源归还
  // （队列项放回队列，输入框发送的退回输入框），不能一律写进输入框覆盖草稿。
  let activeTurnContext = null;
  let clientRequestSeq = 0;

  function newClientRequestId() {
    clientRequestSeq += 1;
    return `req-${Date.now()}-${clientRequestSeq}`;
  }
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let pendingText = '';
  let renderTimer = null;
  let renderPendingHidden = false;  // 标签隐藏期间被跳过的流式渲染，转回前台补一次
  let renderPendingResize = false;  // 拖会话列宽度期间被跳过的流式渲染，松手时补一次
  let scrollBottomRaf = 0;          // scrollToBottom 的 rAF 去重句柄
  let activeToolCalls = new Map();
  // Claude 回合内交互请求（AskUserQuestion / 权限确认）：requestId → 服务端下发的请求
  const pendingInteractions = new Map();
  const submittingInteractions = new Set();
  let renderedInteractionId = '';
  let streamingSegments = [];
  const TOOL_FOLD_AT = 2;
  let pendingBackgroundTasks = [];  // 本轮出现过的 run_in_background 调用（收尾时补状态条）
  let cmdMenuIndex = -1;
  let currentMode = 'yolo';
  let currentModel = 'opus';
  // /goal awareness (B+)
  const sessionGoalState = new Map(); // sessionId -> { active, turns, lastFeedback }
  const SESSION_GOAL_STATE_CAP = 100;
  let pendingGoalForNewSession = null;
  let pendingGoalRequestId = null;
  let currentEffort = '';
  // 输入框历史回溯（↑/↓）。promptHistoryIndex < 0 表示不在回溯态，此时 ↑ 只在输入框为空时接管。
  let promptHistory = [];
  let promptHistoryIndex = -1;
  const PROMPT_HISTORY_CAP = 200;
  // 会话内搜索（Ctrl+F）。searchHits 是按文档序排好的 <mark> 元素，searchIndex < 0 表示无当前项。
  let searchHits = [];
  let searchIndex = -1;
  let searchTerm = '';
  let searchRescanTimer = null;
  let searchInputTimer = null;
  const SEARCH_HIT_CAP = 2000;
  const SEARCH_INPUT_DEBOUNCE = 120;
  // 服务端推送的网关可用模型 / effort 列表，null 表示尚未拿到
  let modelCatalog = null;
  let modelCatalogRequestSeq = 0;
  let agyModelsQueried = false;
  // 优先恢复本标签页自己的选择：sessionStorage 按标签页隔离、刷新不丢、关页才清空，
  // 刷新后不被其他标签页的切换带偏；新开标签页没有本页记录时回退到 localStorage 的全局最后一次选择。
  let currentAgent = normalizeAgent(sessionStorage.getItem('cc-web-agent') || localStorage.getItem('cc-web-agent'));
  const SESSION_OVERVIEW_FAVORITES_KEY = 'cc-web-session-overview-favorites';
  function loadSessionOverviewFavorites() {
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_OVERVIEW_FAVORITES_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === 'string' && id) : []);
    } catch {
      return new Set();
    }
  }
  let sessionOverviewFavorites = loadSessionOverviewFavorites();
  const SESSION_OVERVIEW_COLLAPSED_GROUPS_KEY = 'cc-web-session-overview-collapsed-groups';
  function loadSessionOverviewCollapsedGroups() {
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_OVERVIEW_COLLAPSED_GROUPS_KEY) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter((key) => typeof key === 'string' && key) : []);
    } catch {
      return new Set();
    }
  }
  let sessionOverviewCollapsedGroups = loadSessionOverviewCollapsedGroups();
  let sessionOverviewOpen = false;
  let sessionOverviewHistoryEntry = false;
  let sessionTitleAuditHistoryEntry = false;
  let sessionOverviewAgent = 'all';
  let sessionOverviewStatus = 'all';
  let sessionOverviewQuery = '';
  let sessionOverviewRegex = false;
  let sessionOverviewBodySearch = false;
  let sessionOverviewBodyResults = new Map();
  let sessionOverviewBodyTimer = null;
  let sessionOverviewBodyRequestId = 0;
  let sessionOverviewBodyLoading = false;
  let sessionOverviewBodyError = '';
  let sessionTitleAuditCandidates = [];
  let sessionTitleAuditLoading = false;
  let currentTheme = (document.documentElement.dataset.theme || localStorage.getItem('cc-web-theme') || 'washi');
  let sendShortcut = normalizeSendShortcut(localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY));
  let codexConfigCache = null;
  let loadedHistorySessionId = null;
  let activeSessionLoad = null;
  let sidebarSwipe = null;
  let sidebarCollapsed = localStorage.getItem('cc-web-sidebar-collapsed') === '1';
  let pendingAttachments = [];
  let uploadingAttachments = [];
  let composerDraftTimer = null;
  let pendingComposerDraftMigration = null;
  // 待发送队列只保存在当前标签页内，按会话隔离。普通任务结束前不会自动跨会话发送。
  const messageQueues = new Map();
  const pausedMessageQueues = new Map();
  const PENDING_NEW_SESSION_QUEUE = '__pending_new_session__';
  // 还没落成会话的创建请求（欢迎页首条消息、弹窗新建）按请求 id 登记：
  // 队列迁移、Goal 转移、是否发 detach_view、取消收尾都以它为准。
  // 只按 Agent 判断会让同一 Agent 的另一个创建请求接走前一个请求的队列/Goal。
  const pendingCreationRequests = new Map(); // requestId -> { agent, queueOwned }
  let creationRequestSeq = 0;
  const MESSAGE_QUEUE_CAP = 20;
  let queuedGenerationRestartSessionId = null;
  let loginPasswordValue = ''; // store login password for force-change flow
  let currentCwd = null;
  // 服务端的 home 绝对路径，用于把 cwd 正确缩成 ~/ 开头（由 session_list 下发）
  let currentHomeDir = '';
  // 当前会话的会话级 Codex 网关原始值（空表示未单独指定，展示口径见 updateGatewayBadge）
  let currentCodexGateway = '';
  let currentClaudeMode = 'local';
  const GATEWAY_OPTIONS = [
    ['direct-apirouter', 'apirouter'],
    ['direct-llmproxy', 'llmproxy'],
    ['direct-mm_magpie', 'mm_magpie'],
  ];
  const GATEWAY_LABELS = Object.fromEntries(GATEWAY_OPTIONS);
  const GATEWAY_ALIASES = {
    apirouter: 'direct-apirouter',
    localproxy: 'direct-apirouter',
    'proxy-apirouter': 'direct-apirouter',
    'proxy-llmproxy': 'direct-llmproxy',
    'proxy-mm_magpie': 'direct-mm_magpie',
  };
  // agy 的空字符串/该哨兵值表示「不绑定网关」，交给 CLI 读 ~/.agents/antigravity.env
  // 或团队默认配置；其余 agent 仍必须有明确路由。
  const CLI_DEFAULT_GATEWAY = 'cli-default';
  const DEFAULT_NEW_SESSION_GATEWAYS = {
    claude: 'direct-llmproxy',
    codex: 'direct-llmproxy',
    agy: '',
  };
  function normalizeGateway(value) {
    const raw = String(value || '').trim();
    const gatewayId = Object.prototype.hasOwnProperty.call(GATEWAY_LABELS, raw)
      ? raw : (GATEWAY_ALIASES[raw] || 'direct-apirouter');
    return gatewayId;
  }
  function defaultNewSessionGateway(agent) {
    // agy 的默认值是空字符串，不能用 || 兜底成 direct-apirouter。
    return Object.prototype.hasOwnProperty.call(DEFAULT_NEW_SESSION_GATEWAYS, agent)
      ? DEFAULT_NEW_SESSION_GATEWAYS[agent]
      : 'direct-apirouter';
  }
  function normalizeGatewayForAgent(agent, value) {
    const raw = String(value || '').trim();
    const targetAgent = normalizeAgent(agent);
    if (targetAgent === 'agy' && (!raw || raw === CLI_DEFAULT_GATEWAY)) return CLI_DEFAULT_GATEWAY;
    const normalized = normalizeGateway(raw);
    if (targetAgent !== 'agy') return normalized;
    return normalized.startsWith('proxy-') ? `direct-${normalized.slice(6)}` : normalized;
  }
  function gatewayOptionsHtml(selected, agent = currentAgent) {
    const targetAgent = normalizeAgent(agent);
    const active = normalizeGatewayForAgent(targetAgent, selected);
    const options = targetAgent === 'agy'
      ? [[CLI_DEFAULT_GATEWAY, 'CLI / 默认配置'], ...GATEWAY_OPTIONS]
      : GATEWAY_OPTIONS;
    return options.map(([value, label]) =>
      `<option value="${value}"${value === active ? ' selected' : ''}>${label}</option>`).join('');
  }
  let currentSessionRunning = false;
  // 最近一条已乐观渲染、但可能被 Claude transcript 预检拦下的消息。选择恢复时
  // 保留气泡；取消发送时恢复输入框和附件，避免 UI 看起来已经发送。
  let pendingClaudeRecoveryUi = null;
  // 当前打开的恢复弹窗所属 token：同一 token 在别的页面被恢复或取消时，
  // 服务端广播 settled，本页据此关闭弹窗而不是把内容退回草稿。
  let activeClaudeRecovery = null;
  let skipDeleteConfirm = localStorage.getItem('cc-web-skip-delete-confirm') === '1';
  let pendingInitialSessionLoad = false;
  // 区分首次 auth 成功 vs WS 重连后的 auth 成功：
  // 仅首次才触发整区会话加载 + scrollToBottom，避免重连打断用户阅读
  let hasInitialAuthCompleted = false;
  // 用户是否停在消息区底部，决定流式输出要不要跟随滚动。只在真正发生滚动时更新
  // （见 messagesDiv 的 scroll 监听）：内容增高本身不触发 scroll 事件，所以上翻
  // 阅读期间该标志保持 false，新的 delta / tool 卡片不会把视口拽回底部。
  let stickToBottom = true;
  // 用户是否正在「往上翻阅读」。由输入事件（滚轮 / 触控板 / 手指 / 拖滑块）当场置位，
  // 不靠 scroll 事件推断：补历史的那批定时任务可能抢在滚动事件派发之前跑完，那时
  // stickToBottom 还是 true，会把视口钉回底部（4059 条的会话实测 269/278 帧被钉回）。
  // 输入事件早于定时任务，没有这个竞态。
  let userReadingUp = false;

  // --- DOM ---
  const $ = (sel) => document.querySelector(sel);
  const loginOverlay = $('#login-overlay');
  const loginForm = $('#login-form');
  const loginPassword = $('#login-password');
  const loginError = $('#login-error');
  const app = $('#app');
  const sessionLoadingOverlay = $('#session-loading-overlay');
  const sessionLoadingLabel = $('#session-loading-label');
  const sidebar = $('#sidebar');
  const sidebarOverlay = $('#sidebar-overlay');
  const menuBtn = $('#menu-btn');
  const sidebarCollapseBtn = $('#sidebar-collapse-btn');
  const chatMain = document.querySelector('.chat-main');
  const newChatSplit = sidebar.querySelector('.new-chat-split');
  const newChatBtn = $('#new-chat-btn');
  const newChatArrow = $('#new-chat-arrow');
  const newChatDropdown = $('#new-chat-dropdown');
  const importSessionBtn = $('#import-session-btn');
  const sessionOverviewBtn = $('#session-overview-btn');
  const sessionOverviewEntryCount = $('#session-overview-entry-count');
  const sessionOverviewTitleAuditBtn = $('#session-overview-title-audit');
  const sessionTitleAudit = $('#session-title-audit');
  const sessionTitleAuditClose = $('#session-title-audit-close');
  const sessionTitleAuditCancel = $('#session-title-audit-cancel');
  const sessionTitleAuditApply = $('#session-title-audit-apply');
  const sessionTitleAuditStatus = $('#session-title-audit-status');
  const sessionTitleAuditList = $('#session-title-audit-list');
  const sessionList = $('#session-list');
  const addGroupBtn = $('#add-group-btn');
  const chatTitle = $('#chat-title');
  const chatAgentBtn = $('#chat-agent-btn');
  const chatAgentMenu = $('#chat-agent-menu');
  const chatRuntimeState = $('#chat-runtime-state');
  const chatCwd = $('#chat-cwd');
  const chatGateway = $('#chat-gateway');
  const chatGatewayAnchor = $('#chat-gateway-anchor');
  const chatGatewayMenu = $('#chat-gateway-menu');
  const llmproxyUsage = $('#llmproxy-usage');
  const llmproxyUsageMeter = $('.llmproxy-usage-meter');
  const llmproxyUsageAmount = $('#llmproxy-usage-amount');
  const llmproxyUsageRemaining = $('#llmproxy-usage-remaining');
  const llmproxyUsagePercent = $('#llmproxy-usage-percent');
  const llmproxyUsageFill = $('#llmproxy-usage-fill');
  const llmproxyUsageDetails = $('#llmproxy-usage-details');
  const llmproxyUsageToday = $('#llmproxy-usage-today');
  const llmproxyUsageMonth = $('#llmproxy-usage-month');
  const llmproxyUsageHistory = $('#llmproxy-usage-history');
  const llmproxyUsageTodayHighTier = $('#llmproxy-usage-today-high-tier');
  const llmproxyUsageMonthHighTier = $('#llmproxy-usage-month-high-tier');
  const llmproxyUsageMonthStart = $('#llmproxy-usage-month-start');
  const llmproxyUsageHistoryHighTier = $('#llmproxy-usage-history-high-tier');
  const llmproxyUsageTodayModels = $('#llmproxy-usage-today-models');
  const llmproxyUsageMonthModels = $('#llmproxy-usage-month-models');
  const llmproxyUsageHistoryModels = $('#llmproxy-usage-history-models');
  const llmproxyUsageUpdated = $('#llmproxy-usage-updated');
  const llmproxyUsageRefresh = $('#llmproxy-usage-refresh');
  const apirouterUsage = $('#apirouter-usage');
  const apirouterUsageMeter = $('#apirouter-usage .llmproxy-usage-meter');
  const apirouterUsageAmount = $('#apirouter-usage-amount');
  const apirouterUsageRemaining = $('#apirouter-usage-remaining');
  const apirouterUsagePercent = $('#apirouter-usage-percent');
  const apirouterUsageFill = $('#apirouter-usage-fill');
  const apirouterUsagePlan = $('#apirouter-usage-plan');
  const apirouterUsageWallet = $('#apirouter-usage-wallet');
  const apirouterUsageKey = $('#apirouter-usage-key');
  const apirouterUsageTodayGroup = $('#apirouter-usage-today-group');
  const apirouterUsageToday = $('#apirouter-usage-today');
  const apirouterUsageTodayNote = $('#apirouter-usage-today-note');
  const apirouterUsageTodayModels = $('#apirouter-usage-today-models');
  const apirouterUsage3dGroup = $('#apirouter-usage-3d-group');
  const apirouterUsage3d = $('#apirouter-usage-3d');
  const apirouterUsage3dNote = $('#apirouter-usage-3d-note');
  const apirouterUsage3dModels = $('#apirouter-usage-3d-models');
  const apirouterUsage7dGroup = $('#apirouter-usage-7d-group');
  const apirouterUsage7d = $('#apirouter-usage-7d');
  const apirouterUsage7dNote = $('#apirouter-usage-7d-note');
  const apirouterUsage7dModels = $('#apirouter-usage-7d-models');
  const apirouterUsageUpdated = $('#apirouter-usage-updated');
  const apirouterUsageRefresh = $('#apirouter-usage-refresh');
  let llmproxyUsageHasData = false;
  let apirouterUsageHasData = false;
  const chatModelState = $('#chat-model-state');
  const costDisplay = $('#cost-display');
  const turnStatsEl = $('#turn-stats');
  const turnCacheHitEl = $('#turn-cache-hit');
  const turnOutputSpeedEl = $('#turn-output-speed');
  const turnContextItemEl = $('#turn-context-item');
  const turnContextUsageEl = $('#turn-context-usage');
  const messageQueueEl = $('#message-queue');
  const attachmentTray = $('#attachment-tray');
  const imageUploadInput = $('#image-upload-input');
  const attachBtn = $('#attach-btn');
  const messagesDiv = $('#messages');
  const msgInput = $('#msg-input');
  const inputWrapper = msgInput.closest('.input-wrapper');
  const sendBtn = $('#send-btn');
  const abortBtn = $('#abort-btn');
  const cmdMenu = $('#cmd-menu');
  const modeSelect = $('#mode-select');
  const searchBar = $('#msg-search');
  const searchInput = $('#msg-search-input');
  const searchCount = $('#msg-search-count');
  const searchIncludeTools = $('#msg-search-include-tools');
  const searchCaseSensitive = $('#msg-search-case-sensitive');
  const searchWholeWord = $('#msg-search-whole-word');
  const sessionOverview = $('#session-overview');
  const sessionOverviewSearch = $('#session-overview-search');
  const sessionOverviewBodyToggle = $('#session-overview-body-search');
  const sessionOverviewRegexToggle = $('#session-overview-regex');
  const sessionOverviewMatchCount = $('#session-overview-match-count');
  const sessionOverviewFocus = $('#session-overview-focus');
  const sessionOverviewList = $('#session-overview-list');
  const filePreviewDrawer = $('#file-preview-drawer');
  const fpResizer = $('#fp-resizer');
  const fpBackBtn = $('#fp-back-btn');
  const fpForwardBtn = $('#fp-forward-btn');
  const fpFilename = $('#fp-filename');
  const fpLineBadge = $('#fp-line-badge');
  const fpFilepath = $('#fp-filepath');
  const fpCopyPathBtn = $('#fp-copy-path-btn');
  const fpWideBtn = $('#fp-wide-btn');
  const fpCloseBtn = $('#fp-close-btn');
  const fpViewSwitch = $('#fp-view-switch');
  const fpWrapBtn = $('#fp-wrap-btn');
  const fpGotoForm = $('#fp-goto-form');
  const fpGotoInput = $('#fp-goto-input');
  const fpMetaInfo = $('#fp-meta-info');
  const fpCopyContentBtn = $('#fp-copy-content-btn');
  const fpBanner = $('#fp-banner');
  const fpBody = $('#fp-body');

  // --- Viewport height fix for mobile browsers ---
  function setVH() {
    document.documentElement.style.setProperty('--vh', `${window.innerHeight * 0.01}px`);
  }
  setVH();
  window.addEventListener('resize', setVH);
  window.addEventListener('orientationchange', () => setTimeout(setVH, 100));

  function buildWelcomeMarkup(agent) {
    const label = AGENT_LABELS[agent] || AGENT_LABELS.claude;
    return `<div class="welcome-msg"><div class="welcome-icon">✿</div><h3>欢迎使用 CC-Web</h3><p>开始与 ${label} 对话</p></div>`;
  }

  function normalizeAgent(agent) {
    return AGENT_LABELS[agent] ? agent : DEFAULT_AGENT;
  }

  function normalizeTheme(theme) {
    return THEME_OPTIONS.some((item) => item.value === theme) ? theme : 'washi';
  }

  function normalizeSendShortcut(shortcut) {
    return SEND_SHORTCUT_OPTIONS.some((item) => item.value === shortcut) ? shortcut : 'enter';
  }

  function getThemeOption(theme) {
    return THEME_OPTIONS.find((item) => item.value === normalizeTheme(theme)) || THEME_OPTIONS[0];
  }

  function getSendShortcutOption(shortcut) {
    return SEND_SHORTCUT_OPTIONS.find((item) => item.value === normalizeSendShortcut(shortcut)) || SEND_SHORTCUT_OPTIONS[0];
  }

  function refreshThemeSummaries() {
    const label = getThemeOption(currentTheme).label;
    document.querySelectorAll('[data-theme-summary]').forEach((node) => {
      node.textContent = label;
    });
  }

  function applyTheme(theme) {
    currentTheme = normalizeTheme(theme);
    document.documentElement.dataset.theme = currentTheme;
    localStorage.setItem('cc-web-theme', currentTheme);
    refreshThemeSummaries();
  }

  function refreshSendShortcutSummaries() {
    const label = getSendShortcutOption(sendShortcut).summary;
    document.querySelectorAll('[data-send-shortcut-summary]').forEach((node) => {
      node.textContent = label;
    });
  }

  function applySendShortcut(shortcut) {
    sendShortcut = normalizeSendShortcut(shortcut);
    localStorage.setItem(SEND_SHORTCUT_STORAGE_KEY, sendShortcut);
    refreshSendShortcutSummaries();
  }

  function buildThemePickerHtml(options = {}) {
    const { showSectionTitle = true } = options;
    return `
      ${showSectionTitle ? '<div class="settings-section-title">界面主题</div>' : ''}
      <div class="theme-grid">
        ${THEME_OPTIONS.map((theme) => `
          <button class="theme-card${theme.value === currentTheme ? ' active' : ''}" type="button" data-theme-value="${theme.value}">
            <div class="theme-card-preview">
              ${theme.swatches.map((color) => `<span class="theme-card-swatch" style="background:${color}"></span>`).join('')}
            </div>
            <div class="theme-card-title">${escapeHtml(theme.label)}</div>
            <div class="theme-card-desc">${escapeHtml(theme.desc)}</div>
          </button>
        `).join('')}
      </div>
    `;
  }

  function mountThemePicker(panel) {
    panel.querySelectorAll('[data-theme-value]').forEach((button) => {
      button.addEventListener('click', () => {
        applyTheme(button.dataset.themeValue);
        panel.querySelectorAll('[data-theme-value]').forEach((item) => {
          item.classList.toggle('active', item.dataset.themeValue === currentTheme);
        });
      });
    });
  }

  function buildThemeEntryHtml() {
    return `
      <div class="settings-section-title">外观</div>
      <button class="settings-nav-card" type="button" data-open-theme-page>
        <span class="settings-nav-card-main">
          <span class="settings-nav-card-title">外观与输入</span>
          <span class="settings-nav-card-meta">主题：<span data-theme-summary>${escapeHtml(getThemeOption(currentTheme).label)}</span> · <span data-send-shortcut-summary>${escapeHtml(getSendShortcutOption(sendShortcut).summary)}</span></span>
        </span>
        <span class="settings-nav-card-arrow" aria-hidden="true">›</span>
      </button>
    `;
  }

  function buildNotifyEntryHtml(config) {
    const provider = config?.provider || 'off';
    const providerLabel = PROVIDER_OPTIONS.find(o => o.value === provider)?.label || '关闭';
    const summaryOn = config?.summary?.enabled ? '摘要已启用' : '摘要关闭';
    const meta = provider === 'off' ? '未启用' : `${providerLabel} · ${summaryOn}`;
    return `
      <div class="settings-section-title">通知</div>
      <button class="settings-nav-card" type="button" data-open-notify-page>
        <span class="settings-nav-card-main">
          <span class="settings-nav-card-title">通知设置</span>
          <span class="settings-nav-card-meta" data-notify-summary>${escapeHtml(meta)}</span>
        </span>
        <span class="settings-nav-card-arrow" aria-hidden="true">›</span>
      </button>
    `;
  }

  function openNotifySubpage() {
    send({ type: 'get_notify_config' });

    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay settings-subpage-overlay';
    overlay.style.zIndex = '10001';

    const panel = document.createElement('div');
    panel.className = 'settings-panel settings-subpage-panel';
    panel.innerHTML = `
      <div class="settings-header settings-subpage-header">
        <button class="settings-back" type="button" aria-label="返回">‹</button>
        <div class="settings-subpage-copy">
          <div class="settings-subpage-kicker">Notification</div>
          <h3>通知设置</h3>
        </div>
      </div>
      <div class="settings-field">
        <label>通知方式</label>
        <select class="settings-select" id="notify-provider">
          ${PROVIDER_OPTIONS.map(o => `<option value="${o.value}">${escapeHtml(o.label)}</option>`).join('')}
        </select>
      </div>
      <div id="notify-fields"></div>
      <div id="notify-summary-area"></div>
      <div class="settings-actions">
        <button class="btn-test" id="notify-test-btn">测试</button>
        <button class="btn-save" id="notify-save-btn">保存</button>
      </div>
      <div class="settings-status" id="notify-status"></div>
    `;

    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    const providerSelect = panel.querySelector('#notify-provider');
    const fieldsDiv = panel.querySelector('#notify-fields');
    const summaryArea = panel.querySelector('#notify-summary-area');
    const statusDiv = panel.querySelector('#notify-status');
    const testBtn = panel.querySelector('#notify-test-btn');
    const saveBtn = panel.querySelector('#notify-save-btn');

    let currentNotifyConfig = null;

    function renderFields(provider) {
      renderNotifyFields(fieldsDiv, currentNotifyConfig, provider);
      if (summaryArea) {
        summaryArea.innerHTML = buildSummarySettingsHtml(currentNotifyConfig);
        bindSummarySettingsEvents(panel);
      }
    }

    function collectConfig() {
      return collectNotifyConfigFromPanel(panel, currentNotifyConfig, providerSelect.value);
    }

    function showStatus(msg, type) {
      statusDiv.textContent = msg;
      statusDiv.className = 'settings-status ' + (type || '');
    }

    function refreshParentSummary(config) {
      const provider = config?.provider || 'off';
      const providerLabel = PROVIDER_OPTIONS.find(o => o.value === provider)?.label || '关闭';
      const summaryOn = config?.summary?.enabled ? '摘要已启用' : '摘要关闭';
      const meta = provider === 'off' ? '未启用' : `${providerLabel} · ${summaryOn}`;
      document.querySelectorAll('[data-notify-summary]').forEach(el => { el.textContent = meta; });
    }

    const savedOnNotifyConfig = _onNotifyConfig;
    _onNotifyConfig = (config) => {
      currentNotifyConfig = config;
      providerSelect.value = config.provider || 'off';
      renderFields(config.provider || 'off');
      if (savedOnNotifyConfig) savedOnNotifyConfig(config);
    };

    const savedOnNotifyTestResult = _onNotifyTestResult;
    _onNotifyTestResult = (msg) => {
      showStatus(msg.message, msg.success ? 'success' : 'error');
      if (savedOnNotifyTestResult) savedOnNotifyTestResult(msg);
    };

    providerSelect.addEventListener('change', () => renderFields(providerSelect.value));

    testBtn.addEventListener('click', () => {
      const config = collectConfig();
      send({ type: 'save_notify_config', config });
      showStatus('正在发送测试消息...', '');
      send({ type: 'test_notify' });
    });

    saveBtn.addEventListener('click', () => {
      const config = collectConfig();
      send({ type: 'save_notify_config', config });
      refreshParentSummary(config);
      showStatus('已保存', 'success');
    });

    const closeSubpage = () => {
      _onNotifyConfig = savedOnNotifyConfig;
      _onNotifyTestResult = savedOnNotifyTestResult;
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    };

    panel.querySelector('.settings-back').addEventListener('click', closeSubpage);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSubpage(); });
  }

  function openDevSettingsSubpage() {
    send({ type: 'get_dev_config' });
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay settings-subpage-overlay';
    overlay.id = 'dev-settings-subpage';
    const panel = document.createElement('div');
    panel.className = 'settings-panel';
    panel.innerHTML = `
      <div class="settings-header">
        <h3>开发者设置</h3>
        <button class="settings-close" id="dev-close">&times;</button>
      </div>
      <div class="settings-section-title">GitHub</div>
      <div class="settings-field">
        <label>Token</label>
        <input type="text" id="dev-github-token" placeholder="ghp_..." value="">
      </div>
      <div id="dev-github-repos"></div>
      <div class="settings-actions" style="margin-top:0;gap:8px">
        <button class="btn-test" id="dev-repo-add" style="padding:4px 12px">+ 添加仓库</button>
      </div>
      <div class="settings-divider"></div>
      <div class="settings-section-title">SSH 主机</div>
      <div id="dev-ssh-hosts"></div>
      <div class="settings-actions" style="margin-top:0;gap:8px">
        <button class="btn-test" id="dev-host-add" style="padding:4px 12px">+ 添加主机</button>
      </div>
      <div class="settings-divider"></div>
      <div class="settings-section-title">Cloudflare</div>
      <div class="settings-field">
        <label>API Token</label>
        <input type="password" id="dev-cf-token" placeholder="已保存的 Token（输入新值以覆盖）" value="">
      </div>
      <div id="dev-cf-zones"></div>
      <div class="settings-actions" style="margin-top:0;gap:8px">
        <button class="btn-test" id="dev-zone-add" style="padding:4px 12px">+ 添加域名</button>
      </div>
      <div class="settings-divider"></div>
      <div class="settings-actions">
        <button class="btn-save" id="dev-save-btn">保存开发者配置</button>
      </div>
      <div class="settings-status" id="dev-status"></div>
    `;
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    const closeBtn = panel.querySelector('#dev-close');
    closeBtn.addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

    let editingRepos = [];
    let editingHosts = [];
    let editingZones = [];

    function renderRepos() {
      const container = panel.querySelector('#dev-github-repos');
      if (editingRepos.length === 0) {
        container.innerHTML = '<div class="settings-inline-note">暂无仓库</div>';
        return;
      }
      container.innerHTML = editingRepos.map((repo, i) => `
        <div class="settings-field" style="padding:8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <strong>${escapeHtml(repo.name || '未命名')}</strong>
            <div style="display:flex;gap:4px">
              <button class="btn-test" data-repo-edit="${i}" style="padding:2px 8px">编辑</button>
              <button class="btn-test" data-repo-del="${i}" style="padding:2px 8px">删除</button>
            </div>
          </div>
          <div style="font-size:0.85em;color:var(--text-secondary);margin-top:4px">${escapeHtml(repo.url || '')} · ${escapeHtml(repo.branch || 'main')}${repo.notes ? ' · ' + escapeHtml(repo.notes) : ''}</div>
        </div>
      `).join('');
      container.querySelectorAll('[data-repo-edit]').forEach(btn => {
        btn.addEventListener('click', () => openRepoEditModal(parseInt(btn.dataset.repoEdit)));
      });
      container.querySelectorAll('[data-repo-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.repoDel);
          editingRepos.splice(idx, 1);
          renderRepos();
        });
      });
    }

    function openRepoEditModal(index = -1) {
      const existing = index >= 0 ? editingRepos[index] : null;
      const draft = existing || { id: '', name: '', url: '', branch: 'main', notes: '' };
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10002';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '440px';
      modal.innerHTML = `
        <div class="settings-header">
          <h3>${existing ? '编辑仓库' : '添加仓库'}</h3>
          <button class="settings-close" id="repo-modal-close">&times;</button>
        </div>
        <div class="settings-field"><label>名称</label><input type="text" id="repo-name" placeholder="cc-web" value="${escapeHtml(draft.name)}"></div>
        <div class="settings-field"><label>URL</label><input type="text" id="repo-url" placeholder="https://github.com/user/repo" value="${escapeHtml(draft.url)}"></div>
        <div class="settings-field"><label>分支</label><input type="text" id="repo-branch" placeholder="main" value="${escapeHtml(draft.branch || 'main')}"></div>
        <div class="settings-field"><label>备注</label><input type="text" id="repo-notes" placeholder="说明" value="${escapeHtml(draft.notes || '')}"></div>
        <div class="settings-actions"><button class="btn-save" id="repo-modal-ok">确定</button></div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const closeModal = () => document.body.removeChild(modalOverlay);
      modal.querySelector('#repo-modal-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#repo-modal-ok').addEventListener('click', () => {
        const name = modal.querySelector('#repo-name').value.trim();
        const url = modal.querySelector('#repo-url').value.trim();
        if (!name || !url) { alert('请填写名称和 URL'); return; }
        const data = {
          id: draft.id || '',
          name,
          url,
          branch: modal.querySelector('#repo-branch').value.trim() || 'main',
          notes: modal.querySelector('#repo-notes').value.trim(),
        };
        if (existing) {
          editingRepos[index] = data;
        } else {
          editingRepos.push(data);
        }
        closeModal();
        renderRepos();
      });
    }

    function renderHosts() {
      const container = panel.querySelector('#dev-ssh-hosts');
      if (editingHosts.length === 0) {
        container.innerHTML = '<div class="settings-inline-note">暂无 SSH 主机</div>';
        return;
      }
      container.innerHTML = editingHosts.map((host, i) => `
        <div class="settings-field" style="padding:8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <strong>${escapeHtml(host.name || '未命名')}</strong>
            <div style="display:flex;gap:4px">
              <button class="btn-test" data-host-edit="${i}" style="padding:2px 8px">编辑</button>
              <button class="btn-test" data-host-del="${i}" style="padding:2px 8px">删除</button>
            </div>
          </div>
          <div style="font-size:0.85em;color:var(--text-secondary);margin-top:4px">${escapeHtml(host.user || '')}@${escapeHtml(host.host || '')}:${host.port || 22} · ${(host.authType || 'key') === 'password' ? '密码认证' : '密钥认证'}${host.description ? ' · ' + escapeHtml(host.description) : ''}</div>
        </div>
      `).join('');
      container.querySelectorAll('[data-host-edit]').forEach(btn => {
        btn.addEventListener('click', () => openHostEditModal(parseInt(btn.dataset.hostEdit)));
      });
      container.querySelectorAll('[data-host-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.hostDel);
          editingHosts.splice(idx, 1);
          renderHosts();
        });
      });
    }

    function openHostEditModal(index = -1) {
      const existing = index >= 0 ? editingHosts[index] : null;
      const draft = existing || { id: '', name: '', host: '', port: 22, user: '', authType: 'key', identityFile: '', password: '', description: '' };
      const isKey = (draft.authType || 'key') === 'key';
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10002';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '440px';
      modal.innerHTML = `
        <div class="settings-header">
          <h3>${existing ? '编辑主机' : '添加主机'}</h3>
          <button class="settings-close" id="host-modal-close">&times;</button>
        </div>
        <div class="settings-field"><label>名称</label><input type="text" id="host-name" placeholder="主机01" value="${escapeHtml(draft.name)}"></div>
        <div class="settings-field"><label>地址</label><input type="text" id="host-host" placeholder="192.168.1.100" value="${escapeHtml(draft.host)}"></div>
        <div class="settings-field"><label>端口</label><input type="number" id="host-port" placeholder="22" value="${draft.port || 22}"></div>
        <div class="settings-field"><label>用户</label><input type="text" id="host-user" placeholder="root" value="${escapeHtml(draft.user)}"></div>
        <div class="settings-field">
          <label>认证方式</label>
          <div style="display:flex;gap:12px">
            <label style="display:flex;align-items:center;gap:4px;cursor:pointer"><input type="radio" name="host-auth-type" value="key" ${isKey ? 'checked' : ''}> 密钥</label>
            <label style="display:flex;align-items:center;gap:4px;cursor:pointer"><input type="radio" name="host-auth-type" value="password" ${!isKey ? 'checked' : ''}> 密码</label>
          </div>
        </div>
        <div id="host-auth-key-field" class="settings-field" style="${isKey ? '' : 'display:none'}">
          <label>密钥路径</label><input type="text" id="host-identity" placeholder="~/.ssh/id_ed25519" value="${escapeHtml(draft.identityFile)}">
        </div>
        <div id="host-auth-pw-field" class="settings-field" style="${!isKey ? '' : 'display:none'}">
          <label>密码</label><input type="password" id="host-password" placeholder="SSH 登录密码" value="${escapeHtml(draft.password || '')}">
        </div>
        <div class="settings-field"><label>说明</label><input type="text" id="host-desc" placeholder="测试服务器" value="${escapeHtml(draft.description || '')}"></div>
        <div class="settings-actions"><button class="btn-save" id="host-modal-ok">确定</button></div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);

      // Toggle auth fields
      const keyField = modal.querySelector('#host-auth-key-field');
      const pwField = modal.querySelector('#host-auth-pw-field');
      modal.querySelectorAll('input[name="host-auth-type"]').forEach(radio => {
        radio.addEventListener('change', () => {
          const isKeyMode = radio.value === 'key' && radio.checked;
          keyField.style.display = isKeyMode ? '' : 'none';
          pwField.style.display = isKeyMode ? 'none' : '';
        });
      });

      const closeModal = () => document.body.removeChild(modalOverlay);
      modal.querySelector('#host-modal-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#host-modal-ok').addEventListener('click', () => {
        const name = modal.querySelector('#host-name').value.trim();
        const host = modal.querySelector('#host-host').value.trim();
        if (!name || !host) { alert('请填写名称和地址'); return; }
        const authType = modal.querySelector('input[name="host-auth-type"]:checked')?.value || 'key';
        const data = {
          id: draft.id || '',
          name,
          host,
          port: parseInt(modal.querySelector('#host-port').value) || 22,
          user: modal.querySelector('#host-user').value.trim(),
          authType,
          identityFile: authType === 'key' ? modal.querySelector('#host-identity').value.trim() : '',
          password: authType === 'password' ? modal.querySelector('#host-password').value : '',
          description: modal.querySelector('#host-desc').value.trim(),
        };
        if (existing) {
          editingHosts[index] = data;
        } else {
          editingHosts.push(data);
        }
        closeModal();
        renderHosts();
      });
    }

    function renderZones() {
      const container = panel.querySelector('#dev-cf-zones');
      if (editingZones.length === 0) {
        container.innerHTML = '<div class="settings-inline-note">暂无域名</div>';
        return;
      }
      container.innerHTML = editingZones.map((zone, i) => `
        <div class="settings-field" style="padding:8px;border:1px solid var(--border);border-radius:6px;margin-bottom:6px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <strong>${escapeHtml(zone.name || '未命名')}</strong>
            <div style="display:flex;gap:4px">
              <button class="btn-test" data-zone-edit="${i}" style="padding:2px 8px">编辑</button>
              <button class="btn-test" data-zone-del="${i}" style="padding:2px 8px">删除</button>
            </div>
          </div>
          ${zone.notes ? `<div style="font-size:0.85em;color:var(--text-secondary);margin-top:4px">${escapeHtml(zone.notes)}</div>` : ''}
        </div>
      `).join('');
      container.querySelectorAll('[data-zone-edit]').forEach(btn => {
        btn.addEventListener('click', () => openZoneEditModal(parseInt(btn.dataset.zoneEdit)));
      });
      container.querySelectorAll('[data-zone-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.zoneDel);
          editingZones.splice(idx, 1);
          renderZones();
        });
      });
    }

    function openZoneEditModal(index = -1) {
      const existing = index >= 0 ? editingZones[index] : null;
      const draft = existing || { id: '', name: '', notes: '' };
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10002';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '440px';
      modal.innerHTML = `
        <div class="settings-header">
          <h3>${existing ? '编辑域名' : '添加域名'}</h3>
          <button class="settings-close" id="zone-modal-close">&times;</button>
        </div>
        <div class="settings-field"><label>域名</label><input type="text" id="zone-name" placeholder="example.com" value="${escapeHtml(draft.name)}"></div>
        <div class="settings-field"><label>备注</label><input type="text" id="zone-notes" placeholder="说明" value="${escapeHtml(draft.notes || '')}"></div>
        <div class="settings-actions"><button class="btn-save" id="zone-modal-ok">确定</button></div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const closeModal = () => document.body.removeChild(modalOverlay);
      modal.querySelector('#zone-modal-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#zone-modal-ok').addEventListener('click', () => {
        const name = modal.querySelector('#zone-name').value.trim();
        if (!name) { alert('请填写域名'); return; }
        const data = {
          id: draft.id || '',
          name,
          notes: modal.querySelector('#zone-notes').value.trim(),
        };
        if (existing) {
          editingZones[index] = data;
        } else {
          editingZones.push(data);
        }
        closeModal();
        renderZones();
      });
    }

    panel.querySelector('#dev-repo-add').addEventListener('click', () => openRepoEditModal());
    panel.querySelector('#dev-host-add').addEventListener('click', () => openHostEditModal());
    panel.querySelector('#dev-zone-add').addEventListener('click', () => openZoneEditModal());

    panel.querySelector('#dev-save-btn').addEventListener('click', () => {
      const token = panel.querySelector('#dev-github-token').value.trim();
      const cfToken = panel.querySelector('#dev-cf-token').value.trim();
      send({
        type: 'save_dev_config',
        config: {
          github: { token, repos: editingRepos },
          ssh: { hosts: editingHosts },
          cloudflare: { apiToken: cfToken, zones: editingZones },
        },
      });
      panel.querySelector('#dev-status').textContent = '已保存';
      panel.querySelector('#dev-status').className = 'settings-status success';
    });

    _onDevConfig = (config) => {
      panel.querySelector('#dev-github-token').value = config.github?.token || '';
      const cfTokenInput = panel.querySelector('#dev-cf-token');
      cfTokenInput.value = config.cloudflare?.apiToken || '';
      cfTokenInput.placeholder = config.cloudflare?.apiToken ? `已保存: ${config.cloudflare.apiToken}（保持不变请勿修改）` : '填写 Cloudflare API Token';
      editingRepos = (config.github?.repos || []).map(r => ({ ...r }));
      editingHosts = (config.ssh?.hosts || []).map(h => ({ ...h }));
      editingZones = (config.cloudflare?.zones || []).map(z => ({ ...z }));
      renderRepos();
      renderHosts();
      renderZones();
    };
  }

  function openThemeSubpage() {
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay settings-subpage-overlay';
    overlay.style.zIndex = '10001';

    const panel = document.createElement('div');
    panel.className = 'settings-panel settings-subpage-panel';
    panel.innerHTML = `
      <div class="settings-header settings-subpage-header">
        <button class="settings-back" type="button" aria-label="返回">‹</button>
        <div class="settings-subpage-copy">
          <div class="settings-subpage-kicker">Appearance &amp; Input</div>
          <h3>外观与输入</h3>
        </div>
        <button class="settings-close" type="button" title="关闭">&times;</button>
      </div>
      ${buildThemePickerHtml({ showSectionTitle: false })}
      <div class="settings-section-title">输入框发送方式</div>
      <div class="settings-field">
        <label for="send-shortcut-select">确认快捷键</label>
        <select class="settings-select" id="send-shortcut-select">
          ${SEND_SHORTCUT_OPTIONS.map((option) => `
            <option value="${option.value}"${option.value === sendShortcut ? ' selected' : ''}>${option.label}</option>
          `).join('')}
        </select>
      </div>
      <div class="settings-inline-note">移动端仍使用发送按钮；macOS 也可用 ⌘+Enter 发送。</div>
    `;

    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    mountThemePicker(panel);
    refreshThemeSummaries();
    const shortcutSelect = panel.querySelector('#send-shortcut-select');
    shortcutSelect.addEventListener('change', () => applySendShortcut(shortcutSelect.value));

    const closeSubpage = () => {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    };

    panel.querySelector('.settings-back').addEventListener('click', closeSubpage);
    panel.querySelector('.settings-close').addEventListener('click', closeSubpage);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeSubpage();
    });
  }

  function getAgentSessionStorageKey(agent) {
    return `cc-web-session-${normalizeAgent(agent)}`;
  }

  function getAgentModeStorageKey(agent) {
    return `cc-web-mode-${normalizeAgent(agent)}`;
  }

  function getLastSessionForAgent(agent) {
    // 本页记录优先（sessionStorage 按标签页隔离）：其他标签页打开同侧会话时，
    // 不带偏本页刷新后的落点；本页无记录（新开标签页）时回退到全局最后一次打开的会话
    const key = getAgentSessionStorageKey(agent);
    const own = sessionStorage.getItem(key);
    const shared = localStorage.getItem(key);
    // 复制标签页会把 sessionStorage 一起带过来，里面可能还留着已删除的旧会话 id。
    // 列表已加载时跳过失效 id，否则切 agent 会找不到会话、停在欢迎页。
    const valid = (id) => (id && getSessionMeta(id) ? id : '');
    return valid(own) || valid(shared) || own || shared || '';
  }

  function setLastSessionForAgent(agent, sessionId) {
    localStorage.setItem(getAgentSessionStorageKey(agent), sessionId);
    sessionStorage.setItem(getAgentSessionStorageKey(agent), sessionId);
    localStorage.setItem('cc-web-session', sessionId);
  }

  function getComposerDraftKey(agent, sessionId) {
    return `${normalizeAgent(agent)}:${sessionId || 'new'}`;
  }

  function loadComposerDrafts() {
    try {
      const value = JSON.parse(localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY) || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  function persistComposerDrafts(drafts) {
    try {
      localStorage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(drafts));
    } catch (err) {
      console.warn('保存输入草稿失败', err);
    }
  }

  function saveComposerDraft(agent = currentAgent, sessionId = currentSessionId) {
    if (!msgInput) return;
    clearTimeout(composerDraftTimer);
    composerDraftTimer = null;
    const key = getComposerDraftKey(agent, sessionId);
    const drafts = loadComposerDrafts();
    if (msgInput.value) drafts[key] = msgInput.value;
    else delete drafts[key];
    persistComposerDrafts(drafts);
  }

  function scheduleComposerDraftSave() {
    clearTimeout(composerDraftTimer);
    composerDraftTimer = setTimeout(() => saveComposerDraft(), 200);
  }

  function restoreComposerDraft(agent = currentAgent, sessionId = currentSessionId) {
    if (!msgInput) return;
    const draft = loadComposerDrafts()[getComposerDraftKey(agent, sessionId)];
    msgInput.value = typeof draft === 'string' ? draft : '';
    autoResize();
    syncComposerAction();
  }

  function clearComposerDraft(agent = currentAgent, sessionId = currentSessionId) {
    clearTimeout(composerDraftTimer);
    composerDraftTimer = null;
    const drafts = loadComposerDrafts();
    delete drafts[getComposerDraftKey(agent, sessionId)];
    persistComposerDrafts(drafts);
  }

  function migratePendingComposerDraft(sessionId, agent) {
    if (!pendingComposerDraftMigration || !sessionId) return;
    const targetAgent = normalizeAgent(agent);
    if (pendingComposerDraftMigration.agent !== targetAgent) return;
    const drafts = loadComposerDrafts();
    const sourceKey = getComposerDraftKey(targetAgent, null);
    const targetKey = getComposerDraftKey(targetAgent, sessionId);
    if (typeof drafts[sourceKey] === 'string') {
      drafts[targetKey] = drafts[sourceKey];
      delete drafts[sourceKey];
      persistComposerDrafts(drafts);
      // 恢复逻辑只在会话/agent 变化时触发；新会话沿用当前输入框，不重复覆盖刚输入的内容。
      pendingComposerDraftMigration = null;
      return;
    }
    pendingComposerDraftMigration = null;
  }

  function getSessionMeta(sessionId) {
    return sessions.find((s) => s.id === sessionId) || null;
  }

  function setCurrentSessionTitle(title) {
    const normalizedTitle = String(title || DEFAULT_SESSION_TITLE).replace(/\s+/g, ' ').trim() || DEFAULT_SESSION_TITLE;
    chatTitle.textContent = normalizedTitle;
    document.title = `${normalizedTitle} · ${PAGE_TITLE_SUFFIX}`;
  }

  function deepClone(value) {
    if (value === null || value === undefined) return value;
    return JSON.parse(JSON.stringify(value));
  }

  function cloneMessages(messages) {
    return Array.isArray(messages) ? deepClone(messages) : [];
  }

  function estimateSessionMessageWeight(message) {
    const content = typeof message?.content === 'string' ? message.content.length : JSON.stringify(message?.content || '').length;
    const toolCalls = Array.isArray(message?.toolCalls) ? JSON.stringify(message.toolCalls).length : 0;
    return content + toolCalls + 64;
  }

  function estimateSessionSnapshotWeight(snapshot) {
    const base = JSON.stringify({
      title: snapshot.title || '',
      mode: snapshot.mode || '',
      model: snapshot.model || '',
      agent: snapshot.agent || '',
      cwd: snapshot.cwd || '',
      updated: snapshot.updated || '',
      lastTurnStats: snapshot.lastTurnStats || null,
      contextUsage: snapshot.contextUsage || null,
    }).length;
    return base + (snapshot.messages || []).reduce((sum, message) => sum + estimateSessionMessageWeight(message), 0);
  }

  function normalizeSessionSnapshot(payload, options = {}) {
    return {
      sessionId: payload.sessionId,
      messages: cloneMessages(payload.messages || []),
      title: payload.title || '新会话',
      mode: payload.mode || 'yolo',
      model: payload.model || '',
      effort: payload.effort || '',
      agent: normalizeAgent(payload.agent),
      codexGateway: payload.codexGateway || '',
      hasUnread: !!payload.hasUnread,
      cwd: payload.cwd || null,
      totalCost: typeof payload.totalCost === 'number' ? payload.totalCost : 0,
      totalUsage: payload.totalUsage ? deepClone(payload.totalUsage) : null,
      lastTurnStats: payload.lastTurnStats ? deepClone(payload.lastTurnStats) : null,
      contextUsage: payload.contextUsage ? deepClone(payload.contextUsage) : null,
      updated: payload.updated || null,
      isRunning: !!payload.isRunning,
      // 运行中会话的实时全量输出（仅服务端 session_info 携带；断线补齐守卫消费，见 case 'session_info'）
      activeOutput: typeof payload.activeOutput === 'string' ? payload.activeOutput : undefined,
      historyPending: !!payload.historyPending,
      complete: options.complete !== undefined ? !!options.complete : !payload.historyPending,
    };
  }

  function touchSessionCache(sessionId) {
    const entry = sessionCache.get(sessionId);
    if (entry) entry.lastUsed = Date.now();
  }

  function invalidateSessionCache(sessionId) {
    if (!sessionId) return;
    sessionCache.delete(sessionId);
  }

  function pruneSessionCache() {
    let totalWeight = 0;
    for (const entry of sessionCache.values()) totalWeight += entry.weight || 0;
    while (sessionCache.size > SESSION_CACHE_LIMIT || totalWeight > SESSION_CACHE_MAX_WEIGHT) {
      let oldestId = null;
      let oldestTs = Infinity;
      for (const [sessionId, entry] of sessionCache) {
        if ((entry.lastUsed || 0) < oldestTs) {
          oldestTs = entry.lastUsed || 0;
          oldestId = sessionId;
        }
      }
      if (!oldestId) break;
      totalWeight -= sessionCache.get(oldestId)?.weight || 0;
      sessionCache.delete(oldestId);
    }
  }

  function cacheSessionSnapshot(snapshot) {
    if (!snapshot?.sessionId || !snapshot.complete) return;
    const cachedSnapshot = deepClone(snapshot);
    const weight = estimateSessionSnapshotWeight(cachedSnapshot);
    if (weight > SESSION_CACHE_MAX_WEIGHT) {
      invalidateSessionCache(cachedSnapshot.sessionId);
      return;
    }
    const meta = getSessionMeta(cachedSnapshot.sessionId);
    sessionCache.set(cachedSnapshot.sessionId, {
      snapshot: cachedSnapshot,
      version: cachedSnapshot.updated || null,
      meta: meta ? deepClone(meta) : null,
      weight,
      lastUsed: Date.now(),
    });
    pruneSessionCache();
  }

  function updateCachedSession(sessionId, updater) {
    const entry = sessionCache.get(sessionId);
    if (!entry) return;
    const nextSnapshot = deepClone(entry.snapshot);
    updater(nextSnapshot);
    entry.snapshot = nextSnapshot;
    entry.weight = estimateSessionSnapshotWeight(nextSnapshot);
    entry.lastUsed = Date.now();
    if (nextSnapshot.updated) entry.version = nextSnapshot.updated;
    pruneSessionCache();
  }

  function reconcileSessionCacheWithSessions() {
    const knownIds = new Set(sessions.map((session) => session.id));
    for (const [sessionId, entry] of sessionCache) {
      if (!knownIds.has(sessionId)) {
        sessionCache.delete(sessionId);
        continue;
      }
      const meta = getSessionMeta(sessionId);
      entry.meta = meta ? deepClone(meta) : null;
    }
  }

  function getSessionCacheDisposition(sessionId) {
    const entry = sessionCache.get(sessionId);
    const meta = getSessionMeta(sessionId);
    if (!entry?.snapshot?.complete || !meta) return 'miss';
    if (entry.version === (meta.updated || null) && !meta.hasUnread && !meta.isRunning) {
      return 'strong';
    }
    return 'weak';
  }

  function buildCachedSessionSnapshot(sessionId) {
    const entry = sessionCache.get(sessionId);
    if (!entry?.snapshot) return null;
    const snapshot = deepClone(entry.snapshot);
    const meta = getSessionMeta(sessionId) || entry.meta;
    if (meta) {
      snapshot.title = meta.title || snapshot.title;
      snapshot.agent = normalizeAgent(meta.agent || snapshot.agent);
      snapshot.hasUnread = !!meta.hasUnread;
      snapshot.updated = meta.updated || snapshot.updated;
      snapshot.isRunning = !!meta.isRunning;
    }
    return snapshot;
  }

  function formatFileSize(bytes) {
    const size = Number(bytes) || 0;
    if (size < 1024) return `${size}B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
    return `${(size / (1024 * 1024)).toFixed(1)}MB`;
  }

  function syncAttachmentActions() {
    const uploading = uploadingAttachments.length > 0;
    if (attachBtn) attachBtn.disabled = uploading;
  }

  function replaceFileExtension(filename, ext) {
    const base = String(filename || 'image').replace(/\.[^/.]+$/, '');
    return `${base}${ext}`;
  }

  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('读取图片失败'));
      };
      img.src = url;
    });
  }

  async function compressImageFile(file) {
    if (!file || !/^image\/(png|jpeg|webp)$/i.test(file.type || '')) return file;
    const img = await loadImageFromFile(file);
    const maxDimension = 2000;
    const maxOriginalBytes = 2 * 1024 * 1024;
    const largestSide = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height);
    if (file.size <= maxOriginalBytes && largestSide <= maxDimension) {
      return file;
    }

    const scale = Math.min(1, maxDimension / largestSide);
    const width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, width, height);

    const targetType = 'image/webp';
    const qualities = [0.9, 0.84, 0.78, 0.72];
    let bestBlob = null;
    for (const quality of qualities) {
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, targetType, quality));
      if (!blob) continue;
      if (!bestBlob || blob.size < bestBlob.size) bestBlob = blob;
      if (blob.size <= Math.max(maxOriginalBytes, file.size * 0.72)) break;
    }
    if (!bestBlob || bestBlob.size >= file.size) return file;
    return new File([bestBlob], replaceFileExtension(file.name || 'image', '.webp'), {
      type: bestBlob.type,
      lastModified: Date.now(),
    });
  }

  async function deleteUploadedAttachment(id) {
    if (!id) return;
    try {
      await ensureAuthenticatedWs();
      await fetch(`/api/attachments/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${authToken}`,
        },
      });
    } catch {}
  }

  function ensureAuthenticatedWs() {
    return new Promise((resolve, reject) => {
      if (ws && ws.readyState === 1 && authToken) {
        resolve(authToken);
        return;
      }
      // 仅依赖持久 token：无 token 直接拒绝，不再用密码重登
      const savedToken = localStorage.getItem('cc-web-token');
      if (!savedToken) {
        reject(new Error('登录已过期，请重新登录后再上传图片。'));
        return;
      }
      const timeout = setTimeout(() => {
        reject(new Error('登录状态恢复超时，请刷新页面后重试。'));
      }, 8000);

      const cleanup = () => {
        clearTimeout(timeout);
        document.removeEventListener('cc-web-auth-restored', onRestored);
        document.removeEventListener('cc-web-auth-failed', onFailed);
      };
      const onRestored = () => {
        cleanup();
        resolve(authToken);
      };
      const onFailed = () => {
        cleanup();
        reject(new Error('登录已过期，请重新登录后再上传图片。'));
      };
      document.addEventListener('cc-web-auth-restored', onRestored);
      document.addEventListener('cc-web-auth-failed', onFailed);

      // WS 断开 → 重连（connect 内部会用持久 token 重新鉴权）
      if (!ws || ws.readyState > 1) {
        connect();
      }
    });
  }

  function renderAttachmentLabels(attachments, options = {}) {
    if (!Array.isArray(attachments) || attachments.length === 0) return '';
    const labels = attachments.map((attachment) => {
      const stateSuffix = attachment.storageState === 'expired' ? '（已过期）' : '';
      const name = escapeHtml(attachment.filename || 'image');
      return `<span class="msg-attachment-label">图片: ${name}${stateSuffix}</span>`;
    }).join('');
    return `<div class="msg-attachments${options.compact ? ' compact' : ''}">${labels}</div>`;
  }

  function renderPendingAttachments() {
    if (!attachmentTray) return;
    if (!pendingAttachments.length && !uploadingAttachments.length) {
      attachmentTray.hidden = true;
      attachmentTray.innerHTML = '';
      syncAttachmentActions();
      syncComposerAction();
      return;
    }
    attachmentTray.hidden = false;
    const uploadingHtml = uploadingAttachments.map((attachment) => `
      <div class="attachment-chip uploading">
        <div class="attachment-chip-meta">
          <span class="attachment-chip-name">${escapeHtml(attachment.filename || 'image')}</span>
          <span class="attachment-chip-note">上传中 · ${formatFileSize(attachment.size)}</span>
        </div>
      </div>
    `).join('');
    const readyHtml = pendingAttachments.map((attachment, index) => `
      <div class="attachment-chip" data-index="${index}">
        <div class="attachment-chip-meta">
          <span class="attachment-chip-name">${escapeHtml(attachment.filename || 'image')}</span>
          <span class="attachment-chip-note">${formatFileSize(attachment.size)} · 将随下一条消息发送</span>
        </div>
        <button class="attachment-chip-remove" type="button" data-index="${index}" title="移除">✕</button>
      </div>
    `).join('');
    const noteHtml = [
      uploadingAttachments.length > 0
        ? '<div class="attachment-tray-note">图片上传中，此时发送不会包含尚未完成的图片。</div>'
        : '',
    ].join('');
    attachmentTray.innerHTML = `${uploadingHtml}${readyHtml}${noteHtml}`;
    attachmentTray.querySelectorAll('.attachment-chip-remove').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const index = Number(btn.dataset.index);
        const [removed] = pendingAttachments.splice(index, 1);
        renderPendingAttachments();
        deleteUploadedAttachment(removed?.id);
      });
    });
    syncAttachmentActions();
    syncComposerAction();
  }

  // 欢迎页当前等待中的创建请求（按 Agent）。队列条目记下自己排队时的请求，
  // 迁移时按 requestId 取，避免别的请求落成的会话接走这批消息。
  const welcomeQueueRequestByAgent = new Map();

  // 每次创建会话的请求都带一个前端生成的 id；服务端在 session_info 和待启动
  // 取消的 done 里原样带回。队列与 /goal 只认发起它们的那次请求。
  function nextCreationRequestId() {
    creationRequestSeq += 1;
    return `new-${Date.now().toString(36)}-${creationRequestSeq}`;
  }

  function registerPendingCreationRequest(agent, options = {}) {
    const requestId = nextCreationRequestId();
    const targetAgent = normalizeAgent(agent || currentAgent);
    const queueOwned = options.queueOwned === true;
    pendingCreationRequests.set(requestId, { agent: targetAgent, queueOwned });
    // 欢迎页队列仍然按 Agent 存放（两侧页面各自可见），但每一条都记下排队时
    // 正在等待的创建请求。迁移只取自己请求排下的消息，另一个请求落成的会话
    // 不会把别人排队的内容执行到自己的上下文里。
    if (queueOwned) welcomeQueueRequestByAgent.set(targetAgent, requestId);
    return requestId;
  }

  // 离开当前创建请求（切 Agent 欢迎页 / 打开别的会话）：请求的迟到回包已经
  // 被服务端丢弃，前端这边的队列归属和 /goal 状态也要一起收尾。
  function clearPendingCreationRequests() {
    pendingCreationRequests.clear();
    // 队列条目的归属也一起失效，否则切回同一 Agent 欢迎页后，
    // 旧条目仍可能被一个恰好同 id 的新请求迁走。
    welcomeQueueRequestByAgent.clear();
    pendingGoalForNewSession = null;
    pendingGoalRequestId = null;
  }

  function clearPendingCreationRequestsForAgent(agent) {
    const target = normalizeAgent(agent || currentAgent);
    for (const [requestId, pending] of pendingCreationRequests) {
      if (pending.agent === target) pendingCreationRequests.delete(requestId);
    }
  }

  // 只把 /goal 交给发起它的那次创建请求；别的会话创建（同 Agent 的弹窗新建、
  // 另一个 Agent 的新会话）不能接手已取消/已切页的 Goal。
  function takePendingGoalForSession(sessionId, requestId) {
    if (!sessionId || !requestId || requestId !== pendingGoalRequestId || !pendingGoalForNewSession) return null;
    const goal = pendingGoalForNewSession;
    pendingGoalForNewSession = null;
    pendingGoalRequestId = null;
    return goal;
  }

  // 欢迎页队列按 Agent 分开存放：一个 Agent 的首条消息还在等启动时切到另一个
  // Agent 的欢迎页，两边的待发队列不能共用同一个 key。
  function getPendingNewSessionQueueKey(agent = currentAgent) {
    return `${PENDING_NEW_SESSION_QUEUE}:${normalizeAgent(agent)}`;
  }

  function getActiveMessageQueueKey() {
    return currentSessionId || getPendingNewSessionQueueKey(currentAgent);
  }

  function queuePreview(item) {
    const text = String(item?.text || '').replace(/\s+/g, ' ').trim();
    const attachmentCount = Array.isArray(item?.attachments) ? item.attachments.length : 0;
    if (text && attachmentCount > 0) return `${text} · ${attachmentCount} 张图片`;
    if (text) return text;
    return attachmentCount ? `${attachmentCount} 张图片` : '';
  }

  function cleanupMessageQueue(key) {
    if ((messageQueues.get(key) || []).length > 0) return;
    messageQueues.delete(key);
    pausedMessageQueues.delete(key);
  }

  // 取回把排队内容放回输入框（附件继续复用，不删服务器文件）。
  // 欢迎页上没有会话可派发，这是被取消/失败请求留下的消息唯一的去处。
  function reclaimQueuedMessage(key, queueId) {
    const queue = messageQueues.get(key) || [];
    const index = queue.findIndex((item) => item.id === queueId);
    if (index < 0) return;
    const item = queue[index];
    const attachments = Array.isArray(item.attachments) ? item.attachments : [];
    // 取回的图片要和输入框里已有的合并后仍不超过服务端上限；超限时整条保留在
    // 队列里（不能先移除再丢附件，否则发送时只剩前 4 张、界面却显示 5 张）。
    // 正在上传的图片也占名额：上传完成前只算已就绪的会让 2+1+2 变成 5 张。
    const inFlightAttachments = pendingAttachments.length + uploadingAttachments.length;
    if (inFlightAttachments + attachments.length > 4) {
      appendError('输入框中的图片加上队列项已超过 4 张，请先移除部分图片再取回。');
      return;
    }
    queue.splice(index, 1);
    const text = String(item.text || '');
    if (text) {
      const current = msgInput.value;
      msgInput.value = current ? `${current}\n${text}` : text;
    }
    if (attachments.length > 0) {
      pendingAttachments = pendingAttachments.concat(
        attachments.map((attachment) => ({ ...attachment, reuse: true })),
      );
      renderPendingAttachments();
    }
    cleanupMessageQueue(key);
    renderMessageQueue();
    autoResize();
    msgInput.focus();
  }

  function renderMessageQueue() {
    if (!messageQueueEl) return;
    const key = getActiveMessageQueueKey();
    const queue = messageQueues.get(key) || [];
    if (queue.length === 0) {
      messageQueueEl.hidden = true;
      messageQueueEl.innerHTML = '';
      syncComposerAction();
      return;
    }
    const pausedReason = pausedMessageQueues.get(key);
    // 欢迎页没有会话可以自动派发；被取消/失败的创建请求留下的旧消息要能取回
    // 输入框，否则它们既发不出去、也不会随新会话迁移。
    const isWelcomeQueue = !currentSessionId && key === getPendingNewSessionQueueKey(currentAgent);
    const itemsHtml = queue.map((item, index) => {
      const preview = queuePreview(item).slice(0, 120);
      const label = index === 0 ? '下一条' : String(index + 1);
      return `<div class="message-queue-item">
        <span class="message-queue-index">${label}</span>
        <span class="message-queue-preview" title="${escapeHtml(queuePreview(item))}">${escapeHtml(preview)}</span>
        ${isWelcomeQueue ? `<button class="message-queue-reclaim" type="button" data-queue-id="${escapeHtml(item.id)}" title="取回到输入框">取回</button>` : ''}
        <button class="message-queue-remove" type="button" data-queue-id="${escapeHtml(item.id)}" title="移出队列" aria-label="移出队列第 ${index + 1} 条">✕</button>
      </div>`;
    }).join('');
    messageQueueEl.hidden = false;
    messageQueueEl.innerHTML = `<div class="message-queue-head">
      <span class="message-queue-title">待发送 ${queue.length} 条</span>
      <span class="message-queue-status">${escapeHtml(pausedReason || '当前回复结束后自动发送')}</span>
      ${pausedReason ? '<button class="message-queue-resume" type="button">继续队列</button>' : ''}
    </div><div class="message-queue-items">${itemsHtml}</div>`;
    messageQueueEl.querySelectorAll('.message-queue-remove').forEach((button) => {
      button.addEventListener('click', () => {
        const currentQueue = messageQueues.get(key) || [];
        const index = currentQueue.findIndex((item) => item.id === button.dataset.queueId);
        if (index < 0) return;
        const [removed] = currentQueue.splice(index, 1);
        for (const attachment of removed?.attachments || []) {
          if (!attachment?.reuse) deleteUploadedAttachment(attachment?.id);
        }
        cleanupMessageQueue(key);
        renderMessageQueue();
      });
    });
    messageQueueEl.querySelectorAll('.message-queue-reclaim').forEach((button) => {
      button.addEventListener('click', () => reclaimQueuedMessage(key, button.dataset.queueId));
    });
    const resumeButton = messageQueueEl.querySelector('.message-queue-resume');
    if (resumeButton) {
      resumeButton.addEventListener('click', () => {
        pausedMessageQueues.delete(key);
        // 欢迎页没有可派发的会话 id：把队首取回输入框，由用户自己发出。
        if (isWelcomeQueue) {
          const first = (messageQueues.get(key) || [])[0];
          if (first) {
            reclaimQueuedMessage(key, first.id);
            return;
          }
        }
        renderMessageQueue();
        tryDispatchQueuedMessage(currentSessionId || null);
      });
    }
    syncComposerAction();
  }

  function syncComposerAction() {
    const hasContent = msgInput.value.trim().length > 0 || pendingAttachments.length > 0;
    const canQueue = isGenerating && hasContent;
    sendBtn.hidden = isGenerating && !hasContent;
    abortBtn.hidden = !isGenerating || hasContent;
    sendBtn.classList.toggle('queue-mode', canQueue);
    const queueCount = (messageQueues.get(getActiveMessageQueueKey()) || []).length;
    sendBtn.title = canQueue ? `加入队列${queueCount ? `（已有 ${queueCount} 条）` : ''}` : '发送';
    sendBtn.setAttribute('aria-label', canQueue ? '加入队列' : '发送');
  }

  // 只有「该 Agent 欢迎页上、由发起请求排下的」队列才迁到新会话。
  // 同一 Agent 的其它创建请求（例如等待期间用弹窗另建会话）、从侧栏打开的
  // 历史会话、另一个 Agent 新建的会话都不能接手这里的队列。
  // 欢迎页队列按 Agent 共用一份，所以按条目上的 requestId 挑：别的请求排队时
  // 记的是它自己的 id，这里不会被本请求的会话_info 带走。
  function migratePendingMessageQueue(sessionId, agent, requestId) {
    if (!sessionId || !requestId) return;
    const pending = pendingCreationRequests.get(requestId);
    if (!pending) return;
    pendingCreationRequests.delete(requestId);
    if (!pending.queueOwned) return;
    const pendingAgent = normalizeAgent(agent || currentAgent);
    if (pending.agent !== pendingAgent) return;
    if (welcomeQueueRequestByAgent.get(pendingAgent) === requestId) {
      welcomeQueueRequestByAgent.delete(pendingAgent);
    }
    const pendingKey = getPendingNewSessionQueueKey(pendingAgent);
    const pendingQueue = messageQueues.get(pendingKey) || [];
    const mine = pendingQueue.filter((item) => item.requestId === requestId);
    if (mine.length === 0) {
      if (pendingQueue.length === 0) pausedMessageQueues.delete(pendingKey);
      return;
    }
    const rest = pendingQueue.filter((item) => item.requestId !== requestId);
    const queue = messageQueues.get(sessionId) || [];
    messageQueues.set(sessionId, queue.concat(mine));
    if (rest.length > 0) {
      messageQueues.set(pendingKey, rest);
    } else {
      messageQueues.delete(pendingKey);
      if (pausedMessageQueues.has(pendingKey)) {
        pausedMessageQueues.set(sessionId, pausedMessageQueues.get(pendingKey));
        pausedMessageQueues.delete(pendingKey);
      }
    }
  }

  function pauseActiveMessageQueue(reason) {
    const key = getActiveMessageQueueKey();
    if ((messageQueues.get(key) || []).length === 0) return;
    pausedMessageQueues.set(key, reason);
    renderMessageQueue();
  }

  // 按会话暂停队列：终态可能属于后台标签页或欢迎页请求，不能只暂停当前页。
  // 取消与真实启动失败都先暂停，等用户点「继续队列」再派发。
  function pauseMessageQueueForSession(sessionId, reason) {
    const key = sessionId || getPendingNewSessionQueueKey(currentAgent);
    if ((messageQueues.get(key) || []).length === 0) return;
    pausedMessageQueues.set(key, reason);
    if (key === getActiveMessageQueueKey()) renderMessageQueue();
  }

  // busy 拒绝的消息能否直接退回输入框：只允许退回它发起的会话，且当前输入框
  // 与上传队列都为空。切页、已有草稿或图片还在上传时一律放回原会话队列，
  // 避免 A 的内容串进 B，或退回后超过 4 张上限。
  function canRestoreRejectedToComposer(context) {
    if (!context || context.sessionId !== currentSessionId) return false;
    if (msgInput.value.trim() !== '') return false;
    return pendingAttachments.length + uploadingAttachments.length === 0;
  }

  // 被服务端以 busy 拒绝的消息按原会话归还：原本从队列派发的放回队首，
  // 保持后续条目的顺序；用户当前正在输入的草稿和图片不受影响。
  function requeueRejectedMessage(context) {
    if (!context?.sessionId) return false;
    const key = context.sessionId === currentSessionId
      ? getActiveMessageQueueKey()
      : context.sessionId;
    const queue = messageQueues.get(key) || [];
    queue.unshift({
      id: `queue-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      text: String(context.text || ''),
      attachments: (context.attachments || []).map((attachment) => ({ ...attachment })),
      mode: context.mode || currentMode,
      agent: context.agent || currentAgent,
      requestId: '',
    });
    messageQueues.set(key, queue);
    renderMessageQueue();
    return true;
  }

  function enqueueMessage(text, attachments = [], mode = currentMode, agent = currentAgent) {
    const key = getActiveMessageQueueKey();
    const queue = messageQueues.get(key) || [];
    if (queue.length >= MESSAGE_QUEUE_CAP) {
      appendError(`最多排队 ${MESSAGE_QUEUE_CAP} 条消息，请等待当前队列处理。`);
      return false;
    }
    // 欢迎页排队时记下等待中的创建请求，迁移时只把这条交给它落成的会话。
    const ownerRequestId = currentSessionId
      ? ''
      : (welcomeQueueRequestByAgent.get(normalizeAgent(agent || currentAgent)) || '');
    queue.push({
      id: `queue-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      text,
      attachments: attachments.map((attachment) => ({ ...attachment })),
      mode,
      agent,
      requestId: ownerRequestId,
    });
    messageQueues.set(key, queue);
    renderMessageQueue();
    return true;
  }

  function enqueueComposerMessage(text) {
    if (!enqueueMessage(
      text,
      pendingAttachments,
      currentMode,
      currentAgent,
    )) return;
    msgInput.value = '';
    clearComposerDraft();
    pendingAttachments = [];
    renderPendingAttachments();
    autoResize();
    msgInput.focus();
  }

  function tryDispatchQueuedMessage(sessionId, options = {}) {
    if (!sessionId || sessionId !== currentSessionId || isGenerating || isBlockingSessionLoad()) return false;
    if (pausedMessageQueues.has(sessionId)) return false;
    const queue = messageQueues.get(sessionId) || [];
    if (queue.length === 0) return false;
    if (!options.authoritativeIdle && getSessionMeta(sessionId)?.isRunning !== false) return false;
    if (!isWsConnected()) {
      showConnBanner();
      return false;
    }
    const item = queue.shift();
    cleanupMessageQueue(sessionId);
    const attachments = Array.isArray(item.attachments) ? item.attachments.map((attachment) => ({ ...attachment })) : [];
    const welcome = messagesDiv.querySelector('.welcome-msg');
    if (welcome) welcome.remove();
    virtAppendEls([createMsgElement('user', item.text, attachments, Date.now())]);
    scrollToBottom(true);
    pendingClaudeRecoveryUi = { sessionId, text: item.text, attachments: attachments.map((attachment) => ({ ...attachment })) };
    const requestId = newClientRequestId();
    activeTurnRequestId = requestId;
    localPendingRequestId = requestId;
    localPendingRequestSessionId = sessionId;
    activeTurnContext = {
      requestId,
      sessionId,
      text: item.text,
      attachments: attachments.map((attachment) => ({ ...attachment })),
      mode: item.mode || currentMode,
      agent: item.agent || currentAgent,
      source: 'queue',
    };
    send({
      type: 'message',
      text: item.text,
      attachments,
      sessionId,
      mode: item.mode || currentMode,
      agent: item.agent || currentAgent,
      requestId,
    });
    // done 与紧随其后的 session_list(isRunning=false) 是两个独立 WS 消息。
    // 队首消息可能先启动下一轮，这条旧快照不能再触发“漏收 done”的重新加载兜底。
    queuedGenerationRestartSessionId = sessionId;
    renderMessageQueue();
    startGenerating();
    return true;
  }

  async function uploadImageFile(file) {
    await ensureAuthenticatedWs();
    const headers = {
      'Authorization': `Bearer ${authToken}`,
      'Content-Type': file.type || 'application/octet-stream',
      'X-Filename': encodeURIComponent(file.name || 'image'),
    };
    const response = await fetch('/api/attachments', {
      method: 'POST',
      headers,
      body: file,
    });
    const rawText = await response.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    if (response.status === 401) {
      throw new Error('登录状态已失效，请刷新页面后重新登录再上传图片。');
    }
    if (response.status === 413) {
      throw new Error('图片大小超过当前上传限制，请压缩到 10MB 以内后重试。');
    }
    if (!response.ok || !data?.ok) {
      throw new Error(data?.message || `上传失败 (${response.status})`);
    }
    return data.attachment;
  }

  async function handleSelectedImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((file) => file && /^image\//.test(file.type || ''));
    if (!files.length) return;
    // 正在上传的图片也占名额，否则连续两次选择会让界面显示 5 张、
    // 服务端只保留前 4 张。
    if (pendingAttachments.length + uploadingAttachments.length + files.length > 4) {
      appendError('单条消息最多附带 4 张图片。');
      return;
    }
    const batch = files.map((file, index) => ({
      id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
      filename: file.name || 'image',
      size: file.size || 0,
    }));
    uploadingAttachments.push(...batch);
    renderPendingAttachments();
    try {
      const results = await Promise.allSettled(files.map(async (file) => {
        const optimized = await compressImageFile(file);
        return uploadImageFile(optimized);
      }));
      const errors = [];
      for (const result of results) {
        if (result.status === 'fulfilled') {
          pendingAttachments.push(result.value);
        } else {
          errors.push(result.reason?.message || '图片上传失败');
        }
      }
      if (errors.length > 0) {
        appendError(errors[0]);
      }
    } catch (err) {
      appendError(err.message || '图片上传失败');
    } finally {
      uploadingAttachments = uploadingAttachments.filter((item) => !batch.some((entry) => entry.id === item.id));
      renderPendingAttachments();
      if (imageUploadInput) imageUploadInput.value = '';
    }
  }

  function getVisibleSessions() {
    return sessions.filter((s) => normalizeAgent(s.agent) === currentAgent);
  }

  function updateSessionOverviewEntryCount() {
    if (sessionOverviewEntryCount) sessionOverviewEntryCount.textContent = String(sessions.length);
  }

  function getSessionOverviewGroupName(session) {
    if (!session?.group) return '';
    return groups.find((group) => group.id === session.group)?.name || '';
  }

  function getSessionOverviewProject(cwd) {
    const value = String(cwd || '').replace(/[/\\]+$/, '');
    if (!value) return '';
    const parts = value.split(/[/\\]+/).filter(Boolean);
    return parts.slice(-2).join('/') || value;
  }

  function getSessionOverviewDateBucket(dateStr) {
    const date = new Date(dateStr || 0);
    if (Number.isNaN(date.getTime())) return '更早';
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const dateDay = new Date(date);
    dateDay.setHours(0, 0, 0, 0);
    const days = Math.floor((today.getTime() - dateDay.getTime()) / 86400000);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 7) return '最近 7 天';
    return '更早';
  }

  function isSessionOverviewFavorite(sessionId) {
    return sessionOverviewFavorites.has(sessionId);
  }

  function persistSessionOverviewFavorites() {
    try {
      localStorage.setItem(SESSION_OVERVIEW_FAVORITES_KEY, JSON.stringify([...sessionOverviewFavorites]));
    } catch {}
  }

  function toggleSessionOverviewFavorite(sessionId) {
    if (!sessionId || !sessions.some((session) => session.id === sessionId)) return;
    if (sessionOverviewFavorites.has(sessionId)) sessionOverviewFavorites.delete(sessionId);
    else sessionOverviewFavorites.add(sessionId);
    persistSessionOverviewFavorites();
    renderSessionOverview();
    requestAnimationFrame(() => {
      const nextFavoriteButton = [...document.querySelectorAll('[data-overview-favorite-id]')]
        .find((button) => button.dataset.overviewFavoriteId === sessionId);
      if (nextFavoriteButton) {
        nextFavoriteButton.focus({ preventScroll: true });
      } else if (sessionOverviewStatus === 'favorite') {
        document.querySelector('[data-overview-status="favorite"]')?.focus();
      }
    });
  }

  function compareSessionOverviewItems(a, b) {
    if (isSessionOverviewFavorite(a.id) !== isSessionOverviewFavorite(b.id)) {
      return isSessionOverviewFavorite(a.id) ? -1 : 1;
    }
    if (!!a.isRunning !== !!b.isRunning) return a.isRunning ? -1 : 1;
    if (!!a.hasUnread !== !!b.hasUnread) return a.hasUnread ? -1 : 1;
    return new Date(b.updated || 0) - new Date(a.updated || 0);
  }

  function createSessionOverviewMatcher(query, useRegex) {
    const value = String(query || '').trim();
    if (!value) return { matches: () => true, error: '' };
    if (value.length > 256) return { matches: () => false, error: '搜索词过长' };
    if (!useRegex) {
      const needle = value.toLocaleLowerCase();
      return {
        matches: (texts) => texts.some((text) => String(text || '').toLocaleLowerCase().includes(needle)),
        error: '',
      };
    }
    try {
      const regex = new RegExp(value, 'iu');
      return {
        matches: (texts) => texts.some((text) => {
          regex.lastIndex = 0;
          return regex.test(String(text || ''));
        }),
        error: '',
      };
    } catch {
      return { matches: () => false, error: '正则无效' };
    }
  }

  function clearSessionOverviewBodySearch() {
    if (sessionOverviewBodyTimer) clearTimeout(sessionOverviewBodyTimer);
    sessionOverviewBodyTimer = null;
    sessionOverviewBodyRequestId++;
    sessionOverviewBodyResults = new Map();
    sessionOverviewBodyLoading = false;
    sessionOverviewBodyError = '';
  }

  function scheduleSessionOverviewBodySearch() {
    if (sessionOverviewBodyTimer) clearTimeout(sessionOverviewBodyTimer);
    sessionOverviewBodyTimer = null;
    sessionOverviewBodyRequestId++;
    const requestId = String(sessionOverviewBodyRequestId);
    const query = sessionOverviewQuery.trim();
    const useRegex = sessionOverviewRegex;
    const matcher = createSessionOverviewMatcher(query, sessionOverviewRegex);
    if (!sessionOverviewBodySearch || !query || matcher.error) {
      clearSessionOverviewBodySearch();
      return;
    }
    sessionOverviewBodyResults = new Map();
    sessionOverviewBodyError = '';
    sessionOverviewBodyLoading = true;
    renderSessionOverview();
    sessionOverviewBodyTimer = setTimeout(() => {
      sessionOverviewBodyTimer = null;
      if (requestId !== String(sessionOverviewBodyRequestId)
          || !sessionOverviewBodySearch
          || sessionOverviewQuery.trim() !== query
          || sessionOverviewRegex !== useRegex) return;
      if (!isWsConnected()) {
        sessionOverviewBodyLoading = false;
        sessionOverviewBodyError = '连接已断开，正文搜索暂不可用';
        renderSessionOverview();
        return;
      }
      send({
        type: 'search_session_bodies',
        requestId,
        query,
        regex: useRegex,
      });
    }, 300);
  }

  function getSessionOverviewBodyResult(sessionId) {
    return sessionOverviewBodySearch ? sessionOverviewBodyResults.get(sessionId) : null;
  }

  function getSessionOverviewMatches(matcher = createSessionOverviewMatcher(sessionOverviewQuery, sessionOverviewRegex)) {
    return sessions
      .filter((session) => sessionOverviewAgent === 'all' || normalizeAgent(session.agent) === sessionOverviewAgent)
      .filter((session) => sessionOverviewStatus === 'all'
        || (sessionOverviewStatus === 'running' && session.isRunning)
        || (sessionOverviewStatus === 'unread' && session.hasUnread)
        || (sessionOverviewStatus === 'favorite' && isSessionOverviewFavorite(session.id)))
      .filter((session) => {
        const searchableFields = [
          session.title,
          session.cwd,
          session.lastMessage,
          session.claudeSessionId,
          session.codexThreadId,
          session.agyConversationId,
          AGENT_LABELS[normalizeAgent(session.agent)],
          getSessionOverviewGroupName(session),
        ].filter(Boolean);
        return matcher.matches(searchableFields) || !!getSessionOverviewBodyResult(session.id);
      })
      .sort(compareSessionOverviewItems);
  }

  function buildSessionOverviewPreview(session, agentLabel) {
    const bodyResult = getSessionOverviewBodyResult(session.id);
    if (bodyResult) {
      const text = String(bodyResult.snippet || '');
      const start = Math.max(0, Math.min(Number(bodyResult.snippetStart) || 0, text.length));
      const end = Math.max(start, Math.min(Number(bodyResult.snippetEnd) || 0, text.length));
      const highlighted = start < end
        ? `${escapeHtml(text.slice(0, start))}<mark>${escapeHtml(text.slice(start, end))}</mark>${escapeHtml(text.slice(end))}`
        : escapeHtml(text);
      const count = Number(bodyResult.matchCount) || 0;
      return `<span class="session-overview-preview session-overview-body-hit" title="${escapeHtml(text)}">
        <span class="session-overview-body-hit-label">正文命中 ${count}${bodyResult.matchCountCapped ? '+' : ''} 处</span>
        <span class="session-overview-body-hit-text">${highlighted}</span>
      </span>`;
    }
    if (!session.lastMessage) {
      return '<span class="session-overview-preview empty">还没有消息</span>';
    }
    const roleLabel = session.lastMessageRole === 'user' ? '你' : agentLabel;
    return `<span class="session-overview-preview" title="${escapeHtml(session.lastMessage)}">
      <span class="session-overview-preview-role">${escapeHtml(roleLabel)}</span>
      <span class="session-overview-preview-text">${escapeHtml(session.lastMessage)}</span>
    </span>`;
  }

  function getSessionOverviewGateway(session) {
    const agent = normalizeAgent(session.agent);
    if (agent === 'claude' && currentClaudeMode === 'custom') {
      return {
        label: '自定义模板',
        title: '该 Claude 会话使用全局自定义模板 endpoint',
      };
    }
    const rawGateway = String(session.codexGateway || '').trim();
    if (agent === 'agy' && !rawGateway) {
      return {
        label: 'CLI / 默认配置',
        title: '该 Antigravity 会话未单独指定网关，将使用 ~/.agents/antigravity.env 或 CLI 默认配置',
      };
    }
    const selected = String(rawGateway || codexConfigCache?.gateway || '').trim();
    const gateway = normalizeGatewayForAgent(agent, selected);
    return {
      label: GATEWAY_LABELS[gateway],
      title: selected
        ? `该会话网关：${GATEWAY_LABELS[gateway]}`
        : `该会话未单独指定网关，当前跟随全局设置：${GATEWAY_LABELS[gateway]}`,
    };
  }

  function getSessionOverviewModel(session) {
    const agent = normalizeAgent(session.agent);
    const raw = String(session.model || '').trim();
    if (!raw) {
      return {
        label: '默认模型',
        title: '该会话未单独选择模型，使用 CLI 默认模型',
      };
    }
    if (agent === 'codex') {
      const { base, level } = _splitCodexThinkingModel(raw);
      return {
        label: base || raw,
        title: `该会话模型：${base || raw}${level ? `\n思考强度：${level}` : ''}`,
      };
    }
    const alias = modelCatalog?.aliasModels?.[raw];
    return {
      label: alias || raw,
      title: alias ? `该会话模型：${alias}（${raw} 槽位）` : `该会话模型：${raw}`,
    };
  }

  function syncSessionOverviewMetadata(sessionId, metadata) {
    if (!sessionId || !metadata) return;
    let changed = false;
    sessions = sessions.map((session) => {
      if (session.id !== sessionId) return session;
      const next = { ...session };
      for (const [key, value] of Object.entries(metadata)) {
        if (next[key] !== value) {
          next[key] = value;
          changed = true;
        }
      }
      return next;
    });
    if (changed && sessionOverviewOpen) renderSessionOverview();
  }

  function buildSessionOverviewItem(session) {
    const agent = normalizeAgent(session.agent);
    const agentLabel = AGENT_LABELS[agent];
    const project = getSessionOverviewProject(session.cwd);
    const runtimeId = agent === 'codex'
      ? (session.codexThreadId || '')
      : (agent === 'agy' ? (session.agyConversationId || '') : (session.claudeSessionId || ''));
    const favorite = isSessionOverviewFavorite(session.id);
    const statuses = [];
    if (session.id === currentSessionId) statuses.push('<span class="session-overview-state current">当前</span>');
    if (session.isRunning) statuses.push('<span class="session-overview-state running"><i></i>运行中</span>');
    if (session.hasUnread) statuses.push('<span class="session-overview-state unread">未读</span>');
    return `
      <div class="session-overview-item-shell">
        <button type="button" class="session-overview-item agent-${agent}${session.id === currentSessionId ? ' active' : ''}" data-overview-session-id="${escapeHtml(session.id)}">
          <span class="session-overview-agent">${escapeHtml(agentLabel)}</span>
          <span class="session-overview-item-main">
            <span class="session-overview-item-title">${escapeHtml(session.title || 'Untitled')}</span>
            ${buildSessionOverviewPreview(session, agentLabel)}
            <span class="session-overview-item-meta">
              ${project ? `<span title="${escapeHtml(session.cwd)}">${escapeHtml(project)}</span>` : '<span>未记录项目目录</span>'}
              ${runtimeId ? `<span class="session-overview-runtime-id" title="${escapeHtml(agentLabel)} 会话 ID ${escapeHtml(runtimeId)}">${escapeHtml(runtimeId.slice(0, 8))}</span>` : ''}
            </span>
          </span>
          <span class="session-overview-states">${statuses.join('')}</span>
          <time class="session-overview-time" datetime="${escapeHtml(session.updated || '')}">${escapeHtml(timeAgo(session.updated))}</time>
          <span class="session-overview-open" aria-hidden="true">›</span>
        </button>
        <button type="button" class="session-overview-favorite${favorite ? ' active' : ''}" data-overview-favorite-id="${escapeHtml(session.id)}" aria-label="${favorite ? '取消置顶' : '置顶会话'}" aria-pressed="${favorite ? 'true' : 'false'}" title="${favorite ? '取消置顶' : '置顶会话'}">${favorite ? '★' : '☆'}</button>
      </div>`;
  }

  function toggleSessionOverviewGroupCollapse(button) {
    const groupKey = button?.dataset.overviewGroupKey || '';
    const group = button?.closest('.session-overview-group');
    const items = group?.querySelector('.session-overview-group-items');
    if (!groupKey || !group || !items) return;
    const collapsed = !sessionOverviewCollapsedGroups.has(groupKey);
    if (collapsed) sessionOverviewCollapsedGroups.add(groupKey);
    else sessionOverviewCollapsedGroups.delete(groupKey);
    try {
      localStorage.setItem(SESSION_OVERVIEW_COLLAPSED_GROUPS_KEY, JSON.stringify([...sessionOverviewCollapsedGroups]));
    } catch {}
    group.classList.toggle('collapsed', collapsed);
    items.hidden = collapsed;
    button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    const title = group.querySelector('.session-overview-group-heading h2')?.textContent || '会话';
    button.setAttribute('aria-label', `${collapsed ? '展开' : '折叠'}分组 ${title}`);
  }

  function buildSessionOverviewGroup(title, groupSessions, groupKey) {
    const claudeCount = groupSessions.filter((session) => normalizeAgent(session.agent) === 'claude').length;
    const codexCount = groupSessions.filter((session) => normalizeAgent(session.agent) === 'codex').length;
    const agyCount = groupSessions.filter((session) => normalizeAgent(session.agent) === 'agy').length;
    const collapsed = sessionOverviewCollapsedGroups.has(groupKey);
    const itemsId = `session-overview-items-${encodeURIComponent(groupKey)}`;
    return `
      <section class="session-overview-group${collapsed ? ' collapsed' : ''}">
        <header class="session-overview-group-header">
          <div class="session-overview-group-heading">
            <span class="session-overview-group-arrow" aria-hidden="true">▾</span>
            <h2>${escapeHtml(title)}</h2>
            <span class="session-overview-group-count">${groupSessions.length} 个会话</span>
          </div>
          <div class="session-overview-group-mix">
            ${claudeCount ? `<span class="agent-claude">Claude ${claudeCount}</span>` : ''}
            ${codexCount ? `<span class="agent-codex">Codex ${codexCount}</span>` : ''}
            ${agyCount ? `<span class="agent-agy">Antigravity ${agyCount}</span>` : ''}
          </div>
          <button type="button" class="session-overview-group-toggle" data-overview-group-toggle data-overview-group-key="${escapeHtml(groupKey)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-controls="${escapeHtml(itemsId)}" aria-label="${collapsed ? '展开' : '折叠'}分组 ${escapeHtml(title)}"></button>
        </header>
        <div id="${escapeHtml(itemsId)}" class="session-overview-group-items"${collapsed ? ' hidden' : ''}>${groupSessions.map(buildSessionOverviewItem).join('')}</div>
      </section>`;
  }

  function buildSessionOverviewFocusCard(session) {
    const agent = normalizeAgent(session.agent);
    const agentLabel = AGENT_LABELS[agent];
    const gateway = getSessionOverviewGateway(session);
    const model = getSessionOverviewModel(session);
    const statuses = [];
    if (session.isRunning) statuses.push('<span class="session-overview-state running"><i></i>运行中</span>');
    if (session.hasUnread) statuses.push('<span class="session-overview-state unread">未读</span>');
    if (isSessionOverviewFavorite(session.id)) statuses.push('<span class="session-overview-state favorite">已置顶</span>');
    return `
      <button type="button" class="session-overview-focus-card agent-${agent}" data-overview-session-id="${escapeHtml(session.id)}">
        <span class="session-overview-focus-top">
          <span class="session-overview-focus-identity">
            <span class="session-overview-agent">${escapeHtml(agentLabel)}</span>
            <span class="session-overview-focus-gateway" title="${escapeHtml(gateway.title)}">${escapeHtml(gateway.label)}</span>
            <span class="session-overview-focus-model" title="${escapeHtml(model.title)}">${escapeHtml(model.label)}</span>
          </span>
          <time datetime="${escapeHtml(session.updated || '')}">${escapeHtml(timeAgo(session.updated))}</time>
        </span>
        <span class="session-overview-focus-title">${escapeHtml(session.title || 'Untitled')}</span>
        ${buildSessionOverviewPreview(session, agentLabel)}
        <span class="session-overview-focus-states">${statuses.length > 0 ? statuses.join('') : '<span class="session-overview-focus-recent">最近更新</span>'}</span>
      </button>`;
  }

  function renderSessionOverviewFocus(focusSessions) {
    if (!sessionOverviewFocus) return;
    if (focusSessions.length === 0) {
      sessionOverviewFocus.hidden = true;
      sessionOverviewFocus.innerHTML = '';
      return;
    }
    sessionOverviewFocus.innerHTML = `
      <div class="session-overview-focus-heading">
        <div>
          <h2>最近活跃</h2>
          <p>跨分组显示，运行中与会话活动优先</p>
        </div>
        <span>最近 ${focusSessions.length} 条</span>
      </div>
      <div class="session-overview-focus-grid">${focusSessions.map(buildSessionOverviewFocusCard).join('')}</div>`;
    sessionOverviewFocus.hidden = false;
  }

  function renderSessionOverview() {
    updateSessionOverviewEntryCount();
    const total = $('#session-overview-total');
    if (total) total.textContent = String(sessions.length);

    const claudeCount = sessions.filter((session) => normalizeAgent(session.agent) === 'claude').length;
    const codexCount = sessions.filter((session) => normalizeAgent(session.agent) === 'codex').length;
    const agyCount = sessions.filter((session) => normalizeAgent(session.agent) === 'agy').length;
    $('#session-overview-agent-all-count').textContent = String(sessions.length);
    $('#session-overview-agent-claude-count').textContent = String(claudeCount);
    $('#session-overview-agent-codex-count').textContent = String(codexCount);
    const agyCountEl = $('#session-overview-agent-agy-count');
    if (agyCountEl) agyCountEl.textContent = String(agyCount);

    const agentSessions = sessions.filter((session) => sessionOverviewAgent === 'all'
      || normalizeAgent(session.agent) === sessionOverviewAgent);
    $('#session-overview-running-count').textContent = String(agentSessions.filter((session) => session.isRunning).length);
    $('#session-overview-unread-count').textContent = String(agentSessions.filter((session) => session.hasUnread).length);
    $('#session-overview-favorite-count').textContent = String(agentSessions.filter((session) => isSessionOverviewFavorite(session.id)).length);

    document.querySelectorAll('[data-overview-agent]').forEach((button) => {
      const active = button.dataset.overviewAgent === sessionOverviewAgent;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-overview-status]').forEach((button) => {
      const active = button.dataset.overviewStatus === sessionOverviewStatus;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const searchMatcher = createSessionOverviewMatcher(sessionOverviewQuery, sessionOverviewRegex);
    const matches = getSessionOverviewMatches(searchMatcher);
    const searchError = searchMatcher.error || sessionOverviewBodyError;
    const searchBox = sessionOverviewSearch?.closest('.session-overview-search');
    searchBox?.classList.toggle('invalid', !!searchError);
    if (sessionOverviewRegexToggle) {
      sessionOverviewRegexToggle.classList.toggle('active', sessionOverviewRegex);
      sessionOverviewRegexToggle.setAttribute('aria-pressed', sessionOverviewRegex ? 'true' : 'false');
      sessionOverviewRegexToggle.title = sessionOverviewRegex ? '关闭正则表达式搜索' : '使用正则表达式搜索';
      sessionOverviewRegexToggle.setAttribute('aria-label', sessionOverviewRegexToggle.title);
    }
    if (sessionOverviewBodyToggle) {
      sessionOverviewBodyToggle.classList.toggle('active', sessionOverviewBodySearch);
      sessionOverviewBodyToggle.setAttribute('aria-pressed', sessionOverviewBodySearch ? 'true' : 'false');
      sessionOverviewBodyToggle.title = sessionOverviewBodySearch ? '关闭正文搜索' : '搜索用户和 Agent 正文';
      sessionOverviewBodyToggle.setAttribute('aria-label', sessionOverviewBodyToggle.title);
    }
    const favoriteMatches = matches.filter((session) => isSessionOverviewFavorite(session.id));
    const focusSessions = matches
      .filter((session) => !isSessionOverviewFavorite(session.id))
      .slice(0, 8);
    const focusIds = new Set(focusSessions.map((session) => session.id));
    const regularMatches = matches.filter((session) => !isSessionOverviewFavorite(session.id) && !focusIds.has(session.id));
    renderSessionOverviewFocus(focusSessions);
    if (sessionOverviewMatchCount) {
      sessionOverviewMatchCount.classList.toggle('invalid', !!searchError);
      sessionOverviewMatchCount.textContent = searchError
        || (sessionOverviewBodyLoading ? '搜索正文…'
          : ((sessionOverviewQuery.trim() || sessionOverviewStatus !== 'all' || sessionOverviewAgent !== 'all')
            ? `${matches.length} 条` : ''));
    }
    if (matches.length === 0) {
      const filtered = sessionOverviewQuery.trim() || sessionOverviewStatus !== 'all' || sessionOverviewAgent !== 'all';
      const emptyTitle = searchError
        ? (searchMatcher.error ? '正则表达式无效' : '正文搜索失败')
        : (filtered ? '没有匹配的会话' : '还没有会话');
      const emptyHint = searchError
        ? (searchMatcher.error ? '修正表达式后再试，或关闭“.*”使用普通搜索。' : searchError)
        : (filtered ? '调整搜索词或筛选条件后再试。' : '新开会话后，Claude 和 Codex 的会话都会汇总到这里。');
      sessionOverviewList.innerHTML = `
        <div class="session-overview-empty">
          <h2>${emptyTitle}</h2>
          <p>${emptyHint}</p>
          ${filtered ? '<button type="button" data-overview-clear>清除筛选</button>' : ''}
        </div>`;
      return;
    }

    const sections = favoriteMatches.length > 0 ? [buildSessionOverviewGroup('置顶', favoriteMatches, 'favorite')] : [];

    const buckets = new Map();
    const groupOrder = [];
    for (const group of groups) {
      buckets.set(group.id, []);
      groupOrder.push({ id: group.id, title: group.name });
    }
    const ungrouped = [];
    for (const session of regularMatches) {
      if (groups.length > 0) {
        if (session.group && buckets.has(session.group)) buckets.get(session.group).push(session);
        else ungrouped.push(session);
      }
    }

    if (groups.length > 0) {
      if (ungrouped.length > 0) groupOrder.push({ id: '', title: '未分组' });
      groupOrder.sort((a, b) => {
        const aItems = a.id ? buckets.get(a.id) : ungrouped;
        const bItems = b.id ? buckets.get(b.id) : ungrouped;
        return new Date(bItems[0]?.updated || 0) - new Date(aItems[0]?.updated || 0);
      });
      sections.push(...groupOrder.map((group) => {
        const items = group.id ? buckets.get(group.id) : ungrouped;
        const groupKey = group.id ? `group:${group.id}` : 'ungrouped';
        return items.length > 0 ? buildSessionOverviewGroup(group.title, items, groupKey) : '';
      }));
    } else {
      const dateBuckets = new Map();
      for (const session of regularMatches) {
        const label = getSessionOverviewDateBucket(session.updated);
        if (!dateBuckets.has(label)) dateBuckets.set(label, []);
        dateBuckets.get(label).push(session);
      }
      sections.push(...['今天', '昨天', '最近 7 天', '更早']
        .filter((label) => dateBuckets.has(label))
        .map((label) => buildSessionOverviewGroup(label, dateBuckets.get(label), `date:${label}`)));
    }
    sessionOverviewList.innerHTML = sections.join('');
  }

  function setSessionTitleAuditStatus(message, tone = '') {
    if (!sessionTitleAuditStatus) return;
    sessionTitleAuditStatus.textContent = message || '';
    sessionTitleAuditStatus.className = `session-title-audit-status${tone ? ` ${tone}` : ''}`;
  }

  function updateSessionTitleAuditApplyState() {
    if (!sessionTitleAuditApply || !sessionTitleAuditList) return;
    const selected = [...sessionTitleAuditList.querySelectorAll('[data-title-audit-select]:checked')];
    const valid = !sessionTitleAuditLoading && selected.length > 0 && selected.every((checkbox) => {
      const item = checkbox.closest('[data-title-audit-id]');
      const input = item?.querySelector('[data-title-audit-input]');
      const oldTitle = item?.dataset.titleAuditOld || '';
      const title = input?.value.trim() || '';
      return title && title !== oldTitle && item?.dataset.titleAuditActive !== 'true';
    });
    sessionTitleAuditApply.disabled = !valid;
    sessionTitleAuditApply.textContent = selected.length > 0 ? `应用所选（${selected.length}）` : '应用所选';
  }

  function renderSessionTitleAudit() {
    if (!sessionTitleAuditList) return;
    if (sessionTitleAuditLoading) {
      sessionTitleAuditList.innerHTML = '<div class="session-title-audit-loading">正在读取会话内容并生成标题建议…</div>';
      updateSessionTitleAuditApplyState();
      return;
    }
    if (sessionTitleAuditCandidates.length === 0) {
      sessionTitleAuditList.innerHTML = '<div class="session-title-audit-empty">没有可整理的候选标题。</div>';
      updateSessionTitleAuditApplyState();
      return;
    }
    const matchLabels = {
      'exact-first-line': '完整首行',
      'truncated-first-line': '首行截断',
      'prompt-prefix-across-lines': '跨行截断',
    };
    sessionTitleAuditList.innerHTML = sessionTitleAuditCandidates.map((candidate) => {
      const agent = normalizeAgent(candidate.agent);
      const suggestion = typeof candidate.suggestion === 'string' ? candidate.suggestion : '';
      const checked = suggestion && !candidate.active ? ' checked' : '';
      const userLines = Array.isArray(candidate.users) && candidate.users.length > 0
        ? `<ol>${candidate.users.map((text) => `<li>${escapeHtml(text)}</li>`).join('')}</ol>`
        : '<p>没有可用的用户消息线索。</p>';
      const assistantLines = Array.isArray(candidate.assistantTail) && candidate.assistantTail.length > 0
        ? candidate.assistantTail.map((text) => `<span class="session-title-audit-result">${escapeHtml(text)}</span>`).join('')
        : '';
      return `
        <article class="session-title-audit-item${candidate.active ? ' active' : ''}" data-title-audit-id="${escapeHtml(candidate.id)}" data-title-audit-old="${escapeHtml(candidate.title)}" data-title-audit-active="${candidate.active ? 'true' : 'false'}">
          <div class="session-title-audit-item-head">
            <label class="session-title-audit-check">
              <input type="checkbox" data-title-audit-select${checked}${candidate.active ? ' disabled' : ''}>
              选择修改
            </label>
            <span class="session-title-audit-agent agent-${agent}">${escapeHtml(AGENT_LABELS[agent])}</span>
            ${candidate.active ? '<span class="session-title-audit-running">运行中，完成后再整理</span>' : ''}
            <span class="session-title-audit-item-meta">${escapeHtml(matchLabels[candidate.matchType] || '首问派生')} · ${Number(candidate.messageCount) || 0} 条消息 · ${escapeHtml(timeAgo(candidate.updated))}</span>
          </div>
          <div class="session-title-audit-old"><strong>原标题</strong>${escapeHtml(candidate.title)}</div>
          <div class="session-title-audit-input-row">
            <label for="title-audit-${escapeHtml(candidate.id)}">新标题</label>
            <input id="title-audit-${escapeHtml(candidate.id)}" type="text" maxlength="100" value="${escapeHtml(suggestion)}" placeholder="填写 12–30 字的内容型标题" autocomplete="off" data-title-audit-input${candidate.active ? ' disabled' : ''}>
          </div>
          <details class="session-title-audit-context">
            <summary>查看对话线索（${(candidate.users || []).length} 条用户消息）</summary>
            ${userLines}
            ${assistantLines}
          </details>
        </article>`;
    }).join('');
    updateSessionTitleAuditApplyState();
  }

  function setSessionOverviewContentInert(inert) {
    if (!sessionOverview) return;
    sessionOverview.querySelectorAll(':scope > .session-overview-header, :scope > .session-overview-controls, :scope > .session-overview-scroll')
      .forEach((element) => { element.inert = inert; });
  }

  function isSessionTitleAuditHistoryState(state) {
    return !!(state && state.ccWebView === 'session-title-audit');
  }

  function openSessionTitleAudit(options = {}) {
    if (!sessionTitleAudit || !sessionTitleAuditApply) return;
    if (!options.fromHistory && !isSessionTitleAuditHistoryState(history.state)) {
      const currentState = history.state && typeof history.state === 'object' ? history.state : {};
      history.pushState({ ...currentState, ccWebView: 'session-title-audit' }, '', location.href);
    }
    sessionTitleAuditHistoryEntry = true;
    sessionTitleAudit.hidden = false;
    sessionTitleAudit.setAttribute('aria-hidden', 'false');
    setSessionOverviewContentInert(true);
    sessionTitleAuditCandidates = [];
    sessionTitleAuditLoading = true;
    setSessionTitleAuditStatus('正在扫描 Claude 与 Codex 会话标题…');
    renderSessionTitleAudit();
    send({ type: 'audit_session_titles' });
    requestAnimationFrame(() => sessionTitleAuditClose?.focus());
  }

  function closeSessionTitleAudit(options = {}) {
    if (!sessionTitleAudit || sessionTitleAudit.hidden) return;
    const shouldRestoreHistory = !options.fromHistory
      && sessionTitleAuditHistoryEntry
      && isSessionTitleAuditHistoryState(history.state);
    sessionTitleAuditHistoryEntry = false;
    sessionTitleAudit.hidden = true;
    sessionTitleAudit.setAttribute('aria-hidden', 'true');
    setSessionOverviewContentInert(false);
    sessionTitleAuditCandidates = [];
    sessionTitleAuditLoading = false;
    if (sessionTitleAuditList) sessionTitleAuditList.innerHTML = '';
    setSessionTitleAuditStatus('');
    if (sessionTitleAuditApply) {
      sessionTitleAuditApply.disabled = true;
      sessionTitleAuditApply.textContent = '应用所选';
    }
    if (options.restoreFocus !== false) sessionOverviewTitleAuditBtn?.focus();
    if (shouldRestoreHistory) history.back();
  }

  function applySelectedSessionTitles() {
    if (!sessionTitleAuditList || !sessionTitleAuditApply) return;
    const changes = [...sessionTitleAuditList.querySelectorAll('[data-title-audit-select]:checked')]
      .map((checkbox) => {
        const item = checkbox.closest('[data-title-audit-id]');
        const input = item?.querySelector('[data-title-audit-input]');
        return {
          id: item?.dataset.titleAuditId || '',
          oldTitle: item?.dataset.titleAuditOld || '',
          newTitle: input?.value.trim() || '',
        };
      })
      .filter((change) => change.id && change.newTitle && change.newTitle !== change.oldTitle);
    if (changes.length === 0) return;
    sessionTitleAuditLoading = true;
    sessionTitleAuditApply.disabled = true;
    sessionTitleAuditApply.textContent = '应用中…';
    setSessionTitleAuditStatus('正在备份原会话并写入标题…');
    send({ type: 'apply_session_titles', changes });
  }

  function isSessionOverviewHistoryState(state) {
    return !!(state && state.ccWebView === 'session-overview');
  }

  function getHistorySessionId(state = history.state) {
    return state && typeof state === 'object' && typeof state.ccWebSessionId === 'string'
      ? state.ccWebSessionId
      : null;
  }

  function buildSessionHistoryState(sessionId, options = {}) {
    const currentState = history.state && typeof history.state === 'object' ? history.state : {};
    const nextState = { ...currentState };
    if (sessionId) {
      nextState.ccWebSessionId = sessionId;
    } else {
      delete nextState.ccWebSessionId;
    }
    if (!options.preserveView) delete nextState.ccWebView;
    return nextState;
  }

  function pushSessionHistory(sessionId) {
    if (!sessionId || getHistorySessionId() === sessionId) return;
    history.pushState(buildSessionHistoryState(sessionId), '', location.href);
  }

  function replaceSessionHistory(sessionId, options = {}) {
    const currentState = history.state && typeof history.state === 'object' ? history.state : {};
    const hasSameSession = sessionId
      ? currentState.ccWebSessionId === sessionId
      : !Object.prototype.hasOwnProperty.call(currentState, 'ccWebSessionId');
    if (hasSameSession && (options.preserveView || !currentState.ccWebView)) return;
    history.replaceState(buildSessionHistoryState(sessionId, options), '', location.href);
  }

  function syncSessionHistory(sessionId) {
    replaceSessionHistory(sessionId || null, { preserveView: true });
  }

  function openSessionOverview(options = {}) {
    if (!sessionOverview || sessionOverviewOpen) return;
    if (!options.fromHistory && !isSessionOverviewHistoryState(history.state)) {
      const currentState = history.state && typeof history.state === 'object' ? history.state : {};
      history.pushState({ ...currentState, ccWebView: 'session-overview' }, '', location.href);
    }
    sessionOverviewHistoryEntry = true;
    sessionOverviewOpen = true;
    sessionOverview.hidden = false;
    sessionOverview.setAttribute('aria-hidden', 'false');
    if (app) app.inert = true;
    if (window.matchMedia('(max-width: 768px)').matches) closeSidebar();
    renderSessionOverview();
    if (sessionOverviewBodySearch && sessionOverviewQuery.trim()) scheduleSessionOverviewBodySearch();
    requestAnimationFrame(() => sessionOverviewSearch?.focus());
  }

  function closeSessionOverview(options = {}) {
    if (!sessionOverview || !sessionOverviewOpen) return;
    if (sessionTitleAudit && !sessionTitleAudit.hidden) {
      closeSessionTitleAudit({ restoreFocus: false });
    }
    const shouldRestoreHistory = !options.fromHistory
      && sessionOverviewHistoryEntry
      && isSessionOverviewHistoryState(history.state);
    sessionOverviewHistoryEntry = false;
    sessionOverviewOpen = false;
    sessionOverview.hidden = true;
    sessionOverview.setAttribute('aria-hidden', 'true');
    clearSessionOverviewBodySearch();
    if (app) app.inert = false;
    if (options.restoreFocus !== false) sessionOverviewBtn?.focus();
    if (shouldRestoreHistory) history.back();
  }

  function openSessionFromOverview(sessionId) {
    const meta = getSessionMeta(sessionId);
    if (!meta) return;
    const targetAgent = normalizeAgent(meta.agent);
    if (getHistorySessionId() === sessionId) {
      closeSessionOverview({ restoreFocus: false });
    } else {
      // Replace the overview entry so Back returns to the session that opened it,
      // not the overview that was just dismissed.
      closeSessionOverview({ fromHistory: true, restoreFocus: false });
      replaceSessionHistory(sessionId);
    }
    if (targetAgent !== currentAgent) {
      syncViewForAgent(targetAgent, { preserveCurrent: false, loadLast: false });
    }
    openSession(sessionId, { fromHistory: true });
  }

  function shouldOverlayRuntimeBadge() {
    return window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
  }

  function formatCwdBadgePath(cwd, homeDir) {
    const normalize = (value) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const full = normalize(cwd);
    if (!full) return '';
    const home = normalize(homeDir);
    // 只有确实在 home 下才写 ~：否则 ~/huxiaojie/ai_workspace 展开会变成
    // /home/huxiaojie/huxiaojie/ai_workspace，看起来像一条能直接用的路径。
    if (home && (full === home || full.startsWith(home + '/'))) {
      const rest = full.slice(home.length).replace(/^\/+/, '');
      return rest ? `~/${rest}` : '~';
    }
    // 不在 home 下：保留末尾两段，前面的层级用 … 表示省略，避免和 ~ 一样引起误解。
    const parts = full.split('/').filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : full;
  }

  function updateCwdBadge() {
    if (!chatCwd) return;
    if (currentCwd) {
      chatCwd.textContent = formatCwdBadgePath(currentCwd, currentHomeDir);
      chatCwd.title = currentCwd;
    } else {
      chatCwd.textContent = '';
      chatCwd.title = '';
    }
    chatCwd.hidden = !currentCwd || (currentSessionRunning && shouldOverlayRuntimeBadge());
  }

  // Codex 和 Claude 都按会话选择 transport/upstream；custom 模板仍使用自己的 endpoint。
  function updateGatewayBadge() {
    if (!chatGateway) return;
    // 欢迎页（没有会话）不显示，与 cwd 徽标同一口径
    if (!currentSessionId) {
      chatGateway.hidden = true;
      if (chatGatewayAnchor) chatGatewayAnchor.hidden = true;
      chatGateway.textContent = '';
      chatGateway.title = '';
      syncGatewayMenu('');
      return;
    }
    const config = codexConfigCache || {};
    if (currentAgent === 'codex' && config.mode === 'custom') {
      const profile = (Array.isArray(config.profiles) ? config.profiles : [])
        .find((item) => item && item.name === config.activeProfile) || null;
      chatGateway.textContent = '自定义 Profile';
      chatGateway.title = `当前网关: 自定义 Profile${profile?.name ? `（${profile.name}）` : ''}`
        + `\nAPI Base: ${profile?.apiBase || '未设置'}`
        + '\ncustom 模式不走内置网关，要切网关先在设置里改回「本地配置」';
      chatGateway.disabled = true;
      chatGateway.hidden = false;
      if (chatGatewayAnchor) chatGatewayAnchor.hidden = false;
      syncGatewayMenu('');
      return;
    }
    if (currentAgent === 'claude' && currentClaudeMode === 'custom') {
      chatGateway.textContent = '自定义模板';
      chatGateway.title = '当前使用 Claude 自定义模板 endpoint，不经过内置网关；切回「本地配置」后可切换网关。';
      chatGateway.disabled = true;
      chatGateway.hidden = false;
      if (chatGatewayAnchor) chatGatewayAnchor.hidden = false;
      syncGatewayMenu('');
      return;
    }
    // 会话级值为空 = 建会话时没有单独选过（旧会话/导入会话），agy 回退到 CLI/默认配置，其余跟着全局配置走
    const sessionLevel = currentCodexGateway ? normalizeGatewayForAgent(currentAgent, currentCodexGateway) : '';
    if (currentAgent === 'agy' && !sessionLevel) {
      chatGateway.textContent = 'CLI / 默认配置';
      chatGateway.title = '当前路由: Antigravity 默认配置（~/.agents/antigravity.env 或 CLI 团队默认）'
        + '\n本会话未单独指定网关；点击切换可固定为指定网关（下一轮生效）';
      chatGateway.disabled = false;
      chatGateway.hidden = false;
      if (chatGatewayAnchor) chatGatewayAnchor.hidden = false;
      syncGatewayMenu(CLI_DEFAULT_GATEWAY);
      return;
    }
    const gateway = sessionLevel || normalizeGatewayForAgent(currentAgent, config.gateway || defaultNewSessionGateway(currentAgent));
    chatGateway.textContent = GATEWAY_LABELS[gateway];
    chatGateway.title = `当前路由: ${GATEWAY_LABELS[gateway]}`
      + `\n来源: ${sessionLevel ? '本会话创建时选择' : '全局配置（本会话未单独指定）'}`
      + (currentAgent === 'agy'
        ? '\nAntigravity 直接连接选定网关（下一轮生效）'
        : '\n点击切换网关（下一轮生效）');
    chatGateway.disabled = false;
    chatGateway.hidden = false;
    if (chatGatewayAnchor) chatGatewayAnchor.hidden = false;
    syncGatewayMenu(gateway);
  }

  // 网关菜单只服务上面那颗徽标，状态与它同源，所以由 updateGatewayBadge 一并同步
  function syncGatewayMenu(activeGateway) {
    if (!chatGatewayMenu) return;
    chatGatewayMenu.querySelectorAll('[data-gateway]').forEach((btn) => {
      const gatewayId = String(btn.dataset.gateway || '');
      // 只有 agy 有「CLI 默认」这一档。
      btn.hidden = currentAgent !== 'agy' && gatewayId === CLI_DEFAULT_GATEWAY;
      btn.classList.toggle('active', !!activeGateway && gatewayId === activeGateway);
    });
    // 没有可选中的网关（claude 会话、custom 模式、欢迎页）就不留开着的一半菜单
    if (!activeGateway) closeGatewayMenu();
  }

  function closeGatewayMenu() {
    if (!chatGatewayMenu) return;
    chatGatewayMenu.hidden = true;
    if (chatGateway) chatGateway.setAttribute('aria-expanded', 'false');
  }

  function positionChatMenu(trigger, menu) {
    if (!trigger || !menu || menu.hidden || trigger.hidden) return;
    menu.style.transform = '';
    const triggerRect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const gutter = 10;
    const maxLeft = window.innerWidth - gutter - menuRect.width;
    const centeredLeft = triggerRect.left + triggerRect.width / 2 - menuRect.width / 2;
    const clampedDelta = Math.max(gutter, Math.min(centeredLeft, maxLeft)) - centeredLeft;
    menu.style.right = 'auto';
    menu.style.transform = clampedDelta ? `translateX(calc(-50% + ${clampedDelta}px))` : '';
  }

  function toggleGatewayMenu() {
    if (!chatGatewayMenu || !chatGateway || chatGateway.disabled) return;
    const willOpen = chatGatewayMenu.hidden;
    // 两个下拉落在同一个位置，开一个就把另一个收起来
    if (willOpen) closeAgentMenu();
    chatGatewayMenu.hidden = !willOpen;
    chatGateway.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) positionChatMenu(chatGateway, chatGatewayMenu);
  }

  // 输入框左侧的模型徽标。Claude 的思考强度是独立的 currentEffort；
  // Codex 则把强度写进模型名的 (level) 后缀，这里拆出来统一渲染成「模型 · 强度」。
  function updateModelBadge() {
    if (!chatModelState) return;
    // 没有会话时（欢迎页）不显示；有会话就一定显示，哪怕模型和强度都没显式设过
    if (!currentSessionId) {
      chatModelState.hidden = true;
      chatModelState.textContent = '';
      chatModelState.title = '';
      return;
    }
    const raw = String(currentModel || '').trim();
    let base = raw;
    let level = String(currentEffort || '').trim();
    if (currentAgent === 'codex') {
      ({ base, level } = _splitCodexThinkingModel(raw));
    } else if (currentAgent === 'agy') {
      const split = _splitAgyThinkingModel(raw);
      base = split.base;
      // Orchestrator 这类模型没有档位，别把旧会话残留的 effort 显示成有效设置
      level = split.level
        || (getAgyEffortOptions(split.base).length > 0 ? String(currentEffort || '').trim() : '');
    }
    // 服务端下发的 Claude 模型名是 opus/sonnet/haiku 槽位别名，这里用 model_options 带来的
    // aliasModels 还原成真实模型名（服务端已剥掉 [1m]，与终端 /model 的显示口径一致）。
    // 目录还没到、或本来就填的是完整模型名时，aliasModels 查不到，按原样显示。
    const aliasModels = currentAgent === 'claude' ? (modelCatalog?.aliasModels || {}) : {};
    // session.model 为空说明从没跑过 /model，会话用的是 CLI 自己的默认模型，服务端也不知道具体是哪个
    const modelLabel = (currentAgent === 'agy' ? (_agyFamilyLabel(base) || base) : (aliasModels[base] || base)) || '默认模型';
    // 没显式设过强度时也把这一段占住，徽标始终是「模型 · 强度」两段，不用悬停才知道
    const levelLabel = level || '默认';
    chatModelState.textContent = `${modelLabel} · ${levelLabel}`;
    const slotNote = (!base || modelLabel === base) ? '' : `（${base} 槽位）`;
    chatModelState.title = `模型: ${modelLabel}${slotNote}\n思考强度: ${levelLabel}\n点击切换`;
    chatModelState.hidden = false;
  }

  function setCurrentSessionRunningState(isRunning) {
    const running = !!isRunning;
    currentSessionRunning = running;
    if (chatRuntimeState) {
      chatRuntimeState.hidden = !running;
      chatRuntimeState.textContent = running ? '运行中' : '';
    }
    updateCwdBadge();
  }

  function updateAgentScopedUI() {
    if (chatAgentBtn) {
      chatAgentBtn.textContent = AGENT_LABELS[currentAgent];
      chatAgentBtn.setAttribute('aria-expanded', chatAgentMenu && !chatAgentMenu.hidden ? 'true' : 'false');
    }
    if (chatAgentMenu) {
      chatAgentMenu.querySelectorAll('.chat-agent-option').forEach((btn) => {
        const active = btn.dataset.agent === currentAgent;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
    if (importSessionBtn) {
      if (currentAgent === 'codex') {
        importSessionBtn.textContent = '导入本地 Codex 会话';
        importSessionBtn.disabled = false;
        importSessionBtn.title = '';
      } else if (currentAgent === 'agy') {
        importSessionBtn.textContent = '导入本地 Antigravity 会话';
        importSessionBtn.disabled = true;
        importSessionBtn.title = '暂不支持导入本地 Antigravity 会话';
      } else {
        importSessionBtn.textContent = '导入本地 Claude 会话';
        importSessionBtn.disabled = false;
        importSessionBtn.title = '';
      }
    }
    updateModelBadge();
    updateGatewayBadge();
  }

  // 模型候选随当前会话网关变化，重新向服务端要一份按网关过滤后的列表；
  // seq 用来丢弃切换网关时先发后到的旧回执。
  function requestModelCatalog() {
    if (!isWsConnected()) return;
    modelCatalogRequestSeq += 1;
    send({
      type: 'list_models',
      agent: currentAgent,
      sessionId: currentSessionId || '',
      seq: modelCatalogRequestSeq,
    });
  }

  function setCurrentAgent(agent) {
    currentAgent = normalizeAgent(agent);
    localStorage.setItem('cc-web-agent', currentAgent);
    // 本页选择另记一份 sessionStorage，刷新时优先恢复它而非全局最后一次选择
    sessionStorage.setItem('cc-web-agent', currentAgent);
    currentMode = localStorage.getItem(getAgentModeStorageKey(currentAgent)) || 'yolo';
    modeSelect.value = currentMode;
    updateAgentScopedUI();
    if (currentAgent === 'agy' && !agyModelsQueried && isWsConnected()) {
      requestModelCatalog();
    }
  }

  function closeAgentMenu() {
    if (!chatAgentMenu) return;
    chatAgentMenu.hidden = true;
    if (chatAgentBtn) chatAgentBtn.setAttribute('aria-expanded', 'false');
  }

  function toggleAgentMenu() {
    if (!chatAgentMenu || !chatAgentBtn) return;
    const willOpen = chatAgentMenu.hidden;
    chatAgentMenu.hidden = !willOpen;
    chatAgentBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    if (willOpen) positionChatMenu(chatAgentBtn, chatAgentMenu);
  }

  function resetChatView(agent) {
    closeFilePreview({ clearHistory: true });
    setCurrentAgent(agent);
    currentSessionId = null;
    syncSessionHistory(null);
    loadedHistorySessionId = null;
    clearSessionLoading();
    setCurrentSessionRunningState(false);
    currentCwd = null;
    currentCodexGateway = '';
    currentModel = currentAgent === 'claude'
      ? 'opus'
      : (currentAgent === 'agy' ? (modelCatalog?.agyDefaultModel || '') : '');
    currentEffort = '';
    isGenerating = false;
    queuedGenerationRestartSessionId = null;
    pendingText = '';
    streamingSegments = [];
    pendingBackgroundTasks = [];
    pendingAttachments = [];
    uploadingAttachments = [];
    activeToolCalls.clear();
    sendBtn.hidden = false;
    abortBtn.hidden = true;
    setCurrentSessionTitle();
    updateCwdBadge();
    updateGatewayBadge();
    updateModelBadge();
    renderInteractiveHost();
    virtForget();
    messagesDiv.innerHTML = buildWelcomeMarkup(currentAgent);
    scheduleNavRebuild();
    setStatsDisplay(null);
    setTurnStatsDisplay(null);
    setContextUsageDisplay(null);
    renderPendingAttachments();
    renderMessageQueue();
    syncComposerAction();
    highlightActiveSession();
    restoreComposerDraft(agent, null);
  }

  // 快照到达后是否保留“正在生成”的界面（停止按钮）。欢迎页首条消息在等
  // 模型目录/代理时收到 session_info（isRunning=true、带 requestId），会话 id
  // 刚变成新 id 也不能把这一轮收掉，否则用户没机会取消。
  function resolveSnapshotGenerating(snapshot, options, state) {
    const preserveStreaming = !!(
      options.preserveStreaming && state.isGenerating
      && snapshot.sessionId === state.currentSessionId && snapshot.isRunning
    );
    const keepGenerating = preserveStreaming
      || !!(options.keepGenerating && state.isGenerating && snapshot.isRunning);
    return { preserveStreaming, keepGenerating };
  }

  function applySessionSnapshot(snapshot, options = {}) {
    if (!snapshot) return;
    const { preserveStreaming, keepGenerating } = resolveSnapshotGenerating(
      snapshot, options, { isGenerating, currentSessionId },
    );
    const previousSessionId = currentSessionId;
    const previousAgent = currentAgent;
    if (previousSessionId !== snapshot.sessionId) {
      closeFilePreview({ clearHistory: true });
      saveComposerDraft(previousAgent, previousSessionId);
    }
    if (isGenerating && !keepGenerating) {
      isGenerating = false;
      queuedGenerationRestartSessionId = null;
      sendBtn.hidden = false;
      abortBtn.hidden = true;
      pendingText = '';
      streamingSegments = [];
      activeToolCalls.clear();
      pendingBackgroundTasks = [];
    } else if (keepGenerating) {
      isGenerating = true;
      sendBtn.hidden = true;
      abortBtn.hidden = false;
    }
    currentSessionId = snapshot.sessionId;
    syncSessionHistory(currentSessionId);
    loadedHistorySessionId = snapshot.sessionId;
    if (snapshot.isRunning === false) {
      for (const [requestId, item] of pendingInteractions) {
        if (item.sessionId === snapshot.sessionId) {
          pendingInteractions.delete(requestId);
          submittingInteractions.delete(requestId);
        }
      }
    }
    renderInteractiveHost();
    setLastSessionForAgent(snapshot.agent, currentSessionId);
    setCurrentSessionTitle(snapshot.title);
    setCurrentAgent(snapshot.agent);
    migratePendingComposerDraft(snapshot.sessionId, snapshot.agent);
    if (previousSessionId !== currentSessionId || previousAgent !== currentAgent) {
      restoreComposerDraft(currentAgent, currentSessionId);
    }
    setCurrentSessionRunningState(snapshot.isRunning);
    setStatsDisplay(snapshot);
    setTurnStatsDisplay(snapshot.lastTurnStats);
    setContextUsageDisplay(snapshot.contextUsage);
    currentCwd = snapshot.cwd || null;
    updateCwdBadge();
    const previousGateway = currentCodexGateway;
    currentCodexGateway = snapshot.codexGateway || '';
    updateGatewayBadge();
    if (previousSessionId !== currentSessionId || previousAgent !== currentAgent
        || previousGateway !== currentCodexGateway) {
      requestModelCatalog();
    }
    if (snapshot.mode && MODE_LABELS[snapshot.mode]) {
      currentMode = snapshot.mode;
      modeSelect.value = currentMode;
      localStorage.setItem(getAgentModeStorageKey(currentAgent), currentMode);
    }
    currentModel = snapshot.model || '';
    currentEffort = snapshot.effort || '';
    updateModelBadge();
    if (!preserveStreaming) {
      closeMsgSearch();   // 整棵消息树被重建，旧的 mark 引用全部失效
      renderMessages(snapshot.messages || [], { immediate: !!options.immediate });
      rebuildPromptHistory(snapshot.messages || []);
    }
    // 生成态被保留但消息树刚重建时，流式气泡也一起没了。重新建一个空的，
    // 否则等代理就绪后的 text_delta 找不到挂载点，本轮输出会整段丢失。
    if (keepGenerating && !preserveStreaming) startGenerating();
    renderMessageQueue();
    syncComposerAction();
    highlightActiveSession();
    // 会话快照只来自打开/切换/新建会话，这时把侧栏定位到当前会话
    pendingSidebarReveal = true;
    renderSessionList();
    if (!options.skipCloseSidebar) closeSidebar();
    if (snapshot.hasUnread && !options.suppressUnreadToast) {
      showToast('后台任务已完成', snapshot.sessionId);
    }
  }

  function syncViewForAgent(agent, options = {}) {
    const targetAgent = normalizeAgent(agent);
    const { preserveCurrent = true, loadLast = true } = options;
    if (targetAgent !== currentAgent) saveComposerDraft(currentAgent, currentSessionId);
    setCurrentAgent(targetAgent);
    renderSessionList();

    const currentMeta = currentSessionId ? getSessionMeta(currentSessionId) : null;
    if (preserveCurrent && currentMeta && normalizeAgent(currentMeta.agent) === targetAgent) {
      highlightActiveSession();
      return;
    }

    // 会话视图切到别的 Agent：摘掉本连接在旧会话上的挂载。
    // 欢迎页也可能有已发出、会话尚未创建的请求（currentSessionId 为 null），
    // 同样要通知服务端；否则旧请求的 session_info / 流式输出和取消回包会落到
    // 新 Agent 的欢迎页上。不能只看 isGenerating：别的快照会把它清掉，
    // 而待建请求仍在服务端排队（例如还在等模型目录）。
    const leavingOtherAgentSession = currentSessionId
      && (!currentMeta || normalizeAgent(currentMeta.agent) !== targetAgent);
    if (leavingOtherAgentSession || (!currentSessionId && (isGenerating || pendingCreationRequests.size > 0))) {
      clearPendingCreationRequests();
      send({ type: 'detach_view' });
    }

    resetChatView(targetAgent);

    if (!loadLast) return;
    const lastSessionId = getLastSessionForAgent(targetAgent);
    const lastMeta = lastSessionId ? getSessionMeta(lastSessionId) : null;
    if (lastMeta && normalizeAgent(lastMeta.agent) === targetAgent) {
      openSession(lastSessionId);
    }
  }

  function getSessionLoadLabel(sessionId) {
    const meta = sessionId ? getSessionMeta(sessionId) : null;
    const title = meta?.title ? `“${meta.title}”` : '所选会话';
    return `正在载入 ${title} 的完整消息记录…`;
  }

  function setSessionLoading(sessionId, options = {}) {
    const loading = !!sessionId;
    const blocking = options.blocking !== false;
    activeSessionLoad = loading ? { sessionId, blocking, snapshot: null } : null;
    const showOverlay = !!(loading && blocking);
    document.body.classList.toggle('session-loading-active', showOverlay);
    sessionLoadingOverlay.hidden = !showOverlay;
    sessionLoadingOverlay.setAttribute('aria-hidden', showOverlay ? 'false' : 'true');
    sessionLoadingLabel.textContent = loading ? (options.label || getSessionLoadLabel(sessionId)) : '正在整理消息与上下文…';
    msgInput.disabled = showOverlay;
    modeSelect.disabled = showOverlay;
    sendBtn.disabled = showOverlay;
    abortBtn.disabled = showOverlay;
    if (showOverlay && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }

  function clearSessionLoading(sessionId) {
    if (sessionId && activeSessionLoad && activeSessionLoad.sessionId !== sessionId) return;
    setSessionLoading(null, { blocking: false });
  }

  function isBlockingSessionLoad(sessionId) {
    return !!(activeSessionLoad &&
      activeSessionLoad.blocking &&
      (!sessionId || activeSessionLoad.sessionId === sessionId));
  }

  function finishSessionSwitch(sessionId) {
    if (isBlockingSessionLoad(sessionId)) {
      // 非 force 的 scrollToBottom 会先看 stickToBottom：加载期间用户自己往上翻过就不再强制
      // 落底，否则每打开一个长会话，最后一块历史到齐时都会把人从正在读的地方拽回底部
      scrollToBottom();
      requestAnimationFrame(() => {
        clearSessionLoading(sessionId);
        tryDispatchQueuedMessage(sessionId);
      });
      return;
    }
    clearSessionLoading(sessionId);
    tryDispatchQueuedMessage(sessionId);
  }

  function finalizeLoadedSession(sessionId) {
    if (activeSessionLoad?.sessionId === sessionId && activeSessionLoad.snapshot) {
      activeSessionLoad.snapshot.complete = true;
      cacheSessionSnapshot(activeSessionLoad.snapshot);
    }
    finishSessionSwitch(sessionId);
  }

  function beginSessionSwitch(sessionId, options = {}) {
    if (!sessionId) return;
    const blocking = options.blocking !== false;
    const force = options.force === true;
    if (!force && activeSessionLoad?.sessionId === sessionId) return;
    if (!force && sessionId === currentSessionId && !activeSessionLoad) return;
    if (sessionId !== currentSessionId) saveComposerDraft(currentAgent, currentSessionId);
    renderEpoch++;
    loadedHistorySessionId = null;
    setSessionLoading(sessionId, { blocking, label: options.label });
    send({ type: 'load_session', sessionId });
  }

  function showCachedSession(sessionId) {
    const snapshot = buildCachedSessionSnapshot(sessionId);
    if (!snapshot) return false;
    // 从欢迎页直接打开缓存会话同样要摘挂载：欢迎页可能还有待建请求，
    // 它迟到的 session_info 会把页面切回那个会话。
    if ((currentSessionId && currentSessionId !== sessionId)
        || (!currentSessionId && pendingCreationRequests.size > 0)) {
      clearPendingCreationRequests();
      send({ type: 'detach_view' });
    }
    clearSessionLoading();
    touchSessionCache(sessionId);
    applySessionSnapshot(snapshot, { immediate: true, suppressUnreadToast: true });
    return true;
  }

  function openSession(sessionId, options = {}) {
    if (!sessionId) return;
    const meta = getSessionMeta(sessionId);
    if (meta?.title) setCurrentSessionTitle(meta.title);
    if (options.recordHistory) {
      pushSessionHistory(sessionId);
    } else if (!options.fromHistory && !getHistorySessionId() && !history.state?.ccWebView) {
      replaceSessionHistory(sessionId);
    }
    if (options.forceSync) {
      beginSessionSwitch(sessionId, { blocking: options.blocking !== false, force: true, label: options.label });
      return;
    }
    if (!options.force && sessionId === currentSessionId && !activeSessionLoad) return;

    const disposition = getSessionCacheDisposition(sessionId);
    if (disposition === 'strong') {
      showCachedSession(sessionId);
      return;
    }
    if (disposition === 'weak' && showCachedSession(sessionId)) {
      beginSessionSwitch(sessionId, { blocking: false, force: true, label: options.label });
      return;
    }
    beginSessionSwitch(sessionId, { blocking: options.blocking !== false, force: options.force === true, label: options.label });
  }

  function setStatsDisplay(msg) {
    if ((currentAgent === 'codex' || currentAgent === 'agy') && msg && msg.totalUsage) {
      const usage = msg.totalUsage;
      if ((usage.inputTokens || 0) > 0 || (usage.outputTokens || 0) > 0) {
        const cacheText = usage.cachedInputTokens ? ` · cache ${usage.cachedInputTokens}` : '';
        costDisplay.textContent = `in ${usage.inputTokens} · out ${usage.outputTokens}${cacheText}`;
        return;
      }
    }
    if (msg && typeof msg.totalCost === 'number' && msg.totalCost > 0) {
      costDisplay.textContent = `$${msg.totalCost.toFixed(4)}`;
      return;
    }
    costDisplay.textContent = '';
  }

  function formatTurnRate(value, digits = 1) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return '--';
    return number.toFixed(digits).replace(/\.0$/, '');
  }

  function describeTurnStats(stats) {
    if (!stats || !stats.usage) return '';
    const usage = stats.usage;
    const hasCacheRate = typeof stats.cacheHitRate === 'number' && Number.isFinite(stats.cacheHitRate);
    const hasSpeed = typeof stats.outputTokensPerSecond === 'number' && Number.isFinite(stats.outputTokensPerSecond);
    const cachePercent = hasCacheRate ? formatTurnRate(stats.cacheHitRate * 100, 1) : '--';
    const speed = hasSpeed ? formatTurnRate(stats.outputTokensPerSecond, 1) : '--';
    const durationSeconds = Number(stats.durationMs) > 0 ? (Number(stats.durationMs) / 1000).toFixed(2) : '--';
    const lines = [
      `本轮输入 ${usage.inputTokens} tokens`,
      `缓存读取 ${usage.cachedInputTokens} tokens`,
    ];
    if (Number(usage.cacheCreationInputTokens) > 0) lines.push(`缓存写入 ${usage.cacheCreationInputTokens} tokens`);
    lines.push(`输出 ${usage.outputTokens} tokens`);
    lines.push(`缓存命中 ${cachePercent === '--' ? '--' : `${cachePercent}%`}`);
    lines.push(`输出速度 ${speed === '--' ? '--' : `${speed} tok/s`}（${durationSeconds}s）`);
    if (stats.durationSource === 'claude_api_duration') {
      lines.push('时间口径：本轮 Claude API 实际耗时（累计 API 耗时减去上一轮基线），不含工具执行等待');
    } else if (stats.durationSource === 'codex_turn_started_to_completed') {
      lines.push('时间口径：Codex turn.started 至 turn.completed，包含工具执行等待，不含 CLI 启动');
    } else if (stats.durationSource === 'codex_turn_duration') {
      lines.push('时间口径：Codex turn.completed 自带的 duration，不含 CLI 启动');
    } else {
      lines.push('时间口径：本轮进程启动至结束，包含启动和工具执行等待');
    }
    return lines.join('\n');
  }

  function setTurnStatsDisplay(stats) {
    if (!turnStatsEl || !turnCacheHitEl || !turnOutputSpeedEl) return;
    if (!stats || !stats.usage) {
      turnStatsEl.classList.add('is-empty');
      turnStatsEl.title = '';
      turnCacheHitEl.textContent = '--';
      turnOutputSpeedEl.textContent = '--';
      turnStatsEl.setAttribute('aria-label', '本轮缓存命中率和 token 输出速度暂不可用');
      return;
    }
    const cacheRate = typeof stats.cacheHitRate === 'number' ? stats.cacheHitRate : NaN;
    const speed = typeof stats.outputTokensPerSecond === 'number' ? stats.outputTokensPerSecond : NaN;
    turnStatsEl.classList.remove('is-empty');
    turnCacheHitEl.textContent = Number.isFinite(cacheRate) ? `${formatTurnRate(cacheRate * 100)}%` : '--';
    turnOutputSpeedEl.textContent = Number.isFinite(speed) ? formatTurnRate(speed) : '--';
    turnStatsEl.title = describeTurnStats(stats);
    turnStatsEl.setAttribute('aria-label', `本轮缓存命中 ${turnCacheHitEl.textContent}，输出 ${turnOutputSpeedEl.textContent} tokens每秒`);
  }

  function formatContextTokenCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '--';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, '')}k`;
    return String(Math.round(n));
  }

  function describeContextUsage(ctx) {
    if (!ctx) return '';
    if (ctx.percent === null || ctx.percent === undefined || !Number.isFinite(Number(ctx.percent))) {
      if (Number.isFinite(Number(ctx.usedTokens)) && Number(ctx.usedTokens) > 0) {
        return `上下文占用 ${formatContextTokenCount(ctx.usedTokens)}（窗口上限待获取）`;
      }
      if (ctx.agent === 'agy') return '上下文占比暂不可用（完成对话或打开历史会话后自动获取）';
      return '上下文占比暂不可用';
    }
    const pct = Number(ctx.percent);
    const lines = [
      `上下文占用 ${formatContextTokenCount(ctx.usedTokens)} / ${formatContextTokenCount(ctx.windowTokens)} (${pct.toFixed(1)}%)`,
    ];
    if (Number.isFinite(Number(ctx.usageTokens)) && Number(ctx.usageTokens) > 0) {
      lines.push(`API 上报：${Number(ctx.usageTokens).toLocaleString('en-US')} tokens`);
    }
    if (ctx.agent === 'agy' && ctx.autoCompactOverride) {
      const rawWin = Number(ctx.modelWindowTokens);
      const rawWinText = Number.isFinite(rawWin) && rawWin > 0
        ? `，模型原始窗口 ${formatContextTokenCount(rawWin)}`
        : '';
      lines.push(`自动压缩上限：AGY_CLI_AUTO_COMPACT_OVERRIDE=${ctx.autoCompactOverride}${rawWinText}`);
    }
    if (Number.isFinite(Number(ctx.estimatedSegmentTokens)) && Number(ctx.estimatedSegmentTokens) > 0) {
      const kb = Number(ctx.segmentBytes) > 0 ? ` (${(Number(ctx.segmentBytes) / 1024).toFixed(1)} KB)` : '';
      lines.push(`未压缩段估算：${Number(ctx.estimatedSegmentTokens).toLocaleString('en-US')} tokens${kb}`);
    }
    if (ctx.source === 'claude_live') lines.push('来源：Claude 运行中实时估算（取 API 上报与落盘未压缩段估算较大值）');
    else if (ctx.source === 'claude_transcript') lines.push('来源：Claude transcript（取 API 上报与落盘未压缩段估算较大值）');
    else if (ctx.source === 'codex_live') lines.push('来源：Codex 运行中 rollout token_count / model_context_window');
    else if (ctx.source === 'codex_rollout') lines.push('来源：Codex rollout last_token_usage.input_tokens / model_context_window');
    else if (ctx.source === 'agy_live') {
      lines.push(ctx.autoCompactOverride
        ? '来源：AGY 运行中单步 step_update.usage（按生效环境变量上限计算）'
        : '来源：AGY 运行中单步 step_update.usage（input + cache_read + output）');
    } else if (ctx.source === 'agy_acp') {
      lines.push(ctx.autoCompactOverride
        ? '来源：AGY ACP usage_update（按生效环境变量上限计算）'
        : '来源：AGY ACP usage_update（与 /context 一致）');
    }
    return lines.join('\n');
  }

  function setContextUsageDisplay(ctx) {
    if (!turnContextItemEl || !turnContextUsageEl) return;
    turnContextItemEl.classList.remove('is-warn', 'is-danger');
    if (!ctx || ctx.percent === null || ctx.percent === undefined || !Number.isFinite(Number(ctx.percent))) {
      const used = Number(ctx?.usedTokens);
      if (Number.isFinite(used) && used > 0) {
        turnContextItemEl.classList.remove('is-empty');
        turnContextUsageEl.textContent = formatContextTokenCount(used);
        turnContextItemEl.title = describeContextUsage(ctx);
        turnContextItemEl.setAttribute('aria-label', `上下文占用 ${turnContextUsageEl.textContent}`);
        return;
      }
      turnContextItemEl.classList.add('is-empty');
      turnContextUsageEl.textContent = '--';
      turnContextItemEl.title = describeContextUsage(ctx);
      turnContextItemEl.setAttribute('aria-label', '上下文占比暂不可用');
      return;
    }
    const pct = Number(ctx.percent);
    turnContextItemEl.classList.remove('is-empty');
    if (pct >= 85) turnContextItemEl.classList.add('is-danger');
    else if (pct >= 70) turnContextItemEl.classList.add('is-warn');
    turnContextUsageEl.textContent = `${pct >= 100 ? Math.round(pct) : formatTurnRate(pct, 1)}%`;
    turnContextItemEl.title = describeContextUsage(ctx);
    turnContextItemEl.setAttribute('aria-label', `上下文占比 ${turnContextUsageEl.textContent}`);
  }

  function formatUsageUsd(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return '--';
    return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function formatUsageMillions(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return '--';
    return `${(amount / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}M`;
  }

  const HIGH_TIER_MODEL_PATTERNS = [
    /^gpt-.*-astra$/i,
    /^claude-fable-/i,
    /^claude-opus-/i,
    /^gemini-4-carbon$/i,
  ];

  function isHighTierModel(rawModel) {
    const name = String(rawModel || '')
      .split('/').pop()
      .replace(/\[[^\]]*\]$/, '')
      .trim();
    return HIGH_TIER_MODEL_PATTERNS.some((pattern) => pattern.test(name));
  }

  function highTierModelStats(models) {
    if (!Array.isArray(models)) return null;
    let spend = 0;
    let totalTokens = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let cacheReadTokens = 0;
    for (const model of models) {
      if (isHighTierModel(model?.model)) {
        spend += Number(model?.spend) || 0;
        totalTokens += Number(model?.totalTokens) || 0;
        promptTokens += Number(model?.promptTokens) || 0;
        completionTokens += Number(model?.completionTokens) || 0;
        cacheReadTokens += Number(model?.cacheReadTokens) || 0;
      }
    }
    return { spend, totalTokens, promptTokens, completionTokens, cacheReadTokens };
  }

  function highTierModelSpend(models) {
    return highTierModelStats(models)?.spend ?? null;
  }

  function setHighTierSpend(el, models) {
    if (!el) return;
    const stats = highTierModelStats(models);
    el.textContent = stats === null
      ? '高阶 --'
      : `高阶 ${formatUsageUsd(stats.spend)} · ${formatUsageMillions(stats.totalTokens)} tokens`
        + `（输入 ${formatUsageMillions(stats.promptTokens)} / 输出 ${formatUsageMillions(stats.completionTokens)} / 缓存 ${formatUsageMillions(stats.cacheReadTokens)}）`;
  }

  function formatUsageUpdated(iso) {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return '';
    return `更新于 ${date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  }

  function setUsageDetails(el, metrics) {
    if (!el) return;
    if (!metrics) {
      el.textContent = '暂不可用';
      return;
    }
    el.textContent = `${formatUsageUsd(metrics.spend)} · ${formatUsageMillions(metrics.totalTokens)} tokens`
      + `（输入 ${formatUsageMillions(metrics.promptTokens)} / 输出 ${formatUsageMillions(metrics.completionTokens)} / 缓存 ${formatUsageMillions(metrics.cacheReadTokens)}）`;
  }

  function setUsageModels(el, models, { markHighTier = false, formatSpend = formatUsageUsd } = {}) {
    if (!el) return;
    el.replaceChildren();
    if (!Array.isArray(models)) {
      const unavailable = document.createElement('span');
      unavailable.className = 'llmproxy-usage-model-empty';
      unavailable.textContent = '暂不可用';
      el.appendChild(unavailable);
      return;
    }
    if (models.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'llmproxy-usage-model-empty';
      empty.textContent = '暂无调用';
      el.appendChild(empty);
      return;
    }
    for (const model of models) {
      const row = document.createElement('div');
      row.className = 'llmproxy-usage-model-row';
      const name = document.createElement('span');
      const fullName = String(model?.model || 'unknown-model');
      name.className = 'llmproxy-usage-model-name';
      name.title = fullName;
      const displayName = fullName.replace(/^openai\//i, '');
      name.textContent = markHighTier && isHighTierModel(fullName) ? `★ ${displayName}` : displayName;
      const tokens = document.createElement('span');
      tokens.className = 'llmproxy-usage-model-tokens';
      tokens.textContent = `${Number(model?.calls) || 0} 次 · ${formatUsageMillions(model?.totalTokens)} tok`;
      const spend = document.createElement('span');
      spend.className = 'llmproxy-usage-model-spend';
      spend.textContent = formatSpend(model?.spend);
      row.append(name, tokens, spend);
      el.appendChild(row);
    }
  }

  function renderLlmproxyUsage(msg) {
    if (!llmproxyUsage) return;
    llmproxyUsage.hidden = false;
    llmproxyUsage.classList.remove('warning', 'over-budget', 'stale');
    if (!msg || msg.ok !== true) {
      if (llmproxyUsageHasData) {
        llmproxyUsage.classList.add('stale');
        llmproxyUsageUpdated.textContent = msg?.message || '刷新失败，显示上次成功数据';
        return;
      }
      llmproxyUsagePercent.textContent = '--';
      llmproxyUsageAmount.textContent = msg?.message || '用量暂不可用';
      llmproxyUsageRemaining.textContent = '';
      llmproxyUsageFill.style.width = '0%';
      setUsageDetails(llmproxyUsageToday, null);
      setUsageDetails(llmproxyUsageMonth, null);
      setUsageDetails(llmproxyUsageHistory, null);
      setUsageModels(llmproxyUsageTodayModels, null, { markHighTier: true });
      setUsageModels(llmproxyUsageMonthModels, null, { markHighTier: true });
      setUsageModels(llmproxyUsageHistoryModels, null, { markHighTier: true });
      setHighTierSpend(llmproxyUsageTodayHighTier, null);
      setHighTierSpend(llmproxyUsageMonthHighTier, null);
      setHighTierSpend(llmproxyUsageHistoryHighTier, null);
      if (llmproxyUsageMonthStart) {
        llmproxyUsageMonthStart.textContent = '';
        llmproxyUsageMonthStart.removeAttribute('title');
      }
      llmproxyUsageUpdated.textContent = formatUsageUpdated(msg?.updatedAt);
      return;
    }
    const used = highTierModelSpend(msg.monthToDate?.models) ?? 0;
    const quota = Number(msg.monthlyQuotaUsd) || 0;
    const remaining = quota - used;
    const percent = quota > 0 ? (used / quota) * 100 : 0;
    const remainingText = remaining >= 0
      ? `剩余 ${formatUsageUsd(remaining)}`
      : `超额 ${formatUsageUsd(Math.abs(remaining))}`;
    llmproxyUsagePercent.textContent = `${percent.toFixed(1)}%`;
    llmproxyUsageAmount.textContent = `${formatUsageUsd(used)} / ${formatUsageUsd(quota)}`;
    llmproxyUsageRemaining.textContent = remainingText;
    llmproxyUsageFill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
    llmproxyUsage.setAttribute(
      'aria-label',
      `llmproxy本月高阶额度，已使用 ${percent.toFixed(1)}%，${formatUsageUsd(used)} / ${formatUsageUsd(quota)}`,
    );
    llmproxyUsage.title = `llmproxy 本月高阶 ${formatUsageUsd(used)} / ${formatUsageUsd(quota)}（${remainingText}）| 今日总计 ${formatUsageUsd(msg.today?.spend)}`;
    if (percent >= 100) llmproxyUsage.classList.add('over-budget');
    else if (percent >= 90) llmproxyUsage.classList.add('warning');
    if (msg.stale) llmproxyUsage.classList.add('stale');
    llmproxyUsageHasData = true;
    setUsageDetails(llmproxyUsageToday, msg.today);
    setUsageDetails(llmproxyUsageMonth, msg.monthToDate);
    setUsageDetails(llmproxyUsageHistory, msg.history);
    setUsageModels(llmproxyUsageTodayModels, msg.today?.models, { markHighTier: true });
    setUsageModels(llmproxyUsageMonthModels, msg.monthToDate?.models, { markHighTier: true });
    setUsageModels(llmproxyUsageHistoryModels, msg.history?.models, { markHighTier: true });
    setHighTierSpend(llmproxyUsageTodayHighTier, msg.today?.models);
    setHighTierSpend(llmproxyUsageMonthHighTier, msg.monthToDate?.models);
    setHighTierSpend(llmproxyUsageHistoryHighTier, msg.history?.models);
    if (llmproxyUsageMonthStart) {
      const monthlyStart = Array.isArray(msg.monthlyStart) ? msg.monthlyStart : [];
      const rulesText = monthlyStart.map((rule) => `${rule.match} >= ${rule.start}`).join(' · ');
      llmproxyUsageMonthStart.textContent = rulesText ? `月度起算：${rulesText}` : '';
      if (rulesText) {
        llmproxyUsageMonthStart.title = rulesText;
      } else {
        llmproxyUsageMonthStart.removeAttribute('title');
      }
    }
    llmproxyUsageUpdated.textContent = [
      formatUsageUpdated(msg.updatedAt),
      msg.stale ? (msg.warning || '刷新失败，显示上次成功数据') : (msg.endUser || ''),
    ].filter(Boolean).join(' · ');
  }

  function formatApirouterAmount(value, msg) {
    if (value === null || value === undefined || value === '') return '--';
    const amount = Number(value);
    if (!Number.isFinite(amount)) return '--';
    if (msg?.currency === 'TOKENS') {
      return `${amount.toLocaleString('en-US', { maximumFractionDigits: 0 })} tokens`;
    }
    const symbol = msg?.currencySymbol || '';
    return `${symbol}${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function formatApirouterPeriodSummary(period, msg) {
    if (!period) return '暂不可用';
    const spendText = formatApirouterAmount(period.spend, msg);
    const cachePart = period.cacheWriteTokens > 0
      ? `缓存读 ${formatUsageMillions(period.cacheReadTokens)} / 写 ${formatUsageMillions(period.cacheWriteTokens)}`
      : `缓存 ${formatUsageMillions(period.cacheReadTokens)}`;
    return `${spendText} · ${formatUsageMillions(period.totalTokens)} tokens（输入 ${formatUsageMillions(period.promptTokens)} / 输出 ${formatUsageMillions(period.completionTokens)} / ${cachePart}）`;
  }

  function formatApirouterPeriodNote(period) {
    if (!period) return '';
    if (period.spendSource === 'checkpoint') {
      return '离线期间日志有缺口，费用已按累计差值补齐；Token 仅统计已采集请求';
    }
    if (!period.isComplete) {
      if (period.hasLogGap) {
        return `已记录 ${period.coveredDays}/${period.windowDays} 天，期间日志超过 1000 条上限有缺口`;
      }
      return `本地已记录 ${period.coveredDays}/${period.windowDays} 天，持续运行后自动补全`;
    }
    return '';
  }

  function renderApirouterPeriod(groupEl, summaryEl, noteEl, modelsEl, period, msg) {
    if (!groupEl) return;
    if (!period) {
      groupEl.hidden = true;
      if (summaryEl) summaryEl.textContent = '';
      if (noteEl) noteEl.textContent = '';
      if (modelsEl) modelsEl.replaceChildren();
      return;
    }
    groupEl.hidden = false;
    if (summaryEl) summaryEl.textContent = formatApirouterPeriodSummary(period, msg);
    if (noteEl) noteEl.textContent = formatApirouterPeriodNote(period);
    setUsageModels(modelsEl, period.models, {
      formatSpend: (value) => formatApirouterAmount(value, msg),
    });
  }

  function renderApirouterUsage(msg) {
    if (!apirouterUsage) return;
    apirouterUsage.hidden = false;
    apirouterUsage.classList.remove('warning', 'over-budget', 'stale');
    if (!msg || msg.ok !== true) {
      if (apirouterUsageHasData) {
        apirouterUsage.classList.add('stale');
        apirouterUsageUpdated.textContent = msg?.message || '刷新失败，显示上次成功数据';
        return;
      }
      apirouterUsagePercent.textContent = '--';
      apirouterUsageAmount.textContent = msg?.message || '用量暂不可用';
      apirouterUsageRemaining.textContent = '';
      apirouterUsageFill.style.width = '0%';
      apirouterUsagePlan.textContent = '暂不可用';
      apirouterUsageWallet.textContent = '暂不可用';
      apirouterUsageKey.textContent = '暂不可用';
      renderApirouterPeriod(apirouterUsageTodayGroup, apirouterUsageToday, apirouterUsageTodayNote, apirouterUsageTodayModels, null, msg);
      renderApirouterPeriod(apirouterUsage3dGroup, apirouterUsage3d, apirouterUsage3dNote, apirouterUsage3dModels, null, msg);
      renderApirouterPeriod(apirouterUsage7dGroup, apirouterUsage7d, apirouterUsage7dNote, apirouterUsage7dModels, null, msg);
      apirouterUsageUpdated.textContent = formatUsageUpdated(msg?.updatedAt);
      return;
    }

    const plan = msg.subscription;
    const used = plan?.used == null ? null : Number(plan.used);
    const total = plan?.total == null ? null : Number(plan.total);
    const remaining = plan?.remaining == null ? null : Number(plan.remaining);
    const hasPlan = Number.isFinite(used) && Number.isFinite(total) && total > 0;
    const percent = hasPlan
      ? Math.max(0, Number(plan?.usedPercent) || (used / total) * 100)
      : 0;
    const todaySpendPart = msg.today && msg.today.spend !== null && msg.today.spend !== undefined
      ? ` | 今日 ${formatApirouterAmount(msg.today.spend, msg)}`
      : '';
    if (hasPlan) {
      const remText = Number.isFinite(remaining)
        ? `${remaining >= 0 ? '剩余' : '超额'} ${formatApirouterAmount(Math.abs(remaining), msg)}`
        : '';
      apirouterUsagePercent.textContent = `${percent.toFixed(1)}%`;
      apirouterUsageAmount.textContent = `${formatApirouterAmount(used, msg)} / ${formatApirouterAmount(total, msg)}`;
      apirouterUsageRemaining.textContent = remText;
      apirouterUsageFill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
      apirouterUsage.title = `APIRouter ${plan.title || '当前订阅'} ${formatApirouterAmount(used, msg)} / ${formatApirouterAmount(total, msg)}${remText ? `（${remText}）` : ''}${todaySpendPart}`;
      if (percent >= 100) apirouterUsage.classList.add('over-budget');
      else if (percent >= 90) apirouterUsage.classList.add('warning');
    } else {
      apirouterUsagePercent.textContent = msg.key?.unlimitedQuota ? '∞' : '--';
      apirouterUsageAmount.textContent = msg.key?.unlimitedQuota ? '无限额度 key' : '订阅信息暂不可用';
      apirouterUsageRemaining.textContent = '';
      apirouterUsageFill.style.width = '0%';
      apirouterUsage.title = `APIRouter ${msg.key?.name || '模型 key'} | 累计 ${formatApirouterAmount(msg.key?.used, msg)}${todaySpendPart}`;
    }
    if (msg.stale) apirouterUsage.classList.add('stale');
    apirouterUsageHasData = true;

    apirouterUsage.setAttribute(
      'aria-label',
      hasPlan
        ? `APIRouter 当前订阅，已使用 ${percent.toFixed(1)}%，${formatApirouterAmount(used, msg)} / ${formatApirouterAmount(total, msg)}`
        : `APIRouter 当前 key${msg.key?.unlimitedQuota ? '，无限额度' : ''}`,
    );

    if (plan) {
      const observed = plan.observedAt ? new Date(plan.observedAt) : null;
      const observedText = observed && Number.isFinite(observed.getTime())
        ? ` · 最近计费 ${observed.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
        : '';
      const billingText = plan.billingSource ? ` (${plan.billingSource})` : '';
      apirouterUsagePlan.textContent = `${plan.title || '当前订阅'}${observedText}${billingText}`;
    } else {
      apirouterUsagePlan.textContent = '暂无带订阅计费的最近记录';
    }

    apirouterUsageWallet.textContent = msg.wallet
      ? `可用 ${formatApirouterAmount(msg.wallet.available, msg)} · 已用 ${formatApirouterAmount(msg.wallet.used, msg)}`
      : '当前 key 未返回用户额度';

    let keyText = msg.key?.name || '未命名 key';
    keyText += msg.key?.unlimitedQuota ? ' · 无限额度' : ` · 可用 ${formatApirouterAmount(msg.key?.available, msg)}`;
    keyText += ` · 累计 ${formatApirouterAmount(msg.key?.used, msg)}`;
    if (msg.key?.expiresAt) {
      const expires = new Date(msg.key.expiresAt);
      if (Number.isFinite(expires.getTime())) keyText += ` · 到期 ${expires.toLocaleDateString('zh-CN')}`;
    }
    apirouterUsageKey.textContent = keyText;

    renderApirouterPeriod(apirouterUsageTodayGroup, apirouterUsageToday, apirouterUsageTodayNote, apirouterUsageTodayModels, msg.today, msg);
    renderApirouterPeriod(apirouterUsage3dGroup, apirouterUsage3d, apirouterUsage3dNote, apirouterUsage3dModels, msg.last3Days, msg);
    renderApirouterPeriod(apirouterUsage7dGroup, apirouterUsage7d, apirouterUsage7dNote, apirouterUsage7dModels, msg.last7Days, msg);

    apirouterUsageUpdated.textContent = [
      formatUsageUpdated(msg.updatedAt),
      msg.stale
        ? (msg.warning || '刷新失败，显示上次成功数据')
        : (msg.ledgerSince ? `台账自 ${msg.ledgerSince}` : '模型 key'),
    ].filter(Boolean).join(' · ');
  }

	  function _splitAgyThinkingModel(model) {
	    const raw = String(model || '').trim();
	    if (!raw) return { base: '', level: '' };
	    const m = raw.match(/^(gemini-(?:[0-9][a-z0-9.]*-)?[a-z][a-z0-9]*)-(low|medium|high|xhigh)$/i);
	    if (!m) return { base: raw, level: '' };
	    return { base: m[1].toLowerCase(), level: m[2].toLowerCase() };
	  }

	  function _agyFamilyLabel(base) {
	    const families = Array.isArray(modelCatalog?.agyFamilies) ? modelCatalog.agyFamilies : [];
	    const hit = families.find((f) => f && f.value === base);
	    return hit?.label || '';
	  }

	  function _splitCodexThinkingModel(model) {
	    const raw = String(model || '').trim();
	    if (!raw) return { base: '', level: '' };
	    const m = raw.match(/^(.*)\(([^()]+)\)\s*$/);
	    if (!m) return { base: raw, level: '' };
	    return { base: (m[1] || '').trim(), level: (m[2] || '').trim().toLowerCase() };
	  }

	  function _parseCodexModelListText(text) {
	    const seen = new Set();
	    const models = [];
	    String(text || '')
	      .split(/\r?\n|,/)
	      .map((item) => item.trim())
	      .filter(Boolean)
	      .forEach((item) => {
	        if (seen.has(item)) return;
	        seen.add(item);
	        models.push(item);
	      });
	    return models;
	  }

	  function normalizeCodexProfile(profile) {
	    const normalized = {
	      name: String(profile?.name || '').trim(),
	      apiKey: String(profile?.apiKey || ''),
	      apiBase: String(profile?.apiBase || '').trim(),
	      model: String(profile?.model || '').trim(),
	      models: [],
	    };
	    const seen = new Set();
	    function addModel(value) {
	      const model = String(value || '').trim();
	      if (!model || seen.has(model)) return;
	      seen.add(model);
	      normalized.models.push(model);
	    }
	    if (Array.isArray(profile?.models)) profile.models.forEach(addModel);
	    addModel(normalized.model);
	    return normalized;
	  }

	  function getActiveCodexProfileConfig() {
	    const config = codexConfigCache || null;
	    if (!config || config.mode !== 'custom' || !config.activeProfile) return null;
	    const profile = (config.profiles || []).find((item) => item.name === config.activeProfile) || null;
	    return profile ? normalizeCodexProfile(profile) : null;
	  }

	  function getCodexBaseModelOptions() {
	    const seen = new Set();
	    const options = [];

	    function addOption(value, label, desc) {
	      const v = (value || '').trim();
	      if (!v || seen.has(v)) return;
	      seen.add(v);
	      options.push({ value: v, label: label || v, desc: desc || 'Codex 模型' });
	    }

	    function addBaseOption(value, label, desc) {
	      const { base } = _splitCodexThinkingModel(value);
	      addOption(base, label || base, desc);
	    }

	    const activeProfile = getActiveCodexProfileConfig();
	    const configuredModels = Array.isArray(activeProfile?.models) ? activeProfile.models : [];
	    configuredModels.forEach((model) => addBaseOption(model, model, 'Profile 已配置模型'));

	    // local 模式下没有 custom profile，Profile 列表为空，
	    // 回落到服务端下发的候选（~/.codex/config.toml 当前模型 + 网关 gpt 系列）
	    if (options.length === 0) {
	      const fallback = Array.isArray(modelCatalog?.codexModels) ? modelCatalog.codexModels : [];
	      fallback.forEach((item) => {
	        if (item && typeof item === 'object') addBaseOption(item.value, item.label || item.value, item.desc || '');
	        else addBaseOption(String(item), '', '网关可用模型');
	      });
	    }

	    return options;
	  }

  // --- marked config ---
  const PREVIEW_LANGS = new Set(['html', 'svg']);
  const LINK_TARGET_DATA_ATTR = 'data-cc-link-target';

  // 简化 renderer.code：仅输出纯 <pre><code>，按钮/iframe 由 decorateCodeBlocks 在
  // DOMPurify sanitize 之后通过 DOM API 注入（受信任代码不经过 sanitize）。
  const renderer = new marked.Renderer();
  renderer.code = function (code, language) {
    const lang = (language || 'plaintext').toLowerCase();
    let highlighted;
    try {
      if (hljs.getLanguage(lang)) {
        highlighted = hljs.highlight(code, { language: lang }).value;
      } else {
        highlighted = hljs.highlightAuto(code).value;
      }
    } catch {
      highlighted = escapeHtml(code);
    }
    return `<pre><code class="hljs language-${escapeHtml(lang)}" data-lang="${escapeHtml(lang)}">${highlighted}</code></pre>`;
  };
  marked.setOptions({ renderer, breaks: true, gfm: true });

  // DOMPurify 会删除 file:/javascript: 等不允许的 href，但在清理属性前把原始目标
  // 存到无害的 data 属性中，供悬停提示展示。真正的 href 仍然完全交给 DOMPurify 决定。
  if (typeof DOMPurify !== 'undefined') {
    DOMPurify.addHook('uponSanitizeElement', (node, data) => {
      if (data.tagName !== 'a' || !node.hasAttribute('href')) return;
      node.setAttribute(LINK_TARGET_DATA_ATTR, node.getAttribute('href'));
    });
  }

  // marked 的内联 del 规则是 /^(~~?)(?=[^\s~])([\s\S]*?[^\s~])\1(?=[^~]|$)/，`~~?` 里的
  // 第二个 `?` 让单个 `~` 也算删除线定界符（GFM 规范只认 `~~`），于是正文里成对出现的
  // 半角区间写法（57~58、900~1793）会被配对，中间一整段被划掉。这里收窄成只认 `~~`。
  // 不匹配时必须返回 undefined：marked 的 tokenizer 扩展只在返回 false 时才回落到默认实现。
  marked.use({
    tokenizer: {
      del(src) {
        const match = /^(~~)(?=[^\s~])([\s\S]*?[^\s~])\1(?=[^~]|$)/.exec(src);
        if (!match) return;
        return { type: 'del', raw: match[0], text: match[2], tokens: this.lexer.inlineTokens(match[2]) };
      },
    },
  });

  // --- LaTeX 数学公式（KaTeX） ---
  // marked 12 不识别 $...$ / $$...$$，这里先切成占位节点；KaTeX 输出带大量内联 style，
  // DOMPurify 会连同 math 标签一起清掉，所以放在 decorateMath 里于 sanitize 之后渲染。
  function renderMathPlaceholder(displayMode, tex) {
    const cls = displayMode ? 'math-block' : 'math-inline';
    const raw = displayMode ? `$$${tex}$$` : `$${tex}$`;
    return `<span class="${cls}" data-math="${escapeHtml(tex)}">${escapeHtml(raw)}</span>`;
  }
  // 块级公式也走行内扩展：marked 的 block 扩展会在段中提前截断段落，且行尾断言
  // 会被同一段里的 $$ 误配对；inline 扩展支持跨行，再用 CSS 把 .math-block 设为块级。
  const mathInlineExtension = {
    name: 'mathInline',
    level: 'inline',
    start(src) {
      const idx = src.indexOf('$');
      return idx === -1 ? undefined : idx;
    },
    tokenizer(src) {
      const display = /^\$\$([\s\S]+?)\$\$/.exec(src);
      if (display) {
        return { type: 'mathInline', raw: display[0], text: display[1].trim(), displayMode: true };
      }
      const inline = /^\$(?!\$)((?:\\\$|[^$\n])+?)\$(?!\$)/.exec(src);
      if (!inline) return;
      const tex = inline[1];
      // 排除 "$5 ... $10" 这类货币写法：开 $ 后、闭 $ 前都不能是空白
      if (!tex.trim() || /^\s/.test(tex) || /\s$/.test(tex)) return;
      return { type: 'mathInline', raw: inline[0], text: tex };
    },
    renderer(token) {
      return renderMathPlaceholder(Boolean(token.displayMode), token.text);
    },
  };
  marked.use({ extensions: [mathInlineExtension] });

  // navigator.clipboard 只在 secure context（https / localhost）下存在。内网 http://IP:PORT
  // 访问时它是 undefined，直接 .writeText 会抛 TypeError —— 降级到 execCommand('copy')。
  // 必须留在 click 的同步调用栈里，execCommand 脱离用户手势就会被浏览器拒掉。
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    // 不能用 display:none / hidden，那样选不中；移出视口即可
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    let ok = false;
    try {
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(() => true, () => fallbackCopy(text));
    }
    return Promise.resolve(fallbackCopy(text));
  }

  // 在 sanitize 之后通过 DOM API 装饰代码块：Wrap/Copy/Preview 按钮 + 预览 iframe。
  // 幂等：每个 pre.ccweb-decorated 跳过，避免流式刷新重复装饰导致 iframe 状态丢失。
  // 闭包捕获当前 code 文本，不再用全局 cid Map（避免流式刷新产生废弃条目）。
  function setPreStickyScrollSilent(el, value, expectedMap) {
    if (!el) return;
    if (Math.abs((el.scrollLeft || 0) - value) < 1) return;
    el.scrollLeft = value;
    expectedMap.set(el, el.scrollLeft);
  }

  function ensurePreStickyScroll(wrapper) {
    if (!wrapper || wrapper._syncPreStickyScroll) return wrapper?._syncPreStickyScroll || null;
    const pre = wrapper.querySelector(':scope > pre');
    if (!pre) return null;

    const bar = document.createElement('div');
    bar.className = 'code-pre-sticky-scroll';
    bar.hidden = true;
    const spacer = document.createElement('div');
    spacer.className = 'code-pre-sticky-spacer';
    bar.appendChild(spacer);
    wrapper.appendChild(bar);

    const expectedMap = new WeakMap();
    const bindSync = (src, target) => {
      src.addEventListener('scroll', () => {
        if (expectedMap.has(src)) {
          const expected = expectedMap.get(src);
          expectedMap.delete(src);
          if (Math.abs((src.scrollLeft || 0) - expected) <= 1) return;
        }
        setPreStickyScrollSilent(target, src.scrollLeft || 0, expectedMap);
      }, { passive: true });
    };
    bindSync(pre, bar);
    bindSync(bar, pre);

    const syncMetrics = () => {
      const active = wrapper.classList.contains('wrap-off')
        && !wrapper.classList.contains('diff-split-mode')
        && !wrapper.classList.contains('preview-mode');
      const sw = pre.scrollWidth || 0;
      const cw = pre.clientWidth || 0;
      const prevHidden = bar.hidden;
      if (!active || sw - cw <= 1) {
        bar.hidden = true;
      } else {
        spacer.style.width = `${sw}px`;
        bar.hidden = false;
        setPreStickyScrollSilent(bar, pre.scrollLeft || 0, expectedMap);
      }
      if (prevHidden !== bar.hidden) {
        virtRemeasureMsgForChild(wrapper);
      }
    };

    if (typeof ResizeObserver === 'function') {
      const obs = new ResizeObserver(syncMetrics);
      obs.observe(wrapper);
      obs.observe(pre);
      const code = pre.querySelector('code');
      if (code) obs.observe(code);
    }
    wrapper._syncPreStickyScroll = syncMetrics;
    return syncMetrics;
  }

  function setCodeBlockWrapMode(wrapper, enabled) {
    wrapper.classList.toggle('wrap-off', !enabled);
    const diffView = wrapper.querySelector('.cc-diff-view');
    if (diffView) {
      if (typeof CcWebDiffView !== 'undefined' && typeof CcWebDiffView.setSplitDiffWrap === 'function') {
        CcWebDiffView.setSplitDiffWrap(diffView, enabled);
      } else {
        diffView.classList.toggle('cc-diff-wrap-off', !enabled);
      }
    }
    if (!enabled) {
      const syncFn = ensurePreStickyScroll(wrapper);
      if (syncFn) requestAnimationFrame(syncFn);
    } else if (wrapper._syncPreStickyScroll) {
      wrapper._syncPreStickyScroll();
    }
    const btn = wrapper.querySelector('.code-wrap-btn');
    if (!btn) return;
    btn.textContent = enabled ? 'Wrap: On' : 'Wrap: Off';
    btn.setAttribute('aria-pressed', String(enabled));
    btn.title = enabled ? '关闭代码自动换行' : '开启代码自动换行';
  }

  function setCodeBlockDiffMode(wrapper, mode) {
    const normalized = mode === 'inline' ? 'inline' : 'split';
    wrapper.dataset.diffMode = normalized;
    wrapper.classList.toggle('diff-split-mode', normalized === 'split');
    if (normalized === 'inline' && wrapper.classList.contains('wrap-off')) {
      const syncFn = ensurePreStickyScroll(wrapper);
      if (syncFn) requestAnimationFrame(syncFn);
    } else if (wrapper._syncPreStickyScroll) {
      wrapper._syncPreStickyScroll();
    }
    wrapper.querySelectorAll('.code-diff-seg-btn').forEach((btn) => {
      const active = btn.dataset.diffMode === normalized;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  function virtRemeasureMsgForChild(el) {
    const msgEl = el?.closest?.('.msg');
    if (!msgEl) return;
    if (msgEl !== document.getElementById('streaming-msg') && typeof virtIndexOfNode === 'function') {
      const idx = virtIndexOfNode(msgEl);
      if (idx >= 0 && virtItems[idx]) {
        if (msgEl.parentNode === messagesDiv) {
          virtMeasureItems([virtItems[idx]]);
          virtRebuildPrefix();
          virtRebalance({ pinTail: stickToBottom });
        } else {
          virtItems[idx].h = 0;
        }
      }
    }
  }

  function decorateMath(container) {
    if (!container) return;
    const nodes = container.querySelectorAll('.math-inline[data-math], .math-block[data-math]');
    nodes.forEach((el) => {
      const tex = el.getAttribute('data-math') || '';
      el.removeAttribute('data-math');
      if (typeof katex === 'undefined') return;
      const displayMode = el.classList.contains('math-block');
      try {
        katex.render(tex, el, { displayMode, throwOnError: false, strict: 'ignore', trust: false });
      } catch {
        el.textContent = displayMode ? `$$${tex}$$` : `$${tex}$`;
      }
    });
  }

  function decorateCodeBlocks(container) {
    if (!container) return;
    const diffApi = typeof CcWebDiffView !== 'undefined' ? CcWebDiffView : null;
    const nodes = container.querySelectorAll('pre > code.hljs:not([data-cc-decorated])');
    nodes.forEach((codeEl) => {
      codeEl.dataset.ccDecorated = '1';
      const pre = codeEl.parentElement;
      const lang = codeEl.dataset.lang || 'plaintext';
      const rawCode = codeEl.textContent;
      const isDiff = Boolean(diffApi && diffApi.isDiffContent(rawCode, lang));

      const wrapper = document.createElement('div');
      wrapper.className = 'code-block-wrapper';
      const canPreview = !isDiff && PREVIEW_LANGS.has(lang);
      if (canPreview) wrapper.classList.add('has-preview');
      if (isDiff) wrapper.classList.add('has-diff');

      const header = document.createElement('div');
      header.className = 'code-block-header';
      const langLabel = document.createElement('span');
      langLabel.textContent = isDiff && (lang === 'plaintext' || !lang) ? 'diff' : lang;
      const actions = document.createElement('div');
      actions.className = 'code-block-actions';

      if (isDiff) {
        const diffSwitch = document.createElement('div');
        diffSwitch.className = 'code-diff-switch';
        diffSwitch.setAttribute('role', 'group');
        diffSwitch.setAttribute('aria-label', 'Diff 展示方式');
        for (const [modeVal, modeLabel] of [['split', '分栏'], ['inline', '原文']]) {
          const modeBtn = document.createElement('button');
          modeBtn.type = 'button';
          modeBtn.className = 'code-diff-seg-btn';
          modeBtn.dataset.diffMode = modeVal;
          modeBtn.textContent = modeLabel;
          modeBtn.title = modeVal === 'split' ? '左右分栏对比' : '原文内展示';
          modeBtn.addEventListener('click', () => {
            if (wrapper.dataset.diffMode === modeVal) return;
            setCodeBlockDiffMode(wrapper, modeVal);
            virtRemeasureMsgForChild(wrapper);
          });
          diffSwitch.appendChild(modeBtn);
        }
        actions.appendChild(diffSwitch);
      }

      const wrapBtn = document.createElement('button');
      wrapBtn.type = 'button';
      wrapBtn.className = 'code-wrap-btn';
      wrapBtn.addEventListener('click', () => {
        setCodeBlockWrapMode(wrapper, wrapper.classList.contains('wrap-off'));
        virtRemeasureMsgForChild(wrapper);
      });
      actions.appendChild(wrapBtn);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => {
        copyTextToClipboard(rawCode).then((ok) => {
          copyBtn.textContent = ok ? 'Copied!' : 'Failed';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        });
      });
      actions.appendChild(copyBtn);

      let diffPane = null;
      if (isDiff) {
        diffPane = document.createElement('div');
        diffPane.className = 'code-diff-pane';
        const parsedDiff = diffApi.parseUnifiedDiff(rawCode);
        diffPane.appendChild(diffApi.renderSplitDiffElement(parsedDiff, {
          wrap: false,
          clickableLineNumbers: false,
        }));
      }

      let previewPane = null;
      let iframe = null;
      if (canPreview) {
        const previewBtn = document.createElement('button');
        previewBtn.type = 'button';
        previewBtn.className = 'code-preview-btn';
        previewBtn.textContent = 'Preview';
        previewBtn.addEventListener('click', () => {
          const inPreview = wrapper.classList.contains('preview-mode');
          if (inPreview) {
            wrapper.classList.remove('preview-mode');
            previewBtn.textContent = 'Preview';
          } else {
            if (iframe && !iframe.dataset.loaded) {
              iframe.srcdoc = rawCode;
              iframe.dataset.loaded = '1';
            }
            wrapper.classList.add('preview-mode');
            previewBtn.textContent = 'Source';
          }
          virtRemeasureMsgForChild(wrapper);
        });
        actions.appendChild(previewBtn);

        previewPane = document.createElement('div');
        previewPane.className = 'code-preview-pane';
        iframe = document.createElement('iframe');
        iframe.className = 'code-preview-iframe';
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.setAttribute('loading', 'lazy');
        previewPane.appendChild(iframe);
      }

      header.appendChild(langLabel);
      header.appendChild(actions);

      pre.parentElement.insertBefore(wrapper, pre);
      wrapper.appendChild(header);
      if (diffPane) wrapper.appendChild(diffPane);
      if (previewPane) wrapper.appendChild(previewPane);
      wrapper.appendChild(pre);
      if (isDiff) {
        setCodeBlockDiffMode(wrapper, 'split');
        setCodeBlockWrapMode(wrapper, false);
      } else {
        setCodeBlockWrapMode(wrapper, true);
      }
    });
  }

  messagesDiv?.addEventListener('cc-diff-layout-change', (e) => {
    virtRemeasureMsgForChild(e.target);
  });

  // --- File Link Preview (MVP) ---
  const FP_WIDTH_STORAGE_KEY = 'cc-web-file-preview-width';
  const FP_WIDTH_MIN = 340;
  const FP_WIDTH_MAX = 1280;
  const FP_AUTO_HIGHLIGHT_LIMIT = 262144; // 256 KB
  const FP_NON_FILE_PROTOCOLS_RE = /^(?:https?|mailto|tel|javascript|data|blob|vscode|vscode-insiders|cursor|conversation|about|chrome|edge|ftp|ftps):/i;
  const FP_TRAILING_LINE_RE = /^(.*?):(\d+)(?:(?::(\d+))|(?:-(\d+)))?$/;
  const FP_HASH_LINE_RE = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
  const FP_KNOWN_TEXT_EXTS = new Set([
    'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx',
    'md', 'markdown', 'html', 'htm', 'svg', 'xml',
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts',
    'py', 'sh', 'bash', 'zsh', 'json', 'jsonl', 'css', 'scss', 'less',
    'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'diff', 'patch',
    'mk', 'cmake', 'dts', 'dtsi', 'go', 'rs', 'sql', 'java', 'txt', 'log',
  ]);
  const FP_KNOWN_TEXT_NAMES = new Set([
    'makefile', 'gnumakefile', 'cmakelists.txt', 'dockerfile',
    'readme', 'license', 'changelog', 'updates',
  ]);

  let fpHistory = [];
  let fpHistoryIndex = -1;
  let fpAbortController = null;
  let fpCurrentData = null;
  let fpViewMode = 'code'; // 'code' | 'rendered' | 'source' | 'split' | 'inline'
  let fpWrapEnabled = true;
  let fpDiffWrapEnabled = false;
  let fpForceHighlight = false;
  let fpWideMode = false;
  let lastPointerDownInFilePreview = false;

  function isFpDiffFile(file = fpCurrentData?.file) {
    return Boolean(file && file.language === 'diff');
  }

  function canRenderFpDiffSplit(data = fpCurrentData) {
    return Boolean(
      data
      && data.file
      && isFpDiffFile(data.file)
      && typeof CcWebDiffView !== 'undefined'
      && CcWebDiffView.isDiffContent(data.content, 'diff')
    );
  }

  function currentFpWrapEnabled(file = fpCurrentData?.file) {
    return isFpDiffFile(file) ? fpDiffWrapEnabled : fpWrapEnabled;
  }

  function safeDecodeLinkComponent(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function resolvePosixRelativePath(baseDir, relPath) {
    const cleanBase = String(baseDir || '').replace(/\/+$/, '') || '/';
    const parts = cleanBase.split('/').filter(Boolean);
    for (const seg of String(relPath || '').split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 0) parts.pop();
      } else {
        parts.push(seg);
      }
    }
    return '/' + parts.join('/');
  }

  function parsePreviewableFileLink(linkTarget, options = {}) {
    const trimmed = String(linkTarget || '').trim();
    if (!trimmed || trimmed.includes('\0')) return null;

    if (trimmed.startsWith('#')) {
      if (!options.allowHashOnly) return null;
      const slug = safeDecodeLinkComponent(trimmed.slice(1)).trim();
      return slug ? { kind: 'heading', headingSlug: slug, targetText: trimmed } : null;
    }

    let working = trimmed;
    let isFileUrl = false;
    if (/^file:\/\//i.test(working)) {
      isFileUrl = true;
      const afterScheme = working.slice('file://'.length);
      if (afterScheme.startsWith('/')) {
        working = afterScheme;
      } else if (/^localhost\//i.test(afterScheme)) {
        working = afterScheme.slice('localhost'.length);
      } else {
        return null;
      }
    } else if (FP_NON_FILE_PROTOCOLS_RE.test(working) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(working)) {
      return null;
    }

    let fragment = '';
    const hashIdx = working.indexOf('#');
    if (hashIdx !== -1) {
      fragment = working.slice(hashIdx + 1);
      working = working.slice(0, hashIdx);
    }

    if (isFileUrl) {
      working = safeDecodeLinkComponent(working);
    }
    if (!working || working.includes('\0')) return null;

    let lineStart = null;
    let lineEnd = null;
    let headingSlug = '';
    if (fragment) {
      const decodedFrag = safeDecodeLinkComponent(fragment).trim();
      const lineMatch = FP_HASH_LINE_RE.exec(decodedFrag);
      if (lineMatch) {
        lineStart = Number.parseInt(lineMatch[1], 10);
        lineEnd = Number.parseInt(lineMatch[2] || lineMatch[1], 10);
        if (lineEnd < lineStart) lineEnd = lineStart;
      } else if (/^\d+$/.test(decodedFrag)) {
        lineStart = Number.parseInt(decodedFrag, 10);
        lineEnd = lineStart;
      } else if (decodedFrag) {
        headingSlug = decodedFrag;
      }
    }

    const trailingMatch = FP_TRAILING_LINE_RE.exec(working);
    if (trailingMatch && trailingMatch[1]) {
      working = trailingMatch[1];
      if (!lineStart) {
        lineStart = Number.parseInt(trailingMatch[2], 10);
        lineEnd = Number.parseInt(trailingMatch[4] || trailingMatch[2], 10);
        if (lineEnd < lineStart) lineEnd = lineStart;
      }
    }

    if (!working) return null;

    const hasPathShape = isFileUrl
      || working.startsWith('/')
      || working.startsWith('~/')
      || working.startsWith('./')
      || working.startsWith('../')
      || working.includes('/');

    if (!hasPathShape) {
      const base = working.split('/').pop().toLowerCase();
      const dotIdx = base.lastIndexOf('.');
      const ext = dotIdx > 0 ? base.slice(dotIdx + 1) : '';
      if (!FP_KNOWN_TEXT_EXTS.has(ext) && !FP_KNOWN_TEXT_NAMES.has(base)) {
        return null;
      }
    }

    let resolvedPath = working;
    if (options.baseDir && !working.startsWith('/') && !working.startsWith('~/')) {
      resolvedPath = resolvePosixRelativePath(options.baseDir, working);
    }

    return {
      kind: 'file',
      path: resolvedPath,
      lineStart: Number.isFinite(lineStart) && lineStart > 0 ? lineStart : null,
      lineEnd: Number.isFinite(lineEnd) && lineEnd > 0 ? lineEnd : null,
      headingSlug,
      targetText: trimmed,
    };
  }

  function formatLinkPreviewText(parsed, fallbackTarget) {
    if (!parsed || parsed.kind !== 'file') return fallbackTarget;
    let out = parsed.path;
    if (parsed.lineStart) {
      out += parsed.lineEnd && parsed.lineEnd !== parsed.lineStart
        ? `:L${parsed.lineStart}-L${parsed.lineEnd}`
        : `:${parsed.lineStart}`;
    } else if (parsed.headingSlug) {
      out += `#${parsed.headingSlug}`;
    }
    return out;
  }

  function decorateFileLinks(container, options = {}) {
    if (!container) return;
    const links = container.querySelectorAll('a');
    links.forEach((anchor) => {
      if (anchor.dataset.ccFileLinkChecked === '1') return;
      anchor.dataset.ccFileLinkChecked = '1';
      const target = anchor.getAttribute(LINK_TARGET_DATA_ATTR) || anchor.getAttribute('href') || '';
      if (!target) return;
      if (/^https?:\/\//i.test(target.trim())) {
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener noreferrer');
        return;
      }
      const parsed = parsePreviewableFileLink(target, options);
      if (!parsed) return;
      if (parsed.kind === 'heading') {
        anchor.dataset.ccDrawerAnchor = '1';
        anchor.dataset.ccFileHeading = parsed.headingSlug || '';
        if (!anchor.hasAttribute('href')) {
          anchor.setAttribute('tabindex', '0');
          anchor.setAttribute('role', 'link');
        }
        return;
      }
      anchor.dataset.ccFileLink = '1';
      if (!anchor.hasAttribute(LINK_TARGET_DATA_ATTR)) {
        anchor.setAttribute(LINK_TARGET_DATA_ATTR, target);
      }
      if (options.baseDir) {
        anchor.dataset.ccFileBaseDir = options.baseDir;
      }
      if (!anchor.hasAttribute('href')) {
        anchor.setAttribute('tabindex', '0');
        anchor.setAttribute('role', 'link');
      }
    });
  }

  function isFilePreviewOpen() {
    return Boolean(filePreviewDrawer && !filePreviewDrawer.hidden);
  }

  function formatPreviewBytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num < 0) return '';
    if (num < 1024) return `${num} B`;
    if (num < 1048576) return `${(num / 1024).toFixed(1)} KB`;
    return `${(num / 1048576).toFixed(2)} MB`;
  }

  function clampFilePreviewWidth(px) {
    const maxViewport = Math.max(FP_WIDTH_MIN, window.innerWidth - 320);
    return Math.round(Math.min(FP_WIDTH_MAX, maxViewport, Math.max(FP_WIDTH_MIN, px)));
  }

  function applyFilePreviewWidth(px, persist) {
    if (!filePreviewDrawer) return;
    const width = clampFilePreviewWidth(px);
    filePreviewDrawer.style.setProperty('--file-preview-width', width + 'px');
    if (persist) {
      try { localStorage.setItem(FP_WIDTH_STORAGE_KEY, String(width)); } catch {}
    }
  }

  const savedFpWidth = Number(localStorage.getItem(FP_WIDTH_STORAGE_KEY));
  if (savedFpWidth > 0) applyFilePreviewWidth(savedFpWidth, false);

  function updateFpNavButtons() {
    if (fpBackBtn) fpBackBtn.disabled = fpHistoryIndex <= 0;
    if (fpForwardBtn) fpForwardBtn.disabled = fpHistoryIndex < 0 || fpHistoryIndex >= fpHistory.length - 1;
  }

  function updateFpWrapButton() {
    if (!fpWrapBtn) return;
    const enabled = currentFpWrapEnabled();
    fpWrapBtn.setAttribute('aria-pressed', String(enabled));
    fpWrapBtn.textContent = enabled ? '换行: 开' : '换行: 关';
  }

  function updateFpWideButton() {
    if (!filePreviewDrawer || !fpWideBtn) return;
    filePreviewDrawer.classList.toggle('is-wide', fpWideMode);
    fpWideBtn.textContent = fpWideMode ? '还原' : '加宽';
    fpWideBtn.setAttribute('aria-pressed', String(fpWideMode));
  }

  function updateFpLineBadge(lineStart, lineEnd) {
    if (!fpLineBadge) return;
    if (!lineStart || lineStart <= 0) {
      fpLineBadge.hidden = true;
      fpLineBadge.textContent = '';
      return;
    }
    fpLineBadge.hidden = false;
    fpLineBadge.textContent = lineEnd && lineEnd !== lineStart
      ? `L${lineStart}-${lineEnd}`
      : `L${lineStart}`;
  }

  function clearFpBanner() {
    if (!fpBanner) return;
    fpBanner.hidden = true;
    fpBanner.replaceChildren();
  }

  function showFpBanner(text, actionLabel, onAction) {
    if (!fpBanner) return;
    fpBanner.replaceChildren();
    const span = document.createElement('span');
    span.textContent = text;
    fpBanner.appendChild(span);
    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fp-banner-btn';
      btn.textContent = actionLabel;
      btn.addEventListener('click', onAction);
      fpBanner.appendChild(btn);
    }
    fpBanner.hidden = false;
  }

  function splitHighlightedHtmlByLines(html) {
    const lines = [];
    const tagStack = [];
    let current = '';
    let idx = 0;
    while (idx < html.length) {
      const ch = html[idx];
      if (ch === '\n') {
        lines.push(current + '</span>'.repeat(tagStack.length));
        current = tagStack.join('');
        idx += 1;
        continue;
      }
      if (ch === '<') {
        const closeIdx = html.indexOf('>', idx);
        if (closeIdx !== -1) {
          const tag = html.slice(idx, closeIdx + 1);
          if (/^<\/span\s*>/i.test(tag)) {
            if (tagStack.length > 0) tagStack.pop();
          } else if (/^<span\b/i.test(tag) && !tag.endsWith('/>')) {
            tagStack.push(tag);
          }
          current += tag;
          idx = closeIdx + 1;
          continue;
        }
      }
      current += ch;
      idx += 1;
    }
    lines.push(current + '</span>'.repeat(tagStack.length));
    return lines;
  }

  function normalizeHeadingText(text) {
    return String(text || '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
      .replace(/\s+/g, '-');
  }

  function scrollToPreviewHeading(slug) {
    if (!fpBody || !slug) return false;
    const cleanSlug = safeDecodeLinkComponent(String(slug)).replace(/^#/, '').trim();
    if (!cleanSlug) return false;
    const normalizedTarget = normalizeHeadingText(cleanSlug);
    const headings = fpBody.querySelectorAll('h1, h2, h3, h4, h5, h6');
    let matched = null;
    for (const h of headings) {
      const id = (h.getAttribute('id') || '').trim();
      const text = (h.textContent || '').trim();
      if (
        (id && (id === cleanSlug || id.toLowerCase() === cleanSlug.toLowerCase()))
        || text === cleanSlug
        || text.toLowerCase() === cleanSlug.toLowerCase()
        || (normalizedTarget && normalizeHeadingText(text) === normalizedTarget)
      ) {
        matched = h;
        break;
      }
    }
    if (!matched) return false;
    fpBody.querySelectorAll('.fp-md-heading-hit').forEach((el) => el.classList.remove('fp-md-heading-hit'));
    matched.classList.add('fp-md-heading-hit');
    matched.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return true;
  }

  function scrollToPreviewLine(lineStart, lineEnd) {
    if (!fpBody || !lineStart || lineStart <= 0) return false;
    const effectiveEnd = Math.max(lineStart, lineEnd || lineStart);
    const rows = fpBody.querySelectorAll('.fp-code-line');
    if (rows.length > 0) {
      let firstTarget = null;
      rows.forEach((row) => {
        const ln = Number(row.dataset.line);
        const hit = ln >= lineStart && ln <= effectiveEnd;
        row.classList.toggle('is-target', hit);
        if (hit && !firstTarget) firstTarget = row;
      });
      if (firstTarget) {
        firstTarget.scrollIntoView({ block: 'center' });
        return true;
      }
      return false;
    }
    const diffNodes = fpBody.querySelectorAll('.cc-diff-view [data-line]');
    let firstTarget = null;
    diffNodes.forEach((node) => {
      const ln = Number(node.dataset.line);
      const hit = ln >= lineStart && ln <= effectiveEnd;
      node.classList.toggle('is-target', hit);
      if (hit && !firstTarget) firstTarget = node;
    });
    if (firstTarget) {
      firstTarget.scrollIntoView({ block: 'center' });
      return true;
    }
    return false;
  }

  function renderFpStatusCard(opts) {
    if (!fpBody) return;
    fpBody.replaceChildren();
    clearFpBanner();
    const card = document.createElement('div');
    card.className = 'fp-status-card';

    const badge = document.createElement('div');
    badge.className = 'fp-status-badge';
    badge.textContent = opts.badge || '提示';
    card.appendChild(badge);

    const title = document.createElement('div');
    title.className = 'fp-status-title';
    title.textContent = opts.title || '无法预览该目标';
    card.appendChild(title);

    const msg = document.createElement('div');
    msg.className = 'fp-status-message';
    msg.textContent = opts.message || '';
    card.appendChild(msg);

    if (opts.metaLines && opts.metaLines.length > 0) {
      const meta = document.createElement('div');
      meta.className = 'fp-status-meta';
      meta.textContent = opts.metaLines.join('\n');
      card.appendChild(meta);
    }

    if (opts.copyPath) {
      const actions = document.createElement('div');
      actions.className = 'fp-status-actions';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'fp-btn';
      copyBtn.textContent = opts.copyLabel || '复制路径';
      copyBtn.addEventListener('click', () => {
        copyTextToClipboard(opts.copyPath).then((ok) => {
          copyBtn.textContent = ok ? '已复制' : '复制失败';
          setTimeout(() => { copyBtn.textContent = opts.copyLabel || '复制路径'; }, 1500);
        });
      });
      actions.appendChild(copyBtn);
      card.appendChild(actions);
    }

    fpBody.appendChild(card);
  }

  function renderFpCodeView(data) {
    const file = data.file;
    const normalized = String(data.content || '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    const startLine = Number(data.windowStartLine) || 1;
    const lang = file.language || 'plaintext';
    const canHighlight = lang !== 'plaintext' && typeof hljs !== 'undefined' && Boolean(hljs.getLanguage(lang));
    const skipHeavyHighlight = !fpForceHighlight && normalized.length > FP_AUTO_HIGHLIGHT_LIMIT;

    let lineHtmlList = null;
    if (canHighlight && !skipHeavyHighlight) {
      try {
        const highlighted = hljs.highlight(lines.join('\n'), { language: lang, ignoreIllegals: true }).value;
        lineHtmlList = splitHighlightedHtmlByLines(highlighted);
      } catch {
        lineHtmlList = null;
      }
    }

    const wrapDiv = document.createElement('div');
    wrapDiv.className = 'fp-code-wrap';
    const table = document.createElement('table');
    const wrapOn = currentFpWrapEnabled(file);
    table.className = 'fp-code-table' + (wrapOn ? '' : ' fp-wrap-off');
    const tbody = document.createElement('tbody');
    const frag = document.createDocumentFragment();
    const tStart = data.targetLineStart || 0;
    const tEnd = data.targetLineEnd || tStart;
    const isDiff = isFpDiffFile(file);

    for (let i = 0; i < lines.length; i += 1) {
      const ln = startLine + i;
      const lineText = lines[i];
      let diffLineClass = '';
      if (isDiff) {
        if (lineText.startsWith('@@')) diffLineClass = ' is-diff-hunk';
        else if (lineText.startsWith('diff --git ') || lineText.startsWith('--- ') || lineText.startsWith('+++ ') || lineText.startsWith('index ')) diffLineClass = ' is-diff-header';
        else if (lineText.startsWith('+')) diffLineClass = ' is-diff-add';
        else if (lineText.startsWith('-')) diffLineClass = ' is-diff-del';
      }
      const tr = document.createElement('tr');
      tr.className = 'fp-code-line' + diffLineClass + (tStart > 0 && ln >= tStart && ln <= tEnd ? ' is-target' : '');
      tr.dataset.line = String(ln);

      const tdNum = document.createElement('td');
      tdNum.className = 'fp-line-num';
      tdNum.dataset.line = String(ln);
      tdNum.textContent = String(ln);
      tdNum.title = `点击复制 ${file.resolvedPath}:${ln}`;

      const tdCode = document.createElement('td');
      tdCode.className = 'fp-line-code';
      const codeEl = document.createElement('code');
      if (lineHtmlList && lineHtmlList[i] !== undefined) {
        codeEl.innerHTML = lineHtmlList[i] || ' ';
      } else {
        codeEl.textContent = lineText || ' ';
      }
      tdCode.appendChild(codeEl);

      tr.appendChild(tdNum);
      tr.appendChild(tdCode);
      frag.appendChild(tr);
    }

    tbody.appendChild(frag);
    table.appendChild(tbody);
    wrapDiv.appendChild(table);
    fpBody.replaceChildren(wrapDiv);

    if (skipHeavyHighlight && canHighlight) {
      showFpBanner(
        `文本超过 256 KB（${formatPreviewBytes(normalized.length)}），已默认使用快速纯文本模式。`,
        '启用语法高亮',
        () => {
          fpForceHighlight = true;
          renderCurrentFilePreview();
        },
      );
    }

    if (tStart > 0) {
      requestAnimationFrame(() => scrollToPreviewLine(tStart, tEnd));
    }
  }

  function renderFpDiffSplitView(data) {
    const file = data.file;
    const parsed = CcWebDiffView.parseUnifiedDiff(data.content, {
      startRawLine: Number(data.windowStartLine) || 1,
    });
    const wrapDiv = document.createElement('div');
    wrapDiv.className = 'fp-diff-wrap';
    wrapDiv.appendChild(CcWebDiffView.renderSplitDiffElement(parsed, {
      wrap: currentFpWrapEnabled(file),
      clickableLineNumbers: true,
      filePath: file.resolvedPath,
    }));
    fpBody.replaceChildren(wrapDiv);

    const tStart = data.targetLineStart || 0;
    const tEnd = data.targetLineEnd || tStart;
    if (tStart > 0) {
      requestAnimationFrame(() => scrollToPreviewLine(tStart, tEnd));
    }
  }

  function renderCurrentFilePreview(options = {}) {
    const data = fpCurrentData;
    if (!data || !data.file || !fpBody) return;
    const file = data.file;
    const isDiffSwitchable = canRenderFpDiffSplit(data);
    const isMarkupSwitchable = file.renderKind === 'markdown' || file.renderKind === 'html';
    const isSwitchable = isMarkupSwitchable || isDiffSwitchable;

    if (fpViewSwitch) {
      fpViewSwitch.hidden = !isSwitchable;
      const buttons = fpViewSwitch.querySelectorAll('.fp-seg-btn');
      const specs = isDiffSwitchable
        ? [['split', '分栏'], ['inline', '原文']]
        : [['rendered', '渲染'], ['source', '源码']];
      buttons.forEach((btn, idx) => {
        const spec = specs[idx];
        if (!spec) return;
        btn.dataset.fpView = spec[0];
        btn.textContent = spec[1];
        btn.classList.toggle('active', fpViewMode === spec[0]);
      });
    }
    if (fpWrapBtn) {
      fpWrapBtn.hidden = !(file.renderKind === 'code' || fpViewMode === 'source');
      updateFpWrapButton();
    }
    if (fpGotoForm) {
      fpGotoForm.hidden = !(file.renderKind === 'code' || fpViewMode === 'source');
    }

    clearFpBanner();
    if (data.truncationReason === 'line_window') {
      showFpBanner(
        `大文件局部窗口预览：第 ${data.windowStartLine}–${data.windowEndLine} 行（总大小 ${formatPreviewBytes(file.totalBytes)}）`,
      );
    } else if (data.truncationReason === 'head_cap') {
      showFpBanner(
        `大文件截断预览：文件总大小 ${formatPreviewBytes(file.totalBytes)}，仅展示前 ${data.windowEndLine} 行（约 256 KB）`,
      );
    }

    if (file.renderKind === 'markdown' && fpViewMode === 'rendered') {
      const mdBody = document.createElement('div');
      mdBody.className = 'fp-md-body msg-bubble';
      mdBody.innerHTML = data.content ? renderMarkdown(data.content) : '<div class="fp-loading">（空文件）</div>';
      decorateCodeBlocks(mdBody);
      decorateFileLinks(mdBody, { allowHashOnly: true, baseDir: file.dirPath });
      decorateMath(mdBody);
      fpBody.replaceChildren(mdBody);
      if (options.headingSlug) {
        requestAnimationFrame(() => scrollToPreviewHeading(options.headingSlug));
      }
      return;
    }

    if (file.renderKind === 'html' && fpViewMode === 'rendered') {
      const iframe = document.createElement('iframe');
      iframe.className = 'fp-html-iframe';
      iframe.setAttribute('sandbox', '');
      iframe.srcdoc = data.content || '';
      fpBody.replaceChildren(iframe);
      if (fpBanner.hidden) {
        showFpBanner('静态沙箱渲染模式（脚本已隔离禁用，仅支持排版与样式预览）', '查看源码', () => {
          fpViewMode = 'source';
          renderCurrentFilePreview();
        });
      }
      return;
    }

    if (isDiffSwitchable && fpViewMode === 'split') {
      renderFpDiffSplitView(data);
      return;
    }

    renderFpCodeView(data);
    if (file.renderKind === 'html' && fpViewMode === 'source' && fpBanner.hidden) {
      showFpBanner('当前为源码视图，可切换至静态沙箱渲染预览效果。', '渲染预览', () => {
        fpViewMode = 'rendered';
        renderCurrentFilePreview();
      });
    }
  }

  async function openFilePreview(targetSpec, options = {}) {
    if (!filePreviewDrawer || !fpBody || !targetSpec || !targetSpec.path) return;
    const entry = {
      path: targetSpec.path,
      lineStart: targetSpec.lineStart || null,
      lineEnd: targetSpec.lineEnd || targetSpec.lineStart || null,
      headingSlug: targetSpec.headingSlug || '',
    };

    if (options.historyAction === 'back') {
      if (fpHistoryIndex > 0) fpHistoryIndex -= 1;
    } else if (options.historyAction === 'forward') {
      if (fpHistoryIndex < fpHistory.length - 1) fpHistoryIndex += 1;
    } else if (!options.replaceHistory) {
      const currentEntry = fpHistory[fpHistoryIndex];
      const sameTarget = currentEntry
        && currentEntry.path === entry.path
        && currentEntry.lineStart === entry.lineStart
        && currentEntry.lineEnd === entry.lineEnd
        && currentEntry.headingSlug === entry.headingSlug;
      if (!sameTarget) {
        fpHistory = fpHistory.slice(0, fpHistoryIndex + 1);
        fpHistory.push(entry);
        if (fpHistory.length > 50) {
          fpHistory.shift();
        }
        fpHistoryIndex = fpHistory.length - 1;
      }
    }
    updateFpNavButtons();

    if (fpAbortController) {
      fpAbortController.abort();
      fpAbortController = null;
    }
    const controller = new AbortController();
    fpAbortController = controller;

    fpCurrentData = null;
    fpForceHighlight = false;
    filePreviewDrawer.hidden = false;
    updateFpWideButton();
    updateFpWrapButton();

    const baseName = entry.path.split('/').filter(Boolean).pop() || entry.path;
    if (fpFilename) fpFilename.textContent = baseName;
    if (fpFilepath) {
      fpFilepath.textContent = entry.path;
      fpFilepath.title = `${entry.path}（点击复制）`;
    }
    if (fpMetaInfo) fpMetaInfo.textContent = '';
    updateFpLineBadge(entry.lineStart, entry.lineEnd);
    if (fpViewSwitch) fpViewSwitch.hidden = true;
    clearFpBanner();
    fpBody.innerHTML = '<div class="fp-loading">正在读取文件内容…</div>';

    try {
      await ensureAuthenticatedWs();
      if (controller.signal.aborted) return;

      const params = new URLSearchParams();
      params.set('path', entry.path);
      if (currentSessionId) params.set('sessionId', currentSessionId);
      if (entry.lineStart) params.set('lineStart', String(entry.lineStart));
      if (entry.lineEnd) params.set('lineEnd', String(entry.lineEnd));

      const resp = await fetch(`/api/file-preview?${params.toString()}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${authToken}`,
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      let payload = null;
      try {
        payload = await resp.json();
      } catch {
        payload = { ok: false, code: 'INVALID_RESPONSE', message: `服务端返回了非 JSON 响应（HTTP ${resp.status}）` };
      }

      if (!resp.ok || !payload || payload.ok !== true) {
        const code = payload?.code || `HTTP_${resp.status}`;
        const meta = payload?.meta || {};
        const metaLines = [];
        if (meta.resolvedPath) metaLines.push(`路径: ${meta.resolvedPath}`);
        if (Array.isArray(meta.attemptedPaths) && meta.attemptedPaths.length > 0) {
          metaLines.push(`尝试路径: ${meta.attemptedPaths.join(' | ')}`);
        }
        if (typeof meta.totalBytes === 'number') metaLines.push(`大小: ${formatPreviewBytes(meta.totalBytes)}`);
        if (meta.mtime) metaLines.push(`修改时间: ${new Date(meta.mtime).toLocaleString('zh-CN')}`);
        let badge = '不可预览';
        let title = '无法打开文件预览';
        if (code === 'IS_DIRECTORY') { badge = '目录'; title = '目标是一个目录'; }
        else if (code === 'BINARY_FILE') { badge = '二进制'; title = '不支持预览二进制文件'; }
        else if (code === 'FORBIDDEN_PATH') { badge = '安全受限'; title = '禁止访问受保护路径'; }
        else if (code === 'REMOTE_SESSION_UNSUPPORTED') { badge = 'SSH 远程'; title = '暂不支持远程主机文件预览'; }
        else if (code === 'NOT_FOUND') { badge = '不存在'; title = '文件不存在'; }
        else if (code === 'UNSUPPORTED_FILE_TYPE') { badge = '特殊文件'; title = '不支持非常规文件'; }

        if (fpFilepath && meta.displayPath) {
          fpFilepath.textContent = meta.displayPath;
          fpFilepath.title = `${meta.resolvedPath || entry.path}（点击复制）`;
        }
        renderFpStatusCard({
          badge,
          title,
          message: payload?.message || `请求失败（HTTP ${resp.status}）`,
          metaLines,
          copyPath: meta.resolvedPath || entry.path,
          copyLabel: code === 'IS_DIRECTORY' ? '复制目录路径' : '复制路径',
        });
        return;
      }

      fpCurrentData = payload;
      const file = payload.file;
      if (fpFilename) fpFilename.textContent = file.name || baseName;
      if (fpFilepath) {
        fpFilepath.textContent = file.displayPath || file.resolvedPath;
        fpFilepath.title = `${file.resolvedPath}（点击复制）`;
      }
      if (fpMetaInfo) {
        fpMetaInfo.textContent = `${formatPreviewBytes(file.totalBytes)} · ${file.language || 'plaintext'}`;
      }
      updateFpLineBadge(payload.targetLineStart, payload.targetLineEnd);

      if (file.renderKind === 'markdown') {
        fpViewMode = payload.targetLineStart ? 'source' : 'rendered';
      } else if (file.renderKind === 'html') {
        fpViewMode = payload.targetLineStart ? 'source' : (file.ext === '.svg' ? 'rendered' : 'source');
      } else if (canRenderFpDiffSplit(payload)) {
        fpViewMode = 'split';
      } else {
        fpViewMode = 'code';
      }

      renderCurrentFilePreview({ headingSlug: entry.headingSlug });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      renderFpStatusCard({
        badge: '加载失败',
        title: '文件预览请求异常',
        message: err?.message || '网络或鉴权失败',
        copyPath: entry.path,
      });
    } finally {
      if (fpAbortController === controller) {
        fpAbortController = null;
      }
    }
  }

  function closeFilePreview(options = {}) {
    if (fpAbortController) {
      fpAbortController.abort();
      fpAbortController = null;
    }
    fpCurrentData = null;
    if (filePreviewDrawer) filePreviewDrawer.hidden = true;
    if (fpBody) fpBody.replaceChildren();
    clearFpBanner();
    if (options.clearHistory) {
      fpHistory = [];
      fpHistoryIndex = -1;
      updateFpNavButtons();
    }
  }

  // Drawer UI listeners
  fpCloseBtn?.addEventListener('click', () => closeFilePreview());
  fpBackBtn?.addEventListener('click', () => {
    if (fpHistoryIndex > 0) {
      openFilePreview(fpHistory[fpHistoryIndex - 1], { historyAction: 'back' });
    }
  });
  fpForwardBtn?.addEventListener('click', () => {
    if (fpHistoryIndex >= 0 && fpHistoryIndex < fpHistory.length - 1) {
      openFilePreview(fpHistory[fpHistoryIndex + 1], { historyAction: 'forward' });
    }
  });
  fpWideBtn?.addEventListener('click', () => {
    fpWideMode = !fpWideMode;
    updateFpWideButton();
  });
  fpWrapBtn?.addEventListener('click', () => {
    if (isFpDiffFile()) {
      fpDiffWrapEnabled = !fpDiffWrapEnabled;
    } else {
      fpWrapEnabled = !fpWrapEnabled;
    }
    const enabled = currentFpWrapEnabled();
    updateFpWrapButton();
    const table = fpBody?.querySelector('.fp-code-table');
    if (table) table.classList.toggle('fp-wrap-off', !enabled);
    const diffView = fpBody?.querySelector('.cc-diff-view');
    if (diffView) {
      if (typeof CcWebDiffView !== 'undefined' && typeof CcWebDiffView.setSplitDiffWrap === 'function') {
        CcWebDiffView.setSplitDiffWrap(diffView, enabled);
      } else {
        diffView.classList.toggle('cc-diff-wrap-off', !enabled);
      }
    }
  });
  fpViewSwitch?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fp-view]');
    if (!btn || !fpCurrentData) return;
    const nextView = btn.dataset.fpView;
    if (nextView === fpViewMode) return;
    fpViewMode = nextView;
    renderCurrentFilePreview();
  });

  function copyPreviewFilePath(btn) {
    const pathToCopy = fpCurrentData?.file?.resolvedPath || fpHistory[fpHistoryIndex]?.path || '';
    if (!pathToCopy) return;
    copyTextToClipboard(pathToCopy).then((ok) => {
      if (btn) {
        const prev = btn.textContent;
        btn.textContent = ok ? '已复制' : '失败';
        setTimeout(() => { btn.textContent = prev; }, 1500);
      } else {
        showToast(ok ? '已复制文件路径' : '复制失败，请手动选中');
      }
    });
  }
  fpCopyPathBtn?.addEventListener('click', () => copyPreviewFilePath(fpCopyPathBtn));
  fpFilepath?.addEventListener('click', () => copyPreviewFilePath(null));

  fpCopyContentBtn?.addEventListener('click', () => {
    const text = fpCurrentData?.content;
    if (typeof text !== 'string') return;
    copyTextToClipboard(text).then((ok) => {
      const prev = fpCopyContentBtn.textContent;
      fpCopyContentBtn.textContent = ok ? '已复制' : '失败';
      setTimeout(() => { fpCopyContentBtn.textContent = prev; }, 1500);
    });
  });

  fpGotoForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!fpGotoInput || !fpCurrentData) return;
    const cleaned = fpGotoInput.value.trim().replace(/^[:#Ll]+/, '');
    const match = cleaned.match(/^(\d+)(?:-[Ll]?(\d+))?$/);
    if (!match) return;
    const start = Number.parseInt(match[1], 10);
    const end = Number.parseInt(match[2] || match[1], 10);
    if (!Number.isFinite(start) || start <= 0) return;
    const winStart = Number(fpCurrentData.windowStartLine) || 1;
    const winEnd = Number(fpCurrentData.windowEndLine) || winStart;
    if (fpCurrentData.truncated && (start < winStart || start > winEnd)) {
      openFilePreview({
        path: fpCurrentData.file.resolvedPath,
        lineStart: start,
        lineEnd: end < start ? start : end,
      });
      return;
    }
    fpCurrentData.targetLineStart = start;
    fpCurrentData.targetLineEnd = end < start ? start : end;
    updateFpLineBadge(start, fpCurrentData.targetLineEnd);
    if (fpCurrentData.file.renderKind === 'markdown' || fpCurrentData.file.renderKind === 'html') {
      if (fpViewMode !== 'source') {
        fpViewMode = 'source';
        renderCurrentFilePreview();
        return;
      }
    }
    scrollToPreviewLine(start, fpCurrentData.targetLineEnd);
  });

  // Left-edge drag resizer for file preview drawer (reuses #drag-shield)
  if (fpResizer && filePreviewDrawer) {
    let fpResizing = false;
    let fpStartX = 0;
    let fpStartW = 0;
    let fpPendingW = null;
    let fpResizeRaf = 0;

    function flushFpResize() {
      fpResizeRaf = 0;
      if (fpPendingW === null) return;
      applyFilePreviewWidth(fpPendingW, true);
      fpPendingW = null;
    }
    function onFpResizeMove(e) {
      if (!fpResizing) return;
      fpPendingW = fpStartW + (fpStartX - e.clientX);
      if (!fpResizeRaf) fpResizeRaf = requestAnimationFrame(flushFpResize);
      e.preventDefault();
    }
    function onFpResizeEnd() {
      if (!fpResizing) return;
      fpResizing = false;
      if (fpResizeRaf) { cancelAnimationFrame(fpResizeRaf); fpResizeRaf = 0; }
      if (fpPendingW !== null) {
        const w = fpPendingW;
        fpPendingW = null;
        applyFilePreviewWidth(w, true);
      }
      fpResizer.classList.remove('dragging');
      if (dragShield) dragShield.hidden = true;
      window.removeEventListener('pointermove', onFpResizeMove);
      window.removeEventListener('pointerup', onFpResizeEnd);
      window.removeEventListener('pointercancel', onFpResizeEnd);
      window.removeEventListener('blur', onFpResizeEnd);
    }
    fpResizer.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      fpResizing = true;
      fpStartX = e.clientX;
      fpStartW = filePreviewDrawer.getBoundingClientRect().width;
      fpWideMode = false;
      updateFpWideButton();
      fpResizer.classList.add('dragging');
      if (dragShield) dragShield.hidden = false;
      window.addEventListener('pointermove', onFpResizeMove);
      window.addEventListener('pointerup', onFpResizeEnd);
      window.addEventListener('pointercancel', onFpResizeEnd);
      window.addEventListener('blur', onFpResizeEnd);
      e.preventDefault();
    });
  }

  document.addEventListener('pointerdown', (e) => {
    lastPointerDownInFilePreview = Boolean(filePreviewDrawer && !filePreviewDrawer.hidden && filePreviewDrawer.contains(e.target));
  }, true);

  function handleFilePreviewDelegatedActivation(e, container, options = {}) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (e.type === 'click') {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    } else if (e.type === 'keydown') {
      if (e.key !== 'Enter') return;
    }

    if (options.inDrawer) {
      const lineCell = target.closest('.fp-line-num');
      if (lineCell && container.contains(lineCell) && e.type === 'click' && fpCurrentData?.file?.resolvedPath) {
        const ln = Number(lineCell.dataset.line);
        if (Number.isFinite(ln) && ln > 0) {
          fpCurrentData.targetLineStart = ln;
          fpCurrentData.targetLineEnd = ln;
          updateFpLineBadge(ln, ln);
          scrollToPreviewLine(ln, ln);
          copyTextToClipboard(`${fpCurrentData.file.resolvedPath}:${ln}`).then((ok) => {
            showToast(ok ? `已复制 ${fpCurrentData.file.name}:${ln}` : '复制失败，请手动选中');
          });
        }
        return;
      }
    }

    const link = target.closest('a[data-cc-file-link="1"], a[data-cc-drawer-anchor="1"]');
    if (!link || !container.contains(link)) return;
    if (e.type === 'keydown' && link.hasAttribute('href') && link.dataset.ccFileLink !== '1') return;

    if (e.type === 'click') {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        if ((sel.anchorNode && link.contains(sel.anchorNode)) || (sel.focusNode && link.contains(sel.focusNode))) {
          return;
        }
      }
    }

    if (link.dataset.ccDrawerAnchor === '1') {
      e.preventDefault();
      scrollToPreviewHeading(link.dataset.ccFileHeading || '');
      return;
    }

    const linkTarget = link.getAttribute(LINK_TARGET_DATA_ATTR) || link.getAttribute('href') || '';
    const parsed = parsePreviewableFileLink(linkTarget, {
      baseDir: link.dataset.ccFileBaseDir || '',
    });
    if (!parsed || parsed.kind !== 'file') return;
    e.preventDefault();
    openFilePreview(parsed);
  }

  messagesDiv?.addEventListener('click', (e) => handleFilePreviewDelegatedActivation(e, messagesDiv));
  messagesDiv?.addEventListener('keydown', (e) => handleFilePreviewDelegatedActivation(e, messagesDiv));
  fpBody?.addEventListener('click', (e) => handleFilePreviewDelegatedActivation(e, fpBody, { inDrawer: true }));
  fpBody?.addEventListener('keydown', (e) => handleFilePreviewDelegatedActivation(e, fpBody, { inDrawer: true }));

  function hasTopLayerOverlayOpen() {
    if (document.getElementById('settings-overlay')) return true;
    if (document.querySelector('.settings-subpage-overlay')) return true;
    if (document.getElementById('option-picker')) return true;
    if (document.querySelector('.modal-overlay')) return true;
    if (document.getElementById('force-change-overlay')) return true;
    if (sessionTitleAudit && !sessionTitleAudit.hidden) return true;
    if (sessionOverviewOpen) return true;
    if (searchBar && !searchBar.hidden && searchBar.contains(document.activeElement)) return true;
    return false;
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!isFilePreviewOpen()) return;
    if (hasTopLayerOverlayOpen()) return;
    e.preventDefault();
    closeFilePreview();
  });

  // --- WebSocket ---
  function connect() {
    if (ws && ws.readyState <= 1) return;
    ws = new WebSocket(WS_URL);

    ws.onopen = () => {
      reconnectAttempts = 0;
      if (authToken) send({ type: 'auth', token: authToken });
      // B+: On (re)connect, drop optimistic /goal flags. Initial connect has empty state (no-op);
      // on reconnect this lets subsequent isRunning=false snapshots clear stale UI from before
      // we missed the pre-active → active session_list pair. Also clear any pending state for a
      // new session that may have been orphaned across the disconnect.
      for (const gs of sessionGoalState.values()) gs.optimistic = false;
      pendingGoalForNewSession = null;
      pendingGoalRequestId = null;
    };

    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handleServerMessage(msg);
    };

    ws.onclose = () => {
      clearSessionLoading();
      scheduleReconnect();
      showConnBanner();
    };
    ws.onerror = () => {};
  }

  function send(data) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(data));
  }

  // 仅 OPEN 状态视为已连接（send() 对非 OPEN 静默丢弃，调用方需先守卫）
  function isWsConnected() {
    return !!(ws && ws.readyState === 1);
  }

  // 断线状态条（#conn-banner）：DOM 缺失时安全返回
  function showConnBanner() {
    const banner = document.getElementById('conn-banner');
    if (banner) banner.hidden = false;
  }

  function hideConnBanner() {
    const banner = document.getElementById('conn-banner');
    if (banner) banner.hidden = true;
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(1000 * Math.pow(2, reconnectAttempts), 30000);
    reconnectAttempts++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  // --- Server Message Handler ---
  /**
   * 服务端→客户端消息分发（无 default）。
   *
   * 职责混合：鉴权 / 会话同步 / 流式渲染 / 配置同步 / Goal 状态机。
   * 完整 type 清单与契约见 docs/PROTOCOL.md "服务端 → 客户端"。
   *
   * @param {object} msg - { type, ...payload }
   */
  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'auth_result':
        if (msg.success) {
          hideConnBanner();  // 认证成功 = 连接可用
          authToken = msg.token;
          localStorage.setItem('cc-web-token', msg.token);
          document.dispatchEvent(new CustomEvent('cc-web-auth-restored'));
          loginOverlay.hidden = true;
          app.hidden = false;
          send({ type: 'get_codex_config' });
          agyModelsQueried = false;
          requestModelCatalog();
          // Check if must change password
          if (msg.mustChangePassword) {
            showForceChangePassword();
          } else if (!hasInitialAuthCompleted) {
            // 仅首次 auth 成功才触发整区会话加载；WS 重连不触发，保留用户滚动位置
            hasInitialAuthCompleted = true;
            pendingInitialSessionLoad = true;
          } else if (currentSessionId && (isGenerating || currentSessionRunning || document.getElementById('streaming-msg'))) {
            // WS 重连兜底：若当前会话仍有流式状态，主动 load_session 重新 attach entry.ws，
            // 确保后续 done/background_done 能正确送达（避免 entry.ws=null 导致状态卡死）
            send({ type: 'load_session', sessionId: currentSessionId });
          }
        } else {
          hideConnBanner();  // 认证失败：登录遮罩出现，状态条无意义
          authToken = null;
          localStorage.removeItem('cc-web-token');
          hasInitialAuthCompleted = false;  // auth 失败：重置首次加载状态，下次登录重新触发
          document.dispatchEvent(new CustomEvent('cc-web-auth-failed'));
          loginOverlay.hidden = false;
          app.hidden = true;
          if (msg.banned) {
            loginError.textContent = '该 IP 已被封禁，7 天后自动解除';
            loginError.hidden = false;
            loginPassword.disabled = true;
            loginForm.querySelector('button[type="submit"]').disabled = true;
          } else {
            const reason = msg.reason;
            if (reason === 'invalid_password') {
              loginError.textContent = '密码错误';
            } else if (reason === 'session_expired') {
              loginError.textContent = '登录已过期，请重新登录';
            } else {
              loginError.textContent = '登录失败，请重新登录';
            }
            loginError.hidden = false;
          }
        }
        break;

      case 'session_list': {
        if (msg.homeDir) {
          currentHomeDir = msg.homeDir;
          updateCwdBadge();
        }
        // 检测当前会话 isRunning 从 true→false 的转换（任务完成的兜底信号）
        const previousMeta = currentSessionId ? getSessionMeta(currentSessionId) : null;
        const wasServerRunning = !!previousMeta?.isRunning;
        const hadStreamingUi = !!(isGenerating || currentSessionRunning || document.getElementById('streaming-msg'));
        sessions = msg.sessions || [];
        reconcileSessionCacheWithSessions();
        renderSessionList();
        if (currentSessionId) {
          const currentTitle = getSessionMeta(currentSessionId)?.title;
          if (currentTitle) setCurrentSessionTitle(currentTitle);
        }
        // B+: clear stale goal active flag for any session no longer running.
        // Skip optimistic states (still in "kicked off but not yet confirmed" window) so the
        // pre-activeProcesses.set session_list snapshot does not wipe a freshly-set goal.
        // Sessions seen as isRunning=true here are confirmed, so we drop optimistic for those —
        // this lets a later isRunning=false (after WS reconnect / task done while offline) clear them.
        for (const s of sessions) {
          if (!s) continue;
          const gs = sessionGoalState.get(s.id);
          if (!gs) continue;
          if (s.isRunning) gs.optimistic = false;
          else if (!gs.optimistic) gs.active = false;
        }
        if (currentSessionId) {
          const currentMeta = getSessionMeta(currentSessionId);
          const isServerRunning = !!currentMeta?.isRunning;
          const ignoreQueuedRestartIdle = !isServerRunning
            && queuedGenerationRestartSessionId === currentSessionId;
          if (isServerRunning) queuedGenerationRestartSessionId = null;
          setCurrentSessionRunningState(isServerRunning || ignoreQueuedRestartIdle);
          // 兜底：服务端确认 isRunning 从 true→false 且前端仍在生成态，
          // 说明 done/background_done 因 WS detach 漏掉了。清除生成态并重新加载会话拿到完整输出。
          if (currentMeta && wasServerRunning && !isServerRunning && hadStreamingUi && !ignoreQueuedRestartIdle) {
            finishGenerating(currentSessionId);
            beginSessionSwitch(currentSessionId, { blocking: false, force: true });
          }
        }
        updateGoalBar();
        if (pendingInitialSessionLoad) {
          pendingInitialSessionLoad = false;
          syncViewForAgent(currentAgent, { preserveCurrent: false, loadLast: true });
        } else if (currentSessionId && !getSessionMeta(currentSessionId)) {
          resetChatView(currentAgent);
        }
        break;
      }

      case 'session_info':
        const snapshot = normalizeSessionSnapshot(msg);
        // load_session 的 isRunning 是队列派发守卫读取的权威状态。多标签页抢占
        // entry.ws 时，本页通常收不到 done，只会在 background_done 后重新 load_session；
        // 若不回写 sessions，finishSessionSwitch() 仍会读到旧的“运行中”并静默卡住队首。
        syncSessionRunningState(msg.sessionId, msg.isRunning);
        // 快照带的是该会话当前轮次的请求标识：切页/重连后用它替换本页记录的
        // 已发送请求，同一会话里上一轮迟到的 done 才不会结束新的一轮。
        // 但本页刚发出、还没回执的请求不能被快照覆盖：弱缓存打开会话时快照
        // 可能先于本地请求的 busy 到达，覆盖后 busy 就认不出该退回哪条消息。
        const localPendingForThisView = Boolean(
          localPendingRequestId
          && (localPendingRequestSessionId || '') === (msg.sessionId || ''),
        );
        if (typeof msg.turnRequestId === 'string' && msg.turnRequestId) {
          if (!localPendingForThisView) {
            activeTurnRequestId = msg.turnRequestId;
            activeTurnContext = null;
          }
        } else if (!msg.isRunning && !localPendingForThisView) {
          activeTurnRequestId = '';
          activeTurnContext = null;
        }
        // 只有发起创建请求的那次 session_info 才接收欢迎页队列；
        // 显式 load_session 打开的历史会话不带 requestId，也不会接收。
        if (!(activeSessionLoad && activeSessionLoad.sessionId === msg.sessionId)) {
          migratePendingMessageQueue(msg.sessionId, msg.agent || currentAgent, msg.requestId);
        }
        // 服务端在 load_session 里已经把这条会话磁盘上的 hasUnread 清了，但它不回推
        // session_list，而侧栏红点读的是本地 sessions：不在这里跟着灭，红点就会一直挂到
        // 下一次列表刷新（别的会话跑完 / 改名归组 / 刷新页面）。snapshot.hasUnread 是清除前
        // 的值，只用来弹「后台任务已完成」，不动它。
        markSessionReadLocally(msg.sessionId);
        // 断线补齐前置判定：applySessionSnapshot 会改写 currentSessionId / isGenerating / pendingText，
        // 先按调用前状态捕获「本次快照是否保留流式」（条件与 applySessionSnapshot 内 preserveStreaming 同源）
        const snapshotKeepsStreaming = !!(msg.sessionId === currentSessionId && msg.isRunning && isGenerating);
        if (activeSessionLoad?.sessionId === msg.sessionId) {
          activeSessionLoad.snapshot = snapshot;
        }
        applySessionSnapshot(snapshot, {
          immediate: isBlockingSessionLoad(msg.sessionId),
          suppressUnreadToast: false,
          preserveStreaming: msg.sessionId === currentSessionId && msg.isRunning,
          // 带 requestId 的快照是对本页首条消息的创建确认；等待启动期间
          // isRunning 为 true，保留停止按钮。
          keepGenerating: !!msg.requestId && isGenerating,
        });
        // 断线补齐：断线期间 text_delta 丢失会让流式气泡停留在残缺状态（黑洞）。
        // 服务端对运行中会话在 session_info 附带实时全量输出（activeOutput），
        // 仅当服务端内容比前端流式缓冲更长时整体覆盖（text_delta 为追加语义，
        // 覆盖后后续 delta 继续追加），绝不倒退前端已渲染内容。
        // 只在保留流式（重连/兜底补齐）场景生效，切会话等路径由 resume_generating 负责
        if (snapshotKeepsStreaming && typeof snapshot.activeOutput === 'string'
            && snapshot.activeOutput.length > (pendingText || '').length) {
          pendingText = snapshot.activeOutput;
          scheduleRender();
        }
        // 待启动请求的 isRunning 同样来自服务端快照。从空闲页面打开、切回或
        // 刷新时没有既有生成态，preserveStreaming/keepGenerating 都不会成立，
        // 这里按权威状态补出生成态，停止按钮才有入口；已有流式不会被重置。
        if (msg.isRunning === true && !isGenerating) startGenerating();
        if (!msg.historyPending) {
          if (activeSessionLoad?.sessionId === msg.sessionId) {
            finalizeLoadedSession(msg.sessionId);
          } else {
            cacheSessionSnapshot(snapshot);
            finishSessionSwitch(msg.sessionId);
          }
        }
        // B+: transfer any pending /goal state to the freshly created session (via LRU helper)
        // 只认发起它的那次创建请求：切页后残留的 Goal 不能被别的会话创建接走。
        {
          const pendingGoal = takePendingGoalForSession(msg.sessionId, msg.requestId);
          if (pendingGoal) setGoalState(msg.sessionId, pendingGoal);
        }
        // B+: server confirms session is now running — drop optimistic flag so any future
        // isRunning=false snapshot (e.g. after a WS reconnect) can safely clear the bar.
        if (msg.isRunning === true) {
          const gs = sessionGoalState.get(msg.sessionId);
          if (gs) gs.optimistic = false;
        }
        // B+: if session is not running, clear stale goal active — but never clobber an optimistic
        // state that the user just kicked off (session_list may arrive before activeProcesses.set).
        if (msg.isRunning === false) {
          const gs = sessionGoalState.get(msg.sessionId);
          if (gs && !gs.optimistic) gs.active = false;
        }
        updateGoalBar();
        break;

      case 'session_history_chunk':
        if (msg.sessionId === currentSessionId && loadedHistorySessionId === msg.sessionId) {
          const blocking = isBlockingSessionLoad(msg.sessionId);
          if (activeSessionLoad?.sessionId === msg.sessionId && activeSessionLoad.snapshot) {
            activeSessionLoad.snapshot.messages = cloneMessages(msg.messages || []).concat(activeSessionLoad.snapshot.messages);
          }
          prependHistoryMessages(msg.messages || [], {
            // 阻塞加载期间默认把视口钉在底部（首屏落底口径不变）；用户自己往上翻过（吸底已解除）
            // 时改走「保留滚动位置」那条路，否则每一块历史到齐都会把他拽回底部——4059 条的会话
            // 是 169 块
            preserveScroll: !blocking || !stickToBottom,
            skipScrollbar: blocking,
          });
          if (!msg.remaining) {
            finalizeLoadedSession(msg.sessionId);
          }
        }
        break;

      case 'group_list':
        groups = Array.isArray(msg.groups) ? msg.groups.filter((g) => g && g.id && g.name) : [];
        renderSessionList();
        break;

      case 'session_title_audit':
        if (!sessionTitleAudit || sessionTitleAudit.hidden) break;
        sessionTitleAuditLoading = false;
        sessionTitleAuditCandidates = Array.isArray(msg.candidates) ? msg.candidates : [];
        renderSessionTitleAudit();
        setSessionTitleAuditStatus(msg.aiMessage || '', msg.aiStatus === 'ready' ? '' : 'warning');
        break;

      case 'session_titles_applied':
        if (!sessionTitleAudit || sessionTitleAudit.hidden) break;
        sessionTitleAuditLoading = false;
        if (msg.success) {
          closeSessionTitleAudit();
          showToast(msg.message || '会话标题已更新');
        } else {
          setSessionTitleAuditStatus(msg.message || '标题更新失败，请重试。', 'warning');
          updateSessionTitleAuditApplyState();
        }
        break;

      case 'session_body_search_result':
        if (!sessionOverviewOpen || !sessionOverviewBodySearch || msg.requestId !== String(sessionOverviewBodyRequestId)) break;
        sessionOverviewBodyLoading = false;
        sessionOverviewBodyError = msg.ok ? '' : (msg.error || '正文搜索失败');
        sessionOverviewBodyResults = new Map();
        if (msg.ok && Array.isArray(msg.results)) {
          for (const result of msg.results) {
            if (result?.sessionId) sessionOverviewBodyResults.set(result.sessionId, result);
          }
        }
        renderSessionOverview();
        break;

      case 'session_renamed':
        sessions = sessions.map((session) => session.id === msg.sessionId ? { ...session, title: msg.title } : session);
        updateCachedSession(msg.sessionId, (snapshot) => { snapshot.title = msg.title; });
        if (msg.sessionId === currentSessionId) {
          setCurrentSessionTitle(msg.title);
        }
        renderSessionList();
        break;

      case 'session_gateway':
        // 服务端已把会话级网关落盘，这里只同步本地快照与徽标（不重渲染消息）
        updateCachedSession(msg.sessionId, (snapshot) => {
          snapshot.codexGateway = msg.codexGateway || '';
        });
        syncSessionOverviewMetadata(msg.sessionId, { codexGateway: msg.codexGateway || '' });
        if (msg.sessionId === currentSessionId) {
          currentCodexGateway = msg.codexGateway || '';
          updateGatewayBadge();
          requestModelCatalog();
        }
        break;

      case 'imported_messages_appended': {
        // Native CLI history grew without changing existing messages.
        const appended = Array.isArray(msg.messages) ? msg.messages : [];
        if (msg.sessionId === currentSessionId && appended.length > 0) {
          const welcome = messagesDiv.querySelector('.welcome-msg');
          if (welcome) welcome.remove();
          virtAppendEls(appended.map((m) => buildMsgElement(m)));
          scrollToBottom();
          updateScrollbar();
        }
        if (msg.sessionId === currentSessionId && msg.totalUsage) {
          setStatsDisplay({ totalUsage: msg.totalUsage });
        }
        updateCachedSession(msg.sessionId, (snapshot) => {
          snapshot.messages = (snapshot.messages || []).concat(cloneMessages(appended));
          snapshot.updated = msg.updated;
          if (msg.totalUsage) snapshot.totalUsage = deepClone(msg.totalUsage);
        });
        sessions = sessions.map((session) => session.id === msg.sessionId
          ? { ...session, updated: msg.updated || session.updated }
          : session);
        renderSessionList();
        break;
      }

      case 'imported_messages_replaced': {
        // Codex can update the current assistant/tool message without appending one.
        const replacement = Array.isArray(msg.messages) ? msg.messages : [];
        const fromIndex = Number.isInteger(msg.fromIndex) ? msg.fromIndex : -1;
        const previousTotal = Number.isInteger(msg.previousTotal) ? msg.previousTotal : -1;
        const historyTotal = Number.isInteger(msg.historyTotal) ? msg.historyTotal : -1;
        const validRange = fromIndex >= 0 && previousTotal >= fromIndex;
        let cacheMismatch = false;

        updateCachedSession(msg.sessionId, (snapshot) => {
          const cachedMessages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
          if (validRange && cachedMessages.length === previousTotal) {
            snapshot.messages = cachedMessages.slice(0, fromIndex).concat(cloneMessages(replacement));
          } else if (replacement.length > 0 || historyTotal !== previousTotal) {
            cacheMismatch = true;
          }
          snapshot.updated = msg.updated;
          if (msg.totalUsage) snapshot.totalUsage = deepClone(msg.totalUsage);
        });
        if (cacheMismatch) invalidateSessionCache(msg.sessionId);

        if (activeSessionLoad?.sessionId === msg.sessionId && activeSessionLoad.snapshot) {
          const loadingMessages = activeSessionLoad.snapshot.messages || [];
          if (validRange && loadingMessages.length === previousTotal) {
            activeSessionLoad.snapshot.messages = loadingMessages
              .slice(0, fromIndex)
              .concat(cloneMessages(replacement));
            activeSessionLoad.snapshot.updated = msg.updated;
            if (msg.totalUsage) activeSessionLoad.snapshot.totalUsage = deepClone(msg.totalUsage);
          }
        }

        if (msg.sessionId === currentSessionId) {
          if (msg.totalUsage) setStatsDisplay({ totalUsage: msg.totalUsage });
          const changesMessages = replacement.length > 0 || historyTotal !== previousTotal;
          if (changesMessages) {
            const renderedCount = virtPersistedItemCount()
              + ((virtStreamEl && virtStreamEl.parentNode === messagesDiv && !virtStreamEl.dataset?.ephemeral) ? 1 : 0);
            if (validRange && renderedCount === previousTotal) {
              const domFromIndex = virtDomIndexForPersistedIndex(fromIndex);
              renderEpoch++;
              const welcome = messagesDiv.querySelector('.welcome-msg');
              if (welcome) welcome.remove();
              virtAdopt(replacement.map((message) => buildMsgElement(message)), {
                replaceFrom: domFromIndex,
                pinTail: true,
              });
              scrollToBottom();
              updateScrollbar();
            } else {
              openSession(msg.sessionId, { forceSync: true, blocking: false });
            }
          }
        }

        sessions = sessions.map((session) => session.id === msg.sessionId
          ? { ...session, updated: msg.updated || session.updated }
          : session);
        renderSessionList();
        break;
      }

      case 'text_delta':
        ensureStreamingBubble();
        appendStreamingText(msg.text);
        scheduleRender();
        break;

      case 'tool_start':
        ensureStreamingBubble();
        activeToolCalls.set(msg.toolUseId, { name: msg.name, input: msg.input, kind: msg.kind || null, meta: msg.meta || null, done: false });
        appendToolCall(msg.toolUseId, msg.name, msg.input, false, msg.kind || null, msg.meta || null);
        rememberBackgroundTask(msg.toolUseId, msg.name, msg.input);
        break;

      case 'tool_end':
        if (activeToolCalls.has(msg.toolUseId)) {
          activeToolCalls.get(msg.toolUseId).done = true;
          if (msg.kind) activeToolCalls.get(msg.toolUseId).kind = msg.kind;
          if (msg.meta) activeToolCalls.get(msg.toolUseId).meta = msg.meta;
          activeToolCalls.get(msg.toolUseId).result = msg.result;
        }
        updateToolCall(msg.toolUseId, msg.result);
        attachBackgroundTaskId(msg.toolUseId, msg.result);
        break;

      case 'interactive_request': {
        if (!msg.requestId || !msg.sessionId) break;
        pendingInteractions.set(msg.requestId, {
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          kind: msg.kind === 'ask_user_question' ? 'ask_user_question' : 'permission',
          toolName: msg.toolName || '',
          toolUseId: msg.toolUseId || '',
          input: msg.input,
          description: msg.description || '',
        });
        renderInteractiveHost();
        break;
      }

      case 'interactive_resolved': {
        if (!msg.requestId) break;
        submittingInteractions.delete(msg.requestId);
        const existed = pendingInteractions.delete(msg.requestId);
        if (existed && msg.ok === false && msg.reason !== 'stale' && msg.reason !== 'aborted') {
          showToast('交互请求处理失败，请重试');
        }
        renderInteractiveHost();
        break;
      }

      case 'interactive_clear': {
        if (msg.sessionId) {
          clearPendingInteractionsForSession(msg.sessionId);
        } else {
          pendingInteractions.clear();
          submittingInteractions.clear();
          renderInteractiveHost();
        }
        break;
      }

      case 'cost':
        costDisplay.textContent = `$${msg.costUsd.toFixed(4)}`;
        if (currentSessionId) {
          updateCachedSession(currentSessionId, (snapshot) => { snapshot.totalCost = msg.costUsd; });
        }
        break;

      case 'usage':
        if (msg.totalUsage) {
          const cacheText = msg.totalUsage.cachedInputTokens ? ` · cache ${msg.totalUsage.cachedInputTokens}` : '';
          costDisplay.textContent = `in ${msg.totalUsage.inputTokens} · out ${msg.totalUsage.outputTokens}${cacheText}`;
          if (currentSessionId) {
            updateCachedSession(currentSessionId, (snapshot) => { snapshot.totalUsage = deepClone(msg.totalUsage); });
          }
        }
        break;

      case 'turn_stats':
        if (msg.sessionId) {
          updateCachedSession(msg.sessionId, (snapshot) => {
            snapshot.lastTurnStats = msg.stats ? deepClone(msg.stats) : null;
          });
        }
        if (msg.sessionId === currentSessionId) setTurnStatsDisplay(msg.stats);
        break;

      case 'context_usage':
        if (msg.sessionId) {
          updateCachedSession(msg.sessionId, (snapshot) => {
            snapshot.contextUsage = msg.contextUsage ? deepClone(msg.contextUsage) : null;
          });
        }
        if (msg.sessionId === currentSessionId) setContextUsageDisplay(msg.contextUsage);
        break;

      case 'done': {
        // 迟到的 done 可能属于其他会话（例如待启动请求被取消后用户已切页），
        // 不能拿它结束当前页面的生成态。sessionId 为空表示请求还没落成会话
        // （欢迎页首条消息）：真实欢迎页的 currentSessionId 是 null 而不是 ''，
        // 且切到另一 Agent 的欢迎页时前端不会发 detach_view，所以还要比对 agent。
        const doneSessionId = msg.sessionId || '';
        const doneAgent = msg.agent ? normalizeAgent(msg.agent) : '';
        const doneRequestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        // 取消终态按会话生效：页面可能已经切到 B，但 A 的取消仍必须暂停 A 的
        // 队列并失效缓存；否则切回 A 时会自动发出本应暂停的队首。同一会话里
        // 属于旧轮次的迟到取消不动新轮，避免误停正在跑的那一轮。
        const staleCancelledInView = Boolean(
          doneSessionId === currentSessionId
          && doneRequestId && activeTurnRequestId
          && doneRequestId !== activeTurnRequestId
          && doneRequestId !== localPendingRequestId,
        );
        if (msg.cancelled && doneSessionId && !staleCancelledInView) {
          pauseMessageQueueForSession(doneSessionId, '本轮已取消，队列已暂停');
          invalidateSessionCache(doneSessionId);
        }
        if (doneSessionId) {
          if (doneSessionId !== currentSessionId) break;
        } else {
          if (currentSessionId != null) break;
          if (doneAgent && doneAgent !== currentAgent) break;
        }
        // 同一会话里取消上一轮后马上又发了新请求：上一轮的 cancelled done
        // 可能晚到，不能拿它结束新请求的生成态，也不能触发队列派发。
        // 普通完成回执不带 requestId，不能因此被误判成过期。
        const staleDone = Boolean(
          doneRequestId && activeTurnRequestId && doneRequestId !== activeTurnRequestId
          && doneRequestId !== localPendingRequestId,
        );
        if (!doneSessionId) {
          // 欢迎页请求在会话落成前被取消：它登记的欢迎页状态要一起收尾，
          // 否则下次普通消息创建会话时会把已取消的 Goal 带进新会话。
          // 有 requestId 时只清这一次请求；旧版回执没有 id 才按 Agent 兜底。
          if (doneRequestId) {
            pendingCreationRequests.delete(doneRequestId);
            // 队列归属也要一起失效：这次请求已被取消，它排下的条目不能
            // 再被任何后续同名请求接走，用户在欢迎页可取回。
            if (welcomeQueueRequestByAgent.get(doneAgent || currentAgent) === doneRequestId) {
              welcomeQueueRequestByAgent.delete(doneAgent || currentAgent);
            }
            if (pendingGoalRequestId === doneRequestId) {
              pendingGoalForNewSession = null;
              pendingGoalRequestId = null;
              updateGoalBar();
            }
          } else {
            clearPendingCreationRequestsForAgent(doneAgent || currentAgent);
            if (pendingGoalForNewSession) {
              pendingGoalForNewSession = null;
              pendingGoalRequestId = null;
              updateGoalBar();
            }
          }
        }
        if (!staleDone) {
          finishGenerating(doneSessionId, { willContinue: !!msg.willContinue });
          if (msg.cancelled) {
            // 会话级暂停与缓存失效已在上面的归属判断里完成；欢迎页没有会话 ID，
            // 按当前 Agent 暂停它的欢迎页队列。
            if (!doneSessionId) {
              pauseMessageQueueForSession('', '本轮已取消，队列已暂停');
            } else if (doneSessionId === currentSessionId) {
              // 取消的轮次没有落盘：当前页按磁盘重新加载，撤掉临时用户气泡。
              openSession(doneSessionId, { forceSync: true, blocking: false });
            }
          }
          if (!msg.willContinue) tryDispatchQueuedMessage(doneSessionId, { authoritativeIdle: true });
        }
        break;
      }

      case 'system_message': {
        if (msg.kind === 'goal_feedback') {
          // Close the current streaming bubble so feedback appears between turns,
          // and let the next text_delta open a fresh assistant bubble.
          sealStreamingBubble();
          const cleaned = (msg.message || '').replace(/^Stop hook feedback:\s*\n?/, '');
          appendSystemMessage(`◎ Goal · ${cleaned}`);
          if (currentSessionId) {
            const gs = getGoalState(currentSessionId);
            gs.active = true;
            gs.turns += 1;
            gs.lastFeedback = cleaned.slice(0, 200);
            gs.optimistic = false; // server-confirmed, no longer at risk of premature clear
            updateGoalBar();
          }
        } else if (msg.kind === 'compact_summary') {
          sealStreamingBubble();
          // 摘要是上一段对话的收尾，实时通道也要渲成折叠卡片并排在本轮气泡之前，
          // 否则刷新前后的位置和样式都不一样（刷新走 kind:'compact-summary' 的历史路径）。
          const summaryEl = buildCompactSummaryElement({ content: msg.message });
          summaryEl.dataset.ephemeral = '1';
          insertBeforeStreaming(summaryEl);
        } else {
          if (msg.kind === 'compact' || msg.kind === 'hook_feedback' || msg.afterTurn) {
            sealStreamingBubble();
          }
          appendSystemMessage(msg.message);
        }
        break;
      }

      case 'mode_changed':
        if (msg.mode && MODE_LABELS[msg.mode]) {
          currentMode = msg.mode;
          modeSelect.value = currentMode;
          localStorage.setItem(getAgentModeStorageKey(currentAgent), currentMode);
          if (currentSessionId) {
            updateCachedSession(currentSessionId, (snapshot) => { snapshot.mode = msg.mode; });
          }
        }
        break;

      case 'model_changed': {
        if (msg.model) {
          // 回包按 sessionId 归属：/model 的目录查询可能较慢，切页后迟到的回包
          // 只能更新它自己会话的缓存，不能改当前页显示的模型徽标。
          const targetSessionId = msg.sessionId || '';
          const targetAgent = msg.agent ? normalizeAgent(msg.agent) : '';
          if (targetSessionId) {
            updateCachedSession(targetSessionId, (snapshot) => {
              snapshot.model = msg.model;
              if (msg.effort !== undefined) snapshot.effort = msg.effort || '';
            });
            const metadata = { model: msg.model };
            if (msg.effort !== undefined) metadata.effort = msg.effort || '';
            syncSessionOverviewMetadata(targetSessionId, metadata);
          }
          // 空 sessionId 表示 /model 是在欢迎页执行的：目录查询期间用户可能已经
          // 打开别的会话，这条回执只能更新仍停在同一个 Agent 欢迎页的视图。
          const appliesToView = targetSessionId
            ? targetSessionId === currentSessionId
            : (currentSessionId == null && (!targetAgent || targetAgent === currentAgent));
          if (appliesToView) {
            currentModel = msg.model;
            if (msg.effort !== undefined) currentEffort = msg.effort || '';
            updateModelBadge();
          }
        }
        break;
      }

      case 'effort_changed': {
        const targetSessionId = msg.sessionId || '';
        const targetAgent = msg.agent ? normalizeAgent(msg.agent) : '';
        if (targetSessionId) {
          const nextEffort = msg.effort || '';
          updateCachedSession(targetSessionId, (snapshot) => { snapshot.effort = nextEffort; });
          syncSessionOverviewMetadata(targetSessionId, { effort: nextEffort });
        }
        const appliesToView = targetSessionId
          ? targetSessionId === currentSessionId
          : (currentSessionId == null && (!targetAgent || targetAgent === currentAgent));
        if (appliesToView) {
          currentEffort = msg.effort || '';
          updateModelBadge();
        }
        break;
      }

      case 'model_options': {
        if (typeof msg.seq === 'number' && msg.seq !== modelCatalogRequestSeq) break;
        const keepAgy = !msg.agyModelsQueried && agyModelsQueried && modelCatalog;
        modelCatalog = keepAgy
          ? {
            ...msg,
            agyModels: Array.isArray(modelCatalog.agyModels) ? modelCatalog.agyModels : [],
            agyFamilies: Array.isArray(modelCatalog.agyFamilies) ? modelCatalog.agyFamilies : [],
            agyEfforts: Array.isArray(modelCatalog.agyEfforts) ? modelCatalog.agyEfforts : [],
            agyDefaultModel: modelCatalog.agyDefaultModel || '',
          }
          : msg;
        if (msg.agyModelsQueried) agyModelsQueried = true;
        // 目录里的 aliasModels 决定徽标显示真实模型名还是槽位名，
        // 而它通常晚于 session_info 到达（服务端要 await 网关），到手后补刷一次
        updateModelBadge();
        if (sessionOverviewOpen) renderSessionOverview();
        break;
      }

      case 'resume_generating':
        // Server has an active process for this session — resume streaming
        // 服务端会在 resume_generating 之后重发仍挂起的交互请求；先清掉本页可能残留的旧弹窗。
        for (const [requestId, item] of pendingInteractions) {
          if (item.sessionId === msg.sessionId) {
            pendingInteractions.delete(requestId);
            submittingInteractions.delete(requestId);
          }
        }
        renderInteractiveHost();
        setCurrentSessionRunningState(true);
        if (!isGenerating) {
          startGenerating();
        } else if (!document.getElementById('streaming-msg')) {
          queuedGenerationRestartSessionId = null;
          sendBtn.hidden = true;
          abortBtn.hidden = false;
          activeToolCalls.clear();
          pendingText = '';
          streamingSegments = [];
          attachStreamingBubble();
        } else {
          sendBtn.hidden = true;
          abortBtn.hidden = false;
          activeToolCalls.clear();
          const bubble = document.querySelector('#streaming-msg .msg-bubble');
          if (bubble) {
            bubble.textContent = '';
            ensureTypingIndicator(bubble);
          }
          streamingSegments = [];
        }
        syncComposerAction();
        pendingText = '';
        streamingSegments = [];
        if (Array.isArray(msg.segments) && msg.segments.length > 0) {
          msg.segments.forEach((segment) => {
            if (segment.type === 'text') {
              appendStreamingText(segment.content || '');
              return;
            }
            for (const tc of segment.toolCalls || []) {
              activeToolCalls.set(tc.id, {
                name: tc.name,
                input: tc.input,
                result: tc.result,
                kind: tc.kind || null,
                meta: tc.meta || null,
                done: tc.done,
              });
              appendToolCall(tc.id, tc.name, tc.input, tc.done, tc.kind || null, tc.meta || null);
              rememberBackgroundTask(tc.id, tc.name, tc.input);
              attachBackgroundTaskId(tc.id, tc.result);
              if (tc.done && tc.result) updateToolCall(tc.id, tc.result);
            }
          });
        } else {
          appendStreamingText(msg.text || '');
          // Without segments, the legacy snapshot only tells us that text came
          // before tools. Keep that order; never move the group ahead of text.
          for (const tc of (msg.toolCalls || [])) {
            activeToolCalls.set(tc.id, {
              name: tc.name,
              input: tc.input,
              result: tc.result,
              kind: tc.kind || null,
              meta: tc.meta || null,
              done: tc.done,
            });
            appendToolCall(tc.id, tc.name, tc.input, tc.done, tc.kind || null, tc.meta || null);
            rememberBackgroundTask(tc.id, tc.name, tc.input);
            attachBackgroundTaskId(tc.id, tc.result);
            if (tc.done && tc.result) {
              updateToolCall(tc.id, tc.result);
            }
          }
        }
        flushRender();
        break;

      case 'claude_recovery_required': {
        // 恢复提示只属于它自己的会话：页面已经切到 B 时收到 A 的提示，
        // 不能结束 B 的生成态，也不能把 A 的消息写进 B 的输入框。
        if (!msg.sessionId || msg.sessionId !== currentSessionId) break;
        finishGenerating(msg.sessionId);
        showClaudeRecoveryModal(msg, (action) => {
          const pending = pendingClaudeRecoveryUi?.sessionId === msg.sessionId ? pendingClaudeRecoveryUi : null;
          pendingClaudeRecoveryUi = null;
          if (action === 'cancel') {
            // 弹窗打开后用户可能已经切走：只把内容退回它自己的会话输入框。
            if (pending && msg.sessionId === currentSessionId) {
              msgInput.value = pending.text;
              scheduleComposerDraftSave();
              pendingAttachments = pending.attachments;
              renderPendingAttachments();
              autoResize();
            }
            if (msg.sessionId === currentSessionId) {
              send({ type: 'load_session', sessionId: msg.sessionId });
            }
          }
        });
        break;
      }

      case 'claude_recovery_settled':
        // 同一 token 已在其他页面完成恢复或取消：关闭本页弹窗，不退回草稿。
        if (activeClaudeRecovery && msg.recoveryToken === activeClaudeRecovery.token) {
          activeClaudeRecovery.close();
          pendingClaudeRecoveryUi = null;
        }
        break;

      case 'error':
        queuedGenerationRestartSessionId = null;
        clearSessionLoading();
        // 被占用检查拒绝的是另一条请求，不属于当前正在执行的那一轮：
        // 只提示，不能收掉停止按钮，也不能暂停正在跑的队列。
        if (msg.reason === 'busy') {
          // 回执带着本次请求的 id：说明这次消息没启动，页面上却已经乐观地进了生成态。
          // 只撤销这次请求，把输入内容和附件退回输入框，再按磁盘重载去掉临时气泡。
          const rejectedRequestId = typeof msg.requestId === 'string' ? msg.requestId : '';
          // 本页刚发出的请求可能已被弱缓存快照改成观察中的另一轮；两处都要认，
          // 否则快照先于 busy 到达时，被拒的文字和图片就退不回去了。
          if (rejectedRequestId
            && (rejectedRequestId === activeTurnRequestId || rejectedRequestId === localPendingRequestId)) {
            const context = activeTurnContext?.requestId === rejectedRequestId
              ? activeTurnContext
              : null;
            const pending = pendingClaudeRecoveryUi?.sessionId === msg.sessionId
              ? pendingClaudeRecoveryUi
              : null;
            activeTurnRequestId = '';
            localPendingRequestId = '';
            localPendingRequestSessionId = '';
            activeTurnContext = null;
            if (pending) pendingClaudeRecoveryUi = null;
            if (context && context.source === 'queue') {
              // 队首消息被拒：归还队列，不覆盖用户正在编辑的草稿与图片。
              requeueRejectedMessage(context);
            } else if (context) {
              // 只有被拒消息属于当前会话、输入框和上传队列都为空时才退回输入框：
              // 切到会话 B 后 A 的回包不能把 A 的文字/图片写进 B；正在上传的
              // 图片也占名额，退回后可能超过 4 张，一律放回原会话队列。
              if (canRestoreRejectedToComposer(context)) {
                msgInput.value = context.text || '';
                scheduleComposerDraftSave();
                pendingAttachments = (context.attachments || []).map((attachment) => ({ ...attachment }));
                renderPendingAttachments();
                autoResize();
              } else {
                requeueRejectedMessage(context);
              }
            } else if (pending) {
              // 旧版回执没有上下文：保持原来的退回输入框行为。
              msgInput.value = pending.text;
              scheduleComposerDraftSave();
              pendingAttachments = pending.attachments;
              renderPendingAttachments();
              autoResize();
            }
            if (msg.sessionId) invalidateSessionCache(msg.sessionId);
            if (msg.sessionId && msg.sessionId === currentSessionId) {
              finishGenerating();
              openSession(msg.sessionId, { forceSync: true, blocking: false });
            }
          }
          break;
        }
        // 消息没落盘（缺凭据等启动失败）：缓存的快照里还带着临时用户气泡，
        // 重新加载当前会话以和磁盘一致。
        if (msg.resetHistory) {
          const errorSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
          const errorRequestId = typeof msg.requestId === 'string' ? msg.requestId : '';
          const matchesActiveTurn = Boolean(
            errorRequestId
            && (errorRequestId === activeTurnRequestId || errorRequestId === localPendingRequestId),
          );
          // 迟到的失败回执（同一会话或欢迎页）不属于当前轮：不能结束新轮、
          // 暂停新队列，也不能把用户正在编辑的内容按旧快照重载掉。
          const staleForThisView = Boolean(
            errorRequestId && !matchesActiveTurn
            && (!errorSessionId || errorSessionId === currentSessionId),
          );
          if (staleForThisView) break;
          if (errorRequestId) {
            pendingCreationRequests.delete(errorRequestId);
            if (welcomeQueueRequestByAgent.get(currentAgent) === errorRequestId) {
              welcomeQueueRequestByAgent.delete(currentAgent);
            }
            if (pendingGoalRequestId === errorRequestId) {
              pendingGoalForNewSession = null;
              pendingGoalRequestId = null;
              updateGoalBar();
            }
          }
          // 启动失败同样先暂停所属会话的队列，避免队首在本轮未启动时被自动发出。
          pauseMessageQueueForSession(errorSessionId, '任务启动失败，队列已暂停');
          if (pendingClaudeRecoveryUi && (!errorSessionId || pendingClaudeRecoveryUi.sessionId === errorSessionId)) {
            pendingClaudeRecoveryUi = null;
          }
          if (errorSessionId) invalidateSessionCache(errorSessionId);
          if (errorSessionId && errorSessionId === currentSessionId) {
            finishGenerating(errorSessionId);
            openSession(errorSessionId, { forceSync: true, blocking: false });
          } else if (matchesActiveTurn) {
            // 新建会话还没发 session_info 时服务端回 sessionId:''，只能按本页
            // 发起的 requestId 结束欢迎页的生成态，否则停止按钮会一直挂着。
            finishGenerating();
          }
          break;
        }
        // 弹窗新建会话（queueOwned=false）的报错只属于那次创建请求。
        // 它到达时页面上可能正跑着别的会话，不能因此暂停/结束当前这一轮。
        const failedCreationRequest = (typeof msg.requestId === 'string' && msg.requestId)
          ? pendingCreationRequests.get(msg.requestId)
          : null;
        if (!isGenerating && currentSessionId) {
          setCurrentSessionRunningState(!!getSessionMeta(currentSessionId)?.isRunning);
        }
        // B+: server-side reject (e.g. expired attachment) — drop any pending optimistic /goal state
        // 回执带 requestId 时只清这一次请求：同 Agent 可能还有另一个欢迎页请求
        // 在等模型目录，按 Agent 一刀切会把它一起清掉，它落成后接不到自己排的队列。
        if (typeof msg.requestId === 'string' && msg.requestId) {
          pendingCreationRequests.delete(msg.requestId);
          if (welcomeQueueRequestByAgent.get(currentAgent) === msg.requestId) {
            welcomeQueueRequestByAgent.delete(currentAgent);
          }
          if (pendingGoalRequestId === msg.requestId) {
            pendingGoalForNewSession = null;
            pendingGoalRequestId = null;
            updateGoalBar();
          }
        } else {
          clearPendingCreationRequestsForAgent(currentAgent);
          if (pendingGoalForNewSession) {
            pendingGoalForNewSession = null;
            pendingGoalRequestId = null;
            updateGoalBar();
          }
        }
        if (isGenerating && !(failedCreationRequest && failedCreationRequest.queueOwned === false)) {
          pauseActiveMessageQueue('任务出错，队列已暂停');
          finishGenerating();
        } else if (currentSessionId) {
          setCurrentSessionRunningState(!!getSessionMeta(currentSessionId)?.isRunning);
        }
        appendError(msg.message);
        break;

      case 'notify_config':
        if (typeof _onNotifyConfig === 'function') _onNotifyConfig(msg.config);
        // Update summary in parent settings panel if visible
        if (msg.config) {
          const provider = msg.config.provider || 'off';
          const providerLabel = PROVIDER_OPTIONS.find(o => o.value === provider)?.label || '关闭';
          const summaryOn = msg.config.summary?.enabled ? '摘要已启用' : '摘要关闭';
          const meta = provider === 'off' ? '未启用' : `${providerLabel} · ${summaryOn}`;
          document.querySelectorAll('[data-notify-summary]').forEach(el => { el.textContent = meta; });
        }
        break;

      case 'notify_test_result':
        if (typeof _onNotifyTestResult === 'function') _onNotifyTestResult(msg);
        break;

      case 'model_config': {
        const prevMode = currentClaudeMode;
        currentClaudeMode = msg.config?.mode === 'custom' ? 'custom' : 'local';
        updateGatewayBadge();
        if (sessionOverviewOpen) renderSessionOverview();
        if (typeof _onModelConfig === 'function') _onModelConfig(msg.config);
        // custom 模式不走内置网关，是否过滤网关模型的结论会变
        if (prevMode !== currentClaudeMode) requestModelCatalog();
        break;
      }

      case 'codex_config': {
        const prevConfig = codexConfigCache || {};
        codexConfigCache = msg.config || null;
        updateGatewayBadge();
        if (sessionOverviewOpen) renderSessionOverview();
        if (typeof _onCodexConfig === 'function') _onCodexConfig(msg.config);
        const nextConfig = codexConfigCache || {};
        if ((prevConfig.gateway || '') !== (nextConfig.gateway || '')
            || (prevConfig.mode || '') !== (nextConfig.mode || '')) {
          requestModelCatalog();
        }
        break;
      }

      case 'llmproxy_usage':
        renderLlmproxyUsage(msg);
        if (llmproxyUsageRefresh) llmproxyUsageRefresh.disabled = false;
        break;

      case 'apirouter_usage':
        renderApirouterUsage(msg);
        if (apirouterUsageRefresh) apirouterUsageRefresh.disabled = false;
        break;

      case 'claude_local_config':
        if (typeof _onClaudeLocalConfig === 'function') _onClaudeLocalConfig(msg);
        break;

      case 'codex_local_config':
        if (typeof _onCodexLocalConfig === 'function') _onCodexLocalConfig(msg);
        break;

      case 'dev_config':
        if (typeof _onDevConfig === 'function') _onDevConfig(msg.config);
        break;

      case 'fetch_models_result':
        if (typeof _onFetchModelsResult === 'function') _onFetchModelsResult(msg);
        break;

      case 'background_done':
        // A background task completed (browser was disconnected or viewing another session)
        showToast(`「${msg.title}」任务完成`, msg.sessionId);
        showBrowserNotification(msg.title);
        // B+: process exited; done is authoritative — clear optimism too
        {
          const gs = sessionGoalState.get(msg.sessionId);
          if (gs) { gs.active = false; gs.optimistic = false; }
        }
        if (msg.sessionId === currentSessionId) {
          // Task completed for current session — clear generating state without reloading
          // (reloading would trigger scrollToBottom and interrupt user reading)
          // 此连接不是 entry.ws 时只收到 background_done，不会收到 done + session_list。
          // 先同步权威空闲状态，下面的 force load_session 收尾后才能安全派出队首。
          syncSessionRunningState(msg.sessionId, false);
          finishGenerating(msg.sessionId);
          // 但能收到这条的前提是本连接不是 entry.ws：服务端在 broadcastBackgroundDone 里跳过
          // 发起端，只发给其余连接（server.js 的 broadcastBackgroundDone）。也就是说这一轮的
          // text_delta 我们一条都没收到，上面那句只负责封口，界面会永久停在残缺/空白，只能靠
          // 手动刷新页面把历史拉回来。所以这里再走一遍 session_list 兜底用的那条静默补同步：
          // 非阻塞、不弹遮罩，拿到完整历史后按正常收尾渲染。
          beginSessionSwitch(msg.sessionId, { blocking: false, force: true });
        } else {
          // Task completed for background session — update cache + refresh session list
          syncSessionRunningState(msg.sessionId, false);
          send({ type: 'list_sessions' });
        }
        updateGoalBar();
        break;

      case 'password_changed':
        handlePasswordChanged(msg);
        break;

      case 'native_sessions':
        if (typeof _onNativeSessions === 'function') _onNativeSessions(msg.groups || []);
        break;

      case 'codex_sessions':
        if (typeof _onCodexSessions === 'function') _onCodexSessions(msg.sessions || []);
        break;

      case 'cwd_suggestions':
        if (typeof _onCwdSuggestions === 'function') _onCwdSuggestions(msg.paths || []);
        break;

      case 'update_info':
        if (typeof window._ccOnUpdateInfo === 'function') window._ccOnUpdateInfo(msg);
        break;
    }
  }

  // --- Generating State ---
  function hasStreamingBubbleContent(bubble) {
    return !!bubble && (
      Boolean(bubble.querySelector('.tool-call, .tool-group, .msg-bg-note, .msg-attachments, img, pre, table'))
      || Boolean((bubble.textContent || '').trim())
    );
  }

  function attachStreamingBubble() {
    const welcome = messagesDiv.querySelector('.welcome-msg');
    if (welcome) welcome.remove();

    // 先按开始时刻打上时间，避免收尾时才插入元素造成气泡宽度跳变；
    // finishGenerating 再按落盘时刻校准一次
    const msgEl = createMsgElement('assistant', '', [], Date.now());
    msgEl.id = 'streaming-msg';
    // 实时气泡按原生事件顺序追加 `文本 → 工具段 → 文本`。
    const bubble = msgEl.querySelector('.msg-bubble');
    bubble.innerHTML = '';
    ensureTypingIndicator(bubble);
    virtAttachStream(msgEl);
    scrollToBottom();
  }

  function startGenerating() {
    isGenerating = true;
    setCurrentSessionRunningState(true);
    pendingText = '';
    activeToolCalls.clear();
    streamingSegments = [];
    pendingBackgroundTasks = [];
    sendBtn.hidden = true;
    abortBtn.hidden = false;
    // 不禁用输入框，允许用户继续输入并加入待发送队列

    attachStreamingBubble();
    syncComposerAction();
  }

  function ensureStreamingBubble() {
    if (!isGenerating) {
      startGenerating();
      return;
    }
    if (!document.getElementById('streaming-msg')) {
      pendingText = '';
      streamingSegments = [];
      attachStreamingBubble();
    }
  }

  function sealStreamingBubble(options = {}) {
    if (pendingText || streamingSegments.some((segment) => segment.type === 'text' && segment.dirty)) {
      flushRender();
    }
    let hadBubble = false;
    let appendedBackgroundNote = false;
    const streamEl = document.getElementById('streaming-msg');
    if (streamEl) {
      streamEl.querySelectorAll('.typing-indicator').forEach((el) => el.remove());
      const bubble = streamEl.querySelector('.msg-bubble');
      if (hasStreamingBubbleContent(bubble)) {
        hadBubble = true;
        if (options.appendBackgroundNote) {
          // 本轮出现过 run_in_background：在气泡末尾补状态条 + 唤醒按钮（见 buildBackgroundNoteElement）
          appendBackgroundNote(bubble, pendingBackgroundTasks);
          appendedBackgroundNote = Boolean(bubble.querySelector(':scope > .msg-bg-note'));
        }
        // 服务端是在进程收尾时给这条 assistant 消息打 timestamp 的，
        // 这里同步校准，刷新页面后气泡上的时间不会往前跳
        const time = streamEl.querySelector(':scope > .msg-time');
        if (time) setMsgTimeText(time, new Date());
        streamEl.removeAttribute('id');
        // 这一轮结束了，流式气泡变成普通消息，纳入虚拟化的高度缓存
        virtAdoptStream();
      } else {
        if (virtStreamEl === streamEl) virtStreamEl = null;
        streamEl.remove();
      }
    } else {
      virtAdoptStream();
    }
    pendingText = '';
    streamingSegments = [];
    return { hadBubble, appendedBackgroundNote };
  }

  function appendBackgroundNoteToLastAssistant(tasks) {
    if (!Array.isArray(tasks) || tasks.length === 0 || !Array.isArray(virtItems)) return false;
    for (let i = virtItems.length - 1; i >= 0; i--) {
      const item = virtItems[i];
      if (item?.el?.classList?.contains('user')) break;
      if (!item?.el || !item.el.classList?.contains('assistant')) continue;
      const bubble = item.el.querySelector('.msg-bubble');
      if (!bubble) continue;
      appendBackgroundNote(bubble, tasks);
      if (typeof virtRebalance === 'function') {
        virtRebalance(item.el.parentNode === messagesDiv ? { pinTail: stickToBottom } : { around: i });
      }
      return Boolean(bubble.querySelector(':scope > .msg-bg-note'));
    }
    return false;
  }

  // 「仍在生成」指示。挂在 bubble 末尾而不是 .msg-text 里：flushRender 每次都重写
  // .msg-text，放进去会被首段文本冲掉，之后模型思考的十几秒（实测 p50 10.8s）里
  // 页面完全静止，工具卡片也已经全部 done，看不出还在不在跑。
  function ensureTypingIndicator(bubble) {
    if (!bubble || bubble.querySelector(':scope > .typing-indicator')) return;
    const dots = document.createElement('div');
    dots.className = 'typing-indicator';
    dots.innerHTML = '<span></span><span></span><span></span>';
    bubble.appendChild(dots);
  }

  function insertBeforeTypingIndicator(bubble, el) {
    const typing = bubble?.querySelector(':scope > .typing-indicator');
    bubble.insertBefore(el, typing || null);
  }

  function appendStreamingText(text) {
    if (!text) return;
    const streamEl = document.getElementById('streaming-msg');
    const bubble = streamEl?.querySelector('.msg-bubble');
    if (!bubble) return;
    let segment = streamingSegments[streamingSegments.length - 1];
    if (segment?.type !== 'text') {
      const textDiv = document.createElement('div');
      textDiv.className = 'msg-text';
      insertBeforeTypingIndicator(bubble, textDiv);
      segment = { type: 'text', el: textDiv, content: '' };
      streamingSegments.push(segment);
    }
    segment.content += text;
    segment.dirty = true;
    pendingText = segment.content;
  }

  function finishGenerating(sessionId, options = {}) {
    const willContinue = !!options.willContinue;
    if (sessionId && currentSessionId && sessionId !== currentSessionId) {
      syncSessionRunningState(sessionId, willContinue);
      if (!willContinue) tryDispatchQueuedMessage(sessionId, { authoritativeIdle: true });
      return;
    }
    const targetSessionId = sessionId || currentSessionId;
    if (sessionId) currentSessionId = sessionId;

    // 收尾时全删：指示点现在挂在气泡末尾，querySelector 只摘一个的话，
    // 中途 goal_feedback 封口过的气泡里可能还留着一串。
    document.querySelectorAll('.typing-indicator').forEach((el) => el.remove());

    if (willContinue) {
      sealStreamingBubble({ appendBackgroundNote: false });
      isGenerating = true;
      queuedGenerationRestartSessionId = targetSessionId || null;
      sendBtn.hidden = true;
      abortBtn.hidden = false;
      setCurrentSessionRunningState(true);
      activeToolCalls.clear();
      syncComposerAction();
      return;
    }

    isGenerating = false;
    activeTurnRequestId = '';
    localPendingRequestId = '';
    activeTurnContext = null;
    queuedGenerationRestartSessionId = null;
    sendBtn.hidden = false;
    abortBtn.hidden = true;
    setCurrentSessionRunningState(false);
    if (typeof clearPendingInteractionsForSession === 'function') {
      clearPendingInteractionsForSession(targetSessionId);
    }
    msgInput.focus();

    const sealed = sealStreamingBubble({ appendBackgroundNote: true });
    if (pendingBackgroundTasks.length > 0 && !sealed.appendedBackgroundNote) {
      appendBackgroundNoteToLastAssistant(pendingBackgroundTasks);
    }

    activeToolCalls.clear();
    pendingBackgroundTasks = [];
    // /goal: process exited, mark goal inactive (B+); done is authoritative — clear optimism too
    const goalSid = sessionId || currentSessionId;
    const goalState = goalSid ? sessionGoalState.get(goalSid) : null;
    if (goalState) {
      goalState.active = false;
      goalState.optimistic = false;
    }
    updateGoalBar();
    syncComposerAction();
  }

  // --- Rendering ---
  function scheduleRender() {
    // 隐藏标签里 rAF 被浏览器暂停、setTimeout 仍在跑：每次 flushRender 都是整段
    // pendingText 的全量重解析，还会堆一个永不执行的 scrollToBottom 回调。后台只
    // 累积文本，转回前台时由 visibilitychange 补渲染一次。
    // 收尾路径（finishGenerating / resume_generating / goal_feedback）直接调
    // flushRender，不经过这里，所以最终文本不会因后台而丢失。
    if (document.hidden) { renderPendingHidden = true; return; }
    // 拖会话列宽度期间同理：一次 flushRender 要把累积的整段文本重新解析 + 重建气泡 +
    // 重排，长会话下几十毫秒，100ms 一次的节奏叠在拖动上就是持续的长卡；这段时间只累积
    // pendingText，松手时由 onResizeEnd 补渲染一次。
    if (document.body.classList.contains('sidebar-resizing')) { renderPendingResize = true; return; }
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      flushRender();
    }, RENDER_DEBOUNCE);
  }

  // 不变量：操作 #streaming-msg 元素渲染流式输出，无元素时立即返回。
  function flushRender() {
    const streamEl = document.getElementById('streaming-msg');
    if (!streamEl) return;
    const bubble = streamEl.querySelector('.msg-bubble');
    if (!bubble) return;
    for (const segment of streamingSegments) {
      if (segment.type !== 'text' || !segment.dirty) continue;
      renderStreamingText(segment.el, segment.content);
      segment.dirty = false;
    }
    streamEl._ccRawText = streamingSegments
      .filter((segment) => segment.type === 'text')
      .map((segment) => segment.content)
      .join('\n\n');
    scrollToBottom();
  }

  // --- 流式文本增量渲染 ---
  // 原先每次 flush 都把整段 pendingText 重新交给 marked.parse 再重建 innerHTML，
  // 长会话下一次就是几十毫秒（实测 30k 字符 ≈30ms，且随文本变长线性增长），
  // agent 运行中即便不拖动也持续掉帧。这里把气泡切成两段：
  //   「已提交前缀」= 已经写完的整块内容，渲染一次就不再动；
  //   「尾巴」       = 当前还没写完的那个块，每次 flush 只重渲染这一小段。
  // 单次渲染代价因此与消息总长度无关，最终 finishGenerating 仍走全量渲染，输出一致。
  const STREAM_CONT_PREFIX = /^(\s|[>|]|[-*+][ \t]|[-*+]$|[-*_]{3,}\s*$|\d{1,9}[.)]([ \t]|$))/;

  // 找一个安全切点：切点左侧单独渲染的结果，与它拼在整段里渲染的结果一致。
  // 只认「空行之后、下一行不是续行开头」的位置（空行是块边界，续行开头会让右侧内容
  // 改变左侧那个块的解析：列表/引用/表格/缩进代码块）；围栏内部和末行（还没写完，
  // 内容还可能变）都不切。
  function streamSafeCut(text, from) {
    let fence = '';       // '`' / '~'：当前处在未闭合围栏内部
    let lastSafe = from;
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1) break;
      const line = text.slice(pos, nl);
      const fenceMark = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (fenceMark && fenceMark[1][0] === fence && line.trim() === fenceMark[1]) fence = '';
      } else if (fenceMark) {
        fence = fenceMark[1][0];
      } else if (line.trim() === '' && nl + 1 < text.length) {
        // 下一行必须已经收到换行，否则它可能继续长成续行（例如 "3" → "3. 项"）
        const nextNl = text.indexOf('\n', nl + 1);
        if (nextNl !== -1 && !STREAM_CONT_PREFIX.test(text.slice(nl + 1, nextNl))) {
          lastSafe = nl + 1;
        }
      }
      pos = nl + 1;
    }
    return lastSafe;
  }

  // display:contents 的包装只用来让「尾巴」可整段替换，不产生额外盒子，
  // .msg-bubble p / ul 这些后代选择器照旧命中。已提交的块直接插进 .msg-text，
  // 不套包装，这样 p:last-child 的边距规则和全量渲染时完全一致。
  function createStreamPart() {
    const el = document.createElement('div');
    el.className = 'msg-stream-part';
    return el;
  }

  // 挂在 textDiv 上的状态：committed 是已提交前缀原文，tail 是承载未完成尾部（含
  // 已提交部分之前的定位锚点）的元素。校验不通过（文本被整体改写、DOM 被别处重建）
  // 就退回全量重建，startGenerating / resume_generating 等重置点无需逐个挂钩。
  function renderStreamingText(textDiv, text) {
    let st = textDiv._ccStream;
    if (!st || !st.tail || st.tail.parentElement !== textDiv || !text.startsWith(st.committed)) {
      textDiv.innerHTML = '';
      st = textDiv._ccStream = { committed: '', tail: createStreamPart() };
      textDiv.appendChild(st.tail);
    }
    const cut = streamSafeCut(text, st.committed.length);
    if (cut > st.committed.length) {
      const tpl = document.createElement('template');
      tpl.innerHTML = renderMarkdown(text.slice(st.committed.length, cut));
      textDiv.insertBefore(tpl.content, st.tail);
      st.committed = text.slice(0, cut);
      decorateCodeBlocks(textDiv);
      decorateFileLinks(textDiv);
      decorateMath(textDiv);
    }
    const tailText = text.slice(st.committed.length);
    // 流式尾巴会整段重建。先记住每块当前 Wrap / Diff 状态，装饰完再恢复，
    // 避免用户切换状态后，下一段文本到达就把代码块重置。
    const tailBlockStates = Array.from(st.tail.querySelectorAll('.code-block-wrapper'))
      .map((wrapper) => ({
        wrapOff: wrapper.classList.contains('wrap-off'),
        diffMode: wrapper.dataset.diffMode || null,
      }));
    st.tail.innerHTML = tailText ? renderMarkdown(tailText) : '';
    if (tailText) {
      decorateCodeBlocks(st.tail);
      decorateFileLinks(st.tail);
      decorateMath(st.tail);
      const wrappers = st.tail.querySelectorAll('.code-block-wrapper');
      if (wrappers.length === tailBlockStates.length) wrappers.forEach((wrapper, index) => {
        const saved = tailBlockStates[index];
        const isNowDiff = wrapper.classList.contains('has-diff');
        if ((saved.diffMode !== null) === isNowDiff) {
          setCodeBlockWrapMode(wrapper, !saved.wrapOff);
          if (isNowDiff && saved.diffMode) {
            setCodeBlockDiffMode(wrapper, saved.diffMode);
          }
        }
      });
    }
  }

  // 不变量：marked.parse 输出经 DOMPurify sanitize 后返回。Copy/Preview 按钮 + 预览
  // iframe 由 decorateCodeBlocks 在 sanitize 之后通过 DOM API 注入（受信任代码）。
  // assistant 文本与 reasoning 均走此路径，输出进主文档（非沙箱 iframe）。
  // Fail-closed：DOMPurify 加载失败时降级为纯文本 escape，绝不输出未 sanitize 的 HTML。
  function renderMarkdown(text) {
    if (!text) return '<div class="typing-indicator"><span></span><span></span><span></span></div>';
    try {
      const raw = marked.parse(text);
      if (typeof DOMPurify === 'undefined') {
        return `<pre>${escapeHtml(text)}</pre>`;
      }
      return DOMPurify.sanitize(raw, {
        FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'base', 'form', 'input', 'button', 'svg', 'math'],
        FORBID_ATTR: ['style'],
      });
    } catch {
      return escapeHtml(text);
    }
  }

  // 浏览器原生状态栏只显示仍带 href 的链接。危险协议被 DOMPurify 删除 href 后，
  // 用页面内状态条展示原始目标，但不恢复 href，因此链接仍不可点击。
  let activeLinkTargetPreview = null;
  function hideLinkTargetPreview() {
    activeLinkTargetPreview = null;
    const preview = document.getElementById('cc-link-target-preview');
    if (!preview) return;
    preview.hidden = true;
    preview.textContent = '';
  }

  function showLinkTargetPreview(link, isFileLink) {
    const target = link.getAttribute(LINK_TARGET_DATA_ATTR);
    if (!target) return;
    let displayTarget = target;
    if (isFileLink) {
      const parsed = parsePreviewableFileLink(target, { baseDir: link.dataset.ccFileBaseDir || '' });
      displayTarget = formatLinkPreviewText(parsed, target);
    } else {
      try {
        displayTarget = decodeURI(target);
      } catch {}
    }
    let preview = document.getElementById('cc-link-target-preview');
    if (!preview) {
      preview = document.createElement('div');
      preview.id = 'cc-link-target-preview';
      preview.className = 'cc-link-target-preview';
      preview.setAttribute('aria-hidden', 'true');
      document.body.appendChild(preview);
    }
    preview.textContent = displayTarget;
    preview.hidden = false;
    activeLinkTargetPreview = link;
  }

  document.addEventListener('pointerover', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const link = target.closest(`.msg-bubble a[${LINK_TARGET_DATA_ATTR}], .fp-md-body a[${LINK_TARGET_DATA_ATTR}]`);
    if (link && (!link.hasAttribute('href') || link.dataset.ccFileLink === '1')) {
      showLinkTargetPreview(link, link.dataset.ccFileLink === '1');
    } else {
      hideLinkTargetPreview();
    }
  });

  document.addEventListener('pointerout', (event) => {
    if (!activeLinkTargetPreview) return;
    const related = event.relatedTarget;
    if (related instanceof Node && activeLinkTargetPreview.contains(related)) return;
    hideLinkTargetPreview();
  });
  document.addEventListener('scroll', hideLinkTargetPreview, true);
  window.addEventListener('blur', hideLinkTargetPreview);

  // 气泡外侧底角的分钟级时间戳。只看 HH:MM 在跨天回看时有歧义，完整时间挂 title。
  function setMsgTimeText(el, date) {
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    el.textContent = `${hh}:${mm}`;
    el.title = date.toLocaleString('zh-CN');
  }

  // 导入的会话可能没有 timestamp，这时不占位，直接不渲染
  function buildMsgTimeElement(value) {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const el = document.createElement('span');
    el.className = 'msg-time';
    setMsgTimeText(el, date);
    return el;
  }

  // 气泡外侧悬停操作条的图标（内联 SVG + currentColor，配色跟随主题）。
  // 纯装饰，语义由按钮的 title / aria-label 承担。
  const MSG_ICON_COPY = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
  const MSG_ICON_EDIT = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';
  const MSG_ICON_RESEND = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg>';
  const MSG_ICON_FOLD = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 14 5-5 5 5"></path><path d="m7 19 5-5 5 5"></path></svg>';
  const MSG_ICON_CHECK = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>';

  // 气泡外侧的悬停操作条（复制，user 消息额外有编辑、重发）。复制取原始文本
  // （assistant 是 markdown 源文本，user 是输入原文），而不是渲染后的 innerText ——
  // 否则代码块围栏、列表符号会在复制时丢失。原始文本挂在元素上，流式刷新时同步更新。
  function attachMsgActions(div, role, content, attachments, beforeEl) {
    div._ccRawText = typeof content === 'string' ? content : '';
    div._ccAttachments = Array.isArray(attachments) ? attachments.map((attachment) => ({ ...attachment })) : [];

    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'msg-action-btn';
    copyBtn.innerHTML = MSG_ICON_COPY;
    copyBtn.title = '复制';
    copyBtn.setAttribute('aria-label', '复制这条消息');
    copyBtn.addEventListener('click', () => {
      const text = div._ccRawText || '';
      if (!text) return;
      copyTextToClipboard(text).then((ok) => {
        copyBtn.innerHTML = ok ? MSG_ICON_CHECK : MSG_ICON_COPY;
        copyBtn.classList.toggle('copied', ok);
        copyBtn.classList.toggle('failed', !ok);
        setTimeout(() => {
          copyBtn.innerHTML = MSG_ICON_COPY;
          copyBtn.classList.remove('copied', 'failed');
        }, 1500);
      });
    });
    actions.appendChild(copyBtn);

    if (role === 'user') {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'msg-action-btn';
      editBtn.innerHTML = MSG_ICON_EDIT;
      editBtn.title = '编辑';
      editBtn.setAttribute('aria-label', '把这条输入放回输入框重新编辑');
      editBtn.addEventListener('click', () => {
        msgInput.value = div._ccRawText || '';
        scheduleComposerDraftSave();
        autoResize();
        msgInput.focus();
        const end = msgInput.value.length;
        msgInput.setSelectionRange(end, end);
      });
      actions.appendChild(editBtn);

      const resendBtn = document.createElement('button');
      resendBtn.type = 'button';
      resendBtn.className = 'msg-action-btn';
      resendBtn.innerHTML = MSG_ICON_RESEND;
      resendBtn.title = '重发';
      resendBtn.setAttribute('aria-label', '把这条提问追加到会话末尾重新发送');
      resendBtn.addEventListener('click', () => {
        resendUserMessage(div._ccRawText || '', div._ccAttachments || []);
      });
      actions.appendChild(resendBtn);
    }

    if (role === 'assistant') {
      const foldBtn = document.createElement('button');
      foldBtn.type = 'button';
      foldBtn.className = 'msg-action-btn msg-tool-fold-btn';
      foldBtn.innerHTML = MSG_ICON_FOLD;
      foldBtn.hidden = true;
      foldBtn.title = '收起已完成的工具调用';
      foldBtn.setAttribute('aria-label', foldBtn.title);
      foldBtn.addEventListener('click', () => {
        if (foldCompletedToolCalls(div)) {
          // 分组会显著缩短这条消息，虚拟窗口里同步重量并保持当前锚点。
          if (typeof virtRebalance === 'function') virtRebalance();
        }
      });
      actions.appendChild(foldBtn);
    }

    div.insertBefore(actions, beforeEl || null);
  }

  // === 后台任务状态条（CHANGELOG v1.5.28） ===
  // cc-web 是「一条用户消息 = 一个一次性 claude -p 进程」，回合收尾进程就退出。若这一轮把
  // 编译 / 实验丢进后台（工具入参带 run_in_background: true），它完成时已经没有活着的收件人，
  // 会话不会自动继续，看起来就是「模型突然不说话了」。这里只做两件事：在该轮气泡末尾提示
  // 这一点，并给一个「唤醒」按钮替用户补发一条继续指令；不改任何既有行为。
  const BACKGROUND_WAKE_TEXT = '后台任务跑完了吗？继续';

  // 入参可能是解析后的对象，也可能是被 truncateObj 截断的 JSON 字符串（服务端截到 500 字符）。
  function isBackgroundToolInput(input) {
    if (input && typeof input === 'object' && !Array.isArray(input)) return input.run_in_background === true;
    if (typeof input === 'string') return input.indexOf('"run_in_background":true') !== -1;
    return false;
  }

  // "Command running in background with ID: b6c1hoad6" → b6c1hoad6；取不到就留空。
  function extractBackgroundTaskId(text) {
    const m = /running in background with ID:\s*([A-Za-z0-9_-]+)/i.exec(typeof text === 'string' ? text : '');
    return m ? m[1] : '';
  }

  // 实时路径：tool_start 时按入参记下（此刻还没有任务 id），tool_end 拿到结果再补 id。
  function rememberBackgroundTask(toolUseId, name, input) {
    if (!isBackgroundToolInput(input)) return;
    if (pendingBackgroundTasks.some((t) => t.toolUseId === toolUseId)) return;
    pendingBackgroundTasks.push({ toolUseId, id: '', name: name || '' });
  }

  function attachBackgroundTaskId(toolUseId, result) {
    const task = pendingBackgroundTasks.find((t) => t.toolUseId === toolUseId);
    if (!task) return;
    const id = extractBackgroundTaskId(result);
    if (id) task.id = id;
  }

  // 历史路径：原生会话记录里保留了工具入参，所以刷新后同样认得出这一轮有过后台任务。
  function collectBackgroundTasks(toolCalls) {
    const tasks = [];
    for (const tc of toolCalls || []) {
      if (!tc || !isBackgroundToolInput(tc.input)) continue;
      tasks.push({ toolUseId: tc.id || '', id: extractBackgroundTaskId(tc.result), name: tc.name || '' });
    }
    return tasks;
  }

  function buildBackgroundNoteElement(tasks) {
    const note = document.createElement('div');
    note.className = 'msg-bg-note';
    const ids = (tasks || []).map((t) => t.id).filter(Boolean);
    const label = document.createElement('span');
    label.className = 'msg-bg-note-text';
    label.textContent = ids.length > 0
      ? '本轮已结束。后台任务 ' + ids.join('、') + ' 跑完后不会自动继续'
      : '本轮已结束。这一轮启动过后台任务，它跑完后不会自动继续';
    note.appendChild(label);

    const wakeBtn = document.createElement('button');
    wakeBtn.type = 'button';
    wakeBtn.className = 'msg-bg-note-btn';
    wakeBtn.textContent = '唤醒';
    wakeBtn.title = '发一条「' + BACKGROUND_WAKE_TEXT + '」，让 agent 接着处理';
    wakeBtn.setAttribute('aria-label', wakeBtn.title);
    wakeBtn.addEventListener('click', () => {
      if (isGenerating || isBlockingSessionLoad()) return;
      // 借 sendMessage 走与手敲完全相同的路径（用户气泡 + 生成态 + 记入历史）；
      // 手上若还留着没发出去的草稿，发完再放回去，避免被顶掉。
      const draft = msgInput.value;
      msgInput.value = BACKGROUND_WAKE_TEXT;
      autoResize();
      sendMessage();
      msgInput.value = draft;
      scheduleComposerDraftSave();
      autoResize();
      msgInput.focus();
    });
    note.appendChild(wakeBtn);
    return note;
  }

  // 状态条挂在气泡内部末尾（与 .msg-tools 同级），实时收尾与历史重建的位置因此完全一致。
  function appendBackgroundNote(container, tasks) {
    if (!container || !tasks || tasks.length === 0) return;
    if (container.querySelector(':scope > .msg-bg-note')) return;
    container.appendChild(buildBackgroundNoteElement(tasks));
  }

  function createMsgElement(role, content, attachments = [], timestamp = null) {
    const div = document.createElement('div');
    div.className = `msg ${role}${role === 'assistant' ? ' agent-' + currentAgent : ''}`;

    if (role === 'system') {
      const bubble = document.createElement('div');
      bubble.className = 'msg-bubble';
      bubble.textContent = content;
      div.appendChild(bubble);
      return div;
    }

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    if (role === 'user') {
      avatar.textContent = 'U';
    } else if (currentAgent === 'codex') {
      avatar.innerHTML = `<img src="/codex.png" width="24" height="24" style="display:block;" alt="Codex">`;
    } else if (currentAgent === 'agy') {
      avatar.innerHTML = `<img src="/antigravity.svg" width="24" height="24" style="display:block;" alt="Antigravity">`;
    } else {
      avatar.innerHTML = `<img src="/claude.png" width="24" height="24" style="display:block;" alt="Claude">`;
    }

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';

    if (role === 'user') {
      if (content) {
        const textNode = document.createElement('div');
        textNode.className = 'msg-text';
        textNode.style.whiteSpace = 'pre-wrap';
        textNode.textContent = content;
        bubble.appendChild(textNode);
      }
      if (attachments.length > 0) {
        bubble.insertAdjacentHTML('beforeend', renderAttachmentLabels(attachments));
      }
    } else {
      bubble.innerHTML = content ? renderMarkdown(content) : '';
      if (content) {
        decorateCodeBlocks(bubble);
        decorateFileLinks(bubble);
        decorateMath(bubble);
      }
      if (attachments.length > 0) {
        bubble.insertAdjacentHTML('beforeend', renderAttachmentLabels(attachments));
      }
    }

    div.appendChild(avatar);
    div.appendChild(bubble);
    const time = buildMsgTimeElement(timestamp);
    if (time) div.appendChild(time);
    if (role === 'user' || role === 'assistant') attachMsgActions(div, role, content, attachments, time);
    return div;
  }

  let renderEpoch = 0;

  function toolKind(tool) {
    return tool?.kind || tool?.meta?.kind || '';
  }

  function toolTitle(tool) {
    if (tool?.meta?.title) return tool.meta.title;
    return tool?.name || 'Tool';
  }

  function toolSubtitle(tool) {
    if (tool?.meta?.subtitle) return tool.meta.subtitle;
    if (toolKind(tool) === 'command_execution') {
      return tool?.input?.command || '';
    }
    return '';
  }

  function stringifyToolValue(value) {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }

  function toolStateLabel(tool, done) {
    if (!done) return 'Running';
    if (toolKind(tool) === 'command_execution' && typeof tool?.meta?.exitCode === 'number') {
      return `Exit ${tool.meta.exitCode}`;
    }
    return 'Done';
  }

  function toolStateClass(tool, done) {
    if (!done) return 'running';
    if (toolKind(tool) === 'command_execution' && typeof tool?.meta?.exitCode === 'number' && tool.meta.exitCode !== 0) {
      return 'error';
    }
    return 'done';
  }

  function applyToolSummary(summary, tool, done) {
    summary.innerHTML = '';
    const icon = document.createElement('span');
    icon.className = `tool-call-icon ${done ? 'done' : 'running'}`;

    const main = document.createElement('span');
    main.className = 'tool-call-summary-main';
    const label = document.createElement('span');
    label.className = 'tool-call-label';
    label.textContent = toolTitle(tool);
    main.appendChild(label);

    const subtitleText = toolSubtitle(tool);
    if (subtitleText) {
      const subtitle = document.createElement('span');
      subtitle.className = 'tool-call-subtitle';
      subtitle.textContent = subtitleText;
      main.appendChild(subtitle);
    }

    const state = document.createElement('span');
    state.className = `tool-call-state ${toolStateClass(tool, done)}`;
    state.textContent = toolStateLabel(tool, done);

    summary.appendChild(icon);
    summary.appendChild(main);
    summary.appendChild(state);
  }

  function buildStructuredToolSection(labelText, bodyText) {
    const section = document.createElement('div');
    section.className = 'tool-call-section';
    const label = document.createElement('div');
    label.className = 'tool-call-section-label';
    label.textContent = labelText;
    const pre = document.createElement('pre');
    pre.className = 'tool-call-code';
    pre.textContent = bodyText;
    section.appendChild(label);
    section.appendChild(pre);
    return section;
  }

  // 把工具参数对象按字段拆成分区：每个 key 一段，长文本各自进 <pre>。
  // 整个对象丢给 JSON.stringify 的话，字符串值里的换行会被转义成字面量 \n，
  // Write/Edit 的文件内容就糊成一整段——按字段拆开换行才回得来。
  // 不是普通对象（字符串、数组、null）返回 null，交回调用方按原样渲染。
  function buildToolFieldSections(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const entries = Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== '');
    if (entries.length === 0) return null;
    const stack = document.createElement('div');
    stack.className = 'tool-call-structured';
    for (const [key, v] of entries) {
      const body = typeof v === 'string' ? v : stringifyToolValue(v);
      // 分区标题是 uppercase 的，file_path 这种下划线换成空格才好读
      stack.appendChild(buildStructuredToolSection(key.replace(/_/g, ' '), body));
    }
    return stack;
  }

  // 导入的 Claude 会话里，! 前缀的 shell 命令和 / 斜杠命令是用户在终端里敲的，
  // 既不是对话也不是工具调用。复用 .tool-call 的外观折成一张可展开的卡片，
  // 免得一条条裸 <bash-input> 标签混在对话里。
  function buildLocalCommandElement(m) {
    const lc = m.localCommand || {};
    const isSlash = lc.type === 'slash';
    const command = lc.command || '';

    const div = document.createElement('div');
    div.className = 'msg local-command';

    const details = document.createElement('details');
    details.className = 'tool-call';

    const summary = document.createElement('summary');
    const icon = document.createElement('span');
    icon.className = `tool-call-icon ${lc.stderr ? 'error' : 'done'}`;
    const main = document.createElement('span');
    main.className = 'tool-call-summary-main';
    const label = document.createElement('span');
    label.className = 'tool-call-label';
    // 命令可能有多行（&& 串起来的长命令），摘要里只占一行，展开后看全的
    label.textContent = `${isSlash ? '' : '$ '}${command.split('\n')[0]}`;
    main.appendChild(label);

    const preview = (lc.stdout || lc.stderr || '').split('\n').find((l) => l.trim());
    if (preview) {
      const subtitle = document.createElement('span');
      subtitle.className = 'tool-call-subtitle';
      subtitle.textContent = preview;
      main.appendChild(subtitle);
    }

    const state = document.createElement('span');
    state.className = `tool-call-state ${lc.stderr ? 'error' : 'done'}`;
    state.textContent = isSlash ? 'Slash' : 'Bash';

    summary.appendChild(icon);
    summary.appendChild(main);
    summary.appendChild(state);
    details.appendChild(summary);

    const content = document.createElement('div');
    content.className = 'tool-call-content command';
    const stack = document.createElement('div');
    stack.className = 'tool-call-structured';
    if (command) stack.appendChild(buildStructuredToolSection('Command', command));
    if (lc.stdout) stack.appendChild(buildStructuredToolSection('Output', lc.stdout));
    if (lc.stderr) stack.appendChild(buildStructuredToolSection('Stderr', lc.stderr));
    if (!lc.stdout && !lc.stderr) {
      const empty = document.createElement('div');
      empty.className = 'tool-call-empty';
      empty.textContent = '无输出';
      stack.appendChild(empty);
    }
    content.appendChild(stack);
    details.appendChild(content);

    div.appendChild(details);
    return div;
  }

  // 上下文压缩的续接摘要：是系统注入不是用户发言，但内容很长且有阅读价值，
  // 做成居中虚线的可折叠块——既有 system 消息的视觉语义，又不占满版面。
  function buildCompactSummaryElement(m) {
    const div = document.createElement('div');
    div.className = 'msg system compact-summary';

    const details = document.createElement('details');
    details.className = 'compact-summary-box';
    const summary = document.createElement('summary');
    summary.textContent = '上下文续接摘要（上一段对话超长被压缩）';
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'compact-summary-body';
    body.innerHTML = renderMarkdown(m.content || '');
    decorateCodeBlocks(body);
    decorateFileLinks(body);
    decorateMath(body);
    details.appendChild(body);

    div.appendChild(details);
    return div;
  }

	  function buildMsgElement(m) {
	    if (m.kind === 'local-command' && m.localCommand) return buildLocalCommandElement(m);
	    if (m.kind === 'compact-summary') return buildCompactSummaryElement(m);
	    const el = createMsgElement(m.role, m.content, m.attachments || [], m.timestamp || null);
    if (m.role === 'assistant' && Array.isArray(m.segments) && m.segments.length > 0) {
      const bubble = el.querySelector('.msg-bubble');
      const rendered = new Set();
      bubble.innerHTML = '';
      m.segments.forEach((segment) => {
        if (segment.type === 'text') {
          if (!String(segment.content || '').trim()) return;
          const textDiv = document.createElement('div');
          textDiv.className = 'msg-text';
          textDiv.innerHTML = renderMarkdown(segment.content);
          bubble.appendChild(textDiv);
          decorateCodeBlocks(textDiv);
          decorateFileLinks(textDiv);
          decorateMath(textDiv);
          return;
        }
        const toolCards = (segment.toolCalls || []).map((tc) => {
          rendered.add(tc.id);
          return createToolCallElement(tc.id || `saved-${Math.random().toString(36).slice(2)}`, tc, true);
        });
        if (toolCards.length === 0) return;
        if (toolCards.length >= TOOL_FOLD_AT) {
          const group = document.createElement('details');
          group.className = 'tool-group';
          const gs = document.createElement('summary');
          gs.className = 'tool-group-summary';
          group.appendChild(gs);
          const inner = document.createElement('div');
          inner.className = 'tool-group-inner';
          toolCards.forEach((card) => inner.appendChild(card));
          group.appendChild(inner);
          bubble.appendChild(group);
          _refreshGroupSummary(group);
        } else {
          toolCards.forEach((card) => bubble.appendChild(card));
        }
      });
      const unrendered = (m.toolCalls || []).filter((tc) => !rendered.has(tc.id));
      if (unrendered.length > 0) {
        unrendered.forEach((tc) => bubble.appendChild(
          createToolCallElement(tc.id || `saved-${Math.random().toString(36).slice(2)}`, tc, true)
        ));
      }
      syncToolFoldAction(el);
    }
    else if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const bubble = el.querySelector('.msg-bubble');
      const toolCards = m.toolCalls.map((tc) => (
        createToolCallElement(tc.id || `saved-${Math.random().toString(36).slice(2)}`, tc, true)
      ));
      if (toolCards.length >= TOOL_FOLD_AT) {
        // 旧快照没有段边界，只能把所有工具放在已有正文之后。
        const group = document.createElement('details');
        group.className = 'tool-group';
        const gs = document.createElement('summary');
        gs.className = 'tool-group-summary';
        group.appendChild(gs);
        const inner = document.createElement('div');
        inner.className = 'tool-group-inner';
        toolCards.forEach((card) => inner.appendChild(card));
        group.appendChild(inner);
        bubble.appendChild(group);
        _refreshGroupSummary(group);
      } else {
        toolCards.forEach((card) => bubble.appendChild(card));
      }
      syncToolFoldAction(el);
    }
    // 后台任务状态条：口径与实时收尾一致，刷新 / 切回会话后仍然在
    if (m.role === 'assistant') {
      appendBackgroundNote(el.querySelector('.msg-bubble'), collectBackgroundTasks(m.toolCalls));
      if (m.kind === 'codex-empty-final') {
        const notice = document.createElement('div');
        notice.className = 'tool-call-empty';
        notice.style.padding = '6px 10px';
        notice.textContent = '本轮 Codex 已执行工具，但没有生成最终回答；已保留已完成的工具记录。';
        el.querySelector('.msg-bubble').appendChild(notice);
      }
    }
    return el;
  }

  // === 消息列表虚拟化 ===
  // 长会话里聊天区一改宽度，每一条消息都要重新换行。实测 3382 条消息 / 9.3 万节点时，
  // 「改宽 + 强制布局」一下是 118~165ms，紧接着的 PrePaint + Paint 又要 220~270ms，
  // 合起来就是松手后那 400ms 的停顿，而且与会话长度成正比。
  // 这里只把视口附近的消息挂在 DOM 上，其余摘出去、由上下两个 spacer 顶住它们的高度：
  // 改宽时只有窗口里那几十条参与重排，同一实测口径下 135ms -> 2ms。
  //
  // 摘出去的消息不销毁，元素引用留在 virtItems 里（展开态、代码预览、搜索高亮、事件
  // 监听都跟着节点走），滚回来直接挂回去，不重新解析 markdown。高度是在消息还挂在
  // DOM 里的时候量的（加载收尾量一次、之后追加/挂回来时补量），所以 spacer 的高度、
  // 滚动条长度、导航条刻度的落位都是真实值而不是估算值。
  const VIRT_OVERSCAN_PX = 900;   // 视口上下各多挂这么多像素的消息
  const VIRT_MIN_ITEMS = 24;      // 窗口至少这么多条，避免一条超长消息（长代码块）把窗口撑成一条
  // 改宽之后要把窗口外那些消息的高度缓存按新宽度重算一遍。这批活不能一次干完：实测
  // 一次挂 120 条来量，光布局就要 55~99ms，松手后每隔 130ms 顶着一次百毫秒长任务，
  // 手停下来还在顿。改成「按时间预算切小段 + 段间留空隙」，单轮只占几毫秒，慢慢收敛。
  const VIRT_SWEEP_SLICE = 6;     // 预算检查粒度：每量这么多条看一眼还剩多少时间
  const VIRT_SWEEP_BUDGET_MS = 8; // 单轮空闲重算的时间预算，超了就把剩下的留给下一轮
  const VIRT_SWEEP_GAP_MS = 120;  // 没有 requestIdleCallback 时的兜底间隔
  const VIRT_SWEEP_IDLE_MS = 300; // requestIdleCallback 的最长等待：一直忙也得插进来推进一点
  const virtIdle = typeof window.requestIdleCallback === 'function' ? window.requestIdleCallback.bind(window) : null;
  const virtCancelIdle = typeof window.cancelIdleCallback === 'function' ? window.cancelIdleCallback.bind(window) : null;
  let virtItems = [];             // [{ el, h, noAnim }]，顺序即会话顺序；h 是最近一次量到的高度
  let virtPrefix = [0];           // virtPrefix[i] = 第 i 条顶部相对内容区和偏移（不含容器 padding）
  let virtStart = 0;              // 当前挂在 DOM 里的窗口 [virtStart, virtEnd)
  let virtEnd = 0;
  let virtTopSpacer = null;
  let virtBotSpacer = null;
  let virtStreamEl = null;        // 流式气泡：始终挂在文档里（多处 getElementById('streaming-msg') 的守卫依赖它）
  let virtGap = 12;               // .messages 的 row-gap，spacer 高度要跟它对齐
  let virtPadTop = 16;
  let virtEstH = 120;             // 还没量到高度的消息的临时估值（只在加载被打断时才会用到）
  let virtRebalancing = false;    // 量高度会触发 ResizeObserver，防重入
  let virtScrollRaf = 0;
  let virtSweepTimer = 0;
  let virtSweepIdle = false;
  let virtSweepAt = 0;
  let virtSweepCursor = 0;
  let virtElIndex = new Map();    // 元素 -> 下标，搜索定位用
  // 应用自己最近一次把 scrollTop 写在了哪。用来把「用户往上翻」和「我们自己钉底 / 按锚点校正」
  // 分开：只在应用自己的回写点调用 virtMarkScroll()，用户滚动（滚轮 / 触控板 / 拖滑块 / 键盘）
  // 不会动它，于是 scroll 事件里比对它就能判断出这一帧是不是被用户往上推了。
  let virtScrollMark = 0;

  function virtMarkScroll() {
    virtScrollMark = messagesDiv.scrollTop;
  }

  function virtGapPx() {
    const g = parseFloat(getComputedStyle(messagesDiv).rowGap);
    return Number.isFinite(g) ? g : 12;
  }

  function virtPadTopPx() {
    const p = parseFloat(getComputedStyle(messagesDiv).paddingTop);
    return Number.isFinite(p) ? p : 0;
  }

  function virtItemH(i) {
    const h = virtItems[i].h;
    return h > 0 ? h : virtEstH;
  }

  // 重建前缀：virtPrefix[i] 是第 i 条的顶部偏移（相对内容区，不含容器 padding），
  // virtPrefix[n] 等于「全部内容高 + 一个 gap」。
  function virtRebuildPrefix() {
    const n = virtItems.length;
    const p = new Array(n + 1);
    p[0] = 0;
    for (let i = 0; i < n; i++) p[i + 1] = p[i] + virtItemH(i) + virtGap;
    virtPrefix = p;
  }

  function virtRebuildIndex() {
    virtElIndex = new Map();
    for (let i = 0; i < virtItems.length; i++) virtElIndex.set(virtItems[i].el, i);
  }

  // 第一个「顶部偏移 >= offset」的下标
  function virtLowerBound(offset) {
    let lo = 0;
    let hi = virtItems.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (virtPrefix[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // 与 el.offsetTop / messagesDiv.scrollTop 同一坐标系（含容器 padding）
  function virtOffset(i) {
    return virtPadTop + virtPrefix[i];
  }

  function virtItemCount() {
    return virtItems.length;
  }

  function virtPersistedItemCount() {
    let count = 0;
    for (const it of virtItems) {
      if (!it?.el?.dataset?.ephemeral) count++;
    }
    return count;
  }

  function virtDomIndexForPersistedIndex(persistedIndex) {
    if (persistedIndex <= 0) return 0;
    let seen = 0;
    for (let i = 0; i < virtItems.length; i++) {
      if (virtItems[i]?.el?.dataset?.ephemeral) continue;
      if (seen === persistedIndex) return i;
      seen++;
    }
    return virtItems.length;
  }

  function virtEnsureSpacers() {
    if (!virtTopSpacer) {
      virtTopSpacer = document.createElement('div');
      virtTopSpacer.className = 'virt-spacer';
      virtTopSpacer.setAttribute('aria-hidden', 'true');
    }
    if (!virtBotSpacer) {
      virtBotSpacer = document.createElement('div');
      virtBotSpacer.className = 'virt-spacer';
      virtBotSpacer.setAttribute('aria-hidden', 'true');
    }
    // flex 列容器里默认 flex-shrink: 1，空 spacer 的 min-height 又是 0，不锁住就会被压扁
    virtTopSpacer.style.flex = '0 0 auto';
    virtBotSpacer.style.flex = '0 0 auto';
  }

  function virtSetSpacer(spacer, height) {
    if (height > 0.5) {
      spacer.style.display = 'block';
      spacer.style.height = height + 'px';
    } else {
      spacer.style.display = 'none';
      spacer.style.height = '0px';
    }
  }

  // 把 DOM 摆成「[topSpacer][窗口][botSpacer]」，两个 spacer 的高度顶住被摘掉的那些消息。
  // 高度按 virtPrefix 算：spacer 覆盖 k 条未挂载的消息时高度 = Σh + gap*k - gap，
  // 加上 spacer 自己两侧各一个 gap，总高度与「全挂载」时逐像素一致。
  function virtPlaceWindow(s, e) {
    virtEnsureSpacers();
    const n = virtItems.length;
    // 摘掉窗口外的。按实际挂在 DOM 上的子节点判定，而不是按 virtStart/virtEnd 记录的旧范围：
    // virtForget() / 整树重建之后这两个下标不再代表「现在挂着哪些」，只按它们摘会漏掉整批。
    for (const el of Array.from(messagesDiv.children)) {
      if (!el.classList.contains('msg') || el === virtStreamEl) continue;
      const idx = virtElIndex.get(el);
      if (idx !== undefined && idx >= s && idx < e) continue;
      el.remove();
    }
    virtSetSpacer(virtTopSpacer, s > 0 ? (virtPrefix[s] - virtGap) : 0);
    virtSetSpacer(virtBotSpacer, e < n ? ((virtPrefix[n] - virtPrefix[e]) - virtGap) : 0);
    const streamAttached = virtStreamEl && virtStreamEl.parentNode === messagesDiv;
    if (virtBotSpacer.parentNode !== messagesDiv) {
      messagesDiv.insertBefore(virtBotSpacer, streamAttached ? virtStreamEl : null);
    }
    let ref = virtBotSpacer;
    for (let i = e - 1; i >= s; i--) {
      const it = virtItems[i];
      const el = it.el;
      if (el.parentNode !== messagesDiv || el.nextSibling !== ref) messagesDiv.insertBefore(el, ref);
      // 摘出去过的消息再挂回来时不重播 fadeIn：动画是跟着「元素第一次渲染」走的，
      // 不掐掉的话每滚动一步，新进视口的消息都会再淡入一次。
      if (it.h > 0 && !it.noAnim) { it.noAnim = true; el.style.animation = 'none'; }
      ref = el;
    }
    if (virtTopSpacer.parentNode !== messagesDiv || virtTopSpacer.nextSibling !== ref) {
      messagesDiv.insertBefore(virtTopSpacer, ref);
    }
    virtStart = s;
    virtEnd = e;
  }

  // 只量这一批新挂上来的：窗口里已经在挂着的那些高度没变，重复读 offsetHeight 等于每帧白付一次强制布局
  function virtMeasureItems(items) {
    let changed = false;
    let sum = 0;
    let count = 0;
    for (const it of items) {
      const h = it.el.offsetHeight;
      if (h > 0 && h !== it.h) { it.h = h; changed = true; }
      if (it.h > 0) { sum += it.h; count += 1; }
    }
    if (count > 0) {
      const avg = Math.round(sum / count);
      if (avg > 0) virtEstH = Math.max(32, Math.min(600, avg));
    }
    return changed;
  }

  // 视口位置→窗口范围。pinTail 时窗口一定含最后一条（吸底那套依赖 scrollHeight 是真实值）。
  function virtRange(scrollTop, viewH, pinTail) {
    const n = virtItems.length;
    if (pinTail) {
      let s = virtLowerBound(Math.max(0, virtPrefix[n] - (viewH + VIRT_OVERSCAN_PX)));
      if (n - s < VIRT_MIN_ITEMS) s = Math.max(0, n - VIRT_MIN_ITEMS);
      return [s, n];
    }
    const top = Math.max(0, scrollTop - virtPadTop);
    // 超长消息可能比 overscan 还高：滚动位置落在它内部时，lowerBound 会返回下一条，
    // 导致正在看的这条反而被摘掉。向前多留一条，保证 offset 所在消息留在窗口里。
    let s = Math.max(0, virtLowerBound(Math.max(0, top - VIRT_OVERSCAN_PX)) - 1);
    let e = virtLowerBound(top + viewH + VIRT_OVERSCAN_PX) + 1;
    if (e > n) e = n;
    if (e - s < VIRT_MIN_ITEMS) {
      s = Math.max(0, Math.min(s, n - VIRT_MIN_ITEMS));
      e = Math.min(n, s + VIRT_MIN_ITEMS);
    }
    return [s, e];
  }

  // 核心：按当前滚动位置收窗口、挂消息、重算 spacer。
  // options.around      —— 以这条消息为中心收窗口（跳转用，它可能离视口很远）
  // options.pinTail     —— 强制把窗口钉在末尾（吸底）
  function virtRebalance(options = {}) {
    if (virtRebalancing) return;
    const n = virtItems.length;
    if (n === 0) {
      if (virtTopSpacer && virtTopSpacer.parentNode) virtTopSpacer.remove();
      if (virtBotSpacer && virtBotSpacer.parentNode) virtBotSpacer.remove();
      virtStart = 0;
      virtEnd = 0;
      return;
    }
    virtRebalancing = true;
    try {
      virtGap = virtGapPx();
      virtPadTop = virtPadTopPx();
      virtRebuildPrefix();
      const anchorEl = virtStart < virtEnd ? virtItems[virtStart].el : null;
      const anchorRel = (anchorEl && anchorEl.parentNode === messagesDiv)
        ? anchorEl.offsetTop - messagesDiv.scrollTop : null;
      const viewH = messagesDiv.clientHeight;
      const pinTail = !!(options.pinTail || stickToBottom);
      let s;
      let e;
      if (typeof options.around === 'number') {
        s = Math.max(0, options.around - VIRT_MIN_ITEMS);
        e = Math.min(n, options.around + VIRT_MIN_ITEMS);
      } else {
        const range = virtRange(messagesDiv.scrollTop, viewH, pinTail);
        s = range[0];
        e = range[1];
      }
      virtPlaceWindow(s, e);
      // 量这一窗：新挂上的要量，一直挂着的也可能刚被展开折叠块 / 切了代码预览而变高。
      // 第一次读 offsetHeight 的强制布局本来就要付（下面的锚点也要读 offsetTop）。
      const changed = virtMeasureItems(virtItems.slice(s, e));
      if (changed) {
        virtRebuildPrefix();
        virtPlaceWindow(s, e);
      }
      if (pinTail) {
        messagesDiv.scrollTop = messagesDiv.scrollHeight;
        virtMarkScroll();
      } else if (anchorEl && anchorRel !== null && anchorEl.parentNode === messagesDiv) {
        // 窗口里那些刚量到的高度一变，可见区上面的总高就变了，按锚点把视口钉回原处
        const preferred = anchorEl.offsetTop - anchorRel;
        if (Math.abs(preferred - messagesDiv.scrollTop) > 0.5) {
          messagesDiv.scrollTop = preferred;
          virtMarkScroll();
        }
      }
    } finally {
      virtRebalancing = false;
    }
  }

  // 滚动时按 rAF 收一次窗口：拖动列宽期间聊天区宽度被 padding 钉住，不用跟着收
  function virtNotifyScroll() {
    if (virtScrollRaf) return;
    virtScrollRaf = requestAnimationFrame(() => {
      virtScrollRaf = 0;
      if (document.body.classList.contains('sidebar-resizing')) return;
      virtRebalance();
    });
  }

  // 改宽之后窗口里那些消息的高度全变了，摘出去的那些还是旧宽度的值。可见窗口立刻重量，
  // 其余的分批在空闲时间重量，免得滚动条长度一直按旧宽度算。
  function virtScheduleSweep() {
    virtSweepAt = renderEpoch;
    virtQueueSweepStep(400);
  }

  // 空闲重算的交班：有 requestIdleCallback 就贴着浏览器的空闲时间跑（松手后几秒钟就能收敛完，
  // 中间一帧都不抢），没有（Safari）就用 setTimeout 兜底。
  function virtQueueSweepStep(delayMs) {
    if (virtSweepTimer) {
      if (virtSweepIdle) virtCancelIdle(virtSweepTimer);
      else clearTimeout(virtSweepTimer);
      virtSweepTimer = 0;
    }
    if (virtIdle) {
      virtSweepIdle = true;
      virtSweepTimer = virtIdle(virtSweepSteps, { timeout: Math.max(delayMs, VIRT_SWEEP_IDLE_MS) });
    } else {
      virtSweepIdle = false;
      virtSweepTimer = setTimeout(virtSweepSteps, delayMs);
    }
  }

  function virtSweepSteps() {
    virtSweepTimer = 0;
    if (virtSweepAt !== renderEpoch || virtItems.length === 0) return;
    if (document.body.classList.contains('sidebar-resizing') || document.hidden) {
      virtQueueSweepStep(400);
      return;
    }
    // 从前往后扫，跳过当前挂着的窗口（它们的值是新的）
    const batch = [];
    let i = virtSweepCursor;
    // 挑一批候选出来，真正量多少由 virtMeasureBatch 按预算决定
    while (i < virtItems.length && batch.length < VIRT_SWEEP_SLICE * 8) {
      if (i >= virtStart && i < virtEnd) { i = virtEnd; continue; }
      batch.push(virtItems[i]);
      i += 1;
    }
    const done = batch.length > 0 ? virtMeasureBatch(batch, VIRT_SWEEP_BUDGET_MS) : 0;
    virtSweepCursor = i - (batch.length - done);
    if (virtSweepCursor < virtItems.length) virtQueueSweepStep(VIRT_SWEEP_GAP_MS);
    else virtSweepCursor = 0;
  }

  // 把一批已经建好但当前没挂载的消息临时挂到窗口上方量一遍，再摘掉：contain: layout 让每条
  // 消息自己成一团，量它们不会牵动可见窗口，视口位置也不会变。
  // 分小段推进、每段量完看一眼时间预算，超预算就停下，返回实际量了多少条（剩下的下一轮再来）：
  // 量一条删一条会让每次 remove 都让布局失效、下一次读 offsetHeight 又得重排一遍，所以每段
  // 都是「先全部读高度、再统一摘掉」，摘除期间不读布局，浏览器能把整段合并成一次。
  function virtMeasureBatch(items, budgetMs) {
    if (items.length === 0) return 0;
    const deadline = budgetMs > 0 ? performance.now() + budgetMs : Infinity;
    let done = 0;
    while (done < items.length) {
      const slice = items.length - done > VIRT_SWEEP_SLICE ? items.slice(done, done + VIRT_SWEEP_SLICE) : items.slice(done);
      const anchorEl = virtStart < virtEnd ? virtItems[virtStart].el : null;
      const anchorRel = (anchorEl && anchorEl.parentNode === messagesDiv)
        ? anchorEl.offsetTop - messagesDiv.scrollTop : null;
      const frag = document.createDocumentFragment();
      for (const it of slice) frag.appendChild(it.el);
      messagesDiv.insertBefore(frag, virtTopSpacer.parentNode === messagesDiv ? virtTopSpacer : null);
      const heights = new Array(slice.length);
      for (let k = 0; k < slice.length; k++) heights[k] = slice[k].el.offsetHeight;
      let sliceChanged = false;
      for (let k = 0; k < slice.length; k++) {
        const it = slice[k];
        const h = heights[k];
        if (h > 0 && h !== it.h) { it.h = h; sliceChanged = true; }
        if (it.el !== virtStreamEl) it.el.remove();
      }
      done += slice.length;
      if (sliceChanged) {
        virtRebuildPrefix();
        virtPlaceWindow(virtStart, virtEnd);
        if (anchorEl && anchorRel !== null && anchorEl.parentNode === messagesDiv) {
          messagesDiv.scrollTop = anchorEl.offsetTop - anchorRel;
          virtMarkScroll();
        }
      }
      if (performance.now() >= deadline) break;
    }
    return done;
  }

  function virtForget() {
    virtItems = [];
    virtPrefix = [0];
    virtStart = 0;
    virtEnd = 0;
    virtStreamEl = null;
    virtElIndex = new Map();
    virtSweepAt = -1;
    virtSweepCursor = 0;
    if (virtTopSpacer && virtTopSpacer.parentNode) virtTopSpacer.remove();
    if (virtBotSpacer && virtBotSpacer.parentNode) virtBotSpacer.remove();
    virtTopSpacer = null;
    virtBotSpacer = null;
  }

  // renderMessages / prependHistoryMessages 把元素建好插进 DOM 之后交给这里接管：
  // 量高度、挂上窗口、其余摘出去。front=true 表示这批是插在最前面的（更早的历史）。
  function virtAdopt(els, options = {}) {
    const plain = [];
    for (const el of els) {
      if (!el) continue;
      if (el === virtStreamEl || el.classList.contains('welcome-msg')) continue;
      plain.push(el);
    }
    if (plain.length === 0) return;
    const items = plain.map((el) => ({ el, h: 0, noAnim: false }));
    // 量高度必须在文档里：调用方没插的（比如 imported_messages_replaced 的新）先挂到末尾
    const fresh = plain.filter((el) => el.parentNode !== messagesDiv);
    if (fresh.length > 0) {
      virtEnsureSpacers();
      const ref = (virtStreamEl && virtStreamEl.parentNode === messagesDiv)
        ? virtStreamEl
        : (virtBotSpacer.parentNode === messagesDiv ? virtBotSpacer : null);
      const holder = document.createDocumentFragment();
      for (const el of fresh) holder.appendChild(el);
      messagesDiv.insertBefore(holder, ref);
    }
    virtMeasureItems(items);
    if (options.front) virtItems = items.concat(virtItems);
    else if (options.replaceFrom !== undefined) {
      const from = Math.max(0, options.replaceFrom);
      const dropped = virtItems.slice(from);
      for (const it of dropped) { if (it.el !== virtStreamEl && it.el.parentNode) it.el.remove(); }
      virtItems = virtItems.slice(0, from).concat(items);
    } else virtItems = virtItems.concat(items);
    virtGap = virtGapPx();
    virtPadTop = virtPadTopPx();
    virtRebuildPrefix();
    virtRebuildIndex();
    virtRebalance({ pinTail: options.pinTail === true });
    scheduleNavRebuild();
    scheduleSearchRescan();
  }

  // 加载收尾：整棵消息树都在 DOM 里，一次量完再收窗口
  function virtAdoptAll() {
    const els = Array.from(messagesDiv.children).filter((el) => el.classList.contains('msg'));
    if (els.length === 0) return;
    virtForget();
    const items = els.map((el) => ({ el, h: 0, noAnim: false }));
    virtItems = items;
    virtMeasureItems(items);
    virtGap = virtGapPx();
    virtPadTop = virtPadTopPx();
    virtRebuildPrefix();
    virtRebuildIndex();
    virtRebalance({ pinTail: true });
    scheduleNavRebuild();
  }

  function virtAppendEls(els) {
    const plain = els.filter((el) => el && el !== virtStreamEl && !el.classList.contains('welcome-msg'));
    if (plain.length === 0) return;
    const items = plain.map((el) => ({ el, h: 0, noAnim: false }));
    // 先挂下来量高度（新消息按定义在最后，视觉上本来就要出现在底部）
    const ref = (virtStreamEl && virtStreamEl.parentNode === messagesDiv) ? virtStreamEl : null;
    const holder = document.createDocumentFragment();
    for (const it of items) holder.appendChild(it.el);
    messagesDiv.insertBefore(holder, ref);
    virtMeasureItems(items);
    virtItems = virtItems.concat(items);
    virtGap = virtGapPx();
    virtPadTop = virtPadTopPx();
    virtRebuildPrefix();
    virtRebuildIndex();
    virtRebalance();
    scheduleNavRebuild();
    scheduleSearchRescan();
  }

  // 流式气泡：挂进列表末尾（在 botSpacer 之后），并始终留在文档里
  function virtAttachStream(el) {
    virtEnsureSpacers();
    if (virtBotSpacer.parentNode !== messagesDiv) messagesDiv.appendChild(virtBotSpacer);
    virtStreamEl = el;
    messagesDiv.appendChild(el);
  }

  // 一轮跑完：流式气泡变成普通消息，纳入高度缓存
  function virtAdoptStream() {
    const el = virtStreamEl;
    if (!el) return;
    virtStreamEl = null;
    if (el.parentNode !== messagesDiv) el.remove();
    virtAdopt([el]);
  }

  function virtIndexOfNode(node) {
    let p = node;
    while (p && p !== messagesDiv) {
      const idx = virtElIndex.get(p);
      if (idx !== undefined) return idx;
      p = p.parentNode;
    }
    return -1;
  }

  function virtEnsureAttached(idx) {
    if (idx < 0 || idx >= virtItems.length) return false;
    if (virtItems[idx].el.parentNode === messagesDiv) return true;
    virtRebalance({ around: idx });
    return virtItems[idx].el.parentNode === messagesDiv;
  }

  // 跳到某条消息：先把窗口挪过去（真实落位才拿得到），再按它的 offsetTop 定 scrollTop
  function virtScrollToIndex(idx, options = {}) {
    if (!virtEnsureAttached(idx)) return;
    const el = virtItems[idx].el;
    const top = options.topOffset || 0;
    messagesDiv.scrollTop = Math.max(0, el.offsetTop - top);
    virtMarkScroll();
    virtRebalance();
  }

  function virtAllElements() {
    const out = virtItems.map((it) => it.el);
    if (virtStreamEl) out.push(virtStreamEl);
    return out;
  }

  function renderMessages(messages, options = {}) {
    renderEpoch++;
    const epoch = renderEpoch;
    virtForget();
    messagesDiv.innerHTML = '';
    if (messages.length === 0) {
      messagesDiv.innerHTML = buildWelcomeMarkup(currentAgent);
      scheduleNavRebuild();
      return;
    }
    if (options.immediate) {
      const frag = document.createDocumentFragment();
      messages.forEach((message) => frag.appendChild(buildMsgElement(message)));
      messagesDiv.appendChild(frag);
      virtAdoptAll();
      scrollToBottom(true);
      return;
    }
    // Batch render: last 10 first, then next 20, then the rest
    const batches = [];
    const len = messages.length;
    if (len <= 10) {
      batches.push([0, len]);
    } else if (len <= 30) {
      batches.push([len - 10, len]);
      batches.push([0, len - 10]);
    } else {
      batches.push([len - 10, len]);
      batches.push([len - 30, len - 10]);
      batches.push([0, len - 30]);
    }

    // Render first batch immediately
    const frag0 = document.createDocumentFragment();
    for (let i = batches[0][0]; i < batches[0][1]; i++) frag0.appendChild(buildMsgElement(messages[i]));
    messagesDiv.appendChild(frag0);
    virtAdoptAll();
    scrollToBottom(true);

    // Render remaining batches asynchronously, prepending each
    // Use scrollHeight delta to keep current view position stable after prepend
    let delay = 0;
    for (let b = 1; b < batches.length; b++) {
      const [start, end] = batches[b];
      delay += 16;
      setTimeout(() => {
        if (renderEpoch !== epoch) return; // session switched, abort stale render
        const frag = document.createDocumentFragment();
        const els = [];
        for (let i = start; i < end; i++) {
          const el = buildMsgElement(messages[i]);
          els.push(el);
          frag.appendChild(el);
        }
        // 插在最前面（更早的历史），交给虚拟化接管：量高度 -> 收窗口 -> 按锚点把视口钉回原处
        messagesDiv.insertBefore(frag, (virtTopSpacer && virtTopSpacer.parentNode === messagesDiv)
          ? virtTopSpacer : messagesDiv.firstChild);
        virtAdopt(els, { front: true, pinTail: false });
        updateScrollbar();
        scheduleSearchRescan();
      }, delay);
    }
  }

  function prependHistoryMessages(messages, options = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const preserveScroll = options.preserveScroll !== false;
    const skipScrollbar = options.skipScrollbar === true;
    const welcome = messagesDiv.querySelector('.welcome-msg');
    if (welcome) welcome.remove();
    const frag = document.createDocumentFragment();
    const els = [];
    messages.forEach((m) => {
      const el = buildMsgElement(m);
      els.push(el);
      frag.appendChild(el);
    });
    const headRef = (virtTopSpacer && virtTopSpacer.parentNode === messagesDiv)
      ? virtTopSpacer : messagesDiv.firstChild;
    if (!preserveScroll) {
      messagesDiv.insertBefore(frag, headRef);
      virtAdopt(els, { front: true, pinTail: true });
      if (!skipScrollbar) updateScrollbar();
      scheduleSearchRescan();
      return;
    }
    const prevHeight = messagesDiv.scrollHeight;
    const prevScrollTop = messagesDiv.scrollTop;
    messagesDiv.insertBefore(frag, headRef);
    messagesDiv.scrollTop = prevScrollTop + (messagesDiv.scrollHeight - prevHeight);
    virtMarkScroll();
    virtAdopt(els, { front: true, pinTail: false });
    if (!skipScrollbar) updateScrollbar();
    scheduleSearchRescan();
  }

  // === 会话内搜索 ===
  // 浏览器原生 Ctrl+F 搜不到折叠 <details> 里的工具调用和续接摘要，所以自建一套：
  // 在文本节点上包 <mark>，命中落在折叠区内时自动展开祖先。
  // 只切分/还原文本节点，绝不碰 innerHTML —— 否则 decorateCodeBlocks 注入的
  // Copy / Preview 按钮的事件监听会被一起打掉。
  const SEARCH_SKIP_SELECTOR = '.code-block-header, .msg-search, .msg-time, .msg-actions, .msg-bg-note';
  const SEARCH_TOOLS_SELECTOR = '.msg-tools, .tool-call, .tool-group, .local-command';
  const SEARCH_WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;

  function collectSearchTextNodes() {
    const nodes = [];
    // 虚拟化之后消息不一定挂在 DOM 里，所以逐条消息遍历：被摘出去的那些也在 virtItems 里，
    // 整段会话都能搜到（只切分/还原它们自己的文本节点，不需要先把它们挂回文档）。
    const roots = virtAllElements();
    const list = roots.length > 0 ? roots : [messagesDiv];
    for (const root of list) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          const parent = node.parentElement;
          if (!parent) return NodeFilter.FILTER_REJECT;
          // 语言标签、Copy/Preview 按钮、气泡时间都是注入的 UI，不是对话内容
          if (parent.closest(SEARCH_SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
          if (searchIncludeTools && !searchIncludeTools.checked && parent.closest(SEARCH_TOOLS_SELECTOR)) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let node;
      while ((node = walker.nextNode())) nodes.push(node);
    }
    return nodes;
  }

  function escapeSearchRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isSearchWordCharacter(char) {
    return !!char && SEARCH_WORD_CHAR_RE.test(char);
  }

  function previousSearchCharacter(text, index) {
    if (index <= 0) return '';
    const previous = text.charCodeAt(index - 1);
    if (previous >= 0xDC00 && previous <= 0xDFFF && index >= 2) {
      const beforePrevious = text.charCodeAt(index - 2);
      if (beforePrevious >= 0xD800 && beforePrevious <= 0xDBFF) return text.slice(index - 2, index);
    }
    return text.charAt(index - 1);
  }

  function followingSearchCharacter(text, index) {
    if (index >= text.length) return '';
    return String.fromCodePoint(text.codePointAt(index));
  }

  // 只在查询首尾本身是单词字符时检查边界；多词查询按一个完整短语匹配。
  function createSearchMatcher(term, options = {}) {
    const pattern = new RegExp(escapeSearchRegExp(term), `g${options.caseSensitive ? '' : 'i'}u`);
    const termChars = Array.from(term);
    const requireLeftBoundary = options.wholeWord && isSearchWordCharacter(termChars[0]);
    const requireRightBoundary = options.wholeWord && isSearchWordCharacter(termChars[termChars.length - 1]);
    return {
      next(text, from) {
        pattern.lastIndex = from;
        let match;
        while ((match = pattern.exec(text))) {
          const index = match.index;
          const end = index + match[0].length;
          const leftOk = !requireLeftBoundary || !isSearchWordCharacter(previousSearchCharacter(text, index));
          const rightOk = !requireRightBoundary || !isSearchWordCharacter(followingSearchCharacter(text, end));
          if (leftOk && rightOk) return { index, length: match[0].length };
          pattern.lastIndex = end;
        }
        return null;
      },
    };
  }

  // 把一个文本节点里的全部匹配换成 <mark>，返回新建的 mark（按出现顺序）。
  // limit 是剩余配额：一条长消息里单个文本节点就可能有上千次匹配，只在节点粒度截断拦不住。
  function highlightTextNode(node, matcher, limit) {
    const text = node.nodeValue;
    let match = matcher.next(text, 0);
    if (!match) return [];
    const marks = [];
    const frag = document.createDocumentFragment();
    let from = 0;
    while (match && marks.length < limit) {
      const idx = match.index;
      const end = idx + match.length;
      if (idx > from) frag.appendChild(document.createTextNode(text.slice(from, idx)));
      const mark = document.createElement('mark');
      mark.className = 'search-hit';
      mark.textContent = text.slice(idx, end);
      frag.appendChild(mark);
      marks.push(mark);
      from = end;
      match = matcher.next(text, from);
    }
    if (from < text.length) frag.appendChild(document.createTextNode(text.slice(from)));
    node.parentNode.replaceChild(frag, node);
    return marks;
  }

  function clearSearchHighlights() {
    const parents = new Set();
    const roots = virtAllElements();
    const list = roots.length > 0 ? roots : [messagesDiv];
    for (const root of list) {
      root.querySelectorAll('mark.search-hit').forEach((mark) => {
        const parent = mark.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(mark.textContent), mark);
        parents.add(parent);
      });
    }
    // 合回单个文本节点，否则反复搜索会把同一段文字切得越来越碎，跨节点的词再也搜不到
    parents.forEach((parent) => parent.normalize());
    searchHits = [];
    searchIndex = -1;
  }

  function expandSearchAncestors(el) {
    let node = el.parentElement;
    while (node && node !== messagesDiv) {
      if (node.tagName === 'DETAILS' && !node.open) node.open = true;
      node = node.parentElement;
    }
  }

  function updateSearchCount() {
    if (!searchCount) return;
    const total = searchHits.length;
    if (total === 0) {
      searchCount.textContent = searchTerm.trim() ? '无结果' : '';
      searchCount.classList.toggle('empty', !!searchTerm.trim());
      return;
    }
    searchCount.classList.remove('empty');
    searchCount.textContent = `${searchIndex + 1}/${total}${total >= SEARCH_HIT_CAP ? '+' : ''}`;
  }

  function focusSearchHit(index, options = {}) {
    if (searchHits.length === 0) return;
    const total = searchHits.length;
    const next = ((index % total) + total) % total;   // 首尾循环
    searchHits.forEach((mark) => mark.classList.remove('current'));
    searchIndex = next;
    const mark = searchHits[next];
    mark.classList.add('current');
    if (options.scroll !== false) {
      // 跳过去之前先退出吸底：否则 virtEnsureAttached / virtRebalance 会把窗口钉回末尾，
      // 命中的那条转眼又被摘出去（rect 全变 0），滚动位置也就落不到它身上。
      stickToBottom = false;
      userReadingUp = true;   // 降落到历史命中处属于「上翻阅读」，别让随后的滚动事件把吸底又打开
      // 命中可能落在被摘出去的消息里：先把它挂回来（窗口挪过去），rect 才有意义
      const hitIdx = virtIndexOfNode(mark);
      if (hitIdx >= 0) virtEnsureAttached(hitIdx);
      expandSearchAncestors(mark);                     // 先展开，rect 才有效
      // 展开会改变这条的高度；围绕目标重排，别把它重新摘掉。虚拟化索引外（流式气泡）按原逻辑处理。
      virtRebalance(hitIdx >= 0 ? { around: hitIdx } : {});
      // 只动消息容器的 scrollTop：scrollIntoView 会连带滚动 window 和侧栏
      const wrapRect = messagesDiv.getBoundingClientRect();
      const hitRect = mark.getBoundingClientRect();
      messagesDiv.scrollTop += (hitRect.top + hitRect.height / 2) - (wrapRect.top + wrapRect.height / 2);
      virtMarkScroll();   // 程序化定位：连同上面的 reading 标志一起，别让这次位移被当成用户往下滚
      updateScrollbar();
    }
    updateSearchCount();
  }

  function stepSearchHit(delta) {
    if (searchHits.length === 0) return;
    if (searchIndex < 0) focusSearchHit(delta > 0 ? 0 : searchHits.length - 1);
    else focusSearchHit(searchIndex + delta);
  }

  // 重扫前记住当前命中所在的那条消息：历史分块 prepend 后命中序号会整体后移，
  // 靠元素引用（prepend 不重建已有节点）把用户留在原地，而不是被甩回第一条。
  function currentHitAnchor() {
    const mark = searchHits[searchIndex];
    return mark ? mark.closest('.msg') : null;
  }

  function runSearch(term, options = {}) {
    const anchor = options.keepPosition ? currentHitAnchor() : null;
    clearSearchHighlights();
    searchTerm = term;
    const needle = term.trim();
    if (!needle) {
      updateSearchCount();
      return;
    }
    const matcher = createSearchMatcher(needle, {
      caseSensitive: !!searchCaseSensitive?.checked,
      wholeWord: !!searchWholeWord?.checked,
    });
    const nodes = collectSearchTextNodes();
    for (const node of nodes) {
      const marks = highlightTextNode(node, matcher, SEARCH_HIT_CAP - searchHits.length);
      for (const mark of marks) searchHits.push(mark);
      if (searchHits.length >= SEARCH_HIT_CAP) break;   // 单字符搜索能命中上万次，截断兜底
    }
    if (searchHits.length === 0) {
      updateSearchCount();
      return;
    }
    const restored = anchor ? searchHits.findIndex((mark) => anchor.contains(mark)) : -1;
    // 重扫是被动触发的，别抢用户的滚动位置；主动搜索才跳到第一个命中
    if (restored >= 0) focusSearchHit(restored, { scroll: false });
    else focusSearchHit(0, { scroll: !options.keepPosition });
  }

  // 历史分块到达 / 分批渲染补完后，新进 DOM 的消息也要纳入命中
  function scheduleSearchRescan() {
    if (!searchBar || searchBar.hidden || !searchTerm.trim()) return;
    clearTimeout(searchRescanTimer);
    searchRescanTimer = setTimeout(() => runSearch(searchTerm, { keepPosition: true }), 150);
  }

  function openMsgSearch() {
    if (!searchBar) return;
    searchBar.hidden = false;
    searchInput.focus();
    searchInput.select();
    if (searchInput.value.trim()) runSearch(searchInput.value);
  }

  function closeMsgSearch() {
    if (!searchBar || searchBar.hidden) return;
    clearTimeout(searchRescanTimer);
    clearTimeout(searchInputTimer);
    clearSearchHighlights();
    searchTerm = '';
    searchBar.hidden = true;
    updateSearchCount();
    msgInput.focus();
  }

  if (searchBar && searchInput) {
    // 命中上千个时「清高亮 + 重扫 + 重建 <mark>」一圈实测约 65ms（其中样式与布局约 45ms），
    // 逐键跑会让输入明显掉帧，所以输入防抖：停手 120ms 再搜一次。
    // 跳转前必须先把待执行的那次结算掉，否则会拿着上一个词的命中列表跳。
    const flushSearchInput = (options = {}) => {
      if (!searchInputTimer) return;
      clearTimeout(searchInputTimer);
      searchInputTimer = null;
      runSearch(searchInput.value, options);
    };
    searchInput.addEventListener('input', () => {
      clearTimeout(searchInputTimer);
      searchInputTimer = setTimeout(() => {
        searchInputTimer = null;
        runSearch(searchInput.value);
      }, SEARCH_INPUT_DEBOUNCE);
    });
    const rerunSearchWithKeptPosition = () => {
      if (searchInputTimer) flushSearchInput({ keepPosition: true });
      else runSearch(searchInput.value, { keepPosition: true });
    };
    if (searchIncludeTools) searchIncludeTools.addEventListener('change', rerunSearchWithKeptPosition);
    if (searchCaseSensitive) searchCaseSensitive.addEventListener('change', rerunSearchWithKeptPosition);
    if (searchWholeWord) searchWholeWord.addEventListener('change', rerunSearchWithKeptPosition);
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        flushSearchInput();
        stepSearchHit(e.shiftKey ? -1 : 1);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        flushSearchInput();
        stepSearchHit(e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();          // 别顺带关掉设置面板 / picker
        closeMsgSearch();
      }
    });
    $('#msg-search-prev').addEventListener('click', () => { flushSearchInput(); stepSearchHit(-1); });
    $('#msg-search-next').addEventListener('click', () => { flushSearchInput(); stepSearchHit(1); });
    $('#msg-search-close').addEventListener('click', closeMsgSearch);
  }

  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.key !== 'f' && e.key !== 'F') return;
    if (isFilePreviewOpen()) {
      const activeInDrawer = filePreviewDrawer.contains(document.activeElement);
      const hoveredInDrawer = filePreviewDrawer.matches(':hover');
      if (activeInDrawer || lastPointerDownInFilePreview || hoveredInDrawer) {
        return;
      }
    }
    if (!searchBar || !messagesDiv.querySelector('.msg')) return;  // 空会话让给原生查找
    e.preventDefault();
    openMsgSearch();
  });

  // --- Claude 回合内交互请求 ---
  function pendingInteractionsForSession(sessionId) {
    const list = [];
    if (!sessionId) return list;
    for (const item of pendingInteractions.values()) {
      if (item.sessionId === sessionId) list.push(item);
    }
    return list;
  }

  function clearPendingInteractionsForSession(sessionId) {
    if (!sessionId) return;
    for (const [requestId, item] of pendingInteractions) {
      if (item.sessionId === sessionId) {
        pendingInteractions.delete(requestId);
        submittingInteractions.delete(requestId);
      }
    }
    renderInteractiveHost();
  }

  function renderInteractiveHost() {
    const host = document.getElementById('interactive-host');
    if (!host) return;
    const list = pendingInteractionsForSession(currentSessionId);
    const current = list[0] || null;
    if (!current) {
      host.hidden = true;
      host.innerHTML = '';
      renderedInteractionId = '';
      return;
    }
    if (renderedInteractionId === current.requestId && !host.hidden) return;
    renderedInteractionId = current.requestId;
    host.hidden = false;
    host.innerHTML = '';
    host.appendChild(buildInteractionOverlay(current, list.length));
  }

  function buildInteractionOverlay(item, queueCount) {
    const overlay = document.createElement('div');
    overlay.className = 'interactive-overlay';
    const panel = document.createElement('div');
    panel.className = 'interactive-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'interactive-header';
    const title = document.createElement('div');
    title.className = 'interactive-title';
    title.textContent = item.kind === 'ask_user_question'
      ? 'Claude 需要你的选择'
      : `Claude 请求批准：${item.toolName || '工具'}`;
    header.appendChild(title);
    if (queueCount > 1) {
      const note = document.createElement('div');
      note.className = 'interactive-queue-note';
      note.textContent = `还有 ${queueCount - 1} 个待处理请求`;
      header.appendChild(note);
    }

    const body = document.createElement('div');
    body.className = 'interactive-body';
    const footer = document.createElement('div');
    footer.className = 'interactive-footer';
    panel.append(header, body, footer);
    overlay.appendChild(panel);

    const buttons = [];
    const makeButton = (label, cls, handler) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `interactive-btn ${cls}`;
      btn.textContent = label;
      btn.addEventListener('click', handler);
      buttons.push(btn);
      return btn;
    };
    const submit = (payload) => {
      if (submittingInteractions.has(item.requestId)) return;
      if (!isWsConnected()) {
        showToast('连接已断开，请等待重连后再提交');
        return;
      }
      submittingInteractions.add(item.requestId);
      buttons.forEach((btn) => { btn.disabled = true; });
      send({
        type: 'interactive_response',
        sessionId: item.sessionId,
        requestId: item.requestId,
        ...payload,
      });
    };

    if (item.kind === 'ask_user_question') {
      const wrap = document.createElement('div');
      wrap.className = 'ask-user-question';
      const questions = Array.isArray(item.input?.questions) ? item.input.questions : [];
      const states = [];
      const collectAnswers = () => {
        const answers = {};
        for (const st of states) {
          const key = st.question?.question;
          if (typeof key !== 'string' || !key) continue;
          const custom = st.custom.trim();
          const value = custom || Array.from(st.selected).join(', ');
          if (!value) return null;
          answers[key] = value;
        }
        return Object.keys(answers).length > 0 ? answers : null;
      };
      let submitBtn = null;
      const refreshSubmit = () => {
        if (submitBtn) submitBtn.disabled = !collectAnswers() || submittingInteractions.has(item.requestId);
      };
      questions.forEach((q, idx) => {
        const card = document.createElement('div');
        card.className = 'ask-question-card';
        const qHeader = document.createElement('div');
        qHeader.className = 'ask-question-header';
        qHeader.textContent = `${idx + 1}. ${q?.header || '问题'}`;
        card.appendChild(qHeader);
        const qText = document.createElement('div');
        qText.className = 'ask-question-text';
        qText.textContent = q?.question || '';
        card.appendChild(qText);

        const options = Array.isArray(q?.options) ? q.options : [];
        const state = { question: q, selected: new Set(), custom: '', buttons: [] };
        states.push(state);
        if (options.length > 0) {
          const opts = document.createElement('div');
          opts.className = 'ask-question-options';
          options.forEach((opt, optIdx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ask-option-item';
            btn.setAttribute('aria-pressed', 'false');
            const label = document.createElement('div');
            label.className = 'ask-option-label';
            label.textContent = `${optIdx + 1}. ${opt?.label || ''}`;
            btn.appendChild(label);
            if (opt?.description) {
              const desc = document.createElement('div');
              desc.className = 'ask-option-desc';
              desc.textContent = opt.description;
              btn.appendChild(desc);
            }
            btn.addEventListener('click', () => {
              const value = String(opt?.label || '').trim();
              if (!value) return;
              if (q?.multiSelect) {
                if (state.selected.has(value)) state.selected.delete(value);
                else state.selected.add(value);
              } else {
                state.selected.clear();
                state.selected.add(value);
              }
              state.buttons.forEach((optionBtn, i) => {
                const chosen = state.selected.has(String(options[i]?.label || '').trim());
                optionBtn.classList.toggle('ask-option-selected', chosen);
                optionBtn.setAttribute('aria-pressed', chosen ? 'true' : 'false');
              });
              refreshSubmit();
            });
            state.buttons.push(btn);
            opts.appendChild(btn);
          });
          card.appendChild(opts);
          if (q?.multiSelect) {
            const hint = document.createElement('div');
            hint.className = 'interactive-hint';
            hint.textContent = '可多选';
            card.appendChild(hint);
          }
        }
        const customInput = document.createElement('input');
        customInput.type = 'text';
        customInput.className = 'interactive-text-input';
        customInput.placeholder = '其他回答（可选，填写后优先使用）';
        customInput.addEventListener('input', () => {
          state.custom = customInput.value;
          refreshSubmit();
        });
        card.appendChild(customInput);
        wrap.appendChild(card);
      });
      if (questions.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'interactive-hint';
        empty.textContent = '没有可回答的问题。';
        body.appendChild(empty);
      } else {
        body.appendChild(wrap);
      }
      footer.appendChild(makeButton('跳过', 'interactive-btn-secondary', () => {
        submit({ behavior: 'deny', message: '用户跳过回答' });
      }));
      submitBtn = makeButton('提交回答', 'interactive-btn-primary', () => {
        const answers = collectAnswers();
        if (!answers) return;
        submit({ behavior: 'allow', answers });
      });
      submitBtn.disabled = true;
      footer.appendChild(submitBtn);
    } else {
      const toolLine = document.createElement('div');
      toolLine.className = 'interactive-permission-tool';
      toolLine.appendChild(document.createTextNode('工具：'));
      const strong = document.createElement('strong');
      strong.textContent = item.toolName || '工具';
      toolLine.appendChild(strong);
      body.appendChild(toolLine);
      if (item.description) {
        const desc = document.createElement('div');
        desc.className = 'interactive-hint';
        desc.textContent = item.description;
        body.appendChild(desc);
      }
      const pre = document.createElement('pre');
      pre.className = 'interactive-permission-input';
      const input = item.input;
      if (typeof input === 'string') {
        pre.textContent = input;
      } else if (input && typeof input === 'object' && typeof input.command === 'string') {
        pre.textContent = input.command;
      } else if (input && typeof input === 'object') {
        try { pre.textContent = JSON.stringify(input, null, 2); } catch { pre.textContent = String(input); }
      } else {
        pre.textContent = String(input ?? '');
      }
      body.appendChild(pre);
      footer.appendChild(makeButton('拒绝', 'interactive-btn-secondary', () => {
        submit({ behavior: 'deny', message: '用户拒绝了该操作' });
      }));
      footer.appendChild(makeButton('允许', 'interactive-btn-primary', () => {
        submit({ behavior: 'allow' });
      }));
    }
    return overlay;
  }

  function normalizeAskUserInput(input) {
    if (input === null || input === undefined) return null;
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) return null;
      try {
        return JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
    return input;
  }

  function extractAskUserQuestions(input) {
    const parsed = normalizeAskUserInput(input);
    if (!parsed || !Array.isArray(parsed.questions)) return [];
    return parsed.questions;
  }

  function appendAskOptionToInput(question, option) {
    const header = (question?.header || '').trim() || '问题';
    const line = `【${header}】${option?.label || ''}`;
    const current = msgInput.value.trim();
    msgInput.value = current ? `${current}\n${line}` : line;
    scheduleComposerDraftSave();
    autoResize();
    msgInput.focus();
  }

  function createAskUserQuestionView(questions) {
    const wrapper = document.createElement('div');
    wrapper.className = 'ask-user-question';

    questions.forEach((q, idx) => {
      const card = document.createElement('div');
      card.className = 'ask-question-card';

      const header = document.createElement('div');
      header.className = 'ask-question-header';
      header.textContent = `${idx + 1}. ${q.header || '问题'}`;
      card.appendChild(header);

      const body = document.createElement('div');
      body.className = 'ask-question-text';
      body.textContent = q.question || '';
      card.appendChild(body);

      if (Array.isArray(q.options) && q.options.length > 0) {
        const hasDesc = q.options.some(o => o.description);

        // 左右分栏容器
        const layout = document.createElement('div');
        layout.className = 'ask-options-layout' + (hasDesc ? ' has-preview' : '');

        const opts = document.createElement('div');
        opts.className = 'ask-question-options';

        // 右侧预览区（仅在有 description 时创建）
        const preview = hasDesc ? document.createElement('div') : null;
        if (preview) {
          preview.className = 'ask-option-preview';
          // 默认显示第一项
          preview.textContent = q.options[0].description || '';
        }

        // 当前选中项（移动端 tap-to-preview 状态）
        let selectedOpt = null;
        let selectedBtn = null;

        q.options.forEach((opt, i) => {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'ask-option-item';

          const title = document.createElement('div');
          title.className = 'ask-option-label';
          title.textContent = `${i + 1}. ${opt.label || ''}`;
          item.appendChild(title);

          // 桌面：hover 切换预览
          if (preview) {
            item.addEventListener('mouseenter', () => {
              preview.textContent = opt.description || '';
            });
          }

          item.addEventListener('click', (e) => {
            const isTouch = item.dataset.touchActivated === '1';
            item.dataset.touchActivated = '';

            if (isTouch) {
              // 移动端：第一次 tap = 选中预览，不发送
              if (selectedBtn !== item) {
                if (selectedBtn) selectedBtn.classList.remove('ask-option-selected');
                selectedBtn = item;
                selectedOpt = opt;
                item.classList.add('ask-option-selected');
                if (preview) preview.textContent = opt.description || '';
                return;
              }
              // 第二次 tap 同一项 = 发送
            }

            // 桌面直接发送
            appendAskOptionToInput(q, opt);
          });

          item.addEventListener('touchstart', () => {
            item.dataset.touchActivated = '1';
          }, { passive: true });

          opts.appendChild(item);
        });

        layout.appendChild(opts);
        if (preview) {
          layout.appendChild(preview);
          // 预览区最小高度 = 左侧选项列表总高度（渲染后同步）
          requestAnimationFrame(() => {
            preview.style.minHeight = opts.offsetHeight + 'px';
          });
        }

        // 移动端确认按钮
        if (hasDesc) {
          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'ask-confirm-btn';
          confirmBtn.textContent = '确认选择';
          confirmBtn.addEventListener('click', () => {
            if (selectedOpt) {
              appendAskOptionToInput(q, selectedOpt);
            } else if (q.options.length > 0) {
              appendAskOptionToInput(q, q.options[0]);
            }
          });
          layout.appendChild(confirmBtn);
        }

        card.appendChild(layout);
      }

      wrapper.appendChild(card);
    });

    return wrapper;
  }

  function buildToolContentElement(name, input) {
    const tool = typeof name === 'object' && name !== null ? name : { name, input };
    const effectiveName = tool.name || name;
    const effectiveInput = tool.input !== undefined ? tool.input : input;
    const effectiveResult = tool.result;
    const kind = toolKind(tool);
    if (effectiveName === 'AskUserQuestion') {
      const questions = extractAskUserQuestions(effectiveInput);
      if (questions.length > 0) {
        return createAskUserQuestionView(questions);
      }
    }

    if (kind === 'command_execution') {
      const wrapper = document.createElement('div');
      wrapper.className = 'tool-call-content command';
      const stack = document.createElement('div');
      stack.className = 'tool-call-structured';
      const commandText = effectiveInput?.command || tool?.meta?.subtitle || '';
      if (commandText) stack.appendChild(buildStructuredToolSection('Command', commandText));
      if (effectiveResult) {
        stack.appendChild(buildStructuredToolSection('Output', stringifyToolValue(effectiveResult)));
      } else if (!tool.done) {
        const empty = document.createElement('div');
        empty.className = 'tool-call-empty';
        empty.textContent = '等待命令输出…';
        stack.appendChild(empty);
      }
      wrapper.appendChild(stack);
      return wrapper;
    }

    if (kind === 'reasoning') {
      const content = document.createElement('div');
      content.className = 'tool-call-content reasoning';
      const text = stringifyToolValue(effectiveResult || effectiveInput);
      content.innerHTML = text ? renderMarkdown(text) : '<div class="tool-call-empty">暂无推理内容</div>';
      if (text) {
        decorateCodeBlocks(content);
        decorateFileLinks(content);
        decorateMath(content);
      }
      return content;
    }

    if (kind === 'file_change' || kind === 'mcp_tool_call') {
      const wrapper = document.createElement('div');
      wrapper.className = `tool-call-content ${kind === 'file_change' ? 'file-change' : ''}`.trim();
      const stack = document.createElement('div');
      stack.className = 'tool-call-structured';
      if (tool?.meta?.subtitle) {
        stack.appendChild(buildStructuredToolSection(kind === 'file_change' ? 'Target' : 'Tool', tool.meta.subtitle));
      }
      const payloadText = stringifyToolValue(effectiveResult || effectiveInput);
      if (payloadText) {
        stack.appendChild(buildStructuredToolSection('Payload', payloadText));
      }
      wrapper.appendChild(stack);
      return wrapper;
    }

    const payload = effectiveResult || effectiveInput;
    const content = document.createElement('div');
    content.className = 'tool-call-content';
    // 没带 kind 的工具（Claude 侧一律如此）以前是把整个 input 对象 JSON.stringify 塞进来，
    // 多行字段全被转义成一整行。能拆成字段就拆，拆不动（结果是纯字符串等）再按原样显示。
    const fields = buildToolFieldSections(payload);
    if (fields) {
      content.appendChild(fields);
    } else {
      content.textContent = stringifyToolValue(payload);
    }
    return content;
  }

  function createToolCallElement(toolUseId, tool, done) {
    const details = document.createElement('details');
    details.className = 'tool-call';
    details.id = `tool-${toolUseId}`;
    details.dataset.toolName = tool.name || '';
    if (toolKind(tool)) {
      details.dataset.toolKind = toolKind(tool);
      details.classList.add(`codex-${toolKind(tool).replace(/_/g, '-')}`);
    }
    // Default expansion policy:
    // - Always open AskUserQuestion (it is an actionable UI).
    // - For Claude sessions, auto-open in-flight command execution so users can watch output.
    // - Codex / agy sessions keep everything collapsed by default (less noise), including in-flight commands.
    const agent = normalizeAgent(currentAgent);
    const kind = toolKind(tool);
    if (tool.name === 'AskUserQuestion') {
      details.open = true;
    } else if (agent === 'claude' && !done && kind === 'command_execution') {
      details.open = true;
    }

    const summary = document.createElement('summary');
    applyToolSummary(summary, tool, done);
    details.appendChild(summary);
    details.appendChild(buildToolContentElement({ ...tool, done }));
    return details;
  }

  function appendToolCall(toolUseId, name, input, done, kind = null, meta = null) {
    const streamEl = document.getElementById('streaming-msg');
    if (!streamEl) return;
    const bubble = streamEl.querySelector('.msg-bubble');
    if (!bubble) return;

    let segment = streamingSegments[streamingSegments.length - 1];
    if (!segment || segment.type !== 'tools') {
      segment = {
        type: 'tools',
        container: document.createElement('div'),
        group: null,
        toolCalls: [],
      };
      segment.container.className = 'msg-tools';
      insertBeforeTypingIndicator(bubble, segment.container);
      streamingSegments.push(segment);
    }

    const tool = { id: toolUseId, name, input, kind, meta, done };

    const details = createToolCallElement(toolUseId, tool, done);

    // 本轮卡片按 toolUseId 直接记账（存在 activeToolCalls 的条目上，随本轮结束一起清）。
    // DOM id 不能当身份用：Codex 的 item id 每轮从 item_0 重新计数，与页面上早先轮次
    // 同 id 的卡片重名，getElementById 只会命中最早那张，本轮卡片就永远停在 Running。
    tool.el = details;
    const record = activeToolCalls.get(toolUseId);
    if (record) record.el = details;

    segment.toolCalls.push(tool);
    segment.container.appendChild(details);
    if (segment.toolCalls.length >= TOOL_FOLD_AT) {
      let group = segment.group;
      if (!group) {
        group = document.createElement('details');
        group.className = 'tool-group';
        const gs = document.createElement('summary');
        gs.className = 'tool-group-summary';
        group.appendChild(gs);
        const inner = document.createElement('div');
        inner.className = 'tool-group-inner';
        group.appendChild(inner);
        segment.container.insertBefore(group, segment.container.firstChild);
        segment.group = group;
      }
      const inner = group.querySelector('.tool-group-inner');
      segment.toolCalls.forEach((call) => {
        const card = call.el || document.getElementById(`tool-${call.id}`);
        if (card) inner.appendChild(card);
      });
      _refreshGroupSummary(group);
    }
    syncToolFoldAction(streamEl);
    scrollToBottom();
  }

  function _refreshGroupSummary(group) {
    const inner = group.querySelector('.tool-group-inner');
    const count = inner ? inner.childElementCount : 0;
    const summary = group.querySelector('.tool-group-summary');
    if (summary) summary.textContent = `展开 ${count} 个工具调用`;
  }

  function isCompletedToolCall(card) {
    const state = card.querySelector(':scope > summary .tool-call-state');
    return !!state && !state.classList.contains('running');
  }

  function getCompletedToolCalls(bubble) {
    if (!bubble) return [];
    return Array.from(bubble.querySelectorAll('.tool-call')).filter(isCompletedToolCall);
  }

  function syncToolFoldAction(msgEl) {
    const btn = msgEl?.querySelector(':scope > .msg-actions > .msg-tool-fold-btn');
    if (!btn) return;
    const count = getCompletedToolCalls(msgEl.querySelector(':scope > .msg-bubble')).length;
    btn.hidden = count === 0;
    btn.title = count > 0 ? `收起 ${count} 个已完成的工具调用` : '收起已完成的工具调用';
    btn.setAttribute('aria-label', btn.title);
  }

  // 每个连续的 tools 段各自维护一个工具组，正文是段边界。已完成的卡片收进
  // 本段工具组，仍在运行的留在组外，不能跨正文把后一段工具拖到前一段。
  function foldCompletedToolCalls(msgEl) {
    const bubble = msgEl?.querySelector(':scope > .msg-bubble');
    if (!bubble) return false;
    const segments = [];
    let current = null;
    for (const child of Array.from(bubble.children)) {
      const isTools = child.classList.contains('msg-tools')
        || child.classList.contains('tool-call')
        || child.classList.contains('tool-group');
      if (!isTools) {
        current = null;
        continue;
      }
      if (!current) {
        const container = child.classList.contains('msg-tools') ? child : bubble;
        current = {
          container,
          nodes: container === bubble
            ? []
            : Array.from(container.children).filter((node) => (
              node.classList.contains('tool-call') || node.classList.contains('tool-group')
            )),
        };
        segments.push(current);
      }
      if (current.container === bubble && !current.nodes.includes(child)) current.nodes.push(child);
    }

    let folded = false;
    for (const segment of segments) {
      const cards = segment.nodes.flatMap((node) => {
        if (node.classList.contains('tool-call')) return [node];
        return Array.from(node.querySelectorAll(':scope > .tool-group-inner > .tool-call'));
      });
      const completed = cards.filter(isCompletedToolCall);
      if (completed.length === 0) continue;
      let group = segment.nodes.find((node) => node.classList.contains('tool-group'));
      if (!group) {
        group = document.createElement('details');
        group.className = 'tool-group';
        const summary = document.createElement('summary');
        summary.className = 'tool-group-summary';
        group.appendChild(summary);
        const inner = document.createElement('div');
        inner.className = 'tool-group-inner';
        group.appendChild(inner);
      }
      const inner = group.querySelector(':scope > .tool-group-inner');
      const anchor = segment.container === bubble
        ? (segment.nodes[0] || null)
        : null;
      if (group.parentNode !== segment.container || (anchor && group !== anchor && group.nextSibling !== anchor)) {
        segment.container.insertBefore(group, anchor);
      }

      // Keep running cards in their original text/tool segment, outside the
      // collapsed group. Also repair an old group that contains a running card.
      cards.filter((card) => !isCompletedToolCall(card)).forEach((card) => {
        segment.container.insertBefore(card, group);
      });
      completed.forEach((card) => inner.appendChild(card));
      group.open = false;
      _refreshGroupSummary(group);
      folded = true;
    }

    if (!folded) return false;
    syncToolFoldAction(msgEl);
    return true;
  }

  function updateToolCall(toolUseId, result) {
    // 优先用本轮 appendToolCall 记下的元素；DOM id 在 Codex 会话里会跨轮重名，只能兜底
    const record = activeToolCalls.get(toolUseId);
    const el = (record && record.el) || document.getElementById(`tool-${toolUseId}`);
    if (!el) return;
    const tool = activeToolCalls.get(toolUseId) || {
      id: toolUseId,
      name: el.dataset.toolName || '',
      kind: el.dataset.toolKind || null,
      done: true,
    };
    tool.done = true;
    if (result !== undefined) tool.result = result;
    const summary = el.querySelector('summary');
    if (summary) applyToolSummary(summary, tool, true);
    if (tool.name === 'AskUserQuestion') return;
    const nextContent = buildToolContentElement(tool);
    const content = el.querySelector('.tool-call-content');
    if (content) content.replaceWith(nextContent);
    const msgEl = el.closest('.msg');
    if (msgEl) {
      syncToolFoldAction(msgEl);
      if (msgEl !== document.getElementById('streaming-msg') && typeof virtIndexOfNode === 'function') {
        const idx = virtIndexOfNode(msgEl);
        if (idx >= 0 && virtItems[idx]) {
          if (msgEl.parentNode === messagesDiv) {
            virtMeasureItems([virtItems[idx]]);
            virtRebuildPrefix();
            virtRebalance({ pinTail: stickToBottom });
          } else {
            virtItems[idx].h = 0;
          }
        }
      }
    }
  }

  function getDeleteConfirmMessage(agent) {
    const normalized = normalizeAgent(agent);
    if (normalized === 'codex') {
      return '删除本会话将同步删去本地 Codex rollout 历史与线程记录，不可恢复。确认删除？';
    }
    if (normalized === 'agy') {
      return '删除本会话将从 CC-Web 中移除该 Antigravity 对话记录，不可恢复。确认删除？';
    }
    return '删除本会话将同步删去本地 Claude 中的会话历史，不可恢复。确认删除？';
  }

  function showDeleteConfirm(agent, onConfirm) {
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.style.zIndex = '10002';

    const box = document.createElement('div');
    box.className = 'settings-panel';
    box.innerHTML = `
      <div style="font-size:0.9em;color:var(--text-primary);margin-bottom:20px;line-height:1.7">${escapeHtml(getDeleteConfirmMessage(agent))}</div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="del-confirm-ok" style="width:100%;padding:10px;border:none;border-radius:10px;background:var(--accent);color:#fff;font-size:0.95em;font-weight:600;cursor:pointer;font-family:inherit">确认删除</button>
        <button id="del-confirm-skip" style="width:100%;padding:9px;border:1px solid var(--border-color);border-radius:10px;background:var(--bg-tertiary);color:var(--text-secondary);font-size:0.85em;cursor:pointer;font-family:inherit">确认且不再提示</button>
        <button id="del-confirm-cancel" style="width:100%;padding:9px;border:none;border-radius:10px;background:transparent;color:var(--text-muted);font-size:0.85em;cursor:pointer;font-family:inherit">取消</button>
      </div>
    `;
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const close = () => document.body.removeChild(overlay);
    box.querySelector('#del-confirm-ok').addEventListener('click', () => { close(); onConfirm(); });
    box.querySelector('#del-confirm-skip').addEventListener('click', () => {
      skipDeleteConfirm = true;
      localStorage.setItem('cc-web-skip-delete-confirm', '1');
      close();
      onConfirm();
    });
    box.querySelector('#del-confirm-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  }

  // --- /goal state helpers (B+) ---
  function getGoalState(sid) {
    if (!sid) return null;
    let s = sessionGoalState.get(sid);
    if (!s) {
      s = { active: false, turns: 0, lastFeedback: '', optimistic: false };
      setGoalState(sid, s);
    }
    return s;
  }

  function setGoalState(sid, state) {
    if (!sid) return;
    // LRU-style: re-insert moves entry to the end, so oldest is always at front.
    if (sessionGoalState.has(sid)) sessionGoalState.delete(sid);
    sessionGoalState.set(sid, state);
    while (sessionGoalState.size > SESSION_GOAL_STATE_CAP) {
      const oldest = sessionGoalState.keys().next().value;
      sessionGoalState.delete(oldest);
    }
  }

  function classifyGoalCommand(rawText) {
    const text = (rawText || '').trim();
    if (!/^\/goal(?:\s|$)/i.test(text)) return null;
    const rest = text.replace(/^\/goal\s*/i, '').trim();
    if (!rest) return 'status';
    if (/^(clear|stop|off|reset|none|cancel)$/i.test(rest)) return 'clear';
    return 'set';
  }

  function updateGoalBar() {
    const bar = document.getElementById('goal-status-bar');
    if (!bar) return;
    const s = currentSessionId ? sessionGoalState.get(currentSessionId) : null;
    const active = !!(s && s.active);
    bar.hidden = !active;
    if (active) {
      const turnsEl = document.getElementById('goal-status-turns');
      const fbEl = document.getElementById('goal-status-feedback');
      if (turnsEl) turnsEl.textContent = `评估 ${s.turns}`;
      if (fbEl) fbEl.textContent = s.lastFeedback || '等待首次评估…';
    }
    if (typeof abortBtn !== 'undefined' && abortBtn) {
      abortBtn.title = active ? '停止 Goal 任务' : '停止';
    }
  }

  // 流式气泡（#streaming-msg）在本轮结束前一直挂在消息列表末尾，系统消息若直接
  // append 就会排到 agent 回复之后，和刷新后按历史重建的顺序不一致——插到它前面。
  function insertBeforeStreaming(el) {
    const welcome = messagesDiv.querySelector('.welcome-msg');
    if (welcome) welcome.remove();
    virtAppendEls([el]);
    scrollToBottom();
  }

  function appendSystemMessage(message) {
    const div = createMsgElement('system', message);
    div.dataset.ephemeral = '1';
    insertBeforeStreaming(div);
  }

  function appendError(message) {
    const div = document.createElement('div');
    div.className = 'msg system';
    div.dataset.ephemeral = '1';
    div.innerHTML = `<div class="msg-bubble" style="border-color:var(--danger);color:var(--danger)">⚠ ${escapeHtml(message)}</div>`;
    virtAppendEls([div]);
    scrollToBottom();
  }

  // force：切会话、整区重渲染、用户自己发消息等必须落到底部的场景
  function scrollToBottom(force = false) {
    // 拖会话列宽度期间不跟着吸底：它每帧读 scrollHeight（强制同步布局），长会话下和改宽叠在
    // 一起就是双份重排；松手时 onResizeEnd 会补一次。force 的那些调用（切会话/加载完）照常走。
    if (!force && document.body.classList.contains('sidebar-resizing')) return;
    if (!force && !stickToBottom) {
      updateScrollbar();
      return;
    }
    stickToBottom = true;
    userReadingUp = false;
    // 去重守卫：隐藏标签里 rAF 完全暂停，无守卫时回调会一路堆积，切回标签的
    // 第一帧集中执行，每个都做两次强制同步布局，长会话直接冻结数秒。
    if (scrollBottomRaf) return;
    scrollBottomRaf = requestAnimationFrame(() => {
      scrollBottomRaf = 0;
      // 先把尾部窗口挂上再读 scrollHeight：被摘出去的消息高度由 spacer 顶着，
      // 但最后那几条的真实高度要它们在窗口里才算数，否则吸底会差几像素
      virtRebalance({ pinTail: true });
      messagesDiv.scrollTop = messagesDiv.scrollHeight;
      virtMarkScroll();
      updateScrollbar();
    });
  }

  // --- Custom Scrollbar ---
  const scrollbarEl = document.getElementById('custom-scrollbar');
  const thumbEl = document.getElementById('custom-scrollbar-thumb');

  // --- 长会话跳转按钮 ---
  const jumpWrapEl = document.getElementById('scroll-jump');
  const jumpTopEl = document.getElementById('scroll-jump-top');
  const jumpBottomEl = document.getElementById('scroll-jump-bottom');
  const JUMP_EDGE_TOLERANCE = 24; // 距边缘多少像素内视作已到顶/到底

  // 滚动手势统一从这里过一遍：deltaY < 0（往上翻）当场退出吸底并进入上翻阅读态。
  // 恢复吸底交给 scroll 监听——用户在阅读态里往下滚回底部时自动交还。
  function noteUserScrollIntent(deltaY) {
    if (deltaY >= 0) return;
    userReadingUp = true;
    stickToBottom = false;
  }

  // 会话内容不足两屏时不出现，避免短对话里干扰
  function updateJumpButtons() {
    if (!jumpWrapEl || !jumpTopEl || !jumpBottomEl) return;
    const { scrollTop, scrollHeight, clientHeight } = messagesDiv;
    if (scrollHeight <= clientHeight * 2) {
      jumpWrapEl.hidden = true;
      return;
    }
    jumpWrapEl.hidden = false;
    const atTop = scrollTop <= JUMP_EDGE_TOLERANCE;
    const atBottom = scrollTop + clientHeight >= scrollHeight - JUMP_EDGE_TOLERANCE;
    jumpTopEl.classList.toggle('visible', !atTop);
    jumpBottomEl.classList.toggle('visible', !atBottom);
  }

  jumpTopEl?.addEventListener('click', () => {
    messagesDiv.scrollTop = 0;
    virtMarkScroll();
    updateScrollbar();
  });
  jumpBottomEl?.addEventListener('click', () => {
    stickToBottom = true;
    userReadingUp = false;
    messagesDiv.scrollTop = messagesDiv.scrollHeight;
    virtMarkScroll();
    updateScrollbar();
  });

  function updateScrollbar() {
    // 拖会话列宽度时，每帧一次改宽都会触发一轮 ResizeObserver，这里再读 scrollHeight、
    // 重排导航条，等于把拖动成本又叠一层；拖动期间先跳过，松手时 onResizeEnd 补一次。
    if (document.body.classList.contains('sidebar-resizing')) return;
    updateJumpButtons();
    updateMsgNav();
    if (!scrollbarEl || !thumbEl) return;
    const { scrollTop, scrollHeight, clientHeight } = messagesDiv;
    if (scrollHeight <= clientHeight) {
      thumbEl.style.display = 'none';
      return;
    }
    thumbEl.style.display = '';
    const trackH = scrollbarEl.clientHeight;
    const thumbH = Math.max(30, trackH * clientHeight / scrollHeight);
    const thumbTop = (scrollTop / (scrollHeight - clientHeight)) * (trackH - thumbH);
    thumbEl.style.height = thumbH + 'px';
    thumbEl.style.top = thumbTop + 'px';
  }

  messagesDiv.addEventListener('scroll', () => {
    const { scrollTop, scrollHeight, clientHeight } = messagesDiv;
    // 距底 24px 以内才算「贴底」，但这一帧若是用户往上翻出来的（scrollTop 比应用自己上次写下
    // 的值更小），立刻解除吸底。滚轮 / 触控板一格会被浏览器拆成多帧、单帧位移常常不到这 24px，
    // 只按当前距离重算会把从底部起手的上翻一步吃回去（实测单格 -20px / -100px 整格作废、离底仍
    // 是 0px）：判了方向之后，上翻第一帧就退出吸底，用户滚回底部时再自动恢复跟随。
    const atBottomEdge = scrollHeight - scrollTop - clientHeight <= JUMP_EDGE_TOLERANCE;
    // 应用自己的回写都会同步 virtScrollMark，所以「这一帧 scrollTop 变大了」只可能是用户
    // （或浏览器）往下推的：阅读态里用户主动滚回底部就交还吸底，不必等他再滚一格。
    if (userReadingUp && atBottomEdge && scrollTop > virtScrollMark + 0.5) userReadingUp = false;
    stickToBottom = !userReadingUp
      && scrollTop >= virtScrollMark - 0.5
      && atBottomEdge;
    virtScrollMark = scrollTop;
    // 滚到哪儿就把哪附近的消息挂上、其余摘走（rAF 合并，拖动列宽期间不跟着搬）
    virtNotifyScroll();
    updateScrollbar();
    // 移动端：滚动时短暂显示滑块，停止后淡出
    scrollbarEl.classList.add('scrolling');
    clearTimeout(scrollbarEl._hideTimer);
    scrollbarEl._hideTimer = setTimeout(() => {
      if (!isDragging) scrollbarEl.classList.remove('scrolling');
    }, 1200);
  }, { passive: true });

  // 输入手势先于滚动事件到达，也先于补历史的定时任务：上翻意图当场登记，定时任务里那一次
  // virtAdopt / virtRebalance 就不会再按过期的 stickToBottom 把视口钉回底部。
  messagesDiv.addEventListener('wheel', (e) => {
    noteUserScrollIntent(e.deltaY);
  }, { passive: true });
  let touchLastY = 0;   // 手指下移 = 内容往上翻，方向与 deltaY 相反
  messagesDiv.addEventListener('touchstart', (e) => {
    touchLastY = e.touches[0].clientY;
  }, { passive: true });
  messagesDiv.addEventListener('touchmove', (e) => {
    const y = e.touches[0].clientY;
    const dy = y - touchLastY;
    touchLastY = y;
    if (Math.abs(dy) < 2) return;   // 触摸抖动不算手势
    noteUserScrollIntent(-dy);
  }, { passive: true });
  let virtObsW = messagesDiv.clientWidth;
  new ResizeObserver(() => {
    updateScrollbar();
    // 只有宽度变了才是「消息要重新换行」：可见窗口立刻按新宽度重量，其余交付空闲时批量重量
    // （容器高度在流式输出时每帧都在变，那种情况交给 scrollToBottom 处理，不必重量）
    const w = messagesDiv.clientWidth;
    if (w === virtObsW) return;
    virtObsW = w;
    if (document.body.classList.contains('sidebar-resizing')) return;
    virtRebalance();
    virtScheduleSweep();
  }).observe(messagesDiv);

  // Drag logic
  let dragStartY = 0, dragStartScrollTop = 0, isDragging = false;

  function onDragStart(e) {
    isDragging = true;
    dragStartY = e.type === 'touchstart' ? e.touches[0].clientY : e.clientY;
    dragStartScrollTop = messagesDiv.scrollTop;
    thumbEl.classList.add('dragging');
    scrollbarEl.classList.add('active');
    e.preventDefault();
  }

  function onDragMove(e) {
    if (!isDragging) return;
    const clientY = e.type === 'touchmove' ? e.touches[0].clientY : e.clientY;
    const dy = clientY - dragStartY;
    const { scrollHeight, clientHeight } = messagesDiv;
    const trackH = scrollbarEl.clientHeight;
    const thumbH = Math.max(30, trackH * clientHeight / scrollHeight);
    const ratio = (scrollHeight - clientHeight) / (trackH - thumbH);
    messagesDiv.scrollTop = dragStartScrollTop + dy * ratio;
    // 拖滑块也是用户手势：往下拖相当于往下滚（deltaY > 0），往上拖当场退出吸底
    noteUserScrollIntent(dy);
    e.preventDefault();
  }

  function onDragEnd() {
    if (!isDragging) return;
    isDragging = false;
    thumbEl.classList.remove('dragging');
    scrollbarEl.classList.remove('active');
  }

  thumbEl.addEventListener('mousedown', onDragStart);
  thumbEl.addEventListener('touchstart', onDragStart, { passive: false });
  document.addEventListener('mousemove', onDragMove);
  document.addEventListener('touchmove', onDragMove, { passive: false });
  document.addEventListener('mouseup', onDragEnd);
  document.addEventListener('touchend', onDragEnd);

  // --- 提问导航条 ---
  // 右侧常显小横条，一条对应一轮用户提问：悬停看提问原文，点击跳到那一轮。
  // 横条按「内容占比」落位（minimap 语义），与 thumb 的「滚动进度」是两套坐标，不强行对齐。
  const navEl = document.getElementById('msg-nav');
  const navTipEl = document.getElementById('msg-nav-tip');
  const NAV_TICK_MIN_H = 4;
  const NAV_TICK_MAX_H = 10;
  const NAV_TICK_VISUAL_GAP = 6; // 2px 横线 + 4px 间隙：密集提问也保留可辨认的间距
  let navTicks = [];          // [{ el, idx, top, y, h }]，idx 是虚拟化里的消息下标，top 是缓存的落位
  let navScrollHeight = -1;   // 上次布局时的内容高度与轨道高度，任一变化才重排
  let navTrackHeight = -1;
  let navRebuildTimer = 0;
  let navActiveIndex = -1;    // 当前高亮的刻度下标，避免每次滚动都全量 toggle class

  // local-command 卡片和续接摘要不带 .user 类，天然不会混进提问列表
  function msgNavLabel(msg) {
    const text = msg.querySelector('.msg-text')?.textContent?.trim();
    if (text) return text;
    const attachment = msg.querySelector('.msg-attachment-label')?.textContent?.trim();
    return attachment || '（无文本）';
  }

  function layoutMsgNav() {
    if (!navEl || navTicks.length === 0) return;
    const scrollH = messagesDiv.scrollHeight;
    const trackH = navEl.clientHeight;
    if (scrollH <= 0 || trackH <= 0) return;
    // 提问密集时收窄命中区，避免相邻横条互相压住 hover
    const tickH = Math.max(NAV_TICK_MIN_H, Math.min(NAV_TICK_MAX_H, trackH / navTicks.length));
    // 落位取虚拟化的高度缓存（消息挂在 DOM 里时量的真实高度），被摘出去的消息也拿得到；
    // 先批量算完再批量写 style，避免读写交替每条横条各触发一次强制重排。
    for (const t of navTicks) t.top = virtOffset(t.idx);
    // 写之前先比缓存：拖动/流式时 scrollHeight 每帧都在变，但 1px 以内的落位差肉眼
    // 看不出来，量化到 0.5px 后绝大多数横条可以直接跳过写 style。
    const maxY = Math.max(0, trackH - tickH);
    const minGap = navTicks.length > 1
      ? Math.min(NAV_TICK_VISUAL_GAP, maxY / (navTicks.length - 1))
      : 0;
    const ys = navTicks.map((t) => {
      const y = Math.max(0, Math.min(maxY, (t.top / scrollH) * trackH - tickH / 2));
      return Math.round(y * 2) / 2;
    });
    // 先向下推开重叠的刻度，再从底部反向校正；不足以容纳全部刻度时才按轨道长度压缩间距。
    for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1] + minGap);
    if (ys[ys.length - 1] > maxY) {
      ys[ys.length - 1] = maxY;
      for (let i = ys.length - 2; i >= 0; i--) ys[i] = Math.min(ys[i], ys[i + 1] - minGap);
    }
    for (let i = 0; i < navTicks.length; i++) {
      const t = navTicks[i];
      const yq = Math.round(ys[i] * 2) / 2;
      if (t.y === yq && t.h === tickH) continue;
      t.y = yq;
      t.h = tickH;
      t.el.style.top = yq + 'px';
      t.el.style.height = tickH + 'px';
    }
    navScrollHeight = scrollH;
    navTrackHeight = trackH;
  }

  // 当前视口落在哪一轮：取最后一条起点已被划过的提问，始终恰好高亮一条。
  // 用布局时缓存的 top，避免每次滚动都读 offsetTop 触发强制重排。
  function updateMsgNavActive() {
    if (navTicks.length === 0) return;
    const probe = messagesDiv.scrollTop + 4;
    let cur = -1;
    for (let i = 0; i < navTicks.length; i++) {
      if (navTicks[i].top <= probe) cur = i;
      else break;
    }
    // 长会话下这里有上百条刻度，每次都全量 toggle 一遍在流式期间是纯浪费
    if (cur === navActiveIndex) return;
    if (navActiveIndex >= 0 && navTicks[navActiveIndex]) {
      navTicks[navActiveIndex].el.classList.remove('active');
    }
    if (cur >= 0) navTicks[cur].el.classList.add('active');
    navActiveIndex = cur;
  }

  function updateMsgNav() {
    if (!navEl) return;
    if (messagesDiv.scrollHeight !== navScrollHeight || navEl.clientHeight !== navTrackHeight) {
      layoutMsgNav();
    }
    updateMsgNavActive();
  }

  function rebuildMsgNav() {
    if (!navEl) return;
    const idxs = [];
    for (let i = 0; i < virtItems.length; i++) {
      const el = virtItems[i].el;
      if (el.classList.contains('msg') && el.classList.contains('user')) idxs.push(i);
    }
    // 条数和节点都没变时只重排，省掉流式追加期间的反复重建
    if (idxs.length === navTicks.length && idxs.every((idx, i) => navTicks[i].idx === idx)) {
      navScrollHeight = -1;
      updateMsgNav();
      return;
    }
    hideMsgNavTip();
    navEl.innerHTML = '';
    // 刻度元素全部重建，高亮记录跟着失效
    navActiveIndex = -1;
    navTicks = idxs.map((idx, i) => {
      const el = document.createElement('div');
      el.className = 'msg-nav-tick';
      el.dataset.idx = String(i + 1);
      navEl.appendChild(el);
      return { el, idx, top: 0 };
    });
    navScrollHeight = -1;
    updateMsgNav();
  }

  // 消息增删后重排刻度（虚拟化收窗口只搬节点、不改条数，不再走 MutationObserver）
  function scheduleNavRebuild() {
    if (!navEl || navRebuildTimer) return;
    navRebuildTimer = requestAnimationFrame(() => {
      navRebuildTimer = 0;
      rebuildMsgNav();
    });
  }

  function hideMsgNavTip() {
    if (navTipEl) navTipEl.hidden = true;
  }

  function showMsgNavTip(tick) {
    if (!navTipEl || !navEl) return;
    const entry = navTicks.find((t) => t.el === tick);
    if (!entry) return;
    navTipEl.textContent = '';
    const idx = document.createElement('span');
    idx.className = 'msg-nav-tip-idx';
    idx.textContent = '#' + tick.dataset.idx;
    navTipEl.appendChild(idx);
    navTipEl.appendChild(document.createTextNode(msgNavLabel(virtItems[entry.idx].el)));
    navTipEl.hidden = false;
    // 垂直跟随横条，并夹在消息区内，避免首尾两端的提示被截掉
    const center = navEl.offsetTop + tick.offsetTop + tick.offsetHeight / 2;
    const maxTop = messagesDiv.clientHeight - navTipEl.offsetHeight - 4;
    navTipEl.style.top = Math.max(4, Math.min(maxTop, center - navTipEl.offsetHeight / 2)) + 'px';
  }

  navEl?.addEventListener('mouseover', (e) => {
    const tick = e.target.closest?.('.msg-nav-tick');
    if (tick) showMsgNavTip(tick);
  });
  navEl?.addEventListener('mouseout', (e) => {
    if (e.target.closest?.('.msg-nav-tick')) hideMsgNavTip();
  });
  navEl?.addEventListener('click', (e) => {
    const tick = e.target.closest?.('.msg-nav-tick');
    if (!tick) return;
    const entry = navTicks.find((t) => t.el === tick);
    if (!entry) return;
    // scroll 事件要到下一帧才会重算，这中间若有新消息到达，scrollToBottom 会看到
    // 旧的 stickToBottom 把人拉回底部，所以这里同步置位
    stickToBottom = false;
    userReadingUp = true;
    // 目标可能在窗口外：先把它挂上再按真实落位定 scrollTop（与会话内搜索同一口径）
    virtScrollToIndex(entry.idx, { topOffset: 12 });
    updateScrollbar();
    const msgEl = virtItems[entry.idx].el;
    msgEl.classList.remove('nav-flash');
    void msgEl.offsetWidth;   // 重启动画，连点同一条也能看到落点
    msgEl.classList.add('nav-flash');
  });

  rebuildMsgNav();
  updateScrollbar();


  function buildSessionItem(s) {
    const item = document.createElement('div');
    item.className = `session-item${s.id === currentSessionId ? ' active' : ''}`;
    item.dataset.id = s.id;
    item.draggable = true;
    // 标题下方补一行 CLI 侧的 session id（不是 cc-web 自己的会话 id），拿它才能去
    // ~/.claude/projects 下定位 jsonl。新建会话在首轮跑完前服务端还没拿到 id，
    // Codex 会话用的是另一套 codexThreadId（见下面的 codexIdRow），两种情况都不渲染这一行。
    // id 文本自己不拦点击（点到它照样切会话，这一行紧贴标题，误触率太高），
    // 复制走右端 hover 才露出的小按钮，与 ✎/⧉/× 那排的交互一致。
    const claudeId = normalizeAgent(s.agent) === 'claude' ? (s.claudeSessionId || '') : '';
    const claudeIdRow = claudeId ? `
      <div class="session-item-claude-id" title="Claude 会话 ID ${escapeHtml(claudeId)}">
        <span class="session-item-claude-id-value">${escapeHtml(claudeId)}</span>
        <button type="button" class="session-item-claude-id-copy" title="复制 Claude 会话 ID" aria-label="复制 Claude 会话 ID">
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.6" y="5.6" width="8" height="8" rx="1.6"/><path d="M10.4 3.4H3.4a1 1 0 0 0-1 1v7"/></svg>
        </button>
      </div>
    ` : '';
    // Codex 侧同款一行：展示 Codex 自己的 thread id（~/.codex/sessions 下 rollout jsonl 的
    // 文件名），Codex 会话没有 claudeSessionId。宽度/折行那套排布和上面那行完全一致，所以
    // 直接复用 .session-item-claude-id 的样式，只多挂一个 .session-item-codex-id 便于区分。
    const codexId = normalizeAgent(s.agent) === 'codex' ? (s.codexThreadId || '') : '';
    const codexIdRow = codexId ? `
      <div class="session-item-claude-id session-item-codex-id" title="Codex 会话 ID ${escapeHtml(codexId)}">
        <span class="session-item-claude-id-value">${escapeHtml(codexId)}</span>
        <button type="button" class="session-item-claude-id-copy session-item-codex-id-copy" title="复制 Codex 会话 ID" aria-label="复制 Codex 会话 ID">
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.6" y="5.6" width="8" height="8" rx="1.6"/><path d="M10.4 3.4H3.4a1 1 0 0 0-1 1v7"/></svg>
        </button>
      </div>
    ` : '';
    const agyId = normalizeAgent(s.agent) === 'agy' ? (s.agyConversationId || '') : '';
    const agyIdRow = agyId ? `
      <div class="session-item-claude-id session-item-agy-id" title="Antigravity 会话 ID ${escapeHtml(agyId)}">
        <span class="session-item-claude-id-value">${escapeHtml(agyId)}</span>
        <button type="button" class="session-item-claude-id-copy session-item-agy-id-copy" title="复制 Antigravity 会话 ID" aria-label="复制 Antigravity 会话 ID">
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.6" y="5.6" width="8" height="8" rx="1.6"/><path d="M10.4 3.4H3.4a1 1 0 0 0-1 1v7"/></svg>
        </button>
      </div>
    ` : '';
    item.innerHTML = `
      <div class="session-item-main">
        <span class="session-item-title" title="${escapeHtml(s.title || 'Untitled')}">${escapeHtml(s.title || 'Untitled')}</span>
        ${s.isRunning ? '<span class="session-item-status">运行中</span>' : ''}
      </div>
      ${s.hasUnread ? '<span class="session-unread-dot"></span>' : ''}
      <span class="session-item-time">${timeAgo(s.updated)}</span>
      <div class="session-item-actions">
        <button class="session-item-btn edit" title="重命名">✎</button>
        <button class="session-item-btn group" title="归组">⧉</button>
        <button class="session-item-btn delete" title="删除">×</button>
      </div>
      ${claudeIdRow}
      ${codexIdRow}
      ${agyIdRow}
    `;

    item.addEventListener('click', (e) => {
      const target = e.target;
      // Codex / Antigravity 按钮复用 .session-item-claude-id-copy 样式，需先于 Claude 判定。
      if (target.classList.contains('session-item-agy-id-copy')) {
        e.stopPropagation();
        copyTextToClipboard(agyId).then((ok) => {
          showToast(ok ? 'Antigravity 会话 ID 已复制' : '复制失败，请手动选中');
        });
        return;
      }
      if (target.classList.contains('session-item-codex-id-copy')) {
        // 只复制，不切会话（copyTextToClipboard 内含非 secure context 的 execCommand 降级）
        e.stopPropagation();
        copyTextToClipboard(codexId).then((ok) => {
          showToast(ok ? 'Codex 会话 ID 已复制' : '复制失败，请手动选中');
        });
        return;
      }
      if (target.classList.contains('session-item-claude-id-copy')) {
        // 只复制，不切会话（copyTextToClipboard 内含非 secure context 的 execCommand 降级）
        e.stopPropagation();
        copyTextToClipboard(claudeId).then((ok) => {
          showToast(ok ? 'Claude 会话 ID 已复制' : '复制失败，请手动选中');
        });
        return;
      }
      if (target.classList.contains('delete')) {
        e.stopPropagation();
        const doDelete = () => {
          clearComposerDraft(normalizeAgent(s.agent), s.id);
          if (getLastSessionForAgent(currentAgent) === s.id) {
            localStorage.removeItem(getAgentSessionStorageKey(currentAgent));
            sessionStorage.removeItem(getAgentSessionStorageKey(currentAgent));
          }
          invalidateSessionCache(s.id);
          sessionGoalState.delete(s.id);
          send({ type: 'delete_session', sessionId: s.id });
          if (s.id === currentSessionId) {
            resetChatView(currentAgent);
          }
          updateGoalBar();
        };
        if (skipDeleteConfirm) {
          doDelete();
        } else {
          showDeleteConfirm(s.agent, doDelete);
        }
        return;
      }
      if (target.classList.contains('edit')) {
        e.stopPropagation();
        startEditSessionTitle(item, s);
        return;
      }
      if (target.classList.contains('group')) {
        e.stopPropagation();
        showGroupPicker(s);
        return;
      }
      openSession(s.id, { recordHistory: true });
    });

    // 桌面拖拽归组：dragstart 携带 sessionId，drop 目标为分组头
    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', s.id);
      e.dataTransfer.effectAllowed = 'move';
      item.classList.add('dragging');
    });
    item.addEventListener('dragend', () => item.classList.remove('dragging'));

    return item;
  }

  function buildGroupHeader(group, count) {
    const header = document.createElement('div');
    header.className = 'session-group-header';
    const groupId = group ? group.id : '';
    const groupKey = groupId || '';
    const collapsed = collapsedGroups.has(groupKey);
    if (groupId) header.dataset.groupId = groupId;
    header.innerHTML = `
      <span class="session-group-toggle" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
      <span class="session-group-name">${escapeHtml(group ? group.name : '未分组')}</span>
      <span class="session-group-count">${count}</span>
      ${group ? `
      <div class="session-group-actions">
        <button class="session-item-btn edit" title="重命名分组">✎</button>
        <button class="session-item-btn delete" title="删除分组">×</button>
      </div>` : ''}
    `;
    header.addEventListener('click', (e) => {
      const target = e.target;
      if (group && target.classList.contains('delete')) {
        e.stopPropagation();
        showGroupDeleteConfirm(group, count);
        return;
      }
      if (group && target.classList.contains('edit')) {
        e.stopPropagation();
        startEditGroupName(header, group);
        return;
      }
      // 点击组头其余区域（名称/箭头/空白）：收起/展开（编辑仅走 ✎ 按钮）
      toggleGroupCollapse(groupKey);
    });
    // 未分组段头也接受拖入（groupId='' 即移出分组）
    header.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      header.classList.add('drop-target');
    });
    header.addEventListener('dragleave', () => header.classList.remove('drop-target'));
    header.addEventListener('drop', (e) => {
      e.preventDefault();
      header.classList.remove('drop-target');
      const sessionId = e.dataTransfer.getData('text/plain');
      if (sessionId) moveSessionToGroup(sessionId, groupId);
    });
    return header;
  }

  function moveSessionToGroup(sessionId, groupId) {
    const current = sessions.find((s) => s.id === sessionId);
    if (!current || (current.group || '') === groupId) return;
    // 乐观更新本地缓存，等 session_list 到达后由服务端数据校正
    sessions = sessions.map((s) => s.id === sessionId ? { ...s, group: groupId } : s);
    renderSessionList();
    send({ type: 'session_move', sessionId, groupId });
  }

  function startEditGroupName(headerEl, group) {
    const nameEl = headerEl.querySelector('.session-group-name');
    const currentName = group.name || '';
    const input = document.createElement('input');
    input.className = 'session-group-edit-input';
    input.value = currentName;
    input.maxLength = 50;

    nameEl.replaceWith(input);
    input.focus();
    input.select();

    const actions = headerEl.querySelector('.session-group-actions');
    if (actions) actions.style.display = 'none';

    function save() {
      const newName = input.value.trim() || currentName;
      if (newName !== currentName) {
        send({ type: 'group_rename', groupId: group.id, name: newName });
        group.name = newName; // 乐观更新，group_list 到达后校正
      }
      renderSessionList();
    }

    input.addEventListener('blur', save);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = currentName; input.blur(); }
    });
  }

  function showGroupPicker(session) {
    if (groups.length === 0 && !session.group) {
      showToast('暂无分组，请先点击左侧「+ 分组」新建');
      return;
    }
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.style.zIndex = '10002';

    const box = document.createElement('div');
    box.className = 'settings-panel group-picker-panel';
    const optionsHtml = groups.map((g) => `
      <button class="group-picker-option${(session.group || '') === g.id ? ' current' : ''}" data-group-id="${escapeHtml(g.id)}">${escapeHtml(g.name)}</button>
    `).join('');
    box.innerHTML = `
      <div class="group-picker-title">将会话移入分组</div>
      <div class="group-picker-list">
        ${optionsHtml}
        ${session.group ? '<button class="group-picker-option group-picker-remove" data-group-id="">移出分组</button>' : ''}
      </div>
    `;
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const close = () => document.body.removeChild(overlay);
    box.querySelectorAll('.group-picker-option').forEach((btn) => {
      btn.addEventListener('click', () => {
        const groupId = btn.dataset.groupId || '';
        close();
        moveSessionToGroup(session.id, groupId);
      });
    });
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  }

  function showGroupDeleteConfirm(group, count) {
    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.style.zIndex = '10002';

    const box = document.createElement('div');
    box.className = 'settings-panel';
    box.innerHTML = `
      <div style="font-size:0.9em;color:var(--text-primary);margin-bottom:20px;line-height:1.7">删除分组“${escapeHtml(group.name)}”将同时删除组内 ${count} 个会话且不可恢复，确定？</div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <button id="group-del-confirm-ok" style="width:100%;padding:10px;border:none;border-radius:10px;background:var(--danger);color:#fff;font-size:0.95em;font-weight:600;cursor:pointer;font-family:inherit">确认删除</button>
        <button id="group-del-confirm-cancel" style="width:100%;padding:9px;border:none;border-radius:10px;background:transparent;color:var(--text-muted);font-size:0.85em;cursor:pointer;font-family:inherit">取消</button>
      </div>
    `;
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const close = () => document.body.removeChild(overlay);
    box.querySelector('#group-del-confirm-ok').addEventListener('click', () => {
      close();
      send({ type: 'group_delete', groupId: group.id });
    });
    box.querySelector('#group-del-confirm-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  }

  if (addGroupBtn) {
    addGroupBtn.addEventListener('click', () => {
      // 直接以 分组1/分组2… 默认命名创建（跳过浏览器原生 prompt）；名称可点击组头修改
      let n = groups.length + 1;
      while (groups.some((g) => g.name === `分组${n}`)) n++;
      send({ type: 'group_create', name: `分组${n}` });
    });
  }

  // 打开会话时把本地 sessions 里那条 hasUnread 抹掉（服务端那份在 load_session 里已经清了，
  // 见 case 'session_info'）。只动这一条，不重排、不动别的字段；数组按现有写法整体重建，
  // 免得和 session_list 到达时的整体替换搅在一起。
  function markSessionReadLocally(sessionId) {
    if (!sessionId) return;
    if (!sessions.some((s) => s.id === sessionId && s.hasUnread)) return;
    sessions = sessions.map((s) => (s.id === sessionId ? { ...s, hasUnread: false } : s));
  }

  // 把服务端权威的运行态同时写回侧栏元数据与会话快照缓存。队列派发只认
  // sessions 里的 isRunning；缓存里的旧值也会影响切回会话时的生成态。
  function syncSessionRunningState(sessionId, isRunning) {
    if (!sessionId) return;
    const running = !!isRunning;
    if (sessions.some((session) => session.id === sessionId && !!session.isRunning !== running)) {
      sessions = sessions.map((session) => (
        session.id === sessionId ? { ...session, isRunning: running } : session
      ));
      renderSessionList();
    }
    updateCachedSession(sessionId, (snapshot) => { snapshot.isRunning = running; });
  }

  // 把当前会话滚进侧栏可视区：只改列表容器的 scrollTop，不用 scrollIntoView
  // （它会连带滚动 window 和整个侧栏）。已经完整可见时不动，免得每次切回
  // 标签页都把用户微调过的位置重排。
  function scrollActiveSessionIntoView() {
    if (!currentSessionId) return;
    const item = Array.from(sessionList.querySelectorAll('.session-item'))
      .find((el) => el.dataset.id === currentSessionId);
    if (!item) return;
    const listRect = sessionList.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.top >= listRect.top && itemRect.bottom <= listRect.bottom) return;
    sessionList.scrollTop += (itemRect.top + itemRect.height / 2) - (listRect.top + listRect.height / 2);
  }

  function renderSessionList() {
    updateSessionOverviewEntryCount();
    if (sessionOverviewOpen) renderSessionOverview();
    // 当前会话落在折叠分组里时条目不会渲染，定位前先展开：只改内存里的
    // collapsedGroups，不写 localStorage，刷新后仍按用户原来的折叠状态显示
    if (pendingSidebarReveal && currentSessionId) {
      const activeMeta = sessions.find((s) => s.id === currentSessionId);
      if (activeMeta && normalizeAgent(activeMeta.agent) === currentAgent) {
        collapsedGroups.delete(activeMeta.group || '');
      }
    }
    sessionList.innerHTML = '';
    const visibleSessions = getVisibleSessions();
    if (visibleSessions.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'session-list-empty';
      empty.textContent = `暂无 ${AGENT_LABELS[currentAgent]} 会话，点击“新会话”开始。`;
      sessionList.appendChild(empty);
      pendingSidebarReveal = false;
      return;
    }

    // 按 groups 顺序归桶（组内只含当前 agent 的会话，agent 过滤在 getVisibleSessions 完成）
    const buckets = new Map();
    for (const g of groups) buckets.set(g.id, []);
    const ungrouped = [];
    for (const s of visibleSessions) {
      const gid = s.group || '';
      if (gid && buckets.has(gid)) buckets.get(gid).push(s);
      else ungrouped.push(s);
    }

    for (const g of groups) {
      const list = buckets.get(g.id);
      // 空分组也渲染组头：新建组必然为空，组头既是建组反馈也是拖拽/归组目标（隐藏会死锁）
      sessionList.appendChild(buildGroupHeader(g, list.length));
      if (!collapsedGroups.has(g.id)) {
        for (const s of list) sessionList.appendChild(buildSessionItem(s));
      }
    }
    if (ungrouped.length > 0) {
      sessionList.appendChild(buildGroupHeader(null, ungrouped.length));
      if (!collapsedGroups.has('')) {
        for (const s of ungrouped) sessionList.appendChild(buildSessionItem(s));
      }
    }
    highlightCurrentGroupHeader();
    markGroupsWithRunningSessions();
    markGroupsWithUnreadSessions();
    if (pendingSidebarReveal) {
      pendingSidebarReveal = false;
      scrollActiveSessionIntoView();
    }
  }

  function startEditSessionTitle(itemEl, session) {
    const titleEl = itemEl.querySelector('.session-item-title');
    const currentTitle = session.title || '';
    const input = document.createElement('input');
    input.className = 'session-item-edit-input';
    input.value = currentTitle;
    input.maxLength = 100;

    titleEl.replaceWith(input);
    input.focus();
    input.select();

    // Hide actions during edit
    const actions = itemEl.querySelector('.session-item-actions');
    const time = itemEl.querySelector('.session-item-time');
    if (actions) actions.style.display = 'none';
    if (time) time.style.display = 'none';

    function save() {
      const newTitle = input.value.trim() || currentTitle;
      if (newTitle !== currentTitle) {
        send({ type: 'rename_session', sessionId: session.id, title: newTitle });
      }
      // Restore
      const span = document.createElement('span');
      span.className = 'session-item-title';
      span.title = newTitle;
      span.textContent = newTitle;
      input.replaceWith(span);
      if (actions) actions.style.display = '';
      if (time) time.style.display = '';
    }

    input.addEventListener('blur', save);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = currentTitle; input.blur(); }
    });
  }

  function highlightActiveSession() {
    document.querySelectorAll('.session-item').forEach((el) => {
      el.classList.toggle('active', el.dataset.id === currentSessionId);
    });
    highlightCurrentGroupHeader();
  }

  // 当前会话所在的分组被折叠时，会话条目根本没渲染，列表里没有 active 项可定位，
  // 于是把高亮补到组头上；分组展开着（能看到 active 条目）就不高亮，免得重复两处。
  function highlightCurrentGroupHeader() {
    const meta = sessions.find((s) => s.id === currentSessionId) || null;
    // 只认当前 agent 的会话，跟 getVisibleSessions 同一口径（会话不属于列表时不亮）
    const activeGroupKey = meta && normalizeAgent(meta.agent) === currentAgent ? (meta.group || '') : null;
    sessionList.querySelectorAll('.session-group-header').forEach((header) => {
      const groupKey = header.dataset.groupId || '';
      header.classList.toggle('session-group-current',
        activeGroupKey !== null && groupKey === activeGroupKey && collapsedGroups.has(groupKey));
    });
  }

  // 折叠的分组里若有会话在跑，组头也挂一枚「运行中」：组内条目被收起来了，
  // 不标就完全看不出这里面还有任务在跑。展开态不标（条目自己带，标了是重复）。
  function markGroupsWithRunningSessions() {
    const runningKeys = new Set();
    for (const s of getVisibleSessions()) {
      if (s.isRunning) runningKeys.add(s.group || '');
    }
    sessionList.querySelectorAll('.session-group-header').forEach((header) => {
      const groupKey = header.dataset.groupId || '';
      if (!collapsedGroups.has(groupKey) || !runningKeys.has(groupKey)) return;
      const running = document.createElement('span');
      // 复用会话条目那枚「运行中」的配色与呼吸点（见 css 里 .session-group-header 下的覆盖）
      running.className = 'session-group-running session-item-status';
      running.textContent = '运行中';
      header.insertBefore(running, header.querySelector('.session-group-count'));
    });
  }

  // 同理：折叠的分组里有未读会话，组头挂一枚红点（复用条目那枚 .session-unread-dot）。
  // 展开态不标——条目自己带红点；插在「运行中」之后、计数徽标之前，两枚同时出现时顺序稳定。
  function markGroupsWithUnreadSessions() {
    const unreadKeys = new Set();
    for (const s of getVisibleSessions()) {
      if (s.hasUnread) unreadKeys.add(s.group || '');
    }
    sessionList.querySelectorAll('.session-group-header').forEach((header) => {
      const groupKey = header.dataset.groupId || '';
      if (!collapsedGroups.has(groupKey) || !unreadKeys.has(groupKey)) return;
      const dot = document.createElement('span');
      dot.className = 'session-group-unread session-unread-dot';
      header.insertBefore(dot, header.querySelector('.session-group-count'));
    });
  }

  // 标题被省略号截断时才挂原生 title，悬停可看完整标题。
  chatTitle.addEventListener('mouseenter', () => {
    if (chatTitle.contentEditable === 'true') return;
    if (chatTitle.scrollWidth > chatTitle.clientWidth + 1) {
      chatTitle.title = chatTitle.textContent;
    } else {
      chatTitle.removeAttribute('title');
    }
  });

  // --- Header title editing (contenteditable) ---
  chatTitle.addEventListener('click', () => {
    if (!currentSessionId || chatTitle.contentEditable === 'true') return;
    const originalText = chatTitle.textContent;
    chatTitle.removeAttribute('title');
    chatTitle.contentEditable = 'true';
    chatTitle.style.background = '#fff';
    chatTitle.style.outline = '1px solid var(--accent)';
    chatTitle.style.borderRadius = '6px';
    chatTitle.style.padding = '2px 8px';
    chatTitle.style.minWidth = '96px';
    chatTitle.style.whiteSpace = 'normal';
    chatTitle.style.overflow = 'visible';
    chatTitle.style.textOverflow = 'clip';
    chatTitle.focus();
    // Select all text
    const range = document.createRange();
    range.selectNodeContents(chatTitle);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    function finish(save) {
      chatTitle.contentEditable = 'false';
      chatTitle.style.background = '';
      chatTitle.style.outline = '';
      chatTitle.style.borderRadius = '';
      chatTitle.style.padding = '';
      chatTitle.style.minWidth = '';
      chatTitle.style.whiteSpace = '';
      chatTitle.style.overflow = '';
      chatTitle.style.textOverflow = '';
      const newTitle = chatTitle.textContent.trim() || originalText;
      setCurrentSessionTitle(newTitle);
      if (save && newTitle !== originalText && currentSessionId) {
        send({ type: 'rename_session', sessionId: currentSessionId, title: newTitle });
      }
    }

    chatTitle.addEventListener('blur', () => finish(true), { once: true });
    chatTitle.addEventListener('keydown', function handler(e) {
      if (e.key === 'Enter') { e.preventDefault(); chatTitle.removeEventListener('keydown', handler); chatTitle.blur(); }
      if (e.key === 'Escape') { chatTitle.textContent = originalText; chatTitle.removeEventListener('keydown', handler); chatTitle.blur(); }
    });
  });

  // --- Sidebar ---
  // 桌面端把整列会话收起，状态存 localStorage，刷新后保持。
  // 收起后侧栏被裁成 0 宽，列内的按钮也跟着看不见了，展开入口是聊天头部的 ☰。
  let endSidebarAnim = null;

  function setSidebarCollapsed(collapsed, options = {}) {
    const next = !!collapsed;
    const animate = options.animate !== false
      && next !== sidebarCollapsed
      && window.matchMedia('(min-width: 769px)').matches;

    sidebarCollapsed = next;
    localStorage.setItem('cc-web-sidebar-collapsed', next ? '1' : '0');

    // 上一轮动画还没收尾就又点了：先把它结掉，避免两套 class 叠在一起
    if (endSidebarAnim) endSidebarAnim();

    if (!animate) {
      app.classList.toggle('sidebar-collapsed', next);
      return;
    }

    // 先让"脱离文档流"那套样式落地，再翻 collapsed，transform 才有过渡起点
    app.classList.add('sidebar-animating');
    // 动画期间 .app 要按真实列宽给侧栏撑出槽位，而 CSS 那条 padding-left 读的 --sidebar-width
    // 现在只写在 .sidebar 上（见 applySidebarWidth），.app 读不到，所以这里把同一个值落到像素
    // padding 上。只有"展开"方向需要撑：收起方向沿用原样，让聊天区立刻铺满。
    // 没拖动过（没有内联变量）就不写，交给 CSS 里的默认值，行为和以前一致。
    const animWidth = sidebar.style.getPropertyValue('--sidebar-width');
    if (!next && animWidth) app.style.paddingLeft = animWidth;
    else app.style.removeProperty('padding-left');
    void sidebar.offsetWidth;
    app.classList.toggle('sidebar-collapsed', next);

    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      sidebar.removeEventListener('transitionend', onEnd);
      app.classList.remove('sidebar-animating');
      app.style.removeProperty('padding-left');
      if (endSidebarAnim === finish) endSidebarAnim = null;
    };
    function onEnd(e) {
      if (e.target === sidebar && e.propertyName === 'transform') finish();
    }
    sidebar.addEventListener('transitionend', onEnd);
    // 标签页切到后台时 transitionend 可能不触发，留个兜底别把 animating 态留在身上
    timer = setTimeout(finish, 500);
    endSidebarAnim = finish;
  }
  setSidebarCollapsed(sidebarCollapsed);

  // --- 会话列宽度拖拽 ---
  // 桌面端按住列右边缘左右拖动改宽度，再存 localStorage，刷新后保持。
  // 宽度写在 .sidebar 自己身上，不写 :root：:root 上的自定义属性一变，浏览器要重算整棵文档的
  // computed style，长会话（几万节点）下每帧就是两三百毫秒，拖起来直接卡成幻灯片；写在侧栏
  // 子树里只失效这一小块，实测同一次改宽 320ms -> 60ms。
  // 移动端侧栏是抽屉，手柄由 CSS 隐藏。
  const SIDEBAR_WIDTH_KEY = 'cc-web-sidebar-width';
  const SIDEBAR_WIDTH_MIN = 200;
  const SIDEBAR_WIDTH_MAX = 900;
  const sidebarResizer = $('#sidebar-resizer');
  // 拖动期间接管光标/文字选择的整页遮罩：以前是给 body 加 sidebar-resizing 类改 cursor +
  // user-select，两者都是继承属性，几万节点下每次加/摘都要全文档重算样式（实测各 ~800/600ms），
  // 拖动按下和松手就会各卡一次。遮罩只有一个元素，切换它几乎不花钱。
  const dragShield = $('#drag-shield');

  function clampSidebarWidth(px) {
    // 上限跟着窗口收：聊天区至少留 360px
    const viewportMax = Math.max(SIDEBAR_WIDTH_MIN, window.innerWidth - 360);
    return Math.round(Math.min(SIDEBAR_WIDTH_MAX, viewportMax, Math.max(SIDEBAR_WIDTH_MIN, px)));
  }

  function applySidebarWidth(px, persist) {
    const width = clampSidebarWidth(px);
    sidebar.style.setProperty('--sidebar-width', width + 'px');
    if (persist) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
    return width;
  }

  // 只有存过宽度才动样式：没存过就沿用主题里的默认值
  const savedSidebarWidth = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  if (savedSidebarWidth > 0) applySidebarWidth(savedSidebarWidth, false);

  if (sidebarResizer) {
    let resizing = false;
    let resizeStartX = 0;
    let resizeStartWidth = 0;
    let pendingWidth = null;
    let resizeRaf = 0;

    // 一帧最多改一次宽度：pointermove 的密度可以远高于刷新率（高回报率鼠标），逐条改的话
    // 每条都要付一遍样式重算 + 重排，长会话下每一遍都是几百毫秒。
    function flushResize() {
      resizeRaf = 0;
      if (pendingWidth === null) return;
      applySidebarWidth(pendingWidth, true);
      pendingWidth = null;
    }

    function onResizeMove(e) {
      if (!resizing) return;
      pendingWidth = resizeStartWidth + (e.clientX - resizeStartX);
      if (!resizeRaf) resizeRaf = requestAnimationFrame(flushResize);
      e.preventDefault();
    }

    function onResizeEnd() {
      if (!resizing) return;
      resizing = false;
      // 最后一条 pointermove 可能还压在待执行的那帧里，先结算掉再收尾
      if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
      if (pendingWidth !== null) { const width = pendingWidth; pendingWidth = null; applySidebarWidth(width, true); }
      sidebarResizer.classList.remove('dragging');
      // 侧栏回到文档流、聊天区按最终列宽重排这一次（拖动期间它一直被 padding 钉在旧宽度上）
      app.classList.remove('sidebar-dragging');
      app.style.removeProperty('padding-left');
      document.body.classList.remove('sidebar-resizing');
      if (dragShield) dragShield.hidden = true;
      window.removeEventListener('pointermove', onResizeMove);
      window.removeEventListener('pointerup', onResizeEnd);
      window.removeEventListener('pointercancel', onResizeEnd);
      window.removeEventListener('blur', onResizeEnd);
      // 拖动期间被跳过的流式渲染，在这里补一次（同样要先摘掉 sidebar-resizing）
      if (renderPendingResize) { renderPendingResize = false; flushRender(); }
      // 拖动期间被跳过的滚动条 / 导航条 / 吸底，在这里补一次（要先摘掉 sidebar-resizing）
      scrollToBottom();
    }

    sidebarResizer.addEventListener('pointerdown', (e) => {
      if ((e.pointerType === 'mouse' && e.button !== 0) || app.classList.contains('sidebar-collapsed')) return;
      // 收起/展开动画期间侧栏已经在动，插进来会把两套状态叠在一起，这一次不响应
      if (app.classList.contains('sidebar-animating')) return;
      resizing = true;
      resizeStartX = e.clientX;
      resizeStartWidth = sidebar.getBoundingClientRect().width;
      // 整段拖动把侧栏摘出文档流（CSS .app.sidebar-dragging），槽位改用 .app 的 padding-left 钉住
      // 拖动前的列宽：聊天区宽度因此在拖动期间不变，每帧只重排侧栏自己，几千条消息不参与；
      // 松手时 onResizeEnd 摘掉这两样，聊天区按最终宽度重排这一次。
      app.style.paddingLeft = resizeStartWidth + 'px';
      app.classList.add('sidebar-dragging');
      // 已经排好队、马上要跑的那次流式渲染也一起推迟（scheduleRender 的守卫只管新调度
      // 进来的 delta，在途的定时器会照常在拖动中触发一次全量重排）
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; renderPendingResize = true; }
      sidebarResizer.classList.add('dragging');
      document.body.classList.add('sidebar-resizing');
      // 光标与文字选择改由遮罩承担（见 dragShield 注释），避免给 body 加类触发全文档样式重算
      if (dragShield) dragShield.hidden = false;
      // 监听挂在 window 上：拖到列外、甚至拖出窗口也跟得住
      window.addEventListener('pointermove', onResizeMove);
      window.addEventListener('pointerup', onResizeEnd);
      window.addEventListener('pointercancel', onResizeEnd);
      // 拖到一半窗口失焦（alt-tab、弹窗抢焦点）时不会来 pointerup，这里兜底收尾：
      // 否则 sidebar-resizing 会一直挂着，把滚动条同步和吸底一起关掉。
      window.addEventListener('blur', onResizeEnd);
      e.preventDefault();
    });
  }

  function openSidebar() {
    sidebar.classList.add('open');
    sidebarOverlay.hidden = false;
    // 抽屉展开是 0.3s 的位移过渡，等宽度稳定再定位：收着时条目按窄宽换行，
    // 高度和展开后不一样
    setTimeout(scrollActiveSessionIntoView, 350);
  }
  function closeSidebar() {
    sidebar.classList.remove('open');
    sidebarOverlay.hidden = true;
  }

  function canOpenSidebarBySwipe(target) {
    if (!window.matchMedia('(max-width: 768px), (pointer: coarse)').matches) return false;
    if (sidebar.classList.contains('open')) return false;
    if (sessionLoadingOverlay && !sessionLoadingOverlay.hidden) return false;
    if (!chatMain || !target || !chatMain.contains(target)) return false;
    if (!app.hidden && target && target.closest('input, textarea, select, button, .modal-panel, .settings-panel, .option-picker, .cmd-menu')) {
      return false;
    }
    return true;
  }

  function canCloseSidebarBySwipe(target) {
    if (!window.matchMedia('(max-width: 768px), (pointer: coarse)').matches) return false;
    if (!sidebar.classList.contains('open')) return false;
    if (!target) return false;
    return sidebar.contains(target) || target === sidebarOverlay;
  }

  function handleSidebarSwipeStart(e) {
    if (!e.touches || e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (canCloseSidebarBySwipe(e.target)) {
      sidebarSwipe = {
        startX: touch.clientX,
        startY: touch.clientY,
        active: true,
        mode: 'close',
      };
      return;
    }
    if (!canOpenSidebarBySwipe(e.target)) {
      sidebarSwipe = null;
      return;
    }
    sidebarSwipe = {
      startX: touch.clientX,
      startY: touch.clientY,
      active: true,
      mode: 'open',
    };
  }

  function handleSidebarSwipeMove(e) {
    if (!sidebarSwipe?.active || !e.touches || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const deltaX = touch.clientX - sidebarSwipe.startX;
    const deltaY = touch.clientY - sidebarSwipe.startY;
    if (Math.abs(deltaY) > SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT && Math.abs(deltaY) > Math.abs(deltaX)) {
      sidebarSwipe = null;
      return;
    }
    const horizontalIntent = sidebarSwipe.mode === 'open' ? deltaX > 12 : deltaX < -12;
    if (horizontalIntent && Math.abs(deltaY) < SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT) {
      e.preventDefault();
    }
  }

  function handleSidebarSwipeEnd(e) {
    if (!sidebarSwipe?.active) return;
    const touch = e.changedTouches && e.changedTouches[0];
    const endX = touch ? touch.clientX : sidebarSwipe.startX;
    const endY = touch ? touch.clientY : sidebarSwipe.startY;
    const deltaX = endX - sidebarSwipe.startX;
    const deltaY = endY - sidebarSwipe.startY;
    const shouldOpen = sidebarSwipe.mode === 'open' &&
      deltaX >= SIDEBAR_SWIPE_TRIGGER &&
      Math.abs(deltaY) <= SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT;
    const shouldClose = sidebarSwipe.mode === 'close' &&
      deltaX <= -SIDEBAR_SWIPE_TRIGGER &&
      Math.abs(deltaY) <= SIDEBAR_SWIPE_MAX_VERTICAL_DRIFT;
    sidebarSwipe = null;
    if (shouldOpen) {
      openSidebar();
    } else if (shouldClose) {
      closeSidebar();
    }
  }

  // --- Slash Command Menu ---
  function showCmdMenu(filter) {
    const filtered = SLASH_COMMANDS.filter(c =>
      c.cmd.startsWith(filter) || c.desc.includes(filter.slice(1))
    );
    // Exact match first (fixes /mode vs /model ambiguity)
    filtered.sort((a, b) => (b.cmd === filter ? 1 : 0) - (a.cmd === filter ? 1 : 0));
    if (filtered.length === 0) {
      hideCmdMenu();
      return;
    }
    cmdMenuIndex = 0;
    cmdMenu.innerHTML = filtered.map((c, i) =>
      `<div class="cmd-item${i === 0 ? ' active' : ''}" data-cmd="${c.cmd}">
        <span class="cmd-item-cmd">${c.cmd}</span>
        <span class="cmd-item-desc">${c.desc}</span>
      </div>`
    ).join('');
    cmdMenu.hidden = false;

    // Click handlers
    cmdMenu.querySelectorAll('.cmd-item').forEach(el => {
      el.addEventListener('click', () => {
        const cmd = el.dataset.cmd;
        if (cmd === '/model') {
          hideCmdMenu();
          msgInput.value = '';
          showModelPicker();
          return;
        }
        if (cmd === '/effort') {
          hideCmdMenu();
          msgInput.value = '';
          showEffortPicker();
          return;
        }
        if (cmd === '/mode') {
          hideCmdMenu();
          msgInput.value = '';
          showModePicker();
          return;
        }
        msgInput.value = cmd + ' ';
        hideCmdMenu();
        msgInput.focus();
      });
    });
  }

  function hideCmdMenu() {
    cmdMenu.hidden = true;
    cmdMenuIndex = -1;
  }

  function navigateCmdMenu(direction) {
    const items = cmdMenu.querySelectorAll('.cmd-item');
    if (items.length === 0) return;
    items[cmdMenuIndex]?.classList.remove('active');
    cmdMenuIndex = (cmdMenuIndex + direction + items.length) % items.length;
    items[cmdMenuIndex]?.classList.add('active');
  }

  function selectCmdMenuItem() {
    const items = cmdMenu.querySelectorAll('.cmd-item');
    if (cmdMenuIndex >= 0 && items[cmdMenuIndex]) {
      const cmd = items[cmdMenuIndex].dataset.cmd;
      if (cmd === '/model') {
        hideCmdMenu();
        msgInput.value = '';
        showModelPicker();
        return;
      }
      if (cmd === '/effort') {
        hideCmdMenu();
        msgInput.value = '';
        showEffortPicker();
        return;
      }
      if (cmd === '/mode') {
        hideCmdMenu();
        msgInput.value = '';
        showModePicker();
        return;
      }
      msgInput.value = cmd + ' ';
      hideCmdMenu();
      msgInput.focus();
    }
  }

  // --- Option Picker (generic) ---
  function showOptionPicker(title, options, currentValue, onSelect) {
    hideOptionPicker();

    const picker = document.createElement('div');
    picker.className = 'option-picker';
    picker.id = 'option-picker';

    picker.innerHTML = `
      <div class="option-picker-title">${escapeHtml(title)}</div>
      ${options.map(opt => `
        <div class="option-picker-item${opt.value === currentValue ? ' active' : ''}" data-value="${opt.value}">
          <div class="option-picker-item-info">
            <div class="option-picker-item-label">${escapeHtml(opt.label)}</div>
            <div class="option-picker-item-desc">${escapeHtml(opt.desc)}</div>
          </div>
          ${opt.value === currentValue ? '<span class="option-picker-item-check">✓</span>' : ''}
        </div>
      `).join('')}
    `;

    const chatMain = document.querySelector('.chat-main');
    chatMain.appendChild(picker);

	    picker.querySelectorAll('.option-picker-item').forEach(el => {
	      el.addEventListener('click', () => {
	        // Close current picker first so onSelect can safely open a nested picker.
	        const v = el.dataset.value;
	        hideOptionPicker();
	        onSelect(v);
	      });
	    });

    // Close on outside click (delayed to avoid immediate close)
    setTimeout(() => {
      document.addEventListener('click', _pickerOutsideClick);
    }, 0);
    document.addEventListener('keydown', _pickerEscape);
  }

  function hideOptionPicker() {
    const picker = document.getElementById('option-picker');
    if (picker) picker.remove();
    document.removeEventListener('click', _pickerOutsideClick);
    document.removeEventListener('keydown', _pickerEscape);
  }

  function _pickerOutsideClick(e) {
    const picker = document.getElementById('option-picker');
    if (picker && !picker.contains(e.target)) {
      hideOptionPicker();
    }
  }

  function _pickerEscape(e) {
    if (e.key === 'Escape') {
      hideOptionPicker();
    }
  }

	  function showModelPicker() {
	    if (currentAgent === 'codex') {
	      const current = _splitCodexThinkingModel(currentModel || '');
	      const baseOptions = getCodexBaseModelOptions();
	      if (baseOptions.length === 0) {
	        appendSystemMessage('当前 Codex Profile 未配置 /model 候选列表。请先在设置 -> Codex API 配置中填写模型列表，或直接输入 /model <模型名>。');
	        return;
	      }
	      showOptionPicker('选择 Codex 模型', baseOptions, current.base || '', (baseValue) => {
	        const base = String(baseValue || '').trim();
	        // catalog 里每个模型自带支持的 reasoning 档位，按所选模型渲染；拿不到时用通用三档
	        const hit = (modelCatalog?.codexModels || []).find((m) => m && m.value === base);
	        const levels = Array.isArray(hit?.efforts) && hit.efforts.length > 0 ? hit.efforts : null;
	        const thinkingOptions = [
	          {
	            value: '',
	            label: '无 (默认)',
	            desc: hit?.defaultEffort ? `用模型默认 (${hit.defaultEffort})` : '不附加 (level) 后缀',
	          },
	          ...(levels
	            ? levels.map((l) => ({ value: l.value, label: l.value, desc: l.desc || 'thinking 强度' }))
	            : [
	              { value: 'medium', label: 'medium', desc: '中等 thinking' },
	              { value: 'high', label: 'high', desc: '更强 thinking' },
	              { value: 'xhigh', label: 'xhigh', desc: '最强 thinking' },
	            ]),
	        ];
	        showOptionPicker('选择 Thinking 强度', thinkingOptions, current.level || '', (lvl) => {
	          const level = String(lvl || '').trim().toLowerCase();
	          const full = level ? `${base}(${level})` : base;
	          send({ type: 'message', text: `/model ${full}`, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
	        });
	      });
	      return;
	    }
	    if (currentAgent === 'agy') {
	      const options = getAgyModelOptions();
	      if (options.length === 0) {
	        appendSystemMessage('暂未获取到 Antigravity 模型列表，请直接输入 /model <模型名> [effort]。');
	        return;
	      }
	      const currentBase = _splitAgyThinkingModel(currentModel || modelCatalog?.agyDefaultModel || '').base;
	      showOptionPicker('选择 Antigravity 模型', options, currentBase, (value) => {
	        const efforts = getAgyEffortOptions(value);
	        if (efforts.length === 0) {
	          // Orchestrator 这类模型没有档位后缀，直接切模型。
	          send({ type: 'message', text: `/model ${value}`, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
	          return;
	        }
	        const picked = _splitAgyThinkingModel(currentModel).level;
	        const defaultEffort = currentBase === value && picked && efforts.some((e) => e.value === picked)
	          ? picked
	          : 'medium';
	        showOptionPicker('选择思考强度 (effort)', efforts, defaultEffort, (eff) => {
	          send({ type: 'message', text: `/model ${value} ${eff}`, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
	        });
	      });
	      return;
	    }
	    // 先选模型，再选 effort，一次点完两项
	    const claudeOptions = getClaudeModelOptions();
	    if (claudeOptions.length === 0) {
	      appendSystemMessage('当前网关没有可用的 /model 候选模型，请切换网关或检查网关模型列表。');
	      return;
	    }
	    showOptionPicker('选择模型', claudeOptions, currentModel, (value) => {
	      showOptionPicker('选择思考强度 (effort)', getEffortOptions(), currentEffort || 'default', (eff) => {
	        send({ type: 'message', text: `/model ${value} ${eff}`, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
	      });
    });
  }

  function getAgyModelOptions() {
    const families = Array.isArray(modelCatalog?.agyFamilies) ? modelCatalog.agyFamilies : [];
    if (families.length > 0) {
      return families.map((f) => ({
        value: f.value,
        label: f.label || f.value,
        desc: f.desc || 'Antigravity 模型',
      }));
    }
    // 服务端还没下发分类时，按模型 ID 后缀临时归并成基础模型
    const raw = Array.isArray(modelCatalog?.agyModels) ? modelCatalog.agyModels : [];
    const seen = new Set();
    const out = [];
    raw.forEach((item) => {
      const value = item && typeof item === 'object' ? String(item.value || '') : String(item || '');
      if (!value) return;
      const base = _splitAgyThinkingModel(value).base;
      if (seen.has(base)) return;
      seen.add(base);
      out.push({ value: base, label: _agyFamilyLabel(base) || base, desc: 'Antigravity 模型' });
    });
    return out;
  }

  function getAgyEffortOptions(baseModel) {
    const families = Array.isArray(modelCatalog?.agyFamilies) ? modelCatalog.agyFamilies : [];
    const family = families.find((f) => f && f.value === baseModel);
    let levels = family && Array.isArray(family.efforts) ? family.efforts : [];
    if (!family) {
      // 没有分类信息时从完整模型列表里捞同 family 的后缀
      const raw = Array.isArray(modelCatalog?.agyModels) ? modelCatalog.agyModels : [];
      const found = new Set();
      raw.forEach((item) => {
        const value = item && typeof item === 'object' ? String(item.value || '') : String(item || '');
        const spec = _splitAgyThinkingModel(value);
        if (spec.base === baseModel && spec.level) found.add(spec.level);
      });
      levels = AGY_EFFORT_OPTIONS.map((o) => o.value).filter((lvl) => found.has(lvl));
    }
    return levels.map((lvl) => {
      const hit = AGY_EFFORT_OPTIONS.find((o) => o.value === lvl);
      return { value: lvl, label: lvl, desc: hit ? hit.desc : '思考强度' };
    });
  }

  // 模型候选：优先用服务端给的列表（settings.json 的 modelPicker 登记项，或网关全量），
  // 拿不到时回落到内置别名。别名排在前面（稳定、跟随配置切换），后面是具体模型名。
  function getClaudeModelOptions() {
    if (!modelCatalog) return MODEL_OPTIONS;
    const ids = Array.isArray(modelCatalog.models) ? modelCatalog.models : [];
    const aliases = Array.isArray(modelCatalog.aliases) ? modelCatalog.aliases : [];
    // 服务端给了槽位真实模型名时按它显示，与终端 /model 一致；否则沿用内置的 Opus/Sonnet/Haiku
    const aliasModels = modelCatalog.aliasModels || {};
    const opts = aliases.map((a) => {
      const hit = MODEL_OPTIONS.find((o) => o.value === a);
      return {
        value: a,
        label: aliasModels[a] || (hit ? hit.label : a),
        desc: aliasModels[a] ? `${a} 槽位` : (hit ? hit.desc : '内置别名'),
      };
    });
    ids.forEach((item) => {
      // 服务端给的可能是字符串（网关模型名）或带 label/desc 的对象（settings.json 登记项）
      if (item && typeof item === 'object') {
        opts.push({ value: item.value, label: item.label || item.value, desc: item.desc || '' });
        return;
      }
      const id = String(item);
      opts.push({
        value: id,
        label: id,
        desc: id.startsWith('claude-') ? 'Claude 原生模型' : '网关其他模型（经网关转换）',
      });
    });
    return opts;
  }

  // effort 候选：服务端给的是 claude --help 里的权威列表，首项固定为「默认」
  function getEffortOptions() {
    const levels = Array.isArray(modelCatalog?.efforts) ? modelCatalog.efforts : [];
    if (levels.length === 0) return EFFORT_OPTIONS;
    return [EFFORT_OPTIONS[0], ...levels.map((l) => {
      const hit = EFFORT_OPTIONS.find((o) => o.value === l);
      return { value: l, label: l, desc: hit ? hit.desc : '思考强度' };
    })];
  }

  function showEffortPicker() {
    if (currentAgent === 'codex') {
      appendSystemMessage('Codex 的思考强度随模型一起设定（形如 gpt-5.5(high)），请使用 /model 选择。');
      return;
    }
    if (currentAgent === 'agy') {
      const currentBase = _splitAgyThinkingModel(currentModel || modelCatalog?.agyDefaultModel || '').base;
      const efforts = getAgyEffortOptions(currentBase);
      if (efforts.length === 0) {
        appendSystemMessage('当前 Antigravity 模型没有可切换的思考强度，请使用 /model 选择带档位的模型。');
        return;
      }
      const picked = _splitAgyThinkingModel(currentModel).level
        || String(currentEffort || '').trim()
        || 'medium';
      showOptionPicker('选择思考强度 (effort)', efforts, picked, (eff) => {
        send({ type: 'message', text: `/effort ${eff}`, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
      });
      return;
    }
    showOptionPicker('选择思考强度 (effort)', getEffortOptions(), currentEffort || 'default', (eff) => {
      send({ type: 'message', text: `/effort ${eff}`, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
    });
  }

  function showModePicker() {
    showOptionPicker('选择权限模式', MODE_PICKER_OPTIONS, currentMode, (value) => {
      currentMode = value;
      modeSelect.value = currentMode;
      localStorage.setItem(getAgentModeStorageKey(currentAgent), currentMode);
      if (currentSessionId) {
        send({ type: 'set_mode', sessionId: currentSessionId, mode: currentMode });
      }
    });
  }

  // --- Send Message ---
  // 历史提问的重发只追加一轮，不截断、不修改已有对话。历史附件仍在有效期内时复用，
  // 过期附件跳过并提示；输入框草稿和待发送附件保持不变。
  function resendUserMessage(text, attachments) {
    const rawText = typeof text === 'string' ? text : '';
    const normalizedText = rawText.trim();
    const sourceAttachments = Array.isArray(attachments) ? attachments : [];
    const reusableAttachments = sourceAttachments
      .filter((attachment) => attachment?.id && attachment.storageState !== 'expired')
      .map((attachment) => ({ ...attachment, reuse: true }));
    const skippedAttachmentCount = sourceAttachments.length - reusableAttachments.length;

    if (!normalizedText && reusableAttachments.length === 0) {
      appendError(skippedAttachmentCount > 0
        ? '原消息中的图片已过期，没有可重发的内容。'
        : '这条消息没有可重发的内容。');
      return;
    }
    if (isBlockingSessionLoad()) return;
    if (!isWsConnected()) {
      showConnBanner();
      return;
    }
    if (!currentSessionId) {
      appendError('当前会话尚未创建，请稍后再试。');
      return;
    }

    pushPromptHistory(normalizedText);
    if (isGenerating || currentSessionRunning) {
      if (!enqueueMessage(rawText, reusableAttachments, currentMode, currentAgent)) return;
      if (skippedAttachmentCount > 0) {
        appendSystemMessage(`原消息中的 ${skippedAttachmentCount} 张图片已过期，本次仅重发可用内容。`);
      }
      return;
    }

    if (skippedAttachmentCount > 0) {
      appendSystemMessage(`原消息中的 ${skippedAttachmentCount} 张图片已过期，本次仅重发可用内容。`);
    }
    const welcome = messagesDiv.querySelector('.welcome-msg');
    if (welcome) welcome.remove();
    virtAppendEls([createMsgElement('user', rawText, reusableAttachments, Date.now())]);
    scrollToBottom(true);
    pendingClaudeRecoveryUi = {
      sessionId: currentSessionId,
      text: rawText,
      attachments: reusableAttachments.map((attachment) => ({ ...attachment })),
    };
    // 重发同样要带 requestId：服务端忙时回执同一个 id，前端只撤销这次没跑起来
    // 的请求；否则页面上会留下一个停不掉的假生成态。
    const requestId = newClientRequestId();
    activeTurnRequestId = requestId;
    localPendingRequestId = requestId;
    localPendingRequestSessionId = currentSessionId || '';
    activeTurnContext = {
      requestId,
      sessionId: currentSessionId,
      text: rawText,
      attachments: reusableAttachments.map((attachment) => ({ ...attachment })),
      mode: currentMode,
      agent: currentAgent,
      source: 'resend',
    };
    send({
      type: 'message',
      text: rawText,
      attachments: reusableAttachments,
      sessionId: currentSessionId,
      mode: currentMode,
      agent: currentAgent,
      requestId,
    });
    startGenerating();
  }

  // 不变量：空文本+无附件、会话加载阻塞时立即返回；生成中改为加入待发送队列；
  // 未连接时立即返回并显示断线状态条（不清空输入框、不渲染气泡、不进入生成态，
  // 避免 WS 断线窗口内发送被静默丢弃、重连快照又冲掉本地气泡）。
  // /goal 在此走普通消息路径；Codex 会由服务端转换为目标提示。
  function sendMessage() {
    const text = msgInput.value.trim();
    if ((!text && pendingAttachments.length === 0) || isBlockingSessionLoad()) return;
    if (!isWsConnected()) {
      showConnBanner();
      return;
    }
    if (isGenerating) {
      if (text.startsWith('/')) {
        appendError('当前任务运行中，斜杠命令暂不支持加入队列，请等待完成后再发送。');
        return;
      }
      hideCmdMenu();
      hideOptionPicker();
      pushPromptHistory(text);
      enqueueComposerMessage(text);
      return;
    }
    hideCmdMenu();
    hideOptionPicker();
    pushPromptHistory(text);

    // B+: /goal awareness (set/clear/status) + /clear resets goal state for this session
    const goalCmd = classifyGoalCommand(text);
    if (goalCmd === 'set') {
      const newState = { active: true, turns: 0, lastFeedback: '等待首次评估…', optimistic: true };
      if (currentSessionId) {
        setGoalState(currentSessionId, newState);
      } else {
        pendingGoalForNewSession = newState;
      }
      updateGoalBar();
    } else if (goalCmd === 'clear' && currentSessionId) {
      const gs = sessionGoalState.get(currentSessionId);
      if (gs) {
        gs.lastFeedback = '清除中…';
        updateGoalBar();
      }
    }
    if (/^\/clear\s*$/i.test(text) && currentSessionId && pendingAttachments.length === 0) {
      sessionGoalState.delete(currentSessionId);
      pendingGoalForNewSession = null;
      pendingGoalRequestId = null;
      updateGoalBar();
    }

    // Slash commands: don't show as user bubble.
    // /goal carries the user's real intent and falls through to the normal message path.
    // Claude receives its native command; Codex receives a compatible goal-creation prompt.
    if (text.startsWith('/') && !/^\/goal(?:\s|$)/i.test(text)) {
      if (pendingAttachments.length > 0) {
        appendError('命令消息暂不支持附带图片，请先移除图片或发送普通消息。');
        return;
      }
      // /model without argument → show interactive picker
      if (text === '/model' || text === '/model ') {
        showModelPicker();
        msgInput.value = '';
        clearComposerDraft();
        autoResize();
        return;
      }
      // /effort without argument → show interactive picker
      if (text === '/effort' || text === '/effort ') {
        showEffortPicker();
        msgInput.value = '';
        clearComposerDraft();
        autoResize();
        return;
      }
      // /mode without argument → show interactive picker
      if (text === '/mode' || text === '/mode ') {
        showModePicker();
        msgInput.value = '';
        clearComposerDraft();
        autoResize();
        return;
      }
      // 带任务指令的命令（/github /cf /ssh /loop）渲染用户气泡留痕（与 /goal 一致）；
      // 命令后跟用户具体任务，不显示会造成回看时理解困难。纯命令（/clear /compact 等）保持不显示。
      if (/^\/(?:github|cf|ssh|loop)(?:\s|$)/i.test(text)) {
        const cmdWelcome = messagesDiv.querySelector('.welcome-msg');
        if (cmdWelcome) cmdWelcome.remove();
        virtAppendEls([createMsgElement('user', text, [], Date.now())]);
        scrollToBottom(true);
      }
      send({ type: 'message', text, sessionId: currentSessionId, mode: currentMode, agent: currentAgent });
      msgInput.value = '';
      clearComposerDraft();
      autoResize();
      return;
    }

    // Regular message
    const welcome = messagesDiv.querySelector('.welcome-msg');
    if (welcome) welcome.remove();
    const attachments = pendingAttachments.map((attachment) => ({ ...attachment }));
    virtAppendEls([createMsgElement('user', text, attachments, Date.now())]);
    scrollToBottom(true);

    pendingClaudeRecoveryUi = { sessionId: currentSessionId, text, attachments: attachments.map((attachment) => ({ ...attachment })) };
    // 欢迎页首条消息：登记这次创建请求；session_info 带回同一个 id 时才接收队列与 Goal。
    let requestId = '';
    if (!currentSessionId) {
      requestId = registerPendingCreationRequest(currentAgent, { queueOwned: true });
      if (pendingGoalForNewSession) pendingGoalRequestId = requestId;
    } else {
      // 已有会话也带 requestId：服务端忙时回执同一个 id，前端据此只撤销这次没跑起来的
      // 请求，不误伤同会话里真正在跑的另一轮。
      requestId = newClientRequestId();
    }
    activeTurnRequestId = requestId;
    localPendingRequestId = requestId;
    localPendingRequestSessionId = currentSessionId || '';
    activeTurnContext = {
      requestId,
      sessionId: currentSessionId,
      text,
      attachments: attachments.map((attachment) => ({ ...attachment })),
      mode: currentMode,
      agent: currentAgent,
      source: 'composer',
    };
    send({ type: 'message', text, attachments, sessionId: currentSessionId, mode: currentMode, agent: currentAgent, requestId: requestId || undefined });
    msgInput.value = '';
    clearComposerDraft();
    pendingAttachments = [];
    renderPendingAttachments();
    autoResize();
    startGenerating();
  }

  // 切会话时按该会话的历史重建：来源是已渲染的用户消息，
  // 带 kind 的（local-command 卡片等）不是用户手敲的内容，排除。
  function rebuildPromptHistory(messages) {
    promptHistory = [];
    for (const m of messages || []) {
      if (m.role !== 'user' || m.kind) continue;
      const text = typeof m.content === 'string' ? m.content.trim() : '';
      if (text) promptHistory.push(text);
    }
    if (promptHistory.length > PROMPT_HISTORY_CAP) {
      promptHistory = promptHistory.slice(-PROMPT_HISTORY_CAP);
    }
    promptHistoryIndex = -1;
  }

  function pushPromptHistory(text) {
    if (!text) return;
    if (promptHistory[promptHistory.length - 1] !== text) promptHistory.push(text);
    if (promptHistory.length > PROMPT_HISTORY_CAP) promptHistory.shift();
    promptHistoryIndex = -1;
  }

  // step: -1 往更早，1 往更新。返回是否接管了这次按键。
  function recallPrompt(step) {
    if (promptHistory.length === 0) return false;
    if (promptHistoryIndex < 0) {
      if (step > 0) return false;
      promptHistoryIndex = promptHistory.length - 1;
    } else {
      const next = promptHistoryIndex + step;
      if (next < 0) return true;                 // 已到最早，停住不再往上
      if (next >= promptHistory.length) {        // 翻回最新之后 → 清空并退出回溯
        promptHistoryIndex = -1;
        msgInput.value = '';
        autoResize();
        syncComposerAction();
        return true;
      }
      promptHistoryIndex = next;
    }
    msgInput.value = promptHistory[promptHistoryIndex];
    autoResize();
    syncComposerAction();
    const end = msgInput.value.length;
    msgInput.setSelectionRange(end, end);
    return true;
  }

  function autoResize() {
    msgInput.style.height = 'auto';
    const max = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--input-max-height')) || 200;
    msgInput.style.height = Math.min(msgInput.scrollHeight, max) + 'px';
  }

  function isMobileInputMode() {
    return window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
  }

  // --- Event Listeners ---
  loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const pw = loginPassword.value;
    if (!pw) return;
    loginError.hidden = true;
    loginPasswordValue = pw;
    send({ type: 'auth', password: pw });
    // Request notification permission on first user interaction
    requestNotificationPermission();
  });

  menuBtn.addEventListener('click', () => {
    // 桌面端 ☰ 只有侧栏收起时才露出，点它就是把会话列表展开回来；
    // 移动端它仍然是抽屉开关。断点和 CSS 里的 769px 保持一致。
    if (window.matchMedia('(min-width: 769px)').matches) {
      setSidebarCollapsed(false);
      // 收起时列表宽度为 0，条目换行后的高度与展开后不同，等过渡结束再定位
      setTimeout(scrollActiveSessionIntoView, 350);
      return;
    }
    sidebar.classList.contains('open') ? closeSidebar() : openSidebar();
  });

  if (sidebarCollapseBtn) {
    sidebarCollapseBtn.addEventListener('click', () => setSidebarCollapsed(true));
  }

  sidebarOverlay.addEventListener('click', closeSidebar);
  document.addEventListener('touchstart', handleSidebarSwipeStart, { passive: true });
  document.addEventListener('touchmove', handleSidebarSwipeMove, { passive: false });
  document.addEventListener('touchend', handleSidebarSwipeEnd, { passive: true });
  document.addEventListener('touchcancel', () => { sidebarSwipe = null; }, { passive: true });

  if (chatAgentBtn && chatAgentMenu) {
    chatAgentBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleAgentMenu();
    });
    chatAgentMenu.querySelectorAll('.chat-agent-option').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAgentMenu();
        const targetAgent = normalizeAgent(btn.dataset.agent);
        if (targetAgent === currentAgent) return;
        syncViewForAgent(targetAgent, { preserveCurrent: false, loadLast: true });
      });
    });
  }

  if (chatGateway && chatGatewayMenu) {
    chatGateway.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleGatewayMenu();
    });
    chatGatewayMenu.querySelectorAll('[data-gateway]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeGatewayMenu();
        // 菜单里标 active 的那项就是当前生效值，点它等于没点
        if (!currentSessionId || btn.classList.contains('active')) return;
        send({ type: 'set_session_gateway', sessionId: currentSessionId, gateway: btn.dataset.gateway });
      });
    });
  }

  if (llmproxyUsageRefresh) {
    llmproxyUsageRefresh.addEventListener('click', () => {
      if (!isWsConnected()) return;
      llmproxyUsageRefresh.disabled = true;
      send({ type: 'get_llmproxy_usage', force: true });
    });
  }

  if (apirouterUsageRefresh) {
    apirouterUsageRefresh.addEventListener('click', () => {
      if (!isWsConnected()) return;
      apirouterUsageRefresh.disabled = true;
      send({ type: 'get_apirouter_usage', force: true });
    });
  }

  setInterval(() => {
    if (!isWsConnected()) return;
    send({ type: 'get_llmproxy_usage' });
    send({ type: 'get_apirouter_usage' });
  }, LLMPROXY_USAGE_REFRESH_INTERVAL);

  if (llmproxyUsageMeter) {
    // pointerdown 阻止聚焦，避免胶囊出现文本插入光标；悬浮框固定改由 click 控制。
    llmproxyUsageMeter.addEventListener('pointerdown', (event) => event.preventDefault());
  }
  if (apirouterUsageMeter) {
    apirouterUsageMeter.addEventListener('pointerdown', (event) => event.preventDefault());
  }

  // 左键点击胶囊固定悬浮框；点击胶囊外的任意区域（含另一个胶囊）取消。
  document.addEventListener('click', (event) => {
    const current = event.target instanceof Element ? event.target.closest('.llmproxy-usage') : null;
    document.querySelectorAll('.llmproxy-usage.pinned').forEach((el) => {
      if (el !== current) el.classList.remove('pinned');
    });
    if (current) current.classList.add('pinned');
  }, true);

  // Split new-chat button
  newChatBtn.addEventListener('click', () => showNewSessionModal());
  newChatArrow.addEventListener('click', (e) => {
    e.stopPropagation();
    newChatDropdown.hidden = !newChatDropdown.hidden;
  });
  importSessionBtn.addEventListener('click', () => {
    newChatDropdown.hidden = true;
    if (currentAgent === 'codex') {
      showImportCodexSessionModal();
    } else if (currentAgent === 'agy') {
      showToast('暂不支持导入本地 Antigravity 会话');
    } else {
      showImportSessionModal();
    }
  });
  sessionOverviewBtn?.addEventListener('click', () => {
    newChatDropdown.hidden = true;
    openSessionOverview();
  });
  $('#session-overview-close')?.addEventListener('click', closeSessionOverview);
  sessionOverviewTitleAuditBtn?.addEventListener('click', openSessionTitleAudit);
  sessionTitleAuditClose?.addEventListener('click', () => closeSessionTitleAudit());
  sessionTitleAuditCancel?.addEventListener('click', () => closeSessionTitleAudit());
  sessionTitleAuditApply?.addEventListener('click', applySelectedSessionTitles);
  sessionTitleAudit?.addEventListener('click', (e) => {
    if (e.target === sessionTitleAudit) closeSessionTitleAudit();
  });
  sessionTitleAuditList?.addEventListener('input', (e) => {
    const input = e.target.closest('[data-title-audit-input]');
    if (!input) return;
    const item = input.closest('[data-title-audit-id]');
    const checkbox = item?.querySelector('[data-title-audit-select]');
    if (checkbox && !checkbox.disabled) {
      checkbox.checked = !!input.value.trim() && input.value.trim() !== (item.dataset.titleAuditOld || '');
    }
    updateSessionTitleAuditApplyState();
  });
  sessionTitleAuditList?.addEventListener('change', (e) => {
    if (e.target.closest('[data-title-audit-select]')) updateSessionTitleAuditApplyState();
  });
  sessionOverviewSearch?.addEventListener('input', () => {
    sessionOverviewQuery = sessionOverviewSearch.value;
    if (sessionOverviewBodySearch) scheduleSessionOverviewBodySearch();
    renderSessionOverview();
  });
  sessionOverviewBodyToggle?.addEventListener('click', () => {
    sessionOverviewBodySearch = !sessionOverviewBodySearch;
    if (sessionOverviewBodySearch) scheduleSessionOverviewBodySearch();
    else clearSessionOverviewBodySearch();
    renderSessionOverview();
    sessionOverviewSearch?.focus();
  });
  sessionOverviewRegexToggle?.addEventListener('click', () => {
    sessionOverviewRegex = !sessionOverviewRegex;
    if (sessionOverviewBodySearch) scheduleSessionOverviewBodySearch();
    renderSessionOverview();
    sessionOverviewSearch?.focus();
  });
  document.querySelectorAll('[data-overview-agent]').forEach((button) => {
    button.addEventListener('click', () => {
      sessionOverviewAgent = button.dataset.overviewAgent || 'all';
      renderSessionOverview();
    });
  });
  document.querySelectorAll('[data-overview-status]').forEach((button) => {
    button.addEventListener('click', () => {
      sessionOverviewStatus = button.dataset.overviewStatus || 'all';
      renderSessionOverview();
    });
  });
  sessionOverviewList?.addEventListener('click', (e) => {
    const groupToggle = e.target.closest('[data-overview-group-toggle]');
    if (groupToggle) {
      toggleSessionOverviewGroupCollapse(groupToggle);
      return;
    }
    const favoriteButton = e.target.closest('[data-overview-favorite-id]');
    if (favoriteButton) {
      toggleSessionOverviewFavorite(favoriteButton.dataset.overviewFavoriteId);
      return;
    }
    const clearButton = e.target.closest('[data-overview-clear]');
    if (clearButton) {
      sessionOverviewAgent = 'all';
      sessionOverviewStatus = 'all';
      sessionOverviewQuery = '';
      sessionOverviewRegex = false;
      sessionOverviewBodySearch = false;
      clearSessionOverviewBodySearch();
      if (sessionOverviewSearch) sessionOverviewSearch.value = '';
      renderSessionOverview();
      sessionOverviewSearch?.focus();
      return;
    }
    const sessionButton = e.target.closest('[data-overview-session-id]');
    if (sessionButton) openSessionFromOverview(sessionButton.dataset.overviewSessionId);
  });
  sessionOverviewFocus?.addEventListener('click', (e) => {
    const sessionButton = e.target.closest('[data-overview-session-id]');
    if (sessionButton) openSessionFromOverview(sessionButton.dataset.overviewSessionId);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sessionTitleAudit && !sessionTitleAudit.hidden) {
      e.preventDefault();
      closeSessionTitleAudit();
    } else if (e.key === 'Escape' && sessionOverviewOpen) {
      e.preventDefault();
      closeSessionOverview();
    }
  });
  window.addEventListener('popstate', (event) => {
    if (isSessionTitleAuditHistoryState(event.state)) {
      if (!sessionOverviewOpen) openSessionOverview({ fromHistory: true });
      openSessionTitleAudit({ fromHistory: true });
    } else if (isSessionOverviewHistoryState(event.state)) {
      if (sessionTitleAudit && !sessionTitleAudit.hidden) {
        closeSessionTitleAudit({ fromHistory: true, restoreFocus: false });
      }
      openSessionOverview({ fromHistory: true });
    } else if (sessionOverviewOpen) {
      closeSessionOverview({ fromHistory: true });
    }
    const sessionId = getHistorySessionId(event.state);
    if (sessionId && sessionId !== currentSessionId) {
      openSession(sessionId, { fromHistory: true });
    }
  });
  document.addEventListener('click', (e) => {
    if (!newChatDropdown.hidden &&
        !newChatDropdown.contains(e.target) &&
        e.target !== newChatArrow) {
      newChatDropdown.hidden = true;
    }
    if (chatAgentMenu && !chatAgentMenu.hidden &&
        !chatAgentMenu.contains(e.target) &&
        e.target !== chatAgentBtn) {
      closeAgentMenu();
    }
    if (chatGatewayMenu && !chatGatewayMenu.hidden &&
        !chatGatewayMenu.contains(e.target) &&
        e.target !== chatGateway) {
      closeGatewayMenu();
    }
  });
  sendBtn.addEventListener('click', sendMessage);
  abortBtn.addEventListener('click', () => {
    pauseActiveMessageQueue('已停止当前任务，队列已暂停');
    send({ type: 'abort' });
  });
  // B+: goal status bar's own stop button — same semantics as abort, but also nudges UI
  const goalStopBtn = document.getElementById('goal-status-stop');
  if (goalStopBtn) {
    goalStopBtn.addEventListener('click', () => {
      if (currentSessionId) {
        const gs = sessionGoalState.get(currentSessionId);
        if (gs) {
          gs.lastFeedback = '停止中…';
          updateGoalBar();
        }
      }
      pauseActiveMessageQueue('Goal 已停止，队列已暂停');
      send({ type: 'abort' });
    });
  }
  if (attachBtn && imageUploadInput) {
    attachBtn.addEventListener('click', () => imageUploadInput.click());
    imageUploadInput.addEventListener('change', () => {
      handleSelectedImageFiles(imageUploadInput.files);
    });
  }
  if (inputWrapper) {
    inputWrapper.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      inputWrapper.classList.add('drag-active');
    });
    inputWrapper.addEventListener('dragleave', (e) => {
      if (e.target === inputWrapper) inputWrapper.classList.remove('drag-active');
    });
    inputWrapper.addEventListener('drop', (e) => {
      e.preventDefault();
      inputWrapper.classList.remove('drag-active');
      handleSelectedImageFiles(e.dataTransfer?.files);
    });
  }

  // 模型徽标：点开的选择器与 /model 命令同一个
  if (chatModelState) {
    chatModelState.addEventListener('click', (e) => {
      e.stopPropagation();
      showModelPicker();
    });
  }

  // Mode selector
  modeSelect.value = currentMode;
  modeSelect.addEventListener('change', () => {
    currentMode = modeSelect.value;
    localStorage.setItem(getAgentModeStorageKey(currentAgent), currentMode);
    if (currentSessionId) {
      send({ type: 'set_mode', sessionId: currentSessionId, mode: currentMode });
    }
    if (currentMode === 'default') {
      appendSystemMessage('⚠ 由于项目设计与 CLI 原生逻辑不同，默认模式的授权申请功能暂未实现，建议搭配 Plan 或 YOLO 模式使用。');
    }
  });

  msgInput.addEventListener('input', () => {
    autoResize();
    syncComposerAction();
    scheduleComposerDraftSave();
    promptHistoryIndex = -1;   // 用户一改动内容就退出历史回溯
    const val = msgInput.value;
    // Show slash command menu
    if (val.startsWith('/') && !val.includes('\n')) {
      showCmdMenu(val);
    } else {
      hideCmdMenu();
    }
  });

  msgInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    // Command menu navigation
    if (!cmdMenu.hidden) {
      if (e.key === 'ArrowDown') { e.preventDefault(); navigateCmdMenu(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); navigateCmdMenu(-1); return; }
      if (e.key === 'Tab') { e.preventDefault(); selectCmdMenuItem(); return; }
      if (e.key === 'Escape') { hideCmdMenu(); return; }
    }
    // 历史回溯：输入框为空时 ↑ 调出上一条发过的内容；已在回溯态且光标仍在末尾时继续翻。
    // 光标离开末尾、出现选区或用户改动内容后，↑/↓ 交还输入框的原始光标移动行为。
    const caretAtEnd = msgInput.selectionStart === msgInput.selectionEnd
      && msgInput.selectionStart === msgInput.value.length;
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown')
        && ((promptHistoryIndex >= 0 && caretAtEnd)
          || (e.key === 'ArrowUp' && !msgInput.value))
        && recallPrompt(e.key === 'ArrowUp' ? -1 : 1)) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && !cmdMenu.hidden && !e.shiftKey) {
      e.preventDefault();
      selectCmdMenuItem();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      if (isMobileInputMode()) {
        return;
      }

      if (sendShortcut === 'ctrl-enter' && !(e.ctrlKey || e.metaKey)) return;

      e.preventDefault();
      sendMessage();
    }
  });

  msgInput.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const files = items
      .filter((item) => item.kind === 'file' && /^image\//.test(item.type || ''))
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (files.length > 0) {
      e.preventDefault();
      handleSelectedImageFiles(files);
    }
  });

  window.addEventListener('pagehide', () => saveComposerDraft());

  // Close cmd menu on outside click
  document.addEventListener('click', (e) => {
    if (!cmdMenu.contains(e.target) && e.target !== msgInput) {
      hideCmdMenu();
    }
  });

  // --- Toast Notification ---
  function showToast(text, sessionId) {
    const toast = document.createElement('div');
    toast.className = 'toast-notification';
    toast.textContent = text;
    if (sessionId) {
      toast.style.cursor = 'pointer';
      toast.addEventListener('click', () => {
        openSession(sessionId, { recordHistory: true });
        toast.remove();
      });
    }
    document.body.appendChild(toast);
    setTimeout(() => toast.classList.add('show'), 10);
    setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 300);
    }, 5000);
  }

  // --- Browser Notification (via Service Worker for mobile) ---
  function showBrowserNotification(title) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then((reg) => {
        reg.showNotification('CC-Web', {
          body: `「${title}」任务完成`,
          tag: 'cc-web-task',
          renotify: true,
        });
      }).catch(() => {});
    }
  }

  function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  // --- Settings Panel ---
  let _onNotifyConfig = null;
  let _onNotifyTestResult = null;
  let _onModelConfig = null;
  let _onCodexConfig = null;
  let _onFetchModelsResult = null;
  let _onCodexSessions = null;
  let _onClaudeLocalConfig = null;
  let _onCodexLocalConfig = null;
  let _onDevConfig = null;

  const settingsBtn = $('#settings-btn');

  const PROVIDER_OPTIONS = [
    { value: 'off', label: '关闭' },
    { value: 'pushplus', label: 'PushPlus' },
    { value: 'telegram', label: 'Telegram' },
    { value: 'serverchan', label: 'Server酱' },
    { value: 'feishu', label: '飞书机器人' },
    { value: 'dingtalk', label: '钉钉机器人' },
    { value: 'qqbot', label: 'QQ（Qmsg）' },
  ];

  function buildNotifyFieldsHtml(config, provider) {
    if (provider === 'pushplus') {
      return `
        <div class="settings-field">
          <label>Token</label>
          <input type="text" id="notify-pushplus-token" placeholder="PushPlus Token" value="${escapeHtml(config?.pushplus?.token || '')}">
        </div>
      `;
    }
    if (provider === 'telegram') {
      return `
        <div class="settings-field">
          <label>Bot Token</label>
          <input type="text" id="notify-tg-bottoken" placeholder="123456:ABC-DEF..." value="${escapeHtml(config?.telegram?.botToken || '')}">
        </div>
        <div class="settings-field">
          <label>Chat ID</label>
          <input type="text" id="notify-tg-chatid" placeholder="Chat ID" value="${escapeHtml(config?.telegram?.chatId || '')}">
        </div>
      `;
    }
    if (provider === 'serverchan') {
      return `
        <div class="settings-field">
          <label>SendKey</label>
          <input type="text" id="notify-sc-sendkey" placeholder="Server酱 SendKey" value="${escapeHtml(config?.serverchan?.sendKey || '')}">
        </div>
      `;
    }
    if (provider === 'feishu') {
      return `
        <div class="settings-field">
          <label>Webhook 地址</label>
          <input type="text" id="notify-feishu-webhook" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/xxx" value="${escapeHtml(config?.feishu?.webhook || '')}">
        </div>
      `;
    }
    if (provider === 'dingtalk') {
      return `
        <div class="settings-field">
          <label>Webhook 地址</label>
          <input type="text" id="notify-dingtalk-webhook" placeholder="https://oapi.dingtalk.com/robot/send?access_token=xxx" value="${escapeHtml(config?.dingtalk?.webhook || '')}">
        </div>
        <div class="settings-field" style="flex-direction:row;align-items:center;gap:10px">
          <label style="margin:0;flex:1">发送时 @所有人</label>
          <input type="checkbox" id="notify-dingtalk-atall" ${config?.dingtalk?.atAll ? 'checked' : ''} style="width:auto;margin:0">
        </div>
      `;
    }
    if (provider === 'qqbot') {
      return `
        <div class="settings-field">
          <label>Qmsg Key</label>
          <input type="text" id="notify-qmsg-key" placeholder="Qmsg 推送 Key" value="${escapeHtml(config?.qqbot?.qmsgKey || '')}">
        </div>
      `;
    }
    return '';
  }

  function buildAgentContextCard(agent, title, copy) {
    const label = AGENT_LABELS[normalizeAgent(agent)] || AGENT_LABELS.claude;
    return `
      <div class="agent-context-card">
        <div class="agent-context-kicker">${escapeHtml(label)}</div>
        ${title ? `<div class="agent-context-title">${escapeHtml(title)}</div>` : ''}
        ${copy ? `<div class="agent-context-copy">${escapeHtml(copy)}</div>` : ''}
      </div>
    `;
  }

  function renderNotifyFields(fieldsDiv, config, provider) {
    fieldsDiv.innerHTML = buildNotifyFieldsHtml(config, provider);
  }

  function collectNotifyConfigFromPanel(panel, currentConfig, provider) {
    const pp = panel.querySelector('#notify-pushplus-token');
    const tgBot = panel.querySelector('#notify-tg-bottoken');
    const tgChat = panel.querySelector('#notify-tg-chatid');
    const sc = panel.querySelector('#notify-sc-sendkey');
    const feishuWh = panel.querySelector('#notify-feishu-webhook');
    const dingWh = panel.querySelector('#notify-dingtalk-webhook');
    const dingAtAll = panel.querySelector('#notify-dingtalk-atall');
    const qmsgKey = panel.querySelector('#notify-qmsg-key');
    // Summary config
    const summaryEnabled = panel.querySelector('#notify-summary-enabled');
    const summaryTrigger = panel.querySelector('#notify-summary-trigger');
    const summarySource = panel.querySelector('#notify-summary-source');
    const summaryApiBase = panel.querySelector('#notify-summary-apibase');
    const summaryApiKey = panel.querySelector('#notify-summary-apikey');
    const summaryModel = panel.querySelector('#notify-summary-model');
    const autoTitle = panel.querySelector('#notify-auto-title');
    const cs = currentConfig?.summary || {};
    return {
      provider,
      pushplus: { token: pp ? pp.value.trim() : (currentConfig?.pushplus?.token || '') },
      telegram: {
        botToken: tgBot ? tgBot.value.trim() : (currentConfig?.telegram?.botToken || ''),
        chatId: tgChat ? tgChat.value.trim() : (currentConfig?.telegram?.chatId || ''),
      },
      serverchan: { sendKey: sc ? sc.value.trim() : (currentConfig?.serverchan?.sendKey || '') },
      feishu: { webhook: feishuWh ? feishuWh.value.trim() : (currentConfig?.feishu?.webhook || '') },
      dingtalk: {
        webhook: dingWh ? dingWh.value.trim() : (currentConfig?.dingtalk?.webhook || ''),
        atAll: dingAtAll ? dingAtAll.checked : !!currentConfig?.dingtalk?.atAll,
      },
      qqbot: { qmsgKey: qmsgKey ? qmsgKey.value.trim() : (currentConfig?.qqbot?.qmsgKey || '') },
      summary: {
        enabled: summaryEnabled ? summaryEnabled.checked : !!cs.enabled,
        trigger: summaryTrigger ? summaryTrigger.value : (cs.trigger || 'background'),
        apiSource: summarySource ? summarySource.value : (cs.apiSource || 'claude'),
        apiBase: summaryApiBase ? summaryApiBase.value.trim() : (cs.apiBase || ''),
        apiKey: summaryApiKey ? summaryApiKey.value.trim() : (cs.apiKey || ''),
        model: summaryModel ? summaryModel.value.trim() : (cs.model || ''),
        autoTitle: autoTitle ? autoTitle.checked : !!cs.autoTitle,
      },
    };
  }

  function buildSummarySettingsHtml(config) {
    const s = config?.summary || {};
    const enabled = !!s.enabled;
    const trigger = s.trigger || 'background';
    const src = s.apiSource || 'claude';
    const customVisible = src === 'custom' ? '' : 'display:none';
    return `
      <div class="settings-divider"></div>
      <div class="settings-section-title">通知摘要</div>
      <div class="settings-field" style="flex-direction:row;align-items:center;gap:10px">
        <label style="margin:0;flex:1">启用 AI 摘要</label>
        <input type="checkbox" id="notify-summary-enabled" ${enabled ? 'checked' : ''} style="width:auto;margin:0">
      </div>
      <div id="notify-summary-options" style="${enabled ? '' : 'display:none'}">
        <div class="settings-field">
          <label>推送时机</label>
          <select class="settings-select" id="notify-summary-trigger">
            <option value="background" ${trigger === 'background' ? 'selected' : ''}>仅后台任务</option>
            <option value="always" ${trigger === 'always' ? 'selected' : ''}>所有任务</option>
          </select>
        </div>
        <div class="settings-field">
          <label>摘要 API 来源</label>
          <select class="settings-select" id="notify-summary-source">
            <option value="claude" ${src === 'claude' ? 'selected' : ''}>Claude 活跃模板</option>
            <option value="codex" ${src === 'codex' ? 'selected' : ''}>Codex 活跃 Profile</option>
            <option value="custom" ${src === 'custom' ? 'selected' : ''}>独立配置</option>
          </select>
        </div>
        <div id="notify-summary-custom" style="${customVisible}">
          <div class="settings-field">
            <label>API Base URL</label>
            <input type="text" id="notify-summary-apibase" placeholder="https://api.example.com" value="${escapeHtml(s.apiBase || '')}">
          </div>
          <div class="settings-field">
            <label>API Key</label>
            <input type="text" id="notify-summary-apikey" placeholder="sk-..." value="${escapeHtml(s.apiKey || '')}">
          </div>
          <div class="settings-field">
            <label>模型</label>
            <input type="text" id="notify-summary-model" placeholder="claude-opus-4-6" value="${escapeHtml(s.model || '')}">
          </div>
        </div>
      </div>
      <div class="settings-divider"></div>
      <div class="settings-section-title">会话标题</div>
      <div class="settings-field" style="flex-direction:row;align-items:center;gap:10px">
        <label style="margin:0;flex:1">每轮结束后自动整理标题</label>
        <input type="checkbox" id="notify-auto-title" ${s.autoTitle ? 'checked' : ''} style="width:auto;margin:0">
      </div>
      <div class="settings-inline-note">仅更新首问派生或此前自动生成的标题；手工命名不会被覆盖。使用上面的摘要 API 配置。</div>
    `;
  }

  function bindSummarySettingsEvents(panel) {
    const enabledCb = panel.querySelector('#notify-summary-enabled');
    const optionsDiv = panel.querySelector('#notify-summary-options');
    const sourceSelect = panel.querySelector('#notify-summary-source');
    const customDiv = panel.querySelector('#notify-summary-custom');
    if (!enabledCb || !optionsDiv || !sourceSelect || !customDiv) return;
    enabledCb.addEventListener('change', () => {
      optionsDiv.style.display = enabledCb.checked ? '' : 'none';
    });
    sourceSelect.addEventListener('change', () => {
      customDiv.style.display = sourceSelect.value === 'custom' ? '' : 'none';
    });
  }

  function openPasswordModal() {
    const pwOverlay = document.createElement('div');
    pwOverlay.className = 'settings-overlay';
    pwOverlay.style.zIndex = '10001';
    const pwModal = document.createElement('div');
    pwModal.className = 'settings-panel';
    pwModal.style.maxWidth = '400px';
    pwModal.innerHTML = `
      <div class="settings-header">
        <h3>修改密码</h3>
        <button class="settings-close" id="pw-modal-close">&times;</button>
      </div>
      <div class="settings-field">
        <label>当前密码</label>
        <input type="password" id="pw-modal-current" placeholder="当前密码" autocomplete="current-password">
      </div>
      <div class="settings-field">
        <label>新密码</label>
        <input type="password" id="pw-modal-new" placeholder="新密码" autocomplete="new-password">
        <div class="password-hint" id="pw-modal-hint">至少 8 位，包含大写/小写/数字/特殊字符中的 2 种</div>
      </div>
      <div class="settings-field">
        <label>确认新密码</label>
        <input type="password" id="pw-modal-confirm" placeholder="确认新密码" autocomplete="new-password">
      </div>
      <div class="settings-actions">
        <button class="btn-save" id="pw-modal-submit" disabled>修改密码</button>
      </div>
      <div class="settings-status" id="pw-modal-status"></div>
    `;
    pwOverlay.appendChild(pwModal);
    document.body.appendChild(pwOverlay);

    const currentPwIn = pwModal.querySelector('#pw-modal-current');
    const newPwIn = pwModal.querySelector('#pw-modal-new');
    const confirmPwIn = pwModal.querySelector('#pw-modal-confirm');
    const hint = pwModal.querySelector('#pw-modal-hint');
    const submitBtn = pwModal.querySelector('#pw-modal-submit');
    const status = pwModal.querySelector('#pw-modal-status');

    function checkPw() {
      const newPw = newPwIn.value;
      const confirmPw = confirmPwIn.value;
      const currentPw = currentPwIn.value;
      if (!newPw) {
        hint.textContent = '至少 8 位，包含大写/小写/数字/特殊字符中的 2 种';
        hint.className = 'password-hint';
        submitBtn.disabled = true;
        return;
      }
      const result = clientValidatePassword(newPw);
      if (!result.valid) {
        hint.textContent = result.message;
        hint.className = 'password-hint error';
        submitBtn.disabled = true;
        return;
      }
      hint.textContent = '密码强度符合要求';
      hint.className = 'password-hint success';
      submitBtn.disabled = !currentPw || !confirmPw || confirmPw !== newPw;
    }

    currentPwIn.addEventListener('input', checkPw);
    newPwIn.addEventListener('input', checkPw);
    confirmPwIn.addEventListener('input', checkPw);

    const closePwModal = () => { document.body.removeChild(pwOverlay); };
    pwModal.querySelector('#pw-modal-close').addEventListener('click', closePwModal);
    pwOverlay.addEventListener('click', (e) => { if (e.target === pwOverlay) closePwModal(); });

    submitBtn.addEventListener('click', () => {
      const currentPw = currentPwIn.value;
      const newPw = newPwIn.value;
      const confirmPw = confirmPwIn.value;
      if (newPw !== confirmPw) {
        status.textContent = '两次密码不一致';
        status.className = 'settings-status error';
        return;
      }
      submitBtn.disabled = true;
      status.textContent = '正在修改...';
      status.className = 'settings-status';
      _onPasswordChanged = (result) => {
        if (result.success) {
          status.textContent = result.message || '密码修改成功';
          status.className = 'settings-status success';
          setTimeout(closePwModal, 1200);
        } else {
          status.textContent = result.message || '修改失败';
          status.className = 'settings-status error';
          submitBtn.disabled = false;
        }
      };
      send({ type: 'change_password', currentPassword: currentPw, newPassword: newPw });
    });

    currentPwIn.focus();
  }

  function showSettingsPanel() {
    send({ type: 'get_model_config' });
    send({ type: 'get_codex_config' });
    send({ type: 'get_notify_config' });

    const overlay = document.createElement('div');
    overlay.className = 'settings-overlay';
    overlay.id = 'settings-overlay';

    const panel = document.createElement('div');
    panel.className = 'settings-panel';

    panel.innerHTML = `
      <h3>
        ⚙ 设置
        <button class="settings-close" title="关闭">&times;</button>
      </h3>

      <div class="settings-section-title">Claude API 配置</div>
      <div id="claude-config-area"></div>
      <div class="settings-actions">
        <button class="btn-save" id="model-save-btn">保存 Claude 配置</button>
      </div>
      <div class="settings-status" id="model-status"></div>

      <div class="settings-divider"></div>

      <div class="settings-section-title">Codex API 配置</div>
      <div id="codex-config-area"></div>
      <div class="settings-actions">
        <button class="btn-save" id="codex-save-btn">保存 Codex 配置</button>
      </div>
      <div class="settings-status" id="codex-status"></div>

      <div class="settings-divider"></div>

      ${buildThemeEntryHtml()}

      <div class="settings-divider"></div>

      ${buildNotifyEntryHtml(null)}

      <div class="settings-divider"></div>

      <div class="settings-section-title">开发者</div>
      <button class="settings-nav-card" type="button" data-open-dev-page>
        <span class="settings-nav-card-main">
          <span class="settings-nav-card-title">开发者设置</span>
          <span class="settings-nav-card-meta">GitHub / SSH / Cloudflare 配置</span>
        </span>
        <span class="settings-nav-card-arrow" aria-hidden="true">›</span>
      </button>

      <div class="settings-divider"></div>

      <div class="settings-section-title">系统</div>
      <div class="settings-actions" style="margin-top:0;flex-wrap:wrap;gap:10px">
        <button class="btn-test" id="pw-open-modal-btn" style="padding:6px 16px">修改密码</button>
        <button class="btn-test" id="check-update-btn" style="padding:6px 16px">检查更新</button>
      </div>
      <div class="settings-status" id="update-status" style="margin-top:8px"></div>
    `;

    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    const themePageBtn = panel.querySelector('[data-open-theme-page]');
    if (themePageBtn) themePageBtn.addEventListener('click', openThemeSubpage);
    const notifyPageBtn2 = panel.querySelector('[data-open-notify-page]');
    if (notifyPageBtn2) notifyPageBtn2.addEventListener('click', openNotifySubpage);
    const devPageBtn = panel.querySelector('[data-open-dev-page]');
    if (devPageBtn) devPageBtn.addEventListener('click', openDevSettingsSubpage);

    // === Claude Config UI ===
    const claudeConfigArea = panel.querySelector('#claude-config-area');
    const modelStatusDiv = panel.querySelector('#model-status');
    const modelSaveBtn = panel.querySelector('#model-save-btn');

    let modelCurrentConfig = null;
    let modelEditingTemplates = [];
    let modelActiveTemplate = '';

    function showModelStatus(msg, type) {
      modelStatusDiv.textContent = msg;
      modelStatusDiv.className = 'settings-status ' + (type || '');
    }

    function renderClaudeConfigArea() {
      const isLocal = modelActiveTemplate === '';
      const tplOptions = modelEditingTemplates.map(t =>
        `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)}</option>`
      ).join('');

      if (isLocal) {
        const hasSnapshot = modelCurrentConfig?.localSnapshot && Object.keys(modelCurrentConfig.localSnapshot).length > 0
          && (modelCurrentConfig.localSnapshot.apiKey || modelCurrentConfig.localSnapshot.apiBase);
        claudeConfigArea.innerHTML = `
          <div class="settings-field">
            <label>激活模板</label>
            <div style="display:flex;gap:6px;align-items:center">
              <select class="settings-select" id="claude-tpl-select" style="flex:1">
                <option value="__local__" selected>本地配置</option>
                ${tplOptions}
                <option value="__new__">+ 新建模板</option>
              </select>
              <button class="btn-test" id="claude-info-btn" style="padding:4px 10px">说明</button>
              <button class="btn-test" id="claude-read-local-btn" style="padding:4px 10px">读取当前配置</button>
              ${hasSnapshot ? '<button class="btn-test" id="claude-restore-btn" style="padding:4px 10px">恢复快照</button>' : ''}
            </div>
          </div>
          <div class="settings-inline-note">
            Agent 直接使用本机 <code>~/.claude/settings.json</code> 中的 API 信息，不会覆盖或修改本机配置。
          </div>
        `;
        panel.querySelector('#claude-tpl-select').addEventListener('change', (e) => {
          if (e.target.value === '__new__') {
            // 对齐 Codex Profile：跳过浏览器原生 prompt，默认命名直接打开编辑模态框（首字段即模板名称，可改）
            let n = 1;
            while (modelEditingTemplates.find(t => t.name === `模板${n}`)) n++;
            const newName = `模板${n}`;
            modelEditingTemplates.push({ name: newName, apiKey: '', apiBase: '', defaultModel: '', opusModel: '', sonnetModel: '', haikuModel: '' });
            modelActiveTemplate = newName;
            renderClaudeConfigArea();
            openTplEditModal();
          } else {
            modelActiveTemplate = e.target.value;
            renderClaudeConfigArea();
          }
        });
        panel.querySelector('#claude-info-btn').addEventListener('click', showClaudeLocalInfoModal);
        panel.querySelector('#claude-read-local-btn').addEventListener('click', () => send({ type: 'read_claude_local_config' }));
        const restoreBtn = panel.querySelector('#claude-restore-btn');
        if (restoreBtn) restoreBtn.addEventListener('click', () => send({ type: 'restore_claude_local_snapshot' }));
        return;
      }

      // Custom template selected
      const tpl = modelEditingTemplates.find(t => t.name === modelActiveTemplate);
      const summary = tpl ? `API Key: <code>${tpl.apiKey ? '已设置' : '未设置'}</code> · Base: <code>${escapeHtml(tpl.apiBase || '默认')}</code>` : '';
      claudeConfigArea.innerHTML = `
        <div class="settings-field">
          <label>激活模板</label>
          <div style="display:flex;gap:6px;align-items:center">
            <select class="settings-select" id="claude-tpl-select" style="flex:1">
              <option value="__local__">本地配置</option>
              ${tplOptions}
              <option value="__new__">+ 新建模板</option>
            </select>
            <button class="btn-test" id="model-tpl-edit" style="padding:4px 10px">编辑</button>
            <button class="btn-test" id="model-tpl-del" title="删除" style="padding:4px 8px">删除</button>
          </div>
        </div>
        <div class="settings-inline-note">${summary}</div>
      `;

      panel.querySelector('#claude-tpl-select').addEventListener('change', (e) => {
        if (e.target.value === '__new__') {
          // 对齐 Codex Profile：跳过浏览器原生 prompt，默认命名直接打开编辑模态框（首字段即模板名称，可改）
          let n = 1;
          while (modelEditingTemplates.find(t => t.name === `模板${n}`)) n++;
          const newName = `模板${n}`;
          modelEditingTemplates.push({ name: newName, apiKey: '', apiBase: '', defaultModel: '', opusModel: '', sonnetModel: '', haikuModel: '' });
          modelActiveTemplate = newName;
          renderClaudeConfigArea();
          openTplEditModal();
        } else if (e.target.value === '__local__') {
          modelActiveTemplate = '';
          renderClaudeConfigArea();
        } else {
          modelActiveTemplate = e.target.value;
          renderClaudeConfigArea();
        }
      });
      panel.querySelector('#model-tpl-edit').addEventListener('click', () => openTplEditModal());
      const delBtn = panel.querySelector('#model-tpl-del');
      if (delBtn) {
        delBtn.addEventListener('click', () => {
          if (!modelActiveTemplate) return;
          if (!confirm(`确认删除模板「${modelActiveTemplate}」?`)) return;
          modelEditingTemplates = modelEditingTemplates.filter(t => t.name !== modelActiveTemplate);
          modelActiveTemplate = modelEditingTemplates[0]?.name || '';
          renderClaudeConfigArea();
        });
      }
    }

    function openTplEditModal() {
      const tpl = modelEditingTemplates.find(t => t.name === modelActiveTemplate);
      if (!tpl) return;
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10001';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '460px';
      modal.innerHTML = `
        <div class="settings-header">
          <h3>编辑模板: ${escapeHtml(tpl.name)}</h3>
          <button class="settings-close" id="tpl-modal-close">&times;</button>
        </div>
        <div class="settings-field">
          <label>模板名称</label>
          <input type="text" id="tpl-ed-name" value="${escapeHtml(tpl.name)}">
        </div>
        <div class="settings-field">
          <label>API Key</label>
          <input type="text" id="tpl-ed-apikey" placeholder="sk-ant-..." value="${escapeHtml(tpl.apiKey || '')}">
        </div>
        <div class="settings-field">
          <label>API Base URL</label>
          <input type="text" id="tpl-ed-apibase" placeholder="https://api.anthropic.com" value="${escapeHtml(tpl.apiBase || '')}">
        </div>
        <div class="settings-divider" style="margin:12px 0"></div>
        <div class="settings-field">
          <label style="display:flex;align-items:center;gap:8px;font-weight:600">获取上游模型列表</label>
          <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
            <label style="font-size:0.85em;display:flex;align-items:center;gap:4px;cursor:pointer">
              <input type="checkbox" id="tpl-ed-custom-endpoint"> 端点
            </label>
            <input type="text" id="tpl-ed-models-endpoint" placeholder="/v1/models" style="flex:1;display:none" value="">
          </div>
          <div style="display:flex;gap:6px;margin-top:6px;align-items:center">
            <button class="btn-test" id="tpl-ed-fetch-models" style="padding:4px 12px;white-space:nowrap">获取模型</button>
            <span id="tpl-ed-fetch-status" style="font-size:0.85em;color:var(--text-secondary)"></span>
          </div>
        </div>
        <div class="settings-divider" style="margin:12px 0"></div>
        <div class="settings-field">
          <label>默认模型 (ANTHROPIC_MODEL)</label>
          <input type="text" id="tpl-ed-default" list="tpl-dl-models" placeholder="claude-opus-4-6" value="${escapeHtml(tpl.defaultModel || '')}" autocomplete="off">
        </div>
        <div class="settings-field">
          <label>Opus 模型名</label>
          <input type="text" id="tpl-ed-opus" list="tpl-dl-models" placeholder="claude-opus-4-6" value="${escapeHtml(tpl.opusModel || '')}" autocomplete="off">
        </div>
        <div class="settings-field">
          <label>Sonnet 模型名</label>
          <input type="text" id="tpl-ed-sonnet" list="tpl-dl-models" placeholder="claude-sonnet-4-6" value="${escapeHtml(tpl.sonnetModel || '')}" autocomplete="off">
        </div>
        <div class="settings-field">
          <label>Haiku 模型名</label>
          <input type="text" id="tpl-ed-haiku" list="tpl-dl-models" placeholder="claude-haiku-4-5-20251001" value="${escapeHtml(tpl.haikuModel || '')}" autocomplete="off">
        </div>
        <datalist id="tpl-dl-models"></datalist>
        <div class="settings-actions">
          <button class="btn-save" id="tpl-ed-ok">确定</button>
        </div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const customEndpointCb = modal.querySelector('#tpl-ed-custom-endpoint');
      const endpointInput = modal.querySelector('#tpl-ed-models-endpoint');
      customEndpointCb.addEventListener('change', () => {
        endpointInput.style.display = customEndpointCb.checked ? '' : 'none';
      });
      const fetchBtn = modal.querySelector('#tpl-ed-fetch-models');
      const fetchStatus = modal.querySelector('#tpl-ed-fetch-status');
      const datalist = modal.querySelector('#tpl-dl-models');
      fetchBtn.addEventListener('click', () => {
        const apiBase = modal.querySelector('#tpl-ed-apibase').value.trim();
        const apiKey = modal.querySelector('#tpl-ed-apikey').value.trim();
        if (!apiBase || !apiKey) {
          fetchStatus.textContent = '请先填写 API Base 和 API Key';
          fetchStatus.style.color = 'var(--text-error, #e85d5d)';
          return;
        }
        const modelsEndpoint = customEndpointCb.checked ? endpointInput.value.trim() : '';
        fetchBtn.disabled = true;
        fetchStatus.textContent = '正在获取...';
        fetchStatus.style.color = 'var(--text-secondary)';
        _onFetchModelsResult = (result) => {
          _onFetchModelsResult = null;
          fetchBtn.disabled = false;
          if (result.success) {
            datalist.innerHTML = result.models.map(m => `<option value="${escapeHtml(m)}">`).join('');
            fetchStatus.textContent = `获取到 ${result.models.length} 个模型`;
            fetchStatus.style.color = 'var(--text-success, #5dbe5d)';
          } else {
            fetchStatus.textContent = result.message || '获取失败';
            fetchStatus.style.color = 'var(--text-error, #e85d5d)';
          }
        };
        send({ type: 'fetch_models', apiBase, apiKey, modelsEndpoint: modelsEndpoint || undefined, templateName: tpl.name });
      });
      const closeModal = () => {
        _onFetchModelsResult = null;
        document.body.removeChild(modalOverlay);
      };
      modal.querySelector('#tpl-modal-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#tpl-ed-ok').addEventListener('click', () => {
        const newName = modal.querySelector('#tpl-ed-name').value.trim();
        if (newName && newName !== tpl.name) {
          if (modelEditingTemplates.find(t => t.name === newName && t !== tpl)) { alert('模板名称已存在'); return; }
          tpl.name = newName;
          modelActiveTemplate = newName;
        }
        tpl.apiKey = modal.querySelector('#tpl-ed-apikey').value.trim();
        tpl.apiBase = modal.querySelector('#tpl-ed-apibase').value.trim();
        tpl.defaultModel = modal.querySelector('#tpl-ed-default').value.trim();
        tpl.opusModel = modal.querySelector('#tpl-ed-opus').value.trim();
        tpl.sonnetModel = modal.querySelector('#tpl-ed-sonnet').value.trim();
        tpl.haikuModel = modal.querySelector('#tpl-ed-haiku').value.trim();
        closeModal();
        renderClaudeConfigArea();
      });
    }

    function showClaudeLocalInfoModal() {
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10001';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '460px';
      modal.innerHTML = `
        <div class="settings-header">
          <h3>本地配置说明</h3>
          <button class="settings-close" id="claude-info-close">&times;</button>
        </div>
        <div class="settings-inline-note">
          选中"本地配置"时，Agent 直接使用本机原生配置文件中的 API 信息，不会覆盖或修改本机配置。
          <br><br>
          <strong>• Claude：</strong>切换到自定义模板时，本机 ~/.claude/settings.json 中的 API 配置会被替换为模板值。再次切回"本地配置"时，可一键恢复之前保存的快照到 settings.json。
          <br><br>
          <strong>• Codex：</strong>自定义模板不会修改本机 ~/.codex/，切回"本地配置"时自动恢复本机直通，无需恢复操作。
        </div>
        <div class="settings-actions">
          <button class="btn-save" id="claude-info-ok">确定</button>
        </div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const closeModal = () => document.body.removeChild(modalOverlay);
      modal.querySelector('#claude-info-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#claude-info-ok').addEventListener('click', closeModal);
    }

    modelSaveBtn.addEventListener('click', () => {
      const isLocal = modelActiveTemplate === '';
      const config = {
        mode: isLocal ? 'local' : 'custom',
        activeTemplate: isLocal ? '' : modelActiveTemplate,
        templates: modelEditingTemplates,
        localSnapshot: modelCurrentConfig?.localSnapshot || {},
      };
      send({ type: 'save_model_config', config });
      showModelStatus('已保存', 'success');
    });

    _onModelConfig = (config) => {
      modelCurrentConfig = config;
      modelEditingTemplates = (config.templates || []).map(t => Object.assign({}, t));
      if (config.mode === 'local') {
        modelActiveTemplate = '';
      } else {
        modelActiveTemplate = config.activeTemplate || (modelEditingTemplates[0]?.name || '');
      }
      renderClaudeConfigArea();
    };

    _onClaudeLocalConfig = (msg) => {
      const config = msg.config || {};
      const hasData = config.apiKey || config.apiBase;
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10001';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '460px';
      const fields = [
        ['API Key', config.apiKey || '(空)'],
        ['API Base URL', config.apiBase || '(空)'],
        ['默认模型', config.defaultModel || '(空)'],
        ['Opus 模型', config.opusModel || '(空)'],
        ['Sonnet 模型', config.sonnetModel || '(空)'],
        ['Haiku 模型', config.haikuModel || '(空)'],
      ];
      modal.innerHTML = `
        <div class="settings-header">
          <h3>当前 Claude 本地配置</h3>
          <button class="settings-close" id="read-local-close">&times;</button>
        </div>
        ${msg.sourceFound ? '' : '<div class="settings-inline-note" style="color:var(--text-warning, #e8a838)">未找到 ~/.claude/settings.json，以下为空值。</div>'}
        ${fields.map(([label, val]) => `
          <div class="settings-field">
            <label>${label}</label>
            <div style="font-size:0.9em;word-break:break-all;color:var(--text-secondary)">${escapeHtml(val)}</div>
          </div>
        `).join('')}
        ${hasData ? '<div class="settings-actions"><button class="btn-save" id="save-snapshot-btn">保存为快照</button></div>' : ''}
        <div class="settings-actions"><button class="btn-save" id="read-local-ok">关闭</button></div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const closeModal = () => document.body.removeChild(modalOverlay);
      modal.querySelector('#read-local-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#read-local-ok').addEventListener('click', closeModal);
      const saveBtn = modal.querySelector('#save-snapshot-btn');
      if (saveBtn) {
        saveBtn.addEventListener('click', () => {
          send({ type: 'save_local_snapshot', snapshot: config });
          closeModal();
        });
      }
    };

    // === Codex Config UI ===
    const codexConfigArea = panel.querySelector('#codex-config-area');
    const codexStatus = panel.querySelector('#codex-status');
    const codexSaveBtn = panel.querySelector('#codex-save-btn');

    let currentCodexConfig = null;
    let codexEditingProfiles = [];
    let codexActiveProfile = '';
    let codexGateway = 'apirouter';

    function showCodexStatus(msg, type) {
      codexStatus.textContent = msg;
      codexStatus.className = 'settings-status ' + (type || '');
    }

    function renderCodexConfigArea() {
      const isLocal = codexActiveProfile === '';
      const profileOptions = codexEditingProfiles.map((profile) =>
        `<option value="${escapeHtml(profile.name)}"${profile.name === codexActiveProfile ? ' selected' : ''}>${escapeHtml(profile.name)}</option>`
      ).join('');

      if (isLocal) {
        codexConfigArea.innerHTML = `
          <div class="settings-field">
            <label>激活 Profile</label>
            <div style="display:flex;gap:6px;align-items:center">
              <select class="settings-select" id="codex-profile-select" style="flex:1">
                <option value="__local__" selected>本地配置</option>
                ${profileOptions}
                <option value="__new__">+ 新建 Profile</option>
              </select>
              <button class="btn-test" id="codex-info-btn" style="padding:4px 10px">说明</button>
              <button class="btn-test" id="codex-read-local-btn" style="padding:4px 10px">读取当前配置</button>
            </div>
          </div>
          <div class="settings-field">
            <label>网关</label>
            <select class="settings-select" id="codex-gateway-select" style="width:100%">
              ${gatewayOptionsHtml(codexGateway, 'codex')}
            </select>
          </div>
          <div class="settings-inline-note">
            直接复用本机 <code>codex</code> 的登录态与 <code>~/.codex/config.toml</code>，请求直接发送到所选网关。
          </div>
        `;
        panel.querySelector('#codex-profile-select').addEventListener('change', (e) => {
          if (e.target.value === '__new__') {
            openCodexProfileModal();
          } else if (e.target.value === '__local__') {
            codexActiveProfile = '';
            renderCodexConfigArea();
          } else {
            codexActiveProfile = e.target.value;
            renderCodexConfigArea();
          }
        });
        panel.querySelector('#codex-info-btn').addEventListener('click', showClaudeLocalInfoModal);
        panel.querySelector('#codex-read-local-btn').addEventListener('click', () => send({ type: 'read_codex_local_config' }));
        panel.querySelector('#codex-gateway-select').addEventListener('change', (e) => {
          codexGateway = normalizeGateway(e.target.value);
          renderCodexConfigArea();
        });
        return;
      }

      // Custom profile selected
      const currentProfileRaw = codexEditingProfiles.find((profile) => profile.name === codexActiveProfile);
      const currentProfile = currentProfileRaw ? normalizeCodexProfile(currentProfileRaw) : null;
      const summaryBase = currentProfile?.apiBase ? escapeHtml(currentProfile.apiBase) : '默认';
      const summaryModel = currentProfile?.model ? escapeHtml(currentProfile.model) : '未设置';
      const summaryModelsCount = Array.isArray(currentProfile?.models) ? currentProfile.models.length : 0;

      codexConfigArea.innerHTML = `
        <div class="settings-field">
          <label>激活 Profile</label>
          <div style="display:flex;gap:6px;align-items:center">
            <select class="settings-select" id="codex-profile-select" style="flex:1">
              <option value="__local__">本地配置</option>
              ${profileOptions}
              <option value="__new__">+ 新建 Profile</option>
            </select>
            <button class="btn-test" id="codex-profile-edit" style="padding:4px 10px">编辑</button>
            <button class="btn-test" id="codex-profile-del" title="删除" style="padding:4px 8px">删除</button>
          </div>
        </div>
        <div class="settings-inline-note">
          当前 Profile：<strong>${escapeHtml(currentProfile?.name || '未选择')}</strong> · API Base：<code>${summaryBase}</code> · 默认模型：<code>${summaryModel}</code> · /model 候选：<code>${summaryModelsCount}</code> 项
        </div>
      `;

      panel.querySelector('#codex-profile-select').addEventListener('change', (e) => {
        if (e.target.value === '__new__') {
          openCodexProfileModal();
        } else if (e.target.value === '__local__') {
          codexActiveProfile = '';
          renderCodexConfigArea();
        } else {
          codexActiveProfile = e.target.value;
          renderCodexConfigArea();
        }
      });
      panel.querySelector('#codex-profile-edit').addEventListener('click', () => {
        openCodexProfileModal(codexActiveProfile);
      });
      panel.querySelector('#codex-profile-del').addEventListener('click', () => {
        if (!codexActiveProfile) return;
        if (!confirm(`确认删除 Codex Profile「${codexActiveProfile}」?`)) return;
        codexEditingProfiles = codexEditingProfiles.filter((profile) => profile.name !== codexActiveProfile);
        codexActiveProfile = codexEditingProfiles[0]?.name || '';
        renderCodexConfigArea();
      });
    }

    function openCodexProfileModal(profileName = '') {
      const current = profileName
        ? codexEditingProfiles.find((profile) => profile.name === profileName)
        : null;
      const draft = current ? normalizeCodexProfile(current) : { name: '', apiKey: '', apiBase: '', model: '', models: [] };
      const initialModelListText = Array.isArray(draft.models) ? draft.models.join('\n') : '';
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10001';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '460px';
      modal.innerHTML = `
        <div class="settings-header">
          <h3>${current ? `编辑 Profile: ${escapeHtml(current.name)}` : '新建 Codex Profile'}</h3>
          <button class="settings-close" id="codex-profile-modal-close">&times;</button>
        </div>
        <div class="settings-field">
          <label>Profile 名称</label>
          <input type="text" id="codex-profile-name" placeholder="例如 OpenRouter Work" value="${escapeHtml(draft.name || '')}">
        </div>
        <div class="settings-field">
          <label>API Key</label>
          <input type="text" id="codex-profile-apikey" placeholder="sk-..." value="${escapeHtml(draft.apiKey || '')}">
        </div>
        <div class="settings-field">
          <label>API Base URL</label>
          <input type="text" id="codex-profile-apibase" placeholder="https://api.openai.com/v1" value="${escapeHtml(draft.apiBase || '')}">
        </div>
        <div class="settings-divider" style="margin:12px 0"></div>
        <div class="settings-field">
          <label style="display:flex;align-items:center;gap:8px;font-weight:600">获取上游模型列表</label>
          <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
            <label style="font-size:0.85em;display:flex;align-items:center;gap:4px;cursor:pointer">
              <input type="checkbox" id="codex-profile-custom-endpoint"> 端点
            </label>
            <input type="text" id="codex-profile-models-endpoint" placeholder="/v1/models" style="flex:1;display:none" value="">
          </div>
          <div style="display:flex;gap:6px;margin-top:6px;align-items:center">
            <button class="btn-test" id="codex-profile-fetch-models" style="padding:4px 12px;white-space:nowrap">获取模型</button>
            <span id="codex-profile-fetch-status" style="font-size:0.85em;color:var(--text-secondary)"></span>
          </div>
        </div>
        <div class="settings-divider" style="margin:12px 0"></div>
        <div class="settings-field">
          <label>默认模型</label>
          <input type="text" id="codex-profile-model" list="codex-profile-dl-models" placeholder="gpt-5.5" value="${escapeHtml(draft.model || '')}" autocomplete="off">
        </div>
        <datalist id="codex-profile-dl-models"></datalist>
        <div class="settings-field">
          <label>/model 候选列表</label>
          <textarea id="codex-profile-model-list" rows="7" placeholder="每行一个模型，例如&#10;gpt-5.5&#10;gpt-5.4&#10;gpt-5.3-codex" style="resize:vertical">${escapeHtml(initialModelListText)}</textarea>
        </div>
        <div class="settings-inline-note">
          默认模型会用于新会话；<code>/model</code> 弹出的候选项只来自这里配置的列表。
        </div>
        <div class="settings-actions">
          <button class="btn-save" id="codex-profile-ok">确定</button>
        </div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const customEndpointCb = modal.querySelector('#codex-profile-custom-endpoint');
      const endpointInput = modal.querySelector('#codex-profile-models-endpoint');
      const fetchBtn = modal.querySelector('#codex-profile-fetch-models');
      const fetchStatus = modal.querySelector('#codex-profile-fetch-status');
      const datalist = modal.querySelector('#codex-profile-dl-models');
      const defaultModelInput = modal.querySelector('#codex-profile-model');
      const modelListTextarea = modal.querySelector('#codex-profile-model-list');
      customEndpointCb.addEventListener('change', () => {
        endpointInput.style.display = customEndpointCb.checked ? '' : 'none';
      });
      fetchBtn.addEventListener('click', () => {
        const apiBase = modal.querySelector('#codex-profile-apibase').value.trim();
        const apiKey = modal.querySelector('#codex-profile-apikey').value.trim();
        if (!apiBase || !apiKey) {
          fetchStatus.textContent = '请先填写 API Base 和 API Key';
          fetchStatus.style.color = 'var(--text-error, #e85d5d)';
          return;
        }
        const modelsEndpoint = customEndpointCb.checked ? endpointInput.value.trim() : '';
        fetchBtn.disabled = true;
        fetchStatus.textContent = '正在获取...';
        fetchStatus.style.color = 'var(--text-secondary)';
        _onFetchModelsResult = (result) => {
          _onFetchModelsResult = null;
          fetchBtn.disabled = false;
          if (result.success) {
            datalist.innerHTML = result.models.map((m) => `<option value="${escapeHtml(m)}">`).join('');
            const fetchedText = result.models.join('\n');
            const currentText = modelListTextarea.value.trim();
            if (!currentText) {
              modelListTextarea.value = fetchedText;
            } else if (currentText !== fetchedText && confirm('是否使用拉取结果覆盖当前 /model 候选列表？')) {
              modelListTextarea.value = fetchedText;
            }
            if (!defaultModelInput.value.trim() && result.models[0]) {
              defaultModelInput.value = result.models[0];
            }
            fetchStatus.textContent = `获取到 ${result.models.length} 个模型`;
            fetchStatus.style.color = 'var(--text-success, #5dbe5d)';
          } else {
            fetchStatus.textContent = result.message || '获取失败';
            fetchStatus.style.color = 'var(--text-error, #e85d5d)';
          }
        };
        send({
          type: 'fetch_models',
          apiBase,
          apiKey,
          modelsEndpoint: modelsEndpoint || undefined,
          profileName: current?.name || modal.querySelector('#codex-profile-name').value.trim(),
        });
      });
      const closeModal = () => {
        _onFetchModelsResult = null;
        document.body.removeChild(modalOverlay);
      };
      modal.querySelector('#codex-profile-modal-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#codex-profile-ok').addEventListener('click', () => {
        const name = modal.querySelector('#codex-profile-name').value.trim();
        const apiKey = modal.querySelector('#codex-profile-apikey').value.trim();
        const apiBase = modal.querySelector('#codex-profile-apibase').value.trim();
        const model = defaultModelInput.value.trim();
        const models = _parseCodexModelListText(modelListTextarea.value);
        if (!name) { alert('请填写 Profile 名称'); return; }
        if (!apiKey) { alert('请填写 API Key'); return; }
        if (!apiBase) { alert('请填写 API Base URL'); return; }
        if (!model) { alert('请填写模型'); return; }
        if (!models.length) { alert('请至少填写一个 /model 候选模型'); return; }
        if (!models.includes(model)) models.unshift(model);
        const existing = codexEditingProfiles.find((profile) => profile.name === name);
        if (existing && existing !== current) { alert('Profile 名称已存在'); return; }
        if (current) {
          current.name = name;
          current.apiKey = apiKey;
          current.apiBase = apiBase;
          current.model = model;
          current.models = models;
        } else {
          codexEditingProfiles.push({ name, apiKey, apiBase, model, models });
        }
        codexActiveProfile = name;
        closeModal();
        renderCodexConfigArea();
      });
    }

    _onCodexConfig = (config) => {
      currentCodexConfig = config || {};
      codexEditingProfiles = (currentCodexConfig.profiles || []).map((profile) => normalizeCodexProfile(profile));
      codexGateway = normalizeGateway(currentCodexConfig.gateway);
      if (currentCodexConfig.mode === 'local') {
        codexActiveProfile = '';
      } else {
        codexActiveProfile = currentCodexConfig.activeProfile || (codexEditingProfiles[0]?.name || '');
      }
      renderCodexConfigArea();
    };

    codexSaveBtn.addEventListener('click', () => {
      const isLocal = codexActiveProfile === '';
      if (!isLocal && codexEditingProfiles.length === 0) {
        showCodexStatus('自定义模式至少需要一个 Codex Profile', 'error');
        return;
      }
      const config = {
        mode: isLocal ? 'local' : 'custom',
        activeProfile: isLocal ? '' : codexActiveProfile,
        gateway: codexGateway,
        profiles: codexEditingProfiles,
        enableSearch: false,
        localSnapshot: currentCodexConfig?.localSnapshot || {},
      };
      send({ type: 'save_codex_config', config });
      showCodexStatus('已保存', 'success');
    });

    _onCodexLocalConfig = (msg) => {
      const config = msg.config || {};
      const modalOverlay = document.createElement('div');
      modalOverlay.className = 'settings-overlay';
      modalOverlay.style.zIndex = '10001';
      const modal = document.createElement('div');
      modal.className = 'settings-panel';
      modal.style.maxWidth = '460px';
      const fields = [
        ['API Key', config.apiKey || '(空)'],
        ['API Base URL', config.apiBase || '(空)'],
        ['模型', config.model || '(空)'],
      ];
      modal.innerHTML = `
        <div class="settings-header">
          <h3>当前 Codex 本地配置</h3>
          <button class="settings-close" id="read-codex-local-close">&times;</button>
        </div>
        ${msg.warning ? `<div class="settings-inline-note" style="color:var(--text-warning, #e8a838)">${escapeHtml(msg.warning)}</div>` : ''}
        ${!msg.sourceFound ? '<div class="settings-inline-note" style="color:var(--text-warning, #e8a838)">未找到 ~/.codex/ 配置文件。</div>' : ''}
        ${fields.map(([label, val]) => `
          <div class="settings-field">
            <label>${label}</label>
            <div style="font-size:0.9em;word-break:break-all;color:var(--text-secondary)">${escapeHtml(val)}</div>
          </div>
        `).join('')}
        <div class="settings-actions"><button class="btn-save" id="read-codex-local-ok">关闭</button></div>
      `;
      modalOverlay.appendChild(modal);
      document.body.appendChild(modalOverlay);
      const closeModal = () => document.body.removeChild(modalOverlay);
      modal.querySelector('#read-codex-local-close').addEventListener('click', closeModal);
      modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
      modal.querySelector('#read-codex-local-ok').addEventListener('click', closeModal);
    };

    // === System UI ===
    const closeBtn = panel.querySelector('.settings-close');
    const pwOpenModalBtn = panel.querySelector('#pw-open-modal-btn');
    pwOpenModalBtn.addEventListener('click', openPasswordModal);

    // Check update button
    const checkUpdateBtn = panel.querySelector('#check-update-btn');
    const updateStatusEl = panel.querySelector('#update-status');
    let _onUpdateInfo = null;
    checkUpdateBtn.addEventListener('click', () => {
      updateStatusEl.textContent = '正在检查...';
      updateStatusEl.className = 'settings-status';
      _onUpdateInfo = (info) => {
        _onUpdateInfo = null;
        if (info.error) {
          updateStatusEl.textContent = '检查失败: ' + info.error;
          updateStatusEl.className = 'settings-status error';
          return;
        }
        if (info.hasUpdate) {
          updateStatusEl.innerHTML = `有新版本 <strong>v${escapeHtml(info.latestVersion)}</strong>（当前 v${escapeHtml(info.localVersion)}）&nbsp;<a href="${escapeHtml(info.releaseUrl)}" target="_blank" style="color:var(--accent)">查看更新</a>`;
          updateStatusEl.className = 'settings-status success';
        } else {
          updateStatusEl.textContent = `已是最新版本 v${info.localVersion}`;
          updateStatusEl.className = 'settings-status success';
        }
      };
      send({ type: 'check_update' });
    });

    // Wire _onUpdateInfo into WS handler via closure
    const _origOnUpdateInfo = window._ccOnUpdateInfo;
    window._ccOnUpdateInfo = (info) => { if (_onUpdateInfo) _onUpdateInfo(info); };

    closeBtn.addEventListener('click', hideSettingsPanel);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) hideSettingsPanel(); });

    document.addEventListener('keydown', _settingsEscape);
  }

  function hideSettingsPanel() {
    const overlay = document.getElementById('settings-overlay');
    if (overlay) overlay.remove();
    document.querySelectorAll('.settings-subpage-overlay').forEach((node) => node.remove());
    _onNotifyConfig = null;
    _onNotifyTestResult = null;
    _onModelConfig = null;
    _onCodexConfig = null;
    _onFetchModelsResult = null;
    _onClaudeLocalConfig = null;
    _onCodexLocalConfig = null;
    _onDevConfig = null;
    window._ccOnUpdateInfo = null;
    document.removeEventListener('keydown', _settingsEscape);
  }

  function _settingsEscape(e) {
    if (e.key === 'Escape') hideSettingsPanel();
  }

  if (settingsBtn) {
    settingsBtn.addEventListener('click', showSettingsPanel);
  }

  // --- Force Change Password ---
  function showForceChangePassword() {
    const overlay = document.createElement('div');
    overlay.className = 'force-change-overlay';
    overlay.id = 'force-change-overlay';

    const panel = document.createElement('div');
    panel.className = 'force-change-panel';

    panel.innerHTML = `
      <div class="login-logo">CC</div>
      <h2>修改初始密码</h2>
      <p>首次登录需要设置新密码</p>
      <div class="force-change-form">
        <input type="password" id="fc-new-pw" placeholder="新密码" autocomplete="new-password">
        <div class="password-hint" id="fc-hint">至少 8 位，包含大写/小写/数字/特殊字符中的 2 种</div>
        <input type="password" id="fc-confirm-pw" placeholder="确认新密码" autocomplete="new-password">
        <button id="fc-submit-btn" class="fc-submit-btn" disabled>确认修改</button>
        <div class="fc-status" id="fc-status"></div>
      </div>
    `;

    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    const newPwInput = panel.querySelector('#fc-new-pw');
    const confirmPwInput = panel.querySelector('#fc-confirm-pw');
    const hintEl = panel.querySelector('#fc-hint');
    const submitBtn = panel.querySelector('#fc-submit-btn');
    const statusEl = panel.querySelector('#fc-status');

    function checkStrength() {
      const pw = newPwInput.value;
      const confirm = confirmPwInput.value;
      if (!pw) {
        hintEl.textContent = '至少 8 位，包含大写/小写/数字/特殊字符中的 2 种';
        hintEl.className = 'password-hint';
        submitBtn.disabled = true;
        return;
      }
      const result = clientValidatePassword(pw);
      if (!result.valid) {
        hintEl.textContent = result.message;
        hintEl.className = 'password-hint error';
        submitBtn.disabled = true;
        return;
      }
      hintEl.textContent = '密码强度符合要求';
      hintEl.className = 'password-hint success';
      submitBtn.disabled = !confirm || confirm !== pw;
    }

    newPwInput.addEventListener('input', checkStrength);
    confirmPwInput.addEventListener('input', checkStrength);

    submitBtn.addEventListener('click', () => {
      const newPw = newPwInput.value;
      const confirmPw = confirmPwInput.value;
      if (newPw !== confirmPw) {
        statusEl.textContent = '两次密码不一致';
        statusEl.className = 'fc-status error';
        return;
      }
      submitBtn.disabled = true;
      statusEl.textContent = '正在修改...';
      statusEl.className = 'fc-status';
      send({ type: 'change_password', currentPassword: loginPasswordValue, newPassword: newPw });
    });

    newPwInput.focus();
  }

  function hideForceChangePassword() {
    const overlay = document.getElementById('force-change-overlay');
    if (overlay) overlay.remove();
  }

  function clientValidatePassword(pw) {
    if (!pw || pw.length < 8) {
      return { valid: false, message: '密码长度至少 8 位' };
    }
    let types = 0;
    if (/[a-z]/.test(pw)) types++;
    if (/[A-Z]/.test(pw)) types++;
    if (/[0-9]/.test(pw)) types++;
    if (/[^a-zA-Z0-9]/.test(pw)) types++;
    if (types < 2) {
      return { valid: false, message: '需包含至少 2 种字符类型（大写/小写/数字/特殊字符）' };
    }
    return { valid: true, message: '' };
  }

  // --- Password Changed Handler ---
  let _onPasswordChanged = null;

  function handlePasswordChanged(msg) {
    if (msg.success) {
      // Update token
      authToken = msg.token;
      localStorage.setItem('cc-web-token', msg.token);
      // 清理旧版可能残留的明文密码缓存
      localStorage.removeItem('cc-web-pw');

      // If force-change overlay is open, close it and load sessions
      const fcOverlay = document.getElementById('force-change-overlay');
      if (fcOverlay) {
        hideForceChangePassword();
        hasInitialAuthCompleted = true;  // 强制改密完成后视为已完成首次 auth（之前的 auth 因 mustChange=true 没有触发）
        syncViewForAgent(currentAgent, { preserveCurrent: false, loadLast: true });
        showToast('密码修改成功');
      }

      // If settings panel change password
      if (_onPasswordChanged) {
        _onPasswordChanged({ success: true, message: msg.message });
        _onPasswordChanged = null;
      }
    } else {
      // Force-change error
      const fcStatus = document.querySelector('#fc-status');
      if (fcStatus) {
        fcStatus.textContent = msg.message || '修改失败';
        fcStatus.className = 'fc-status error';
        const btn = document.querySelector('#fc-submit-btn');
        if (btn) btn.disabled = false;
      }

      // Settings panel error
      if (_onPasswordChanged) {
        _onPasswordChanged({ success: false, message: msg.message });
        _onPasswordChanged = null;
      }
    }
  }

  // --- Recent CWD memory (localStorage) ---
  const RECENT_CWD_KEY = 'cc-web-recent-cwds';
  const RECENT_CWD_MAX = 16;

  function getRecentCwds() {
    try {
      const raw = localStorage.getItem(RECENT_CWD_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  function saveRecentCwd(cwd) {
    if (!cwd) return;
    let list = getRecentCwds().filter(p => p !== cwd);
    list.unshift(cwd);
    if (list.length > RECENT_CWD_MAX) list = list.slice(0, RECENT_CWD_MAX);
    try { localStorage.setItem(RECENT_CWD_KEY, JSON.stringify(list)); } catch {}
  }

  // --- Pinned CWD helpers ---
  function getPinnedCwds(agent) {
    try {
      const raw = localStorage.getItem('cc-web-pinned-cwds-' + agent);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  function savePinnedCwd(agent, cwd) {
    if (!cwd) return;
    let list = getPinnedCwds(agent);
    if (list.includes(cwd)) return;
    list.unshift(cwd);
    if (list.length > 16) list = list.slice(0, 16);
    try { localStorage.setItem('cc-web-pinned-cwds-' + agent, JSON.stringify(list)); } catch {}
  }

  function removePinnedCwd(agent, cwd) {
    let list = getPinnedCwds(agent).filter(p => p !== cwd);
    try { localStorage.setItem('cc-web-pinned-cwds-' + agent, JSON.stringify(list)); } catch {}
  }

  // --- New Session Modal ---
  let _onCwdSuggestions = null;

  function showClaudeRecoveryModal(msg, onResolved) {
    const existing = document.getElementById('claude-recovery-overlay');
    if (existing) existing.remove();
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'claude-recovery-overlay';
    overlay.innerHTML = `
      <div class="modal-panel">
        <div class="modal-header">
          <span class="modal-title">Claude 上下文不可恢复</span>
          <button class="modal-close-btn" id="cr-close-btn">✕</button>
        </div>
        <div class="modal-body">
          <p style="margin:0 0 12px;line-height:1.65">Claude Code 已找不到这个会话的本地 transcript。本轮消息尚未写入历史，也没有启动 CLI。</p>
          <p style="margin:0 0 12px;line-height:1.65">${msg.snapshotAvailable
            ? '检测到通过完整性校验的本地快照，可以从快照恢复后继续。'
            : '没有找到通过完整性校验的本地快照，只能以新的 Claude 上下文继续；cc-web 中的消息历史会保留。'}</p>
          <div style="font-size:0.86em;opacity:0.68;word-break:break-all">session: ${escapeHtml(msg.claudeSessionId || '')}</div>
        </div>
        <div class="modal-footer">
          <button class="modal-btn-secondary" id="cr-cancel-btn">取消发送</button>
          <button class="modal-btn-secondary" id="cr-new-btn">新上下文继续</button>
          <button class="modal-btn-primary" id="cr-restore-btn"${msg.snapshotAvailable ? '' : ' disabled'}>从快照恢复</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    let settled = false;
    const close = () => {
      settled = true;
      overlay.remove();
      if (activeClaudeRecovery?.token === msg.recoveryToken) activeClaudeRecovery = null;
    };
    activeClaudeRecovery = { token: msg.recoveryToken, close };
    const choose = (action) => {
      if (settled) return;
      // 取消也要告诉服务端：token 是同一会话所有页面共用的，只关本地弹窗
      // 会让其他页面还能拿这个 token 恢复并发送同一条消息。
      send({ type: 'claude_recovery_choice', recoveryToken: msg.recoveryToken, sessionId: msg.sessionId, action });
      close();
      if (action === 'restore_snapshot' || action === 'new_context') {
        startGenerating();
      }
      onResolved?.(action);
    };
    overlay.querySelector('#cr-close-btn').addEventListener('click', () => choose('cancel'));
    overlay.querySelector('#cr-cancel-btn').addEventListener('click', () => choose('cancel'));
    overlay.querySelector('#cr-new-btn').addEventListener('click', () => choose('new_context'));
    overlay.querySelector('#cr-restore-btn').addEventListener('click', () => choose('restore_snapshot'));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) choose('cancel'); });
  }

  // 弹窗新建会话：服务端要等默认模型/远端目录准备完才回 session_info。
  // 这段窗口同样登记为待建请求，用户切页时才会发 detach_view，
  // 迟到的快照不会把页面再抢回刚创建的会话。
  function submitNewSessionRequest(config) {
    const agent = normalizeAgent(config.agent);
    pendingComposerDraftMigration = { agent };
    const requestId = registerPendingCreationRequest(agent, { queueOwned: false });
    const payload = {
      type: 'new_session',
      requestId,
      agent,
      mode: config.mode,
      taskMode: config.taskMode,
      codexGateway: config.codexGateway,
    };
    if (config.taskMode === 'remote') {
      payload.sshHostId = config.sshHostId;
      payload.remoteCwd = config.remoteCwd;
    } else {
      payload.cwd = config.cwd;
    }
    send(payload);
    return requestId;
  }

  function showNewSessionModal() {
    const targetAgent = currentAgent;
    const targetLabel = AGENT_LABELS[targetAgent] || AGENT_LABELS.claude;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'new-session-overlay';

    overlay.innerHTML = `
      <div class="modal-panel">
        <div class="modal-header">
          <span class="modal-title">新建 ${escapeHtml(targetLabel)} 会话</span>
          <button class="modal-close-btn" id="ns-close-btn">✕</button>
        </div>
        <div class="modal-body">
          <div class="agent-context-card" style="margin-bottom:12px">
            <div class="agent-context-kicker" id="ns-task-label">${escapeHtml(targetLabel)} · 本地任务</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px">
            <span style="opacity:0.75;white-space:nowrap;font-size:0.92em">网关</span>
            <select class="settings-select" id="ns-gateway-select" style="flex:1" title="${targetAgent === 'agy' ? '选择 Antigravity 网关' : '选择本会话使用的网关'}">
              ${gatewayOptionsHtml(defaultNewSessionGateway(targetAgent), targetAgent)}
            </select>
          </div>
          <div style="display:flex;gap:8px;margin-bottom:12px">
            <button class="btn-test ns-task-tab active" id="ns-tab-local" style="flex:1;padding:6px 12px">本地任务</button>
            <button class="btn-test ns-task-tab" id="ns-tab-remote" style="flex:1;padding:6px 12px">远程任务</button>
          </div>
          <div id="ns-local-view"></div>
          <div id="ns-remote-view" style="display:none"></div>
        </div>
        <div class="modal-footer">
          <button class="modal-btn-secondary" id="ns-cancel-btn">取消</button>
          <button class="modal-btn-primary" id="ns-create-btn">创建</button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    let currentTab = 'local';
    let selectedHostId = '';
    const tabLocal = overlay.querySelector('#ns-tab-local');
    const tabRemote = overlay.querySelector('#ns-tab-remote');
    const localView = overlay.querySelector('#ns-local-view');
    const remoteView = overlay.querySelector('#ns-remote-view');
    const taskLabel = overlay.querySelector('#ns-task-label');

    function switchTab(tab) {
      currentTab = tab;
      tabLocal.classList.toggle('active', tab === 'local');
      tabRemote.classList.toggle('active', tab === 'remote');
      tabLocal.style.opacity = tab === 'local' ? '1' : '0.6';
      tabRemote.style.opacity = tab === 'remote' ? '1' : '0.6';
      localView.style.display = tab === 'local' ? '' : 'none';
      remoteView.style.display = tab === 'remote' ? '' : 'none';
      taskLabel.textContent = targetLabel + (tab === 'local' ? ' · 本地任务' : ' · 远程任务');
    }
    tabLocal.addEventListener('click', () => switchTab('local'));
    tabRemote.addEventListener('click', () => switchTab('remote'));
    switchTab('local');

    // --- Local task view ---
    const pinned = getPinnedCwds(targetAgent);
    const recent = getRecentCwds().filter(p => !pinned.includes(p));
    const dirs = [...pinned, ...recent].slice(0, 5);

    let selectedLocalIndex = 0;

    function renderLocalView() {
      const currentPinned = getPinnedCwds(targetAgent);
      const currentRecent = getRecentCwds().filter(p => !currentPinned.includes(p));
      const filledDirs = [...currentPinned, ...currentRecent].slice(0, 8);
      const maxIndex = filledDirs.length;
      if (selectedLocalIndex > maxIndex) selectedLocalIndex = maxIndex;

      localView.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:6px">
          ${filledDirs.map((dir, i) => {
            const isPinned = currentPinned.includes(dir);
            const isSelected = selectedLocalIndex === i;
            return `
              <div class="ns-cwd-row" data-local-row="${i}" style="display:flex;gap:6px;align-items:center;padding:4px 6px;border:1px solid ${isSelected ? 'var(--accent)' : 'transparent'};border-radius:8px;background:${isSelected ? 'var(--accent-dim,rgba(100,150,255,0.08))' : 'transparent'};cursor:pointer">
                <input type="radio" name="ns-local-cwd" class="ns-cwd-radio" data-local-radio="${i}" ${isSelected ? 'checked' : ''}>
                <input type="text" class="modal-text-input ns-cwd-item" value="${escapeHtml(dir)}" data-idx="${i}" style="flex:1;${isPinned ? '' : 'opacity:0.6'}">
                <button class="btn-test ns-pin-btn" data-idx="${i}" data-cwd="${escapeHtml(dir)}" style="padding:2px 6px;font-size:0.9em;${isPinned ? 'color:var(--accent)' : ''}" title="${isPinned ? '取消固定' : '固定'}">${isPinned ? '★' : '☆'}</button>
                <button class="btn-test ns-del-dir-btn" data-idx="${i}" data-cwd="${escapeHtml(dir)}" style="padding:2px 6px;font-size:0.9em" title="移除">✕</button>
              </div>
            `;
          }).join('')}
          <div class="ns-cwd-row" data-local-row="${filledDirs.length}" style="display:flex;gap:6px;align-items:center;padding:4px 6px;border:1px solid ${selectedLocalIndex === filledDirs.length ? 'var(--accent)' : 'transparent'};border-radius:8px;background:${selectedLocalIndex === filledDirs.length ? 'var(--accent-dim,rgba(100,150,255,0.08))' : 'transparent'};cursor:pointer">
            <input type="radio" name="ns-local-cwd" class="ns-cwd-radio" data-local-radio="${filledDirs.length}" ${selectedLocalIndex === filledDirs.length ? 'checked' : ''}>
            <input type="text" id="ns-cwd-custom" class="modal-text-input" placeholder="输入自定义目录" style="flex:1">
          </div>
        </div>
      `;

      localView.querySelectorAll('[data-local-row]').forEach(row => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('.ns-pin-btn') || e.target.closest('.ns-del-dir-btn')) return;
          selectedLocalIndex = Number(row.dataset.localRow);
          applyLocalSelection();
        });
      });

      localView.querySelectorAll('.ns-cwd-item, #ns-cwd-custom').forEach(input => {
        input.addEventListener('focus', () => {
          const row = input.closest('[data-local-row]');
          if (!row) return;
          selectedLocalIndex = Number(row.dataset.localRow);
          applyLocalSelection();
        });
      });

      localView.querySelectorAll('.ns-pin-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const rowInput = btn.closest('[data-local-row]')?.querySelector('.ns-cwd-item');
          const cwd = rowInput?.value?.trim() || btn.dataset.cwd;
          if (!cwd) return;
          const currentPinned2 = getPinnedCwds(targetAgent);
          if (currentPinned2.includes(cwd)) {
            removePinnedCwd(targetAgent, cwd);
          } else {
            savePinnedCwd(targetAgent, cwd);
          }
          selectedLocalIndex = Number(btn.dataset.idx || 0);
          renderLocalView();
        });
      });

      localView.querySelectorAll('.ns-del-dir-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const rowInput = btn.closest('[data-local-row]')?.querySelector('.ns-cwd-item');
          const cwd = rowInput?.value?.trim() || btn.dataset.cwd;
          if (!cwd) return;
          removePinnedCwd(targetAgent, cwd);
          let recents = getRecentCwds().filter(p => p !== cwd);
          try { localStorage.setItem(RECENT_CWD_KEY, JSON.stringify(recents)); } catch {}
          if (selectedLocalIndex > 0) selectedLocalIndex -= 1;
          renderLocalView();
        });
      });
    }

    // 仅同步选中态（高亮 + radio），不重建 DOM，避免打断正在编辑的输入框
    function applyLocalSelection() {
      localView.querySelectorAll('[data-local-row]').forEach(row => {
        const isSelected = Number(row.dataset.localRow) === selectedLocalIndex;
        row.style.border = '1px solid ' + (isSelected ? 'var(--accent)' : 'transparent');
        row.style.background = isSelected ? 'var(--accent-dim,rgba(100,150,255,0.08))' : 'transparent';
        const radio = row.querySelector('.ns-cwd-radio');
        if (radio) radio.checked = isSelected;
      });
    }

    renderLocalView();

    // --- Remote task view ---
    // Fetch dev config for SSH hosts
    let sshHosts = [];
    const prevOnDevConfig = _onDevConfig;
    send({ type: 'get_dev_config' });
    _onDevConfig = (config) => {
      sshHosts = config.ssh?.hosts || [];
      renderRemoteView();
    };

    function renderRemoteView() {
      if (sshHosts.length === 0) {
        remoteView.innerHTML = '<div class="settings-inline-note" style="text-align:center">请先在 设置 > 开发者设置 中添加 SSH 主机</div>';
        return;
      }
      remoteView.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:6px">
          ${sshHosts.map((host) => `
            <div style="display:flex;gap:8px;align-items:center;padding:8px;border:1px solid var(--border);border-radius:6px;cursor:pointer;${selectedHostId === host.id ? 'border-color:var(--accent);background:var(--accent-dim,rgba(100,150,255,0.08))' : ''}" data-host-select="${host.id}">
              <input type="radio" name="ns-ssh-host" value="${escapeHtml(host.id)}" ${selectedHostId === host.id ? 'checked' : ''} style="margin:0">
              <div style="flex:1">
                <div style="font-weight:600">${escapeHtml(host.name || '未命名')}</div>
                <div style="font-size:0.85em;color:var(--text-secondary)">${escapeHtml(host.user || '')}@${escapeHtml(host.host || '')}:${host.port || 22}${host.description ? ' · ' + escapeHtml(host.description) : ''}</div>
              </div>
            </div>
          `).join('')}
          ${selectedHostId ? `
            <div style="margin-top:8px">
              <label class="modal-field-label" style="margin-bottom:4px">远端工作目录（可选）</label>
              <input type="text" id="ns-remote-cwd" class="modal-text-input" placeholder="留空使用 SSH 默认目录">
            </div>
          ` : ''}
        </div>
      `;

      remoteView.querySelectorAll('[data-host-select]').forEach(el => {
        el.addEventListener('click', () => {
          selectedHostId = el.dataset.hostSelect;
          renderRemoteView();
        });
      });
    }
    renderRemoteView();

    function close() {
      overlay.remove();
      _onCwdSuggestions = null;
      _onDevConfig = prevOnDevConfig;
    }

    overlay.querySelector('#ns-close-btn').addEventListener('click', close);
    overlay.querySelector('#ns-cancel-btn').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    overlay.querySelector('#ns-create-btn').addEventListener('click', () => {
      if (currentTab === 'local') {
        const customInput = localView.querySelector('#ns-cwd-custom');
        const editedItems = Array.from(localView.querySelectorAll('.ns-cwd-item')).map(input => input.value.trim());
        let cwd = null;
        if (selectedLocalIndex === editedItems.length) {
          cwd = customInput?.value?.trim() || null;
        } else {
          cwd = editedItems[selectedLocalIndex] || null;
        }
        if (!cwd) {
          alert('请选择或输入工作目录');
          return;
        }
        pendingComposerDraftMigration = { agent: targetAgent };
        close();
        saveRecentCwd(cwd);
        submitNewSessionRequest({
          agent: targetAgent,
          mode: currentMode,
          taskMode: 'local',
          cwd,
          codexGateway: normalizeGatewayForAgent(targetAgent, overlay.querySelector('#ns-gateway-select')?.value || defaultNewSessionGateway(targetAgent)),
        });
      } else {
        // Remote task
        if (!selectedHostId) {
          alert('请选择一个 SSH 主机');
          return;
        }
        const remoteCwd = remoteView.querySelector('#ns-remote-cwd')?.value?.trim() || '';
        pendingComposerDraftMigration = { agent: targetAgent };
        close();
        submitNewSessionRequest({
          agent: targetAgent,
          mode: currentMode,
          taskMode: 'remote',
          sshHostId: selectedHostId,
          remoteCwd,
          codexGateway: normalizeGatewayForAgent(targetAgent, overlay.querySelector('#ns-gateway-select')?.value || defaultNewSessionGateway(targetAgent)),
        });
      }
    });
  }

  // --- Import Native Session Modal ---
  let _onNativeSessions = null;

  function showImportSessionModal() {
    if (currentAgent !== 'claude') return;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'import-session-overlay';

    overlay.innerHTML = `
      <div class="modal-panel modal-panel-wide">
        <div class="modal-header">
          <span class="modal-title">导入本地 CLI 会话</span>
          <button class="modal-close-btn" id="is-close-btn">✕</button>
        </div>
        <div class="modal-body" id="is-body">
          ${buildAgentContextCard('claude', '从 Claude 原生历史导入', '读取 ~/.claude/projects/ 下的会话文件，恢复对话文本与工具调用，并保留 Claude 侧续接上下文。')}
          <div class="modal-loading">正在加载…</div>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    function close() {
      overlay.remove();
      _onNativeSessions = null;
    }

    overlay.querySelector('#is-close-btn').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    _onNativeSessions = (groups) => {
      const body = overlay.querySelector('#is-body');
      if (!body) return;
      if (!groups || groups.length === 0) {
        body.innerHTML = `${buildAgentContextCard('claude', '从 Claude 原生历史导入', '读取 ~/.claude/projects/ 下的会话文件，恢复对话文本与工具调用，并保留 Claude 侧续接上下文。')}<div class="modal-empty">未找到本地 CLI 会话</div>`;
        return;
      }
      body.innerHTML = buildAgentContextCard('claude', '从 Claude 原生历史导入', '读取 ~/.claude/projects/ 下的会话文件，恢复对话文本与工具调用，并保留 Claude 侧续接上下文。');

      // 与 Codex 导入面板一致：关键词过滤，命中为空的分组整组隐藏
      const searchRow = document.createElement('div');
      searchRow.className = 'import-search-row';
      const search = document.createElement('input');
      search.type = 'text';
      search.className = 'modal-text-input';
      search.placeholder = '搜索标题或项目目录…';
      const count = document.createElement('span');
      count.className = 'import-search-count';
      searchRow.appendChild(search);
      searchRow.appendChild(count);
      body.appendChild(searchRow);

      const listEl = document.createElement('div');
      body.appendChild(listEl);

      const totalSessions = groups.reduce((n, g) => n + g.sessions.length, 0);

      const renderList = (keyword) => {
        const terms = String(keyword || '').toLowerCase().split(/\s+/).filter(Boolean);
        listEl.innerHTML = '';
        let shown = 0;

        for (const group of groups) {
          // Convert slug dir to readable path
          let readablePath = group.dir.replace(/-/g, '/');
          if (!readablePath.startsWith('/')) readablePath = '/' + readablePath;
          readablePath = readablePath.replace(/\/+/g, '/');

          const matched = group.sessions.filter((sess) => {
            if (terms.length === 0) return true;
            const haystack = [sess.title, sess.cwd, readablePath, sess.sessionId]
              .filter(Boolean).join(' ').toLowerCase();
            return terms.every((t) => haystack.includes(t));
          });
          if (matched.length === 0) continue;
          shown += matched.length;

          const groupEl = document.createElement('div');
          groupEl.className = 'import-group';
          const groupTitle = document.createElement('div');
          groupTitle.className = 'import-group-title';
          groupTitle.textContent = readablePath;
          groupEl.appendChild(groupTitle);
          for (const sess of matched) {
            const item = document.createElement('div');
            item.className = 'import-item';
            const info = document.createElement('div');
            info.className = 'import-item-info';
            const titleEl = document.createElement('div');
            titleEl.className = 'import-item-title';
            titleEl.textContent = sess.title;
            const meta = document.createElement('div');
            meta.className = 'import-item-meta';
            const cwdText = sess.cwd ? sess.cwd : '';
            const timeText = sess.updatedAt ? timeAgo(sess.updatedAt) : '';
            meta.textContent = [cwdText, timeText].filter(Boolean).join(' · ');
            info.appendChild(titleEl);
            info.appendChild(meta);
            const btn = document.createElement('button');
            btn.className = 'import-item-btn';
            btn.textContent = sess.alreadyImported ? '重新导入' : '导入';
            btn.addEventListener('click', () => {
              if (sess.alreadyImported) {
                if (!confirm('已导入过此会话，重新导入将覆盖已有内容。确认继续？')) return;
              } else {
                if (!confirm('由于 cc-web 与本地 CLI 的逻辑不同，导入会话需要解析后方可展示，导入后将覆盖已有内容。确认继续？')) return;
              }
              close();
              send({ type: 'import_native_session', sessionId: sess.sessionId, projectDir: group.dir });
            });
            item.appendChild(info);
            item.appendChild(btn);
            groupEl.appendChild(item);
          }
          listEl.appendChild(groupEl);
        }

        count.textContent = terms.length > 0 ? `${shown} / ${totalSessions}` : `共 ${totalSessions} 个会话`;
        if (shown === 0) {
          const empty = document.createElement('div');
          empty.className = 'modal-empty';
          empty.textContent = '没有匹配的会话';
          listEl.appendChild(empty);
        }
      };

      search.addEventListener('input', () => renderList(search.value));
      renderList('');
      search.focus();
    };

    send({ type: 'list_native_sessions' });
  }

  function showImportCodexSessionModal() {
    if (currentAgent !== 'codex') return;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'import-codex-session-overlay';

    overlay.innerHTML = `
      <div class="modal-panel modal-panel-wide">
        <div class="modal-header">
          <span class="modal-title">导入本地 Codex 会话</span>
          <button class="modal-close-btn" id="ics-close-btn">✕</button>
        </div>
        <div class="modal-body" id="ics-body">
          ${buildAgentContextCard('codex', '从 Codex rollout 历史导入', '读取 ~/.codex/sessions/ 下的 rollout 文件，恢复用户消息、助手输出、函数调用和 token 统计。')}
          <div class="modal-loading">正在加载 Codex 本地历史…</div>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    function close() {
      overlay.remove();
      _onCodexSessions = null;
    }

    overlay.querySelector('#ics-close-btn').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    _onCodexSessions = (items) => {
      const body = overlay.querySelector('#ics-body');
      if (!body) return;
      if (!items || items.length === 0) {
        body.innerHTML = `${buildAgentContextCard('codex', '从 Codex rollout 历史导入', '读取 ~/.codex/sessions/ 下的 rollout 文件，恢复用户消息、助手输出、函数调用和 token 统计。')}<div class="modal-empty">未找到本地 Codex 会话</div>`;
        return;
      }

      body.innerHTML = buildAgentContextCard('codex', '从 Codex rollout 历史导入', '读取 ~/.codex/sessions/ 下的 rollout 文件，恢复用户消息、助手输出、函数调用和 token 统计。');

      // 会话多达上百条，标题/路径都可能很长，加个搜索框按关键词过滤
      const searchRow = document.createElement('div');
      searchRow.className = 'import-search-row';
      const search = document.createElement('input');
      search.type = 'text';
      search.className = 'modal-text-input';
      search.placeholder = '搜索标题、目录或 thread id…';
      const count = document.createElement('span');
      count.className = 'import-search-count';
      searchRow.appendChild(search);
      searchRow.appendChild(count);
      body.appendChild(searchRow);

      const listEl = document.createElement('div');
      body.appendChild(listEl);

      const renderList = (keyword) => {
        // 空格分隔的多个关键词按 AND 匹配，顺序无关
        const terms = String(keyword || '').toLowerCase().split(/\s+/).filter(Boolean);
        const matched = items.filter((sess) => {
          if (terms.length === 0) return true;
          const haystack = [sess.title, sess.cwd, sess.threadId, sess.source, sess.cliVersion]
            .filter(Boolean).join(' ').toLowerCase();
          return terms.every((t) => haystack.includes(t));
        });

        count.textContent = terms.length > 0
          ? `${matched.length} / ${items.length}`
          : `共 ${items.length} 个会话`;

        listEl.innerHTML = '';
        if (matched.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'modal-empty';
          empty.textContent = '没有匹配的会话';
          listEl.appendChild(empty);
          return;
        }

        matched.forEach((sess) => {
          const item = document.createElement('div');
          item.className = 'import-item';

          const info = document.createElement('div');
          info.className = 'import-item-info';

          const titleEl = document.createElement('div');
          titleEl.className = 'import-item-title';
          titleEl.textContent = sess.title || sess.threadId;

          const meta = document.createElement('div');
          meta.className = 'import-item-meta';
          meta.textContent = [
            sess.cwd || '',
            sess.source ? `source:${sess.source}` : '',
            sess.updatedAt ? timeAgo(sess.updatedAt) : '',
          ].filter(Boolean).join(' · ');

          const tags = document.createElement('div');
          tags.className = 'import-item-tags';
          if (sess.cliVersion) {
            const ver = document.createElement('span');
            ver.className = 'import-item-tag';
            ver.textContent = `CLI ${sess.cliVersion}`;
            tags.appendChild(ver);
          }
          if (sess.source) {
            const source = document.createElement('span');
            source.className = 'import-item-tag';
            source.textContent = sess.source;
            tags.appendChild(source);
          }

          info.appendChild(titleEl);
          info.appendChild(meta);
          if (tags.children.length > 0) info.appendChild(tags);

          const btn = document.createElement('button');
          btn.className = 'import-item-btn';
          btn.textContent = sess.alreadyImported ? '重新导入' : '导入';
          btn.addEventListener('click', () => {
            const confirmed = sess.alreadyImported
              ? confirm('已导入过此 Codex 会话，重新导入将覆盖已有内容。确认继续？')
              : confirm('将解析本地 Codex rollout 历史并导入当前 Web 视图。确认继续？');
            if (!confirmed) return;
            close();
            send({ type: 'import_codex_session', threadId: sess.threadId, rolloutPath: sess.rolloutPath });
          });

          item.appendChild(info);
          item.appendChild(btn);
          listEl.appendChild(item);
        });
      };

      search.addEventListener('input', () => renderList(search.value));
      renderList('');
      search.focus();
    };

    send({ type: 'list_codex_sessions' });
  }

  // --- Helpers ---
  function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function timeAgo(dateStr) {
    if (!dateStr) return '';
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return '刚刚';
    if (mins < 60) return `${mins}分钟前`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}小时前`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}天前`;
    return new Date(dateStr).toLocaleDateString('zh-CN');
  }

  // --- Init ---
  applyTheme(currentTheme);
  setCurrentAgent(currentAgent);
  restoreComposerDraft();
  renderSessionList();
  connect();
  window.addEventListener('resize', updateCwdBadge);

  // Register Service Worker for mobile push notifications
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // 清理旧版密码缓存（已不再持久化明文密码）
  localStorage.removeItem('cc-web-pw');

  // Visibility change: re-sync state when user returns to tab (critical for mobile)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // 后台期间 scheduleRender 只累积了 pendingText，这里把流式气泡补渲染一次，
    // 不依赖服务端往返（运行中会话随后的 resume_generating 会再覆盖一次，结果一致）
    if (renderPendingHidden) {
      renderPendingHidden = false;
      flushRender();
    }
    // 切回本标签页：随后的 list_sessions 会重渲侧栏，重渲结束后把列表
    // 定位回正在看的会话（会话恢复走 session_info → applySessionSnapshot，
    // 那条路自己会置位，不依赖这里）
    if (ws && ws.readyState === 1 && currentSessionId) pendingSidebarReveal = true;
    if (!ws || ws.readyState > 1) {
      // WS is dead, force reconnect
      connect();
    } else if (ws.readyState === 1 && currentSessionId) {
      // 标签切后台不发 detach_view，WS 全程 OPEN：流式 delta 持续到达（pendingText 照常
      // 累积，tool_start/tool_end 直接改 DOM），历史消息树也从未被动过 —— 再来一次
      // load_session 等于把整棵树推倒重建，长会话要为此付 N 块 chunk 的重排代价。
      // 断线由 auth_result 的重连兜底负责重新 attach 并补齐 fullText，这里不必重复。
      // 仅当本地确实缺流式气泡（状态不一致）才回退到全量重载。
      if ((isGenerating || currentSessionRunning) && !document.getElementById('streaming-msg')) {
        send({ type: 'load_session', sessionId: currentSessionId });
      } else {
        send({ type: 'list_sessions' });
      }
    }
  });

  if (!authToken) {
    loginOverlay.hidden = false;
    app.hidden = true;
  } else {
    loginOverlay.hidden = true;
    app.hidden = false;
  }
})();
