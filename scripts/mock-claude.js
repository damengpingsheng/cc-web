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

function createStreamLineReader() {
  let buf = '';
  const queued = [];
  const waiters = [];
  function dispatch(line) {
    for (let i = 0; i < waiters.length; i++) {
      let matched = false;
      try { matched = waiters[i].pred(line); } catch {}
      if (matched) {
        const waiter = waiters.splice(i, 1)[0];
        waiter.resolve(line);
        return;
      }
    }
    queued.push(line);
  }
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) dispatch(line);
    }
  });
  process.stdin.on('end', () => {
    const tail = buf.trim();
    buf = '';
    if (tail) dispatch(tail);
    for (const waiter of waiters.splice(0)) waiter.resolve(null);
  });
  return {
    nextLineWith(pred) {
      for (let i = 0; i < queued.length; i++) {
        let matched = false;
        try { matched = pred(queued[i]); } catch {}
        if (matched) return Promise.resolve(queued.splice(i, 1)[0]);
      }
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
  };
}

(async function main() {
  const args = process.argv.slice(2);
  const resumeIndex = args.indexOf('--resume');
  const inputFormatIndex = args.indexOf('--input-format');
  const sessionId = resumeIndex >= 0 && args[resumeIndex + 1]
    ? args[resumeIndex + 1]
    : crypto.randomUUID();

  // Regression-only: dump the per-spawn settings file so tests can assert which
  // upstream URL a Claude turn actually used (proxy vs direct share the flag).
  const settingsIndex = args.indexOf('--settings');
  const settingsDump = process.env.MOCK_CLAUDE_SETTINGS_DUMP || '';
  if (settingsDump && settingsIndex >= 0 && args[settingsIndex + 1]) {
    try {
      const settings = JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8'));
      fs.appendFileSync(settingsDump, `${JSON.stringify({ args, settings })}\n`);
    } catch {}
  }

  const usesStreamJson = inputFormatIndex >= 0 && args[inputFormatIndex + 1] === 'stream-json';
  // 真实 Claude CLI 的 stream-json 输入边读边处理、在收到 result 后等 stdin 关闭才退出；
  // mock 也按行取第一条消息，并保持 stdin 打开以接收交互 control_response。
  const streamReader = usesStreamJson ? createStreamLineReader() : null;
  const input = streamReader ? String(await streamReader.nextLineWith(() => true) || '').trim() : (await readStdin()).trim();

  process.stdout.write(`${JSON.stringify({ type: 'system', session_id: sessionId })}\n`);

  // Resolve effectiveInput so /goal detection works for both text stdin and stream-json input.
  let streamPayload = null;
  let effectiveInput = input;
  if (usesStreamJson) {
    try { streamPayload = JSON.parse(input.split('\n').find(Boolean) || '{}'); } catch {}
    const blocks = streamPayload?.message?.content || [];
    effectiveInput = blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text || '')
      .join(' ')
      .trim();
  }

  // Per-session compact state: mirrors mock-codex.js so the P0 auto-compact retry
  // chain (fail once with a token-limit error -> /compact -> replay) can be exercised.
  const statePath = path.join(os.tmpdir(), `cc-web-mock-claude-${sessionId}.json`);
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {}

  if (/^\/goal(?:\s|$)/i.test(effectiveInput)) {
    // Simulate two-turn goal: assistant -> synthetic user(Stop hook feedback) -> assistant -> result.
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'GOAL_TURN_1' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      isSynthetic: true,
      message: { role: 'user', content: [{ type: 'text', text: 'Stop hook feedback:\n[goal]: keep going' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'GOAL_TURN_2' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      duration_api_ms: 1500,
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 50,
        output_tokens: 40,
      },
    })}\n`);
    return;
  }

  if (effectiveInput === 'trigger claude skill context') {
    const toolUseId = 'call_mock_skill_context';
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Skill', input: { skill: 'mock-skill' } }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'Launching skill: mock-skill' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      isSynthetic: true,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Base directory for this skill: /tmp/mock-skill\n\n# Mock Skill\n\nSKILL_CONTEXT_SHOULD_BE_HIDDEN' }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'SKILL_CONTEXT_HIDDEN_OK' }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      duration_api_ms: 1500,
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 50,
        output_tokens: 40,
      },
    })}\n`);
    return;
  }

  // Token-limit error mode (P0 coverage): the first run of this prompt fails like the
  // real CLI does when the resumed transcript exceeds the model context window.
  // cc-web must detect it (isContextLimitError) and auto-inject /compact + replay.
  if (effectiveInput === 'trigger claude context limit' && !state.compacted) {
    process.stderr.write('API Error: Prompt is too long: 1048576 tokens > 1000000 maximum\n');
    process.exit(1);
  }

  if (effectiveInput === 'trigger claude auto compact p0 loop') {
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    if (homeDir) {
      const projDir = path.join(homeDir, '.claude', 'projects', path.resolve(process.cwd()).replace(/^\//, '-').replace(/\//g, '-'));
      fs.mkdirSync(projDir, { recursive: true });
      const transcriptPath = path.join(projDir, `${sessionId}.jsonl`);
      if (!fs.existsSync(transcriptPath)) {
        fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'user', sessionId, cwd: process.cwd(), message: { role: 'user', content: effectiveInput } })}\n`);
      }
    }
    process.stderr.write('API Error: Prompt is too long: 1048576 tokens > 1000000 maximum\n');
    process.exit(1);
  }

  if (effectiveInput === 'explain context window prose') {
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Normal prose discussing context window, maximum context length, and Prompt is too long.' }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      total_cost_usd: 0.001,
    })}\n`);
    return;
  }

  if (effectiveInput === 'trigger claude result is_error limit' && !state.resultIsErrorDone) {
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    if (homeDir) {
      const projDir = path.join(homeDir, '.claude', 'projects', path.resolve(process.cwd()).replace(/^\//, '-').replace(/\//g, '-'));
      fs.mkdirSync(projDir, { recursive: true });
      const transcriptPath = path.join(projDir, `${sessionId}.jsonl`);
      if (!fs.existsSync(transcriptPath)) {
        fs.writeFileSync(transcriptPath, `${JSON.stringify({ type: 'user', sessionId, cwd: process.cwd(), message: { role: 'user', content: effectiveInput } })}\n`);
      }
    }
    state.resultIsErrorPending = true;
    fs.writeFileSync(statePath, JSON.stringify(state));
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'API Error: Prompt is too long' }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'Prompt is too long',
      session_id: sessionId,
      total_cost_usd: 0.001,
    })}\n`);
    return;
  }

  if (
    effectiveInput === 'trigger claude midrun guard'
    || effectiveInput === 'trigger claude midrun overflow loop'
    || effectiveInput === 'trigger claude midrun grace'
    || effectiveInput === 'trigger claude midrun p0 loop'
    || effectiveInput === 'trigger claude midrun empty compact'
    || effectiveInput === 'trigger claude midrun double empty compact'
    || (/上一轮执行过程中因上下文接近窗口安全上限/.test(effectiveInput) && state.midrunOverflowLoop)
    || (/上一轮执行过程中因上下文接近窗口安全上限/.test(effectiveInput) && (state.midrunRemaining || 0) > 0)
  ) {
    if (effectiveInput === 'trigger claude midrun p0 loop') {
      state.midrunP0Loop = true;
      fs.writeFileSync(statePath, JSON.stringify(state));
    }
    if (effectiveInput === 'trigger claude midrun overflow loop') {
      state.midrunOverflowLoop = true;
      fs.writeFileSync(statePath, JSON.stringify(state));
    }
    if (effectiveInput === 'trigger claude midrun empty compact') {
      state.emptyCompactOutput = true;
      fs.writeFileSync(statePath, JSON.stringify(state));
    }
    if (effectiveInput === 'trigger claude midrun double empty compact') {
      state.emptyCompactOutput = true;
      state.midrunRemaining = 1;
      fs.writeFileSync(statePath, JSON.stringify(state));
    } else if (/上一轮执行过程中因上下文接近窗口安全上限/.test(effectiveInput) && (state.midrunRemaining || 0) > 0) {
      state.midrunRemaining -= 1;
      fs.writeFileSync(statePath, JSON.stringify(state));
    }
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    if (homeDir) {
      const projDir = path.join(homeDir, '.claude', 'projects', path.resolve(process.cwd()).replace(/^\//, '-').replace(/\//g, '-'));
      fs.mkdirSync(projDir, { recursive: true });
      const transcriptPath = path.join(projDir, `${sessionId}.jsonl`);
      if (!fs.existsSync(transcriptPath)) {
        fs.writeFileSync(transcriptPath, `${JSON.stringify({
          type: 'user',
          sessionId,
          cwd: process.cwd(),
          message: { role: 'user', content: effectiveInput },
        })}\n`);
      }
    }
    const isGraceMode = effectiveInput === 'trigger claude midrun grace';
    let currentStep = 0;
    let inFlight = false;
    const recordSigint = () => {
      try {
        const cur = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        Object.assign(state, cur);
      } catch {}
      state.sigintHistory = Array.isArray(state.sigintHistory) ? state.sigintHistory : [];
      state.sigintHistory.push({ step: currentStep, inFlight });
      state.sigintAtStep = currentStep;
      state.sigintInFlight = inFlight;
      fs.writeFileSync(statePath, JSON.stringify(state));
      process.removeListener('SIGINT', recordSigint);
      process.kill(process.pid, 'SIGINT');
    };
    process.on('SIGINT', recordSigint);

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: 'MIDRUN_HALF_PROGRESS_TEXT' }] },
    })}\n`);

    const totalSteps = isGraceMode ? 1 : 5;
    for (let i = 1; i <= totalSteps; i++) {
      currentStep = i;
      inFlight = true;
      const toolUseId = `call_midrun_${i}`;
      const usage = isGraceMode
        ? { input_tokens: 850000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 }
        : { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 };
      process.stdout.write(`${JSON.stringify({
        type: 'assistant',
        session_id: sessionId,
        message: {
          content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: `/tmp/file-${i}.txt` } }],
          usage,
        },
      })}\n`);
      await wait(isGraceMode ? 250 : 120);
      process.stdout.write(`${JSON.stringify({
        type: 'user',
        session_id: sessionId,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: toolUseId, content: isGraceMode ? 'ok' : 'X'.repeat(450 * 1024) }],
        },
      })}\n`);
      inFlight = false;
      await wait(350);
    }

    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      duration_api_ms: 500,
      usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 20 },
    })}\n`);
    return;
  }

  if (/上一轮执行过程中因上下文接近窗口安全上限/.test(effectiveInput) && state.midrunP0Loop) {
    process.stderr.write('API Error: Prompt is too long: 1048576 tokens > 1000000 maximum\n');
    process.exit(1);
  }

  if (/上一轮执行过程中因上下文接近窗口安全上限/.test(effectiveInput)) {
    const continuationText = `MIDRUN_CONTINUATION_COMPLETED: ${effectiveInput.includes('原始任务要求：') ? 'HAS_ROOT' : 'NO_ROOT'}`;
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: continuationText }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      duration_api_ms: 500,
      usage: { input_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 30 },
    })}\n`);
    return;
  }

  if (effectiveInput === '/compact') {
    // Optional delay so regression can keep the compact process in flight while
    // another tab's late cancellation lands.
    const compactDelay = Number(process.env.MOCK_CLAUDE_COMPACT_DELAY_MS || 0);
    if (Number.isFinite(compactDelay) && compactDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, compactDelay));
    }
    const boundaryUuid = crypto.randomUUID();
    state.compacted = true;
    if (state.resultIsErrorPending) {
      state.resultIsErrorDone = true;
      state.resultIsErrorPending = false;
    }
    fs.writeFileSync(statePath, JSON.stringify(state));
    const homeDir = process.env.HOME || process.env.USERPROFILE || '';
    if (homeDir) {
      const projDir = path.join(homeDir, '.claude', 'projects', path.resolve(process.cwd()).replace(/^\//, '-').replace(/\//g, '-'));
      const transcriptPath = path.join(projDir, `${sessionId}.jsonl`);
      if (fs.existsSync(transcriptPath)) {
        fs.appendFileSync(transcriptPath, `${JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          uuid: boundaryUuid,
          isSidechain: false,
          compactMetadata: { trigger: 'manual', preTokens: 93158, postTokens: 5762 },
        })}\n`);
      }
    }
    if (!state.emptyCompactOutput) {
      process.stdout.write(`${JSON.stringify({
        type: 'assistant',
        session_id: sessionId,
        message: { content: [{ type: 'text', text: 'Claude compact finished.' }] },
      })}\n`);
    }
    // Compact boundary event exactly as emitted on stream-json stdout by Claude CLI
    // (snake_case compact_metadata; the on-disk transcript uses camelCase compactMetadata).
    process.stdout.write(`${JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: boundaryUuid,
      compact_metadata: { trigger: 'manual', pre_tokens: 93158, post_tokens: 5762, duration_ms: 1234 },
      session_id: sessionId,
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      session_id: sessionId,
      total_cost_usd: 0,
      duration_api_ms: 1500,
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 50,
        output_tokens: 40,
      },
    })}\n`);
    return;
  }

  if (effectiveInput === 'trigger claude context limit' && state.compacted) {
    try { fs.unlinkSync(statePath); } catch {}
  }

  const writeMockResult = () => {
    process.stdout.write(`${JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      total_cost_usd: 0,
      duration_api_ms: 1500,
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 50,
        output_tokens: 40,
      },
    })}\n`);
  };
  const waitMockControlResponse = async (requestId) => {
    if (!streamReader) return null;
    const line = await streamReader.nextLineWith((raw) => {
      try {
        const parsed = JSON.parse(raw);
        return parsed.type === 'control_response' && parsed.response?.request_id === requestId;
      } catch {
        return false;
      }
    });
    if (!line) return null;
    try { return JSON.parse(line).response || null; } catch { return null; }
  };

  if (effectiveInput === 'trigger claude ask user question') {
    const toolUseId = 'call_mock_ask_1';
    const questions = [{
      question: '选哪个选项？',
      header: '选择',
      multiSelect: false,
      options: [
        { label: 'A', description: '选项 A' },
        { label: 'B', description: '选项 B' },
      ],
    }];
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input: { questions } }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'control_request',
      request_id: 'ctl_mock_ask_1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: { questions },
        tool_use_id: toolUseId,
        requires_user_interaction: true,
      },
    })}\n`);
    const control = await waitMockControlResponse('ctl_mock_ask_1');
    const answers = control?.response?.behavior === 'allow' ? (control.response.updatedInput?.answers || {}) : null;
    process.stdout.write(`${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: answers ? `Your questions have been answered: ${JSON.stringify(answers)}` : '用户拒绝了回答',
          is_error: !answers,
        }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: `ASK_ANSWER:${answers ? JSON.stringify(answers) : 'DENIED'}` }] },
    })}\n`);
    writeMockResult();
    return;
  }

  if (effectiveInput === 'trigger claude permission confirm') {
    const toolUseId = 'call_mock_perm_1';
    const input = { command: 'rm -rf important.txt', description: '删除重要文件' };
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input }] },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'control_request',
      request_id: 'ctl_mock_perm_1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input,
        tool_use_id: toolUseId,
      },
    })}\n`);
    const control = await waitMockControlResponse('ctl_mock_perm_1');
    const behavior = control?.response?.behavior || 'none';
    process.stdout.write(`${JSON.stringify({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: behavior === 'allow' ? 'PERMISSION_ALLOWED' : `PERMISSION_DENIED:${control?.response?.message || ''}`,
          is_error: behavior !== 'allow',
        }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      type: 'assistant',
      session_id: sessionId,
      message: { content: [{ type: 'text', text: `PERMISSION_RESULT:${behavior}` }] },
    })}\n`);
    writeMockResult();
    return;
  }

  let text = '';
  if (usesStreamJson) {
    const blocks = streamPayload?.message?.content || [];
    const imageCount = blocks.filter((block) => block.type === 'image').length;
    text = `Claude mock handled stream-json (${imageCount} image): ${effectiveInput || '[no text]'}`;
  } else {
    text = `Claude mock handled: ${input}`;
  }

  process.stdout.write(`${JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: { content: [{ type: 'text', text }] },
  })}\n`);

  process.stdout.write(`${JSON.stringify({
    type: 'result',
    session_id: sessionId,
    // 默认为 0；需要观察成本归属的用例（如被拒绝的 /compact 不得把普通轮成本扣掉）
    // 通过 MOCK_CLAUDE_RESULT_COST 注入非零值。
    total_cost_usd: Number(process.env.MOCK_CLAUDE_RESULT_COST || 0),
    duration_api_ms: 1500,
    usage: {
      input_tokens: 120,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 50,
      output_tokens: 40,
    },
  })}\n`);
})();
