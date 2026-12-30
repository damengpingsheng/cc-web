/**
 * Lightweight client for the shared local gateway router (orca-gateway-router /route/*).
 *
 * Probes the loopback router's /health endpoint with short TTL caching and loads
 * its 0600 data-token. When the shared router is offline or unconfigured, callers
 * transparently fall back to direct upstream connections so cc-web stays standalone.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const DEFAULT_ROUTER_URL = 'http://127.0.0.1:18787';
const DISABLED_RE = /^(off|false|0|disabled|none)$/i;
const VALID_UPSTREAMS = new Set(['llmproxy', 'apirouter', 'mm_magpie']);
const VALID_AGENTS = new Set(['claude', 'codex', 'agy']);

function normalizeRouterBaseUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return DEFAULT_ROUTER_URL;
  if (DISABLED_RE.test(text)) return '';
  return text.replace(/\/+$/, '');
}

function buildSharedRouteUrl(baseUrl, upstream, agent, suffix = '') {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase || !VALID_UPSTREAMS.has(upstream) || !VALID_AGENTS.has(agent)) {
    return '';
  }
  return `${cleanBase}/route/${upstream}/${agent}${suffix}`;
}

function fetchLocalHealthJson(healthUrl, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(healthUrl);
    } catch {
      resolve(null);
      return;
    }
    const mod = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname || '/'}${parsed.search || ''}`,
        method: 'GET',
        timeout: timeoutMs,
        headers: { Connection: 'close' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 16384) body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(null);
          try {
            finish(JSON.parse(body));
          } catch {
            finish(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

function createGatewayRouterClient({
  env = process.env,
  log = null,
  ttlMs = 5000,
  timeoutMs = 400,
  healthFetcher = fetchLocalHealthJson,
} = {}) {
  const baseUrl = normalizeRouterBaseUrl(env.CC_WEB_GATEWAY_ROUTER_URL);
  let cache = null;
  let cacheAt = 0;
  let inFlight = null;
  let warnedMissingToken = false;

  function resolveTokenCandidates() {
    const explicitFile = String(env.CC_WEB_GATEWAY_ROUTER_TOKEN_FILE || '').trim();
    if (explicitFile) return [explicitFile];
    const home = String(env.HOME || env.USERPROFILE || '').trim();
    if (!home) return [];
    return [
      path.join(home, 'Tools', 'orca-gateway-router', 'data-token'),
      path.join(home, 'ai_workspace', 'orca-gateway-router', 'server', 'data-token'),
    ];
  }

  function readDataToken() {
    const direct = String(env.CC_WEB_GATEWAY_ROUTER_TOKEN || '').trim();
    if (direct) return direct;
    for (const filePath of resolveTokenCandidates()) {
      try {
        const text = fs.readFileSync(filePath, 'utf8').trim();
        if (text) return text;
      } catch {}
    }
    return '';
  }

  async function probe({ force = false } = {}) {
    if (!baseUrl) {
      return { available: false, reason: 'disabled', baseUrl: '', dataToken: '' };
    }
    const now = Date.now();
    if (!force && cache && now - cacheAt < ttlMs) {
      return cache;
    }
    if (inFlight) return inFlight;

    inFlight = (async () => {
      const health = await healthFetcher(`${baseUrl}/health`, timeoutMs);
      if (!health || health.ok !== true || health.stateless_route !== true) {
        const res = {
          available: false,
          reason: health ? 'unsupported' : 'unreachable',
          baseUrl,
          dataToken: '',
        };
        cache = res;
        cacheAt = Date.now();
        return res;
      }
      const dataAuthRequired = Boolean(health.data_auth_required);
      const dataToken = readDataToken();
      if (dataAuthRequired && !dataToken) {
        if (!warnedMissingToken) {
          warnedMissingToken = true;
          log?.('WARN', 'gateway_router_missing_token', {
            baseUrl,
            message: 'Shared gateway router requires data-token but none was found; falling back to direct gateway.',
          });
        }
        const res = {
          available: false,
          reason: 'missing_token',
          baseUrl,
          dataToken: '',
        };
        cache = res;
        cacheAt = Date.now();
        return res;
      }
      warnedMissingToken = false;
      const res = {
        available: true,
        reason: 'ok',
        baseUrl,
        dataToken,
        version: String(health.version || ''),
        dataAuthRequired,
      };
      cache = res;
      cacheAt = Date.now();
      return res;
    })();

    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  }

  function clearCache() {
    cache = null;
    cacheAt = 0;
  }

  return {
    baseUrl,
    readDataToken,
    probe,
    clearCache,
    buildRouteUrl: (upstream, agent, suffix = '') => buildSharedRouteUrl(baseUrl, upstream, agent, suffix),
  };
}

module.exports = {
  DEFAULT_ROUTER_URL,
  normalizeRouterBaseUrl,
  buildSharedRouteUrl,
  createGatewayRouterClient,
};
