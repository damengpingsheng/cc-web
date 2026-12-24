#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
  });
}

(async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'models') {
    if (process.env.MOCK_AGY_MODELS_ENV_PROBE) {
      try {
        // 只记录变量是否存在，不把口令值落盘。
        fs.writeFileSync(process.env.MOCK_AGY_MODELS_ENV_PROBE, process.env.CC_WEB_PASSWORD ? 'present' : 'absent');
      } catch {}
    }
    const delayMs = Number(process.env.MOCK_AGY_MODELS_DELAY_MS || 0);
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    process.stdout.write('gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n');
    return;
  }

  if (args[0] === 'acp') {
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let activeModel = 'gemini-4-hydrogen-medium';
    const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
    const readAcpUsage = () => {
      let used = Number(process.env.MOCK_AGY_ACP_USED || 5250);
      let size = Number(process.env.MOCK_AGY_ACP_SIZE || 1048576);
      if (process.env.MOCK_AGY_ACP_STATE_FILE) {
        try {
          const parsed = JSON.parse(fs.readFileSync(process.env.MOCK_AGY_ACP_STATE_FILE, 'utf8'));
          if (Number.isFinite(Number(parsed.used))) used = Number(parsed.used);
          if (Number.isFinite(Number(parsed.size))) size = Number(parsed.size);
        } catch {}
      }
      return { used, size };
    };
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req;
      try { req = JSON.parse(trimmed); } catch { return; }
      if (req.method === 'initialize') {
        send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
      } else if (req.method === 'session/resume') {
        if (process.env.MOCK_AGY_ACP_LOG) {
          try { fs.appendFileSync(process.env.MOCK_AGY_ACP_LOG, `${req.params?.sessionId || ''}\n`); } catch {}
        }
        send({ jsonrpc: '2.0', id: req.id, result: { models: { currentModelId: activeModel } } });
      } else if (req.method === 'session/set_model') {
        if (req.params?.modelId) activeModel = req.params.modelId;
        const { used, size } = readAcpUsage();
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: req.params?.sessionId,
            update: { sessionUpdate: 'usage_update', used, size },
          },
        });
        send({ jsonrpc: '2.0', id: req.id, result: {} });
      } else if (req.method === 'session/close') {
        send({ jsonrpc: '2.0', id: req.id, result: {} });
      } else if (req.id !== undefined) {
        send({ jsonrpc: '2.0', id: req.id, result: {} });
      }
    });
    return;
  }

  if (!args.includes('--input-format') || args[args.indexOf('--input-format') + 1] !== 'stream-json') {
    process.stderr.write('Error: missing --input-format stream-json\n');
    process.exit(1);
  }
  if (!args.includes('--output-format') || args[args.indexOf('--output-format') + 1] !== 'stream-json') {
    process.stderr.write('Error: missing --output-format stream-json\n');
    process.exit(1);
  }
  if (!args.includes('-p=') && !args.includes('--print=')) {
    process.stderr.write('Error: empty prompt flag -p= is required\n');
    process.exit(1);
  }
  if (args.includes('--trigger-epipe-exit') || process.env.MOCK_AGY_EPIPE === '1') {
    process.stderr.write('Mock early exit before reading stdin\n');
    process.exit(2);
  }

  const rawStdin = (await readStdin()).trim();
  const firstLine = rawStdin.split('\n').find(Boolean) || '';
  let payload;
  try {
    payload = JSON.parse(firstLine);
  } catch {
    process.stderr.write('Error: invalid stdin JSON\n');
    process.exit(1);
  }
  if (payload?.event !== 'user' || !Array.isArray(payload?.message?.content)) {
    process.stderr.write('Error: stdin must be {"event":"user","message":{"content":[...]}}\n');
    process.exit(1);
  }
  if (payload.message.content.some((b) => b?.type !== 'text')) {
    process.stderr.write('Error: agy stream-json only supports text content blocks\n');
    process.exit(1);
  }
  const effectiveInput = payload.message.content.map((b) => b.text || '').join('\n').trim();

  const convIdx = args.indexOf('--conversation');
  const isResume = convIdx >= 0 && Boolean(args[convIdx + 1]);
  const convId = isResume ? args[convIdx + 1] : `agy-${crypto.randomUUID()}`;
  const modelIdx = args.indexOf('--model');
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-hydrogen-medium';
  const effortIdx = args.indexOf('--effort');
  const effort = effortIdx >= 0 ? args[effortIdx + 1] : '';
  const addDirCount = args.filter((a) => a === '--add-dir').length;

  process.stdout.write(`${JSON.stringify({
    event: 'init',
    conversation_id: convId,
    init: { model, cwd: process.cwd(), permission_mode: 'always-proceed' },
  })}\n`);

  process.stdout.write(`${JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 0,
      state: 'DONE',
      step_type: 'user_input',
    },
  })}\n`);

  if (effectiveInput.includes('trigger agy context limit')) {
    process.stdout.write(`${JSON.stringify({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        error: 'maximum context length exceeded for this model',
        duration_seconds: 0.2,
      },
    })}\n`);
    process.exit(3);
  }

  if (effectiveInput.includes('trigger agy error')) {
    process.stdout.write(`${JSON.stringify({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        error: 'Mock Antigravity execution failure',
        duration_seconds: 0.2,
      },
    })}\n`);
    process.exit(3);
  }

  if (effectiveInput.includes('trigger agy upstream disabled')) {
    process.stdout.write(`${JSON.stringify({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        error: 'Forbidden: Antigravity Native (local agy CLI): "agy bridge: Google has disabled this account\'s access to Antigravity for violating the Terms of Service (HTTP 403)"',
        duration_seconds: 0.2,
      },
    })}\n`);
    process.exit(3);
  }

  process.stdout.write(`${JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'pwd' },
      },
    },
  })}\n`);

  process.stdout.write(`${JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      duration_seconds: 0.05,
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'pwd' },
        output: '/tmp/mock-agy-cwd',
      },
    },
  })}\n`);

  const metaTag = [
    `resume=${isResume}`,
    `syncDisabled=${process.env.ANTIGRAVITY_USER_SYNC_DISABLED || '0'}`,
    `model=${model}`,
    `effort=${effort || 'none'}`,
    `addDir=${addDirCount}`,
    `gw=${process.env.AGY_LLM_GATEWAY_URL || 'default'}`,
  ].join(' ');
  const replyText = `Agy mock handled: ${effectiveInput} [${metaTag}]`;

  process.stdout.write(`${JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: replyText.slice(0, 18),
    },
  })}\n`);

  process.stdout.write(`${JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: replyText.slice(18),
      duration_seconds: 0.04,
      usage: {
        input_tokens: 1000,
        output_tokens: 250,
        thinking_tokens: 50,
        cache_read_tokens: 4000,
        total_tokens: 5250,
      },
    },
  })}\n`);

  process.stdout.write(`${JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: replyText,
      duration_seconds: 2.0,
      num_turns: 1,
      usage: {
        input_tokens: 1000,
        output_tokens: 250,
        thinking_tokens: 50,
        cache_read_tokens: 4000,
        total_tokens: 5250,
      },
    },
  })}\n`);
})();
