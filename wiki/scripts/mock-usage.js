const http = require('http');

const PORT = Number(process.argv[2] || 18099);

function iso(day, hour, minute) {
  return `2026-${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`;
}

function row(id, startTime, model, spend, prompt, completion, cached) {
  return {
    request_id: id,
    startTime,
    endTime: startTime,
    model,
    spend,
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    metadata: { usage_object: { prompt_tokens_details: { cached_tokens: cached } } },
  };
}

const rows = [
  row('req_demo_01', iso('12-02', 9, 14), 'claude-opus-4-6', 18.42, 142000, 9200, 118000),
  row('req_demo_02', iso('12-02', 9, 38), 'claude-opus-4-6', 12.08, 98000, 6100, 82000),
  row('req_demo_03', iso('12-02', 10, 5), 'claude-sonnet-5-5', 4.36, 76000, 5400, 61000),
  row('req_demo_04', iso('12-02', 11, 22), 'gpt-5.1-codex', 6.91, 112000, 7400, 94000),
  row('req_demo_05', iso('12-02', 14, 3), 'claude-opus-4-6', 9.27, 88000, 5100, 71000),
  row('req_demo_06', iso('12-02', 16, 12), 'claude-sonnet-5-5', 3.18, 52000, 3900, 41000),
  row('req_demo_07', iso('12-01', 10, 10), 'claude-opus-4-6', 21.55, 168000, 11200, 140000),
  row('req_demo_08', iso('12-01', 15, 44), 'gpt-5.1-codex', 8.74, 131000, 8600, 108000),
  row('req_demo_09', iso('12-01', 17, 20), 'claude-sonnet-5-5', 2.65, 44000, 3100, 33000),
  row('req_demo_10', iso('11-28', 11, 2), 'claude-opus-4-6', 24.9, 189000, 12800, 162000),
  row('req_demo_11', iso('11-26', 16, 30), 'gpt-5.1-codex', 11.42, 149000, 9700, 121000),
  row('req_demo_12', iso('11-20', 9, 15), 'claude-opus-4-6', 17.63, 133000, 8900, 110000),
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (url.pathname === '/v1/chat/completions') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let prompt = '';
      try {
        prompt = JSON.parse(body)?.messages?.[0]?.content || '';
      } catch {}
      let candidates = [];
      const marker = prompt.indexOf('候选：');
      if (marker >= 0) {
        try { candidates = JSON.parse(prompt.slice(marker + 3).trim()); } catch {}
      }
      const titles = {
        '线上偶发 connection reset 报错排查': '网关连接重置排查与 keepalive 调优',
      };
      const suggestions = candidates.map((item) => ({
        id: item.id,
        title: titles[item.oldTitle] || `${String(item.oldTitle || '会话').slice(0, 20)} 复盘`,
      }));
      res.end(JSON.stringify({
        choices: [{
          message: { role: 'assistant', content: JSON.stringify(suggestions) },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
      }));
    });
    return;
  }

  if (url.pathname === '/api/status') {
    res.end(JSON.stringify({
      data: { quota_display_type: 'CNY', usd_exchange_rate: 1, quota_per_unit: 1 },
    }));
    return;
  }

  if (url.pathname === '/api/usage/token/') {
    res.end(JSON.stringify({
      data: {
        object: 'token_usage',
        name: '团队共享 key',
        unlimited_quota: true,
        total_used: 1880.4,
        total_granted: 0,
        expires_at: 0,
        user_quota: { total_available: 119.6, total_used: 1880.4 },
      },
    }));
    return;
  }

  if (url.pathname === '/api/log/token') {
    res.end(JSON.stringify({
      data: [{
        created_at: Math.floor(Date.now() / 1000) - 1800,
        other: JSON.stringify({
          subscription_total: 3000,
          subscription_used: 426.8,
          subscription_remain: 2573.2,
          subscription_plan_title: '团队标准版',
          billing_source: 'subscription',
        }),
      }],
    }));
    return;
  }

  if (url.pathname === '/spend/logs/v2') {
    const toMs = (value) => {
      if (!value) return null;
      const ms = Date.parse(String(value).replace(' ', 'T') + 'Z');
      return Number.isFinite(ms) ? ms : null;
    };
    const startMs = toMs(url.searchParams.get('start_date'));
    const endMs = toMs(url.searchParams.get('end_date'));
    const filtered = rows.filter((item) => {
      const at = Date.parse(item.startTime);
      if (!Number.isFinite(at)) return false;
      if (startMs !== null && at < startMs) return false;
      if (endMs !== null && at >= endMs) return false;
      return true;
    });
    res.end(JSON.stringify({ data: filtered, total_pages: 1, total_is_capped: false }));
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock usage listening on ${PORT}`);
});
