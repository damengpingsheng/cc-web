#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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
  // cc-web can place `resume` after other `codex exec` options (e.g. --json, -s).
  const isResume = args[0] === 'exec' && args.includes('resume');
  const threadId = (() => {
    if (!isResume) return `mock-${crypto.randomUUID()}`;
    for (let i = args.length - 1; i >= 2; i--) {
      const arg = args[i];
      if (arg === '-' || String(arg).startsWith('-')) continue;
      return arg;
    }
    return `mock-${crypto.randomUUID()}`;
  })();
  const input = (await readStdin()).trim();
  const imageCount = args.filter((arg) => arg === '--image').length;
  const statePath = path.join(os.tmpdir(), `cc-web-mock-codex-${threadId}.json`);
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {}

  process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`);
  process.stdout.write(`${JSON.stringify({ type: 'turn.started' })}\n`);

  if (input === 'trigger codex benign stderr') {
    process.stderr.write('2026-11-04T08:28:05.057427Z ERROR codex_memories_write::phase2: Phase 2 no changes\n');
  }

  if (input === 'trigger codex missing tool output with answer') {
    process.stderr.write('ERROR custom tool call output is missing for call id: call_historical\n');
  }

  if (input === 'trigger codex missing tool output' && isResume) {
    process.stderr.write('ERROR custom tool call output is missing for call id: call_historical\n');
    process.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 0 } })}\n`);
    return;
  }

  const emitEmptyFinal = () => {
    const itemId = `item_empty_final_tool_${Date.now()}`;
    process.stdout.write(`${JSON.stringify({
      type: 'item.started',
      item: {
        id: itemId,
        type: 'command_execution',
        command: '/bin/bash -lc true',
        aggregated_output: '',
        exit_code: null,
        status: 'in_progress',
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'item.completed',
      item: {
        id: itemId,
        type: 'command_execution',
        command: '/bin/bash -lc true',
        aggregated_output: '',
        exit_code: 0,
        status: 'completed',
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 0 } })}\n`);
  };

  if (input === 'trigger codex abort output') {
    const itemId = 'item_abort_custom';
    process.stdout.write(`${JSON.stringify({
      type: 'item.started',
      item: {
        id: itemId,
        type: 'custom_tool_call',
        name: 'exec',
        input: 'wait for cancellation',
        status: 'in_progress',
      },
    })}\n`);
    const keepAlive = setInterval(() => {}, 1000);
    process.once('SIGINT', () => {
      clearInterval(keepAlive);
      const output = [
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: itemId,
            type: 'custom_tool_call',
            name: 'exec',
            text: 'cancelled by SIGINT',
            status: 'cancelled',
          },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'item_abort_message', type: 'agent_message', text: 'Codex abort handled.' },
        }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
      ].join('\n') + '\n';
      process.stdout.write(output, () => process.exit(0));
    });
    return;
  }

  if (input === 'trigger codex midrun limit' || input === 'trigger codex cumulative usage') {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const rolloutDir = path.join(codexHome, 'sessions', '2026', '11', '26');
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, `rollout-2026-11-26T00-00-00-${threadId}.jsonl`);
    const cumulative = input === 'trigger codex cumulative usage';
    fs.writeFileSync(rolloutPath, [
      JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: threadId } }),
      JSON.stringify(cumulative ? {
        timestamp: new Date().toISOString(), type: 'token_usage_record',
        payload: { usage: { input_tokens: 1000 }, turn_token_usage: { input_tokens: 1500000 } },
      } : {
        timestamp: new Date().toISOString(),
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 850000, cached_input_tokens: 0, output_tokens: 100 } } },
      }),
      '',
    ].join('\n'));
    if (cumulative) {
      setTimeout(() => {
        process.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'cum_msg', type: 'agent_message', text: 'CODEX_CUMULATIVE_OK' } })}\n`);
        process.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, output_tokens: 10 } })}\n`);
      }, 1200);
      return;
    }
    process.stdout.write(`${JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_codex_midrun_msg', type: 'agent_message', text: 'CODEX_HALF_OUTPUT' },
    })}\n`);
    const keepAlive = setInterval(() => {}, 1000);
    process.once('SIGINT', () => {
      clearInterval(keepAlive);
      process.exit(0);
    });
    return;
  }

  if (input === 'trigger codex repeated empty final') {
    state.codexRepeatEmptyFinal = true;
    fs.writeFileSync(statePath, JSON.stringify(state));
    emitEmptyFinal();
    return;
  }

  if (input === 'trigger codex empty final' || (state.codexRepeatEmptyFinal && input.includes('没有生成最终回答'))) {
    emitEmptyFinal();
    return;
  }

  if (/pwd/i.test(input)) {
    process.stdout.write(`${JSON.stringify({
      type: 'item.started',
      item: {
        id: 'item_cmd',
        type: 'command_execution',
        command: '/bin/bash -lc pwd',
        aggregated_output: '',
        exit_code: null,
        status: 'in_progress',
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_cmd',
        type: 'command_execution',
        command: '/bin/bash -lc pwd',
        aggregated_output: '/tmp/mock-codex\n',
        exit_code: 0,
        status: 'completed',
      },
    })}\n`);
  }

  if (input === 'explain codex context window prose') {
    process.stdout.write(`${JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_msg',
        type: 'agent_message',
        text: 'Normal Codex prose discussing context window, maximum context length, and Prompt is too long.',
      },
    })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 25));
    process.stdout.write(`${JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 },
    })}\n`);
    return;
  }

  if (input === '/compact') {
    state.compacted = true;
    fs.writeFileSync(statePath, JSON.stringify(state));
  }

  const isInitPrompt = input === '/init' || input.includes('You are running cc-web\'s /init for a Codex session.');

  if (isInitPrompt) {
    const agentsPath = path.join(process.cwd(), 'AGENTS.md');
    fs.writeFileSync(agentsPath, '# AGENTS.md\n\nGenerated by mock Codex /init.\n');
  }

  const isContextLimitPrompt = input === 'trigger codex context limit'
    || input === 'trigger codex detached context limit';
  if (isContextLimitPrompt && !state.compacted) {
    const fail = () => {
      process.stdout.write(`${JSON.stringify({
        type: 'turn.failed',
        error: { message: 'Context window exceeded. Please use /compact and retry.' },
      })}\n`);
      process.exit(1);
    };
    if (input === 'trigger codex detached context limit') setTimeout(fail, 500);
    else fail();
    return;
  }

  const responseText = input === '/compact'
    ? 'Codex compact finished.'
    : isInitPrompt
      ? 'Codex init finished.'
      : input.includes('trigger codex incidental jira example')
        ? '排查命令示例：jira_LAGSW-1234；验证样例：AX615-9890。'
      : input.includes('没有生成最终回答')
        ? 'Codex recovered final summary.'
        : `Codex mock handled (${imageCount} image): ${input}`;

  if (!isContextLimitPrompt || state.compacted) process.stdout.write(`${JSON.stringify({
    type: 'item.completed',
    item: {
      id: 'item_msg',
      type: 'agent_message',
      text: responseText,
    },
  })}\n`);

  if (isContextLimitPrompt && state.compacted) {
    try { fs.unlinkSync(statePath); } catch {}
  }

  if (!isContextLimitPrompt || state.compacted) {
    // Keep a measurable turn window for cc-web's turn.started -> turn.completed speed.
    // The gap must exceed the FileTailer poll interval used when fs.watch is
    // unavailable (100ms); otherwise both lines land in one batched read and the
    // server computes a 0ms duration.
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.stdout.write(`${JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 5 },
    })}\n`);
  }
})();
