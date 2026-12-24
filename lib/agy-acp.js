const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * Antigravity (`agy acp`) 只读上下文探针。
 *
 * 通过官方 ACP JSON-RPC 协议（`agy acp --stdio --disable-telemetry`）执行：
 *   initialize -> session/resume -> session/set_model -> 读取 usage_update -> session/close
 *
 * 特点：
 *   - 零模型调用、零 token 消耗、不修改会话 `.db`
 *   - 复用单个按需拉起的 ACP 子进程并在空闲后自动退出，减少重复冷启动开销
 *   - 所有请求串行排队，单次超时或二进制不支持 ACP 时静默返回 null 并进入短冷却
 */

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function defaultAgyConversationsDir(env = process.env) {
  const home = env?.HOME || env?.USERPROFILE || '';
  return home ? path.join(home, '.gemini', 'antigravity-cli', 'conversations') : '';
}

function locateAgyConversationDb(conversationId, conversationsDir = defaultAgyConversationsDir()) {
  const id = String(conversationId || '').trim();
  if (!id || !SAFE_CONVERSATION_ID_RE.test(id) || !conversationsDir) return null;
  const dbPath = path.join(conversationsDir, `${id}.db`);
  try {
    if (fs.existsSync(dbPath) && fs.statSync(dbPath).isFile()) return dbPath;
  } catch {}
  return null;
}

/**
 * 计算本地 AGY 会话 SQLite（含 WAL）的变更指纹，用于判断缓存是否仍新鲜。
 * 若本地不存在该会话 `.db` 文件，返回 null。
 */
function getAgyConversationDbStamp(conversationId, conversationsDir = defaultAgyConversationsDir()) {
  const dbPath = locateAgyConversationDb(conversationId, conversationsDir);
  if (!dbPath) return null;
  try {
    const dbStat = fs.statSync(dbPath);
    let walMtime = 0;
    let walSize = 0;
    try {
      const walStat = fs.statSync(`${dbPath}-wal`);
      walMtime = Math.round(walStat.mtimeMs);
      walSize = walStat.size;
    } catch {}
    return `${Math.round(dbStat.mtimeMs)}:${dbStat.size}:${walMtime}:${walSize}`;
  } catch {
    return null;
  }
}

function resolveProbeCwd(cwd, env = process.env) {
  const candidates = [cwd, env?.HOME, env?.USERPROFILE, process.cwd()];
  for (const dir of candidates) {
    if (!dir || typeof dir !== 'string') continue;
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {}
  }
  return process.cwd();
}

/**
 * 读取 Linux 运行中进程 `/proc/<pid>/environ` 中实际生效的单个环境变量。
 *
 * 返回值：
 *   - `{ found: true, value: string }`：成功读取且变量存在
 *   - `{ found: false, value: null }`：成功读取且变量未设置
 *   - `null`：无法读取（非 Linux、权限不足或进程已退出）
 */
function readProcessEnvVar(pid, name) {
  const numPid = Number(pid);
  const key = String(name || '');
  if (!Number.isInteger(numPid) || numPid <= 0 || !key) return null;
  let buf;
  try {
    buf = fs.readFileSync(`/proc/${numPid}/environ`);
  } catch {
    return null;
  }
  const prefix = `${key}=`;
  const entries = buf.toString('utf8').split('\0');
  for (const entry of entries) {
    if (entry.startsWith(prefix)) {
      return { found: true, value: entry.slice(prefix.length) };
    }
  }
  return { found: false, value: null };
}

/**
 * 解析运行中 AGY 子进程实际生效的 AGY_CLI_AUTO_COMPACT_OVERRIDE。
 * 优先读 `/proc/<pid>/environ`（覆盖 launcher 动态拉取并 export 后 exec 的值）；
 * 仅在无法读取 `/proc` 时回退到 fallbackEnv。
 */
function resolveAgyProcessAutoCompactOverride(pid, fallbackEnv = null) {
  const procRes = readProcessEnvVar(pid, 'AGY_CLI_AUTO_COMPACT_OVERRIDE');
  if (procRes !== null) {
    const trimmed = String(procRes.value || '').trim();
    return trimmed || null;
  }
  if (fallbackEnv && typeof fallbackEnv === 'object') {
    const trimmed = String(fallbackEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE || '').trim();
    return trimmed || null;
  }
  return null;
}

