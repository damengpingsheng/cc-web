/**
 * APIRouter / llmproxy / MM Magpie 独立网关配置。
 *
 * 环境变量优先，其次读取当前用户的 ~/.agents/codex.env 与 claude.env。
 * 凭据严格按 APIROUTER_* / LLMPROXY_* / MM_MAGPIE_* 前缀解析，不回退到 OPENAI_API_KEY。
 */

const fs = require('fs');
const path = require('path');

function normalizeGatewayBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function normalizeUsageBaseUrl(value) {
  return normalizeGatewayBaseUrl(value).replace(/\/v1$/i, '');
}

function parseEnvFile(text, lookup = () => '') {
  const parsed = {};
  const readValue = (name) => lookup(name) || parsed[name] || '';
  const expand = (value) => value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_, braced, plain) => readValue(braced || plain),
  );
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    parsed[match[1]] = expand(value);
  }
  return parsed;
}

function createGatewayEnvResolver({ env = process.env, envPath, claudeEnvPath, antigravityEnvPath } = {}) {
  const agentsEnvPath = envPath || path.join(env.HOME || env.USERPROFILE || '', '.agents', 'codex.env');
  const agentsClaudeEnvPath = claudeEnvPath || path.join(env.HOME || env.USERPROFILE || '', '.agents', 'claude.env');
  const agentsAgyEnvPath = antigravityEnvPath || path.join(env.HOME || env.USERPROFILE || '', '.agents', 'antigravity.env');

  function readFile(targetPath) {
    try {
      return parseEnvFile(fs.readFileSync(targetPath, 'utf8'), (name) => env[name] || '');
    } catch {
      return {};
    }
  }

  function readEnvFile() {
    return readFile(agentsEnvPath);
  }

  function readClaudeEnvFile() {
    return readFile(agentsClaudeEnvPath);
  }

  function readAgyEnvFile() {
    return readFile(agentsAgyEnvPath);
  }

  function resolve(name) {
    if (env[name]) return env[name];
    const codexValue = readEnvFile()[name];
    if (codexValue) return codexValue;
    const claudeValue = readClaudeEnvFile()[name];
    if (claudeValue) return claudeValue;
    return '';
  }

  function resolveAgyDefaultGateway() {
    const agyEnv = readAgyEnvFile();
    const baseUrl = normalizeGatewayBaseUrl(
      env.ANTIGRAVITY_GEMINI_BASE_URL || agyEnv.ANTIGRAVITY_GEMINI_BASE_URL || '',
    ).replace(/\/v1$/i, '');
    const apiKey = env.ANTIGRAVITY_GEMINI_API_KEY
      || agyEnv.ANTIGRAVITY_GEMINI_API_KEY
      || '';
    return {
      baseUrl,
      apiKey: apiKey && apiKey !== 'replace-me' ? apiKey : '',
    };
  }

  function resolveGateway(gateway) {
    const prefix = gateway === 'llmproxy' ? 'LLMPROXY'
      : gateway === 'mm_magpie' ? 'MM_MAGPIE' : 'APIROUTER';
    return {
      baseUrl: normalizeGatewayBaseUrl(resolve(`${prefix}_BASE_URL`)),
      apiKey: resolve(`${prefix}_API_KEY`),
    };
  }

  function resolveAnthropicGateway(gateway) {
    const prefix = gateway === 'llmproxy' ? 'LLMPROXY'
      : gateway === 'mm_magpie' ? 'MM_MAGPIE' : 'APIROUTER';
    const baseUrl = normalizeGatewayBaseUrl(resolve(`${prefix}_BASE_URL`))
      || (gateway === 'llmproxy' ? normalizeGatewayBaseUrl(resolve('ANTHROPIC_BASE_URL')) : '');
    const authToken = resolve(`${prefix}_ANTHROPIC_AUTH_TOKEN`)
      || resolve(`${prefix}_API_KEY`)
      || (gateway === 'llmproxy' ? resolve('ANTHROPIC_AUTH_TOKEN') : '');
    return {
      // Anthropic clients append /v1/messages themselves.
      baseUrl: baseUrl.replace(/\/v1$/i, ''),
      authToken,
    };
  }

  function loadUsageConfig(raw, prefix, defaults) {
    const baseUrl = resolve(`${prefix}_BASE_URL`) || raw?.baseUrl;
    return {
      ...defaults,
      ...raw,
      baseUrl: normalizeUsageBaseUrl(baseUrl),
      authToken: resolve(`${prefix}_API_KEY`),
    };
  }

  return {
    readEnvFile,
    readClaudeEnvFile,
    readAgyEnvFile,
    resolve,
    resolveGateway,
    resolveAnthropicGateway,
    resolveAgyDefaultGateway,
    loadUsageConfig,
  };
}

module.exports = {
  normalizeGatewayBaseUrl,
  normalizeUsageBaseUrl,
  parseEnvFile,
  createGatewayEnvResolver,
};
