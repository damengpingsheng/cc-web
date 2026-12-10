/**
 * Client gateway routing values shared by session persistence and runtime spawn.
 *
 * The two legacy values remain accepted so existing sessions keep their traffic
 * path after an upgrade: apirouter -> direct-apirouter, localproxy -> proxy-apirouter.
 */

const GATEWAY_IDS = Object.freeze([
  'proxy-apirouter',
  'proxy-llmproxy',
  'direct-apirouter',
  'direct-llmproxy',
  'direct-mm_magpie',
]);

const GATEWAY_LABELS = Object.freeze({
  'proxy-apirouter': '代理走 apirouter',
  'proxy-llmproxy': '代理走 llmproxy',
  'direct-apirouter': '直连 apirouter',
  'direct-llmproxy': '直连 llmproxy',
  'direct-mm_magpie': '直连 mm_magpie',
});

// agy 的空字符串表示「不绑定网关」，由 CLI 自行读取 ~/.agents/antigravity.env
// 或团队默认配置；其余 agent 仍必须有明确路由。
const CLI_DEFAULT_GATEWAY = 'cli-default';

const DEFAULT_NEW_SESSION_GATEWAYS = Object.freeze({
  claude: 'direct-llmproxy',
  codex: 'proxy-llmproxy',
  agy: '',
});

const LEGACY_GATEWAYS = Object.freeze({
  apirouter: 'direct-apirouter',
  localproxy: 'proxy-apirouter',
});

function normalizeGateway(value, fallback = 'direct-apirouter') {
  const raw = String(value || '').trim();
  if (GATEWAY_IDS.includes(raw)) return raw;
  if (LEGACY_GATEWAYS[raw]) return LEGACY_GATEWAYS[raw];
  return fallback;
}

function gatewayParts(value, fallback = 'direct-apirouter') {
  const gateway = normalizeGateway(value, fallback);
  const [transport, upstream] = gateway.split('-');
  return { gateway, transport, upstream };
}

function isProxyGateway(value) {
  return gatewayParts(value).transport === 'proxy';
}

function gatewayLabel(value) {
  return GATEWAY_LABELS[normalizeGateway(value)];
}

function defaultNewSessionGateway(agent) {
  // agy 的默认值是空字符串，不能用 || 兜底成 direct-apirouter。
  return Object.prototype.hasOwnProperty.call(DEFAULT_NEW_SESSION_GATEWAYS, agent)
    ? DEFAULT_NEW_SESSION_GATEWAYS[agent]
    : 'direct-apirouter';
}

function normalizeGatewayForAgent(agent, value, fallback = 'direct-apirouter') {
  const raw = String(value || '').trim();
  if (agent === 'agy' && (!raw || raw === CLI_DEFAULT_GATEWAY)) return '';
  const normalized = normalizeGateway(raw, fallback);
  if (agent !== 'agy') return normalized;
  const parts = gatewayParts(normalized, fallback);
  return `direct-${parts.upstream}`;
}

module.exports = {
  GATEWAY_IDS,
  GATEWAY_LABELS,
  LEGACY_GATEWAYS,
  CLI_DEFAULT_GATEWAY,
  DEFAULT_NEW_SESSION_GATEWAYS,
  normalizeGateway,
  normalizeGatewayForAgent,
  gatewayParts,
  isProxyGateway,
  gatewayLabel,
  defaultNewSessionGateway,
};