function createAgyAcpClient(options = {}) {
  const agyPath = options.agyPath || 'agy';
  const getEnv = typeof options.getEnv === 'function' ? options.getEnv : () => ({ ...process.env });
  const idleTimeoutMs = Number.isFinite(Number(options.idleTimeoutMs)) ? Number(options.idleTimeoutMs) : 60_000;
  const requestTimeoutMs = Number.isFinite(Number(options.requestTimeoutMs)) ? Number(options.requestTimeoutMs) : 12_000;
  const drainTimeoutMs = Number.isFinite(Number(options.drainTimeoutMs)) ? Number(options.drainTimeoutMs) : 250;
  const setModelRetryDelaysMs = Array.isArray(options.setModelRetryDelaysMs)
    ? options.setModelRetryDelaysMs
    : [150, 350, 700, 1200];
  const failureCooldownMs = Number.isFinite(Number(options.failureCooldownMs)) ? Number(options.failureCooldownMs) : 60_000;
  const onLog = typeof options.onLog === 'function' ? options.onLog : null;

  let proc = null;
  let initPromise = null;
  let workerAutoCompactOverride = null;
  let nextRpcId = 1;
  let lineBuffer = '';
  let idleTimer = null;
  let unavailableUntilMs = 0;
  let queueTail = Promise.resolve();
  let closed = false;
  const pendingRpc = new Map(); // id -> { resolve, reject, timer }
  const inFlightProbes = new Map(); // dedupeKey -> Promise
  let activeUsageListener = null;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    if (!proc || closed || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pendingRpc.size === 0) teardownWorker('idle');
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function rejectAllPending(err) {
    for (const [, entry] of pendingRpc) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pendingRpc.clear();
  }

  function teardownWorker(reason) {
    clearIdleTimer();
    const child = proc;
    proc = null;
    initPromise = null;
    workerAutoCompactOverride = null;
    lineBuffer = '';
    activeUsageListener = null;
    rejectAllPending(new Error(`agy acp worker closed (${reason})`));
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch {}
    }, 1500);
    killTimer.unref?.();
  }

  function handleStdoutChunk(chunk) {
    lineBuffer += chunk;
    let newlineIdx;
    while ((newlineIdx = lineBuffer.indexOf('\n')) >= 0) {
      const line = lineBuffer.slice(0, newlineIdx).trim();
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!msg || typeof msg !== 'object') continue;

      if (msg.id !== undefined && msg.id !== null && pendingRpc.has(msg.id)) {
        const entry = pendingRpc.get(msg.id);
        pendingRpc.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || `ACP error ${msg.error.code ?? ''}`.trim());
          err.code = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        continue;
      }

      if (msg.method === 'session/update' && activeUsageListener) {
        const params = msg.params || {};
        const update = params.update || {};
        if (update.sessionUpdate === 'usage_update') {
          activeUsageListener(params.sessionId || '', update);
        }
      }
    }
  }

  function sendRpc(method, params, timeoutMs = requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (!proc || !proc.stdin || proc.stdin.destroyed) {
        reject(new Error('agy acp worker not running'));
        return;
      }
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        if (!pendingRpc.has(id)) return;
        pendingRpc.delete(id);
        reject(new Error(`agy acp RPC timeout: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      pendingRpc.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        pendingRpc.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function ensureWorkerReady() {
    if (closed) return Promise.reject(new Error('agy acp client closed'));
    if (Date.now() < unavailableUntilMs) {
      return Promise.reject(new Error('agy acp temporarily unavailable'));
    }
    if (proc && initPromise) return initPromise;

    clearIdleTimer();
    const env = getEnv();
    const child = spawn(agyPath, ['acp', '--stdio', '--disable-telemetry'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    proc = child;
    lineBuffer = '';

    let stderrTail = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', handleStdoutChunk);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-500);
    });
    child.on('error', (err) => {
      if (proc === child) {
        unavailableUntilMs = Date.now() + failureCooldownMs;
        onLog?.('WARN', 'agy_acp_spawn_error', { error: err.message });
        teardownWorker('spawn_error');
      }
    });
    let initialized = false;
    child.on('exit', (code, signal) => {
      if (proc === child) {
        if (!initialized && code && code !== 0) {
          unavailableUntilMs = Date.now() + failureCooldownMs;
          onLog?.('WARN', 'agy_acp_exit', { code, signal, stderr: stderrTail.trim() || null });
        }
        teardownWorker(`exit_${code ?? signal ?? 'unknown'}`);
      }
    });

    initPromise = sendRpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'cc-web-context-probe', version: '1.0' },
    }).then((result) => {
      initialized = true;
      workerAutoCompactOverride = resolveAgyProcessAutoCompactOverride(child.pid, env);
      return result;
    }).catch((err) => {
      unavailableUntilMs = Date.now() + failureCooldownMs;
      onLog?.('WARN', 'agy_acp_init_failed', { error: err.message, stderr: stderrTail.trim() || null });
      teardownWorker('init_failed');
      throw err;
    });

    return initPromise;
  }

  async function runSerializedProbe({ conversationId, model, cwd }) {
    clearIdleTimer();

    let latestUsage = null;
    let resolveUsageWaiter = null;
    let usageWaiterActive = false;

    let resumed = false;
    try {
      await ensureWorkerReady();

      activeUsageListener = (sid, update) => {
        if (sid && sid !== conversationId) return;
        const used = Number(update?.used);
        const size = Number(update?.size);
        if (Number.isFinite(used) && used >= 0 && Number.isFinite(size) && size > 0) {
          latestUsage = { used: Math.round(used), size: Math.round(size) };
          if (usageWaiterActive && resolveUsageWaiter) {
            const fn = resolveUsageWaiter;
            resolveUsageWaiter = null;
            usageWaiterActive = false;
            fn(latestUsage);
          }
        }
      };

      const resumeRes = await sendRpc('session/resume', {
        sessionId: conversationId,
        cwd: resolveProbeCwd(cwd, getEnv()),
        mcpServers: [],
      });
      resumed = true;

      const availableModels = Array.isArray(resumeRes?.models?.availableModels)
        ? resumeRes.models.availableModels.map((m) => String(m?.modelId || '').trim()).filter(Boolean)
        : [];
      const currentModelId = String(resumeRes?.models?.currentModelId || '').trim();
      const requestedModel = String(model || '').trim();
      const targetModelId = (requestedModel && (availableModels.length === 0 || availableModels.includes(requestedModel)))
        ? requestedModel
        : (currentModelId || availableModels[0] || requestedModel);

      const needSetModel = Boolean(targetModelId) && (!latestUsage || targetModelId !== currentModelId);
      if (needSetModel) {
        const beforeSetModelUsage = latestUsage;
        latestUsage = null;
        // session/resume 返回后语言服务会异步从 SQLite 轨迹加载用量状态；
        // 若首次 set_model 落在加载完成前，按退避间隔重试直到收到 usage_update。
        const delays = setModelRetryDelaysMs.length > 0 ? setModelRetryDelaysMs : [0];
        for (const delayMs of delays) {
          if (latestUsage || closed || !proc) break;
          if (delayMs > 0) {
            await new Promise((resolve) => {
              const t = setTimeout(resolve, delayMs);
              t.unref?.();
            });
          }
          if (latestUsage || closed || !proc) break;
          const usagePromise = new Promise((resolve) => {
            resolveUsageWaiter = resolve;
            usageWaiterActive = true;
          });
          await sendRpc('session/set_model', {
            sessionId: conversationId,
            modelId: targetModelId,
          });
          if (!latestUsage && drainTimeoutMs > 0) {
            await new Promise((resolve) => {
              const timer = setTimeout(() => {
                usageWaiterActive = false;
                resolveUsageWaiter = null;
                resolve();
              }, drainTimeoutMs);
              timer.unref?.();
              usagePromise.then(() => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        }
        if (!latestUsage && beforeSetModelUsage) {
          latestUsage = beforeSetModelUsage;
        }
      }

      if (!latestUsage) return null;
      return {
        usedTokens: latestUsage.used,
        windowTokens: latestUsage.size,
        model: targetModelId || currentModelId || '',
        autoCompactOverride: workerAutoCompactOverride,
      };
    } catch (err) {
      if (/timeout/i.test(String(err?.message || ''))) {
        teardownWorker('rpc_timeout');
      }
      onLog?.('WARN', 'agy_acp_probe_failed', {
        conversationId: String(conversationId || '').slice(0, 12),
        error: err?.message || String(err),
      });
      return null;
    } finally {
      activeUsageListener = null;
      resolveUsageWaiter = null;
      usageWaiterActive = false;
      if (resumed && proc) {
        try {
          await sendRpc('session/close', { sessionId: conversationId }, 2000);
        } catch {}
      }
      scheduleIdleShutdown();
    }
  }

  function probeContextUsage({ conversationId, model = '', cwd = '' } = {}) {
    const convId = String(conversationId || '').trim();
    if (!convId || closed) return Promise.resolve(null);
    if (Date.now() < unavailableUntilMs) return Promise.resolve(null);

    const dedupeKey = `${convId}|${String(model || '').trim()}`;
    if (inFlightProbes.has(dedupeKey)) return inFlightProbes.get(dedupeKey);

    const task = queueTail
      .catch(() => {})
      .then(() => runSerializedProbe({ conversationId: convId, model, cwd }))
      .finally(() => {
        if (inFlightProbes.get(dedupeKey) === task) {
          inFlightProbes.delete(dedupeKey);
        }
      });

    queueTail = task;
    inFlightProbes.set(dedupeKey, task);
    return task;
  }

  function close() {
    closed = true;
    teardownWorker('client_close');
  }

  return {
    probeContextUsage,
    close,
  };
}

module.exports = {
  createAgyAcpClient,
  defaultAgyConversationsDir,
  getAgyConversationDbStamp,
  locateAgyConversationDb,
  readProcessEnvVar,
  resolveAgyProcessAutoCompactOverride,
};
