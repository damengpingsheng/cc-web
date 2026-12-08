'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_MAX_BYTES = 1048576; // 1 MB
const MIN_MAX_BYTES = 65536; // 64 KB
const MAX_MAX_BYTES = 2097152; // 2 MB
const LINE_WINDOW_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB
const LINE_WINDOW_CONTEXT_LINES = 400;
const LINE_WINDOW_MAX_BYTES = 512 * 1024; // 512 KB
const HEAD_CAP_BYTES = 256 * 1024; // 256 KB
const STREAM_CHUNK_BYTES = 64 * 1024; // 64 KB
const NUL_SNIFF_BYTES = 8192;

const BINARY_EXTENSIONS = new Set([
  '.o', '.so', '.a', '.ko', '.elf', '.bin',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff',
  '.pdf', '.zip', '.gz', '.bz2', '.xz', '.tar', '.7z', '.rar',
  '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt',
  '.sqlite', '.sqlite3', '.db', '.pyc', '.pyo', '.wasm', '.class',
]);

const LANGUAGE_BY_EXT = {
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.html': 'xml',
  '.htm': 'xml',
  '.svg': 'xml',
  '.xml': 'xml',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.py': 'python',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.json': 'json',
  '.jsonl': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'ini',
  '.ini': 'ini',
  '.conf': 'ini',
  '.cfg': 'ini',
  '.diff': 'diff',
  '.patch': 'diff',
  '.mk': 'makefile',
  '.cmake': 'cmake',
  '.dts': 'dts',
  '.dtsi': 'dts',
  '.go': 'go',
  '.rs': 'rust',
  '.sql': 'sql',
  '.java': 'java',
  '.txt': 'plaintext',
  '.log': 'plaintext',
};

const ALLOWED_ENV_EXAMPLES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const KNOWN_TEXT_FILENAMES = new Set([
  'makefile',
  'gnumakefile',
  'cmakelists.txt',
  'dockerfile',
  'readme',
  'license',
  'changelog',
  'updates',
]);

const NON_FILE_PROTOCOLS_RE = /^(?:https?|mailto|tel|javascript|data|blob|vscode|vscode-insiders|cursor|conversation|about|chrome|edge|ftp|ftps):/i;
const TRAILING_LINE_COL_RE = /^(.*?):(\d+)(?:(?::(\d+))|(?:-(\d+)))?$/;
const HASH_LINE_RANGE_RE = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const HASH_PLAIN_LINE_RE = /^(\d+)$/;

function getHomeDir(env) {
  const source = env || process.env;
  const raw = String(source.HOME || source.USERPROFILE || os.homedir() || '').trim();
  return raw ? path.resolve(raw) : os.homedir();
}

function expandUserPath(inputPath, homeDir) {
  const raw = String(inputPath || '').trim();
  const baseHome = homeDir || getHomeDir();
  if (raw === '~') return baseHome;
  if (raw.startsWith('~/')) return path.join(baseHome, raw.slice(2));
  return raw;
}

function safeDecodeURIComponent(value) {
  try {
    return { ok: true, value: decodeURIComponent(value) };
  } catch {
    return { ok: false, value };
  }
}

function parsePositiveInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number.parseInt(String(value), 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parseHashFragment(fragment) {
  const raw = String(fragment || '').trim();
  if (!raw) return { lineStart: null, lineEnd: null, headingSlug: '' };
  let decoded = raw;
  const dec = safeDecodeURIComponent(raw);
  if (dec.ok) decoded = dec.value;

  const lineMatch = HASH_LINE_RANGE_RE.exec(decoded);
  if (lineMatch) {
    const start = parsePositiveInt(lineMatch[1]);
    const end = parsePositiveInt(lineMatch[2]) || start;
    return {
      lineStart: start,
      lineEnd: end && start && end < start ? start : end,
      headingSlug: '',
    };
  }
  const plainMatch = HASH_PLAIN_LINE_RE.exec(decoded);
  if (plainMatch) {
    const start = parsePositiveInt(plainMatch[1]);
    return { lineStart: start, lineEnd: start, headingSlug: '' };
  }
  return { lineStart: null, lineEnd: null, headingSlug: decoded };
}

function stripTrailingLineSuffix(inputPath) {
  const match = TRAILING_LINE_COL_RE.exec(String(inputPath || ''));
  if (!match || !match[1]) return null;
  const base = match[1];
  const start = parsePositiveInt(match[2]);
  const end = parsePositiveInt(match[4]) || start;
  if (!start) return null;
  return {
    path: base,
    lineStart: start,
    lineEnd: end < start ? start : end,
  };
}

/**
 * Pure parser for link targets and path expressions.
 * Supports file:///..., file://localhost/..., /abs/path(:line), ~/..., and relative paths.
 */
function parseFilePreviewTarget(rawTarget, options = {}) {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  if (trimmed.startsWith('#')) {
    if (!options.allowHashOnly) return null;
    const frag = parseHashFragment(trimmed.slice(1));
    return {
      kind: 'heading',
      path: '',
      lineStart: frag.lineStart,
      lineEnd: frag.lineEnd,
      headingSlug: frag.headingSlug,
      rawTarget: trimmed,
    };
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
  } else if (NON_FILE_PROTOCOLS_RE.test(working) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(working)) {
    return null;
  }

  let fragment = '';
  const hashIdx = working.indexOf('#');
  if (hashIdx !== -1) {
    fragment = working.slice(hashIdx + 1);
    working = working.slice(0, hashIdx);
  }

  if (isFileUrl) {
    const decoded = safeDecodeURIComponent(working);
    if (!decoded.ok) return null;
    working = decoded.value;
  }

  if (!working || working.includes('\0')) return null;

  const fragInfo = parseHashFragment(fragment);
  let lineStart = fragInfo.lineStart;
  let lineEnd = fragInfo.lineEnd;
  let headingSlug = fragInfo.headingSlug;

  const lineInfo = stripTrailingLineSuffix(working);
  if (lineInfo) {
    working = lineInfo.path;
    if (!lineStart) {
      lineStart = lineInfo.lineStart;
      lineEnd = lineInfo.lineEnd;
    }
  }

  if (!working) return null;

  const looksLikePath = isFileUrl
    || working.startsWith('/')
    || working.startsWith('~/')
    || working.startsWith('./')
    || working.startsWith('../')
    || working.includes('/');

  if (!looksLikePath) {
    const base = path.posix.basename(working).toLowerCase();
    const ext = path.posix.extname(base);
    if (!LANGUAGE_BY_EXT[ext] && !KNOWN_TEXT_FILENAMES.has(base)) {
      return null;
    }
  }

  let resolvedPath = working;
  if (options.baseDir && !working.startsWith('/') && !working.startsWith('~/')) {
    resolvedPath = path.posix.resolve(options.baseDir, working);
  }

  return {
    kind: 'file',
    path: resolvedPath,
    lineStart: lineStart || null,
    lineEnd: lineEnd || null,
    headingSlug: headingSlug || '',
    rawTarget: trimmed,
  };
}

function detectLanguageAndRenderKind(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  const ext = path.extname(base);
  let language = 'plaintext';
  if (base === 'makefile' || base === 'gnumakefile') language = 'makefile';
  else if (base === 'cmakelists.txt') language = 'cmake';
  else if (base === 'dockerfile') language = 'dockerfile';
  else if (LANGUAGE_BY_EXT[ext]) language = LANGUAGE_BY_EXT[ext];

  let renderKind = 'code';
  if (ext === '.md' || ext === '.markdown') renderKind = 'markdown';
  else if (ext === '.html' || ext === '.htm' || ext === '.svg') renderKind = 'html';

  return { ext, language, renderKind };
}

function isPathInsideRoot(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveExistingRealpathSync(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

async function resolveExistingRealpath(targetPath) {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return null;
  }
}

function trimIncompleteUtf8End(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return buf;
  const maxCheck = Math.min(3, buf.length);
  for (let back = 1; back <= maxCheck; back += 1) {
    const idx = buf.length - back;
    const byte = buf[idx];
    if ((byte & 0x80) === 0) {
      return buf;
    }
    if ((byte & 0xC0) === 0xC0) {
      let expectedLen = 1;
      if ((byte & 0xE0) === 0xC0) expectedLen = 2;
      else if ((byte & 0xF0) === 0xE0) expectedLen = 3;
      else if ((byte & 0xF8) === 0xF0) expectedLen = 4;
      if (back < expectedLen) {
        return buf.subarray(0, idx);
      }
      return buf;
    }
  }
  return buf;
}

function countLinesInText(text) {
  if (!text) return 1;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  if (text.endsWith('\n') && count > 1) count -= 1;
  return count;
}

function clampMaxBytes(value) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_BYTES;
  return Math.max(MIN_MAX_BYTES, Math.min(MAX_MAX_BYTES, parsed));
}

function buildDisplayPath(resolvedPath, homeCandidates) {
  for (const home of homeCandidates) {
    if (home && isPathInsideRoot(resolvedPath, home)) {
      const rel = path.relative(home, resolvedPath);
      return rel ? `~/${rel}` : '~';
    }
  }
  return resolvedPath;
}

function createFilePreviewReader(options = {}) {
  const env = options.env || process.env;
  const configDir = path.resolve(
    options.configDir || env.CC_WEB_CONFIG_DIR || path.join(__dirname, '..', 'config'),
  );
  const repoRoot = path.resolve(options.repoRoot || path.join(__dirname, '..'));
  const maxBytes = clampMaxBytes(
    options.maxBytes !== undefined ? options.maxBytes : env.CC_WEB_PREVIEW_MAX_BYTES,
  );
  const strictCwd = options.strictCwd !== undefined
    ? Boolean(options.strictCwd)
    : (env.CC_WEB_PREVIEW_STRICT_CWD === '1' || env.CC_WEB_PREVIEW_STRICT_CWD === 'true');

  function getBlacklistRoots() {
    const homeDir = getHomeDir(env);
    const realHome = resolveExistingRealpathSync(homeDir);
    const homes = realHome && realHome !== homeDir ? [homeDir, realHome] : [homeDir];

    const configRoots = [configDir];
    const realConfig = resolveExistingRealpathSync(configDir);
    if (realConfig && realConfig !== configDir) configRoots.push(realConfig);

    const repoEnvFiles = [path.join(repoRoot, '.env')];
    const realRepoRoot = resolveExistingRealpathSync(repoRoot);
    if (realRepoRoot && realRepoRoot !== repoRoot) {
      repoEnvFiles.push(path.join(realRepoRoot, '.env'));
    }

    return { homes, configRoots, repoEnvFiles };
  }

  function isSensitivePath(candidatePath) {
    const normalized = path.resolve(candidatePath);
    if (
      normalized === '/proc' || normalized.startsWith('/proc/')
      || normalized === '/sys' || normalized.startsWith('/sys/')
      || normalized === '/dev' || normalized.startsWith('/dev/')
    ) {
      return true;
    }

    const { homes, configRoots, repoEnvFiles } = getBlacklistRoots();

    for (const cfgRoot of configRoots) {
      if (isPathInsideRoot(normalized, cfgRoot)) return true;
    }
    for (const repoEnv of repoEnvFiles) {
      if (normalized === repoEnv) return true;
    }

    for (const home of homes) {
      const sensitiveDirs = ['.ssh', '.gnupg', '.aws', '.kube'];
      for (const dirName of sensitiveDirs) {
        if (isPathInsideRoot(normalized, path.join(home, dirName))) return true;
      }
      const sensitiveExact = [
        path.join(home, '.docker', 'config.json'),
        path.join(home, '.netrc'),
        path.join(home, '.git-credentials'),
      ];
      if (sensitiveExact.includes(normalized)) return true;

      const agentsDir = path.join(home, '.agents');
      if (isPathInsideRoot(normalized, agentsDir)) {
        const rel = path.relative(agentsDir, normalized);
        const lowerRel = rel.toLowerCase();
        if (
          rel
          && !rel.includes(path.sep)
          && (lowerRel.endsWith('.env') || lowerRel.includes('.env.'))
          && !ALLOWED_ENV_EXAMPLES.has(path.basename(lowerRel))
        ) {
          return true;
        }
      }
    }

    const base = path.basename(normalized);
    const lowerBase = base.toLowerCase();
    if (!ALLOWED_ENV_EXAMPLES.has(lowerBase)) {
      if (lowerBase === '.env' || lowerBase.startsWith('.env.')) return true;
    }

    if (
      lowerBase.endsWith('.pem')
      || lowerBase.endsWith('.key')
      || lowerBase.endsWith('.p12')
      || lowerBase.endsWith('.pfx')
      || lowerBase.startsWith('id_rsa')
      || lowerBase.startsWith('id_ed25519')
      || lowerBase.startsWith('id_ecdsa')
    ) {
      return true;
    }

    return false;
  }

  async function computeAllowedRoots(session) {
    const homeDir = getHomeDir(env);
    if (strictCwd) {
      const rawCwd = typeof session?.cwd === 'string' ? session.cwd.trim() : '';
      if (!rawCwd) return { error: 'STRICT_CWD_NO_CWD', roots: [] };
      const expandedCwd = expandUserPath(rawCwd, homeDir);
      if (!path.isAbsolute(expandedCwd)) return { error: 'STRICT_CWD_NO_CWD', roots: [] };
      const realCwd = await resolveExistingRealpath(expandedCwd);
      if (!realCwd) return { error: 'STRICT_CWD_NO_CWD', roots: [] };
      try {
        const st = await fs.promises.stat(realCwd);
        if (!st.isDirectory()) return { error: 'STRICT_CWD_NO_CWD', roots: [] };
      } catch {
        return { error: 'STRICT_CWD_NO_CWD', roots: [] };
      }
      return { error: null, roots: [realCwd] };
    }

    const candidates = [homeDir];
    if (typeof session?.cwd === 'string' && session.cwd.trim()) {
      const expandedCwd = expandUserPath(session.cwd.trim(), homeDir);
      if (path.isAbsolute(expandedCwd)) candidates.push(expandedCwd);
    }

    let username = '';
    try {
      username = path.basename(homeDir) || env.USER || env.LOGNAME || os.userInfo().username || '';
    } catch {
      username = path.basename(homeDir) || env.USER || env.LOGNAME || '';
    }
    if (username) {
      candidates.push(path.join('/data', username));
    }
    candidates.push('/opt');

    const extraRootsRaw = String(env.CC_WEB_PREVIEW_ROOTS || '').trim();
    if (extraRootsRaw) {
      for (const item of extraRootsRaw.split(':')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const expanded = expandUserPath(trimmed, homeDir);
        if (path.isAbsolute(expanded)) candidates.push(expanded);
      }
    }

    const roots = [];
    const seen = new Set();
    for (const dir of candidates) {
      const real = await resolveExistingRealpath(dir);
      if (real && !seen.has(real)) {
        seen.add(real);
        roots.push(real);
      }
    }
    return { error: null, roots };
  }

  function isAllowedByRoots(targetPath, roots) {
    return roots.some((root) => isPathInsideRoot(targetPath, root));
  }

  function normalizeCandidatePath(rawInput, session) {
    const rawStr = String(rawInput || '').trim();
    if (!rawStr || rawStr.includes('\0')) {
      return { error: { status: 400, code: 'INVALID_PATH', message: '文件路径无效或包含非法字符。' } };
    }

    let working = rawStr;
    let isFileUrl = false;
    if (/^file:\/\//i.test(working)) {
      isFileUrl = true;
      const afterScheme = working.slice('file://'.length);
      if (afterScheme.startsWith('/')) {
        working = afterScheme;
      } else if (/^localhost\//i.test(afterScheme)) {
        working = afterScheme.slice('localhost'.length);
      } else {
        return { error: { status: 400, code: 'INVALID_PATH', message: '仅支持本地 file:/// 或 file://localhost/ 路径。' } };
      }
    } else if (NON_FILE_PROTOCOLS_RE.test(working) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(working)) {
      return { error: { status: 400, code: 'INVALID_PATH', message: '不支持该链接协议作为文件预览目标。' } };
    }

    let fragment = '';
    const hashIdx = working.indexOf('#');
    if (hashIdx !== -1) {
      fragment = working.slice(hashIdx + 1);
      working = working.slice(0, hashIdx);
    }

    if (isFileUrl) {
      const dec = safeDecodeURIComponent(working);
      if (!dec.ok) {
        return { error: { status: 400, code: 'INVALID_PATH', message: 'file:// 路径 URL 编码无效。' } };
      }
      working = dec.value;
    } else if (/%[0-9A-Fa-f]{2}/.test(working)) {
      const dec = safeDecodeURIComponent(working);
      if (dec.ok && dec.value && !dec.value.includes('\0')) {
        working = dec.value;
      }
    }

    if (!working || working.includes('\0')) {
      return { error: { status: 400, code: 'INVALID_PATH', message: '文件路径为空或包含空字节。' } };
    }

    const homeDir = getHomeDir(env);
    const isRelative = !isFileUrl && !working.startsWith('/') && working !== '~' && !working.startsWith('~/');
    const fragInfo = parseHashFragment(fragment);

    let candidates;
    if (!isRelative) {
      const resolveAbsolute = (p) => path.resolve(expandUserPath(p, homeDir));
      const fullWithPossibleFragment = fragment ? resolveAbsolute(`${working}#${fragment}`) : null;
      const rawResolved = resolveAbsolute(working);
      const trailingInfo = stripTrailingLineSuffix(rawResolved);
      candidates = [{
        baseDir: null,
        fullWithPossibleFragment,
        rawResolved,
        trailingPath: trailingInfo ? trailingInfo.path : null,
        trailingLineStart: trailingInfo ? trailingInfo.lineStart : null,
        trailingLineEnd: trailingInfo ? trailingInfo.lineEnd : null,
      }];
    } else {
      let primaryBase = homeDir;
      if (typeof session?.cwd === 'string' && session.cwd.trim()) {
        const expandedCwd = expandUserPath(session.cwd.trim(), homeDir);
        if (path.isAbsolute(expandedCwd)) primaryBase = expandedCwd;
      }

      const baseDirs = [];
      const seenBases = new Set();
      const pushBaseDir = (dir) => {
        if (!dir) return;
        const resolved = path.resolve(dir);
        if (!seenBases.has(resolved)) {
          seenBases.add(resolved);
          baseDirs.push(resolved);
        }
      };

      pushBaseDir(primaryBase);

      if (!strictCwd) {
        const fallbackRaw = String(env.CC_WEB_PREVIEW_FALLBACK_BASES || '').trim();
        if (fallbackRaw) {
          for (const item of fallbackRaw.split(':')) {
            const trimmed = item.trim();
            if (!trimmed) continue;
            const expanded = expandUserPath(trimmed, homeDir);
            if (path.isAbsolute(expanded)) pushBaseDir(expanded);
          }
        }
        const strippedRel = working.replace(/^(?:\.\/)+/, '');
        if (strippedRel.startsWith('knowledge/') || strippedRel.startsWith('inbox/')) {
          pushBaseDir(path.join(homeDir, 'doc', 'kb'));
        }
        if (working.includes('/') && !seenBases.has(path.resolve(homeDir))) {
          pushBaseDir(homeDir);
        }
      }

      candidates = baseDirs.map((baseDir) => {
        const fullWithPossibleFragment = fragment ? path.resolve(baseDir, `${working}#${fragment}`) : null;
        const rawResolved = path.resolve(baseDir, working);
        const trailingInfo = stripTrailingLineSuffix(rawResolved);
        return {
          baseDir,
          fullWithPossibleFragment,
          rawResolved,
          trailingPath: trailingInfo ? trailingInfo.path : null,
          trailingLineStart: trailingInfo ? trailingInfo.lineStart : null,
          trailingLineEnd: trailingInfo ? trailingInfo.lineEnd : null,
        };
      });
    }

    return {
      error: null,
      candidates,
      fragLineStart: fragInfo.lineStart,
      fragLineEnd: fragInfo.lineEnd,
      homeDir,
    };
  }

  async function tryLstat(targetPath) {
    try {
      const stat = await fs.promises.lstat(targetPath);
      return { ok: true, stat };
    } catch (err) {
      return { ok: false, err };
    }
  }

  async function readFullFile(handle, size) {
    if (size === 0) {
      return {
        content: '',
        truncated: false,
        truncationReason: null,
        windowStartLine: 1,
        windowEndLine: 1,
      };
    }
    const buf = Buffer.allocUnsafe(size);
    let totalRead = 0;
    while (totalRead < size) {
      const { bytesRead } = await handle.read(buf, totalRead, size - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    const slice = buf.subarray(0, totalRead);
    if (slice.subarray(0, Math.min(totalRead, NUL_SNIFF_BYTES)).includes(0)) {
      return { binaryDetected: true };
    }
    const content = slice.toString('utf8');
    return {
      content,
      truncated: false,
      truncationReason: null,
      windowStartLine: 1,
      windowEndLine: countLinesInText(content),
    };
  }

  async function readHeadCap(handle, size) {
    const cap = Math.min(HEAD_CAP_BYTES, maxBytes, size);
    const buf = Buffer.allocUnsafe(cap);
    let totalRead = 0;
    while (totalRead < cap) {
      const { bytesRead } = await handle.read(buf, totalRead, cap - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    let slice = buf.subarray(0, totalRead);
    if (slice.subarray(0, Math.min(totalRead, NUL_SNIFF_BYTES)).includes(0)) {
      return { binaryDetected: true };
    }
    if (totalRead < size) {
      slice = trimIncompleteUtf8End(slice);
      const lastNl = slice.lastIndexOf(10);
      if (lastNl > 0) {
        slice = slice.subarray(0, lastNl + 1);
      }
    }
    const content = slice.toString('utf8');
    return {
      content,
      truncated: totalRead < size,
      truncationReason: totalRead < size ? 'head_cap' : null,
      windowStartLine: 1,
      windowEndLine: countLinesInText(content),
    };
  }

  async function readLineWindow(handle, size, targetStart, targetEnd) {
    const effectiveStart = Math.max(1, targetStart);
    const effectiveEnd = Math.max(effectiveStart, targetEnd || effectiveStart);
    const desiredWinStart = Math.max(1, effectiveStart - LINE_WINDOW_CONTEXT_LINES);
    const desiredWinEnd = effectiveEnd + LINE_WINDOW_CONTEXT_LINES;

    const sniffBuf = Buffer.allocUnsafe(Math.min(NUL_SNIFF_BYTES, size));
    let sniffRead = 0;
    while (sniffRead < sniffBuf.length) {
      const { bytesRead } = await handle.read(sniffBuf, sniffRead, sniffBuf.length - sniffRead, sniffRead);
      if (bytesRead === 0) break;
      sniffRead += bytesRead;
    }
    if (sniffBuf.subarray(0, sniffRead).includes(0)) {
      return { binaryDetected: true };
    }

    const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;
    let currentLine = 1;
    const windowLines = []; // { line, offset } for lines in [desiredWinStart..desiredWinEnd+1]
    if (desiredWinStart === 1) {
      windowLines.push({ line: 1, offset: 0 });
    }

    while (offset < size) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, size - offset);
      const { bytesRead } = await handle.read(chunkBuf, 0, toRead, offset);
      if (bytesRead === 0) break;
      let searchFrom = 0;
      while (searchFrom < bytesRead) {
        const nlPos = chunkBuf.indexOf(10, searchFrom);
        if (nlPos === -1 || nlPos >= bytesRead) break;
        const absPos = offset + nlPos;
        currentLine += 1;
        if (currentLine >= desiredWinStart && currentLine <= desiredWinEnd + 1) {
          windowLines.push({ line: currentLine, offset: absPos + 1 });
        }
        searchFrom = nlPos + 1;
        if (currentLine > desiredWinEnd) break;
      }
      offset += bytesRead;
      if (currentLine > desiredWinEnd) break;
    }

    // Target line lies past EOF: fall back to head_cap
    if (windowLines.length === 0 || effectiveStart > currentLine) {
      return readHeadCap(handle, size);
    }

    let startIdx = 0;
    let endOffset = offset < size && windowLines[windowLines.length - 1].line === desiredWinEnd + 1
      ? windowLines[windowLines.length - 1].offset
      : size;
    let endLine = windowLines[windowLines.length - 1].line === desiredWinEnd + 1
      ? desiredWinEnd
      : currentLine;

    // Locate targetStart index inside windowLines so we always keep targetStart in range when possible
    let targetIdx = windowLines.findIndex((entry) => entry.line >= effectiveStart);
    if (targetIdx === -1) targetIdx = windowLines.length - 1;

    // Trim trailing lines if total span exceeds LINE_WINDOW_MAX_BYTES, prioritizing lines around targetStart
    while (endOffset - windowLines[startIdx].offset > LINE_WINDOW_MAX_BYTES) {
      const targetOffset = windowLines[targetIdx].offset;
      if (startIdx < targetIdx && (endOffset - targetOffset <= LINE_WINDOW_MAX_BYTES / 2 || windowLines.length - 1 <= targetIdx)) {
        startIdx += 1;
      } else if (windowLines.length - 1 > targetIdx + 1) {
        windowLines.pop();
        const tail = windowLines[windowLines.length - 1];
        endOffset = tail.offset;
        endLine = tail.line - 1;
      } else if (startIdx < targetIdx) {
        startIdx += 1;
      } else {
        endOffset = windowLines[startIdx].offset + LINE_WINDOW_MAX_BYTES;
        endLine = windowLines[startIdx].line;
        break;
      }
    }

    const startOffset = windowLines[startIdx].offset;
    const windowStartLine = windowLines[startIdx].line;
    const readLen = Math.max(0, Math.min(LINE_WINDOW_MAX_BYTES, endOffset - startOffset));
    const winBuf = Buffer.allocUnsafe(readLen);
    let winRead = 0;
    while (winRead < readLen) {
      const { bytesRead } = await handle.read(winBuf, winRead, readLen - winRead, startOffset + winRead);
      if (bytesRead === 0) break;
      winRead += bytesRead;
    }
    let slice = winBuf.subarray(0, winRead);
    if (startOffset + winRead < size) {
      slice = trimIncompleteUtf8End(slice);
    }
    const content = slice.toString('utf8');
    const actualEndLine = Math.max(windowStartLine, windowStartLine + countLinesInText(content) - 1);

    return {
      content,
      truncated: true,
      truncationReason: 'line_window',
      windowStartLine,
      windowEndLine: Math.max(actualEndLine, endLine),
    };
  }

  async function read(params = {}) {
    const rawPath = params.path;
    const session = params.session || null;
    const explicitLineStart = parsePositiveInt(params.lineStart);
    const explicitLineEnd = parsePositiveInt(params.lineEnd);

    const normalized = normalizeCandidatePath(rawPath, session);
    if (normalized.error) {
      return {
        ok: false,
        status: normalized.error.status,
        code: normalized.error.code,
        message: normalized.error.message,
      };
    }

    const rootResult = await computeAllowedRoots(session);
    if (rootResult.error === 'STRICT_CWD_NO_CWD') {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_PATH',
        message: '当前启用了严格工作目录预览限制（CC_WEB_PREVIEW_STRICT_CWD=1），但会话未配置有效工作目录。',
      };
    }
    const allowedRoots = rootResult.roots;

    // Step 1 & 2: disambiguate literal filename with # or :line(:col) across candidate baseDirs
    // Security redline: any candidate matching sensitive blacklist immediately returns 403 FORBIDDEN_PATH
    let effectivePath = normalized.candidates[0].rawResolved;
    let lineStart = explicitLineStart || normalized.fragLineStart || null;
    let lineEnd = explicitLineEnd || normalized.fragLineEnd || lineStart || null;
    let lstatResult = { ok: false, err: { code: 'ENOENT' } };
    const attemptedPaths = [];
    const seenAttempted = new Set();
    const recordAttempted = (p) => {
      if (p && !seenAttempted.has(p) && attemptedPaths.length < 4) {
        seenAttempted.add(p);
        attemptedPaths.push(p);
      }
    };

    for (const candidate of normalized.candidates) {
      if (
        (candidate.fullWithPossibleFragment && isSensitivePath(candidate.fullWithPossibleFragment))
        || isSensitivePath(candidate.rawResolved)
        || (candidate.trailingPath && isSensitivePath(candidate.trailingPath))
      ) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN_PATH',
          message: '出于安全策略，禁止预览敏感凭据、密钥或系统虚拟文件系统路径。',
        };
      }

      let candidateEffective = candidate.rawResolved;
      let candidateLineStart = explicitLineStart || normalized.fragLineStart || null;
      let candidateLineEnd = explicitLineEnd || normalized.fragLineEnd || candidateLineStart || null;

      let probe = candidate.fullWithPossibleFragment
        ? await tryLstat(candidate.fullWithPossibleFragment)
        : { ok: false, err: { code: 'ENOENT' } };

      if (probe.ok) {
        candidateEffective = candidate.fullWithPossibleFragment;
        if (!explicitLineStart) {
          candidateLineStart = null;
          candidateLineEnd = null;
        }
      } else {
        probe = await tryLstat(candidate.rawResolved);
        if (probe.ok) {
          candidateEffective = candidate.rawResolved;
        } else if (
          (probe.err?.code === 'ENOENT' || probe.err?.code === 'ENOTDIR')
          && candidate.trailingPath
        ) {
          const strippedProbe = await tryLstat(candidate.trailingPath);
          candidateEffective = candidate.trailingPath;
          if (!explicitLineStart) {
            candidateLineStart = candidate.trailingLineStart;
            candidateLineEnd = candidate.trailingLineEnd;
          }
          probe = strippedProbe;
        }
      }

      recordAttempted(candidateEffective);

      if (probe.ok) {
        effectivePath = candidateEffective;
        lineStart = candidateLineStart;
        lineEnd = candidateLineEnd;
        lstatResult = probe;
        break;
      }
      lstatResult = probe;
    }

    if (lineStart && (!lineEnd || lineEnd < lineStart)) {
      lineEnd = lineStart;
    }

    // Step 3: handle ENOENT (including remote SSH boundary)
    if (!lstatResult.ok) {
      if (session?.taskMode === 'remote') {
        const hostLabel = session.sshHostId ? `（${session.sshHostId}）` : '';
        return {
          ok: false,
          status: 400,
          code: 'REMOTE_SESSION_UNSUPPORTED',
          message: `当前会话为 SSH 远程主机模式${hostLabel}，目标文件位于远端主机，暂不支持跨 SSH 预览。`,
        };
      }
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: '目标文件不存在或已被移除。',
        meta: {
          attemptedPaths,
        },
      };
    }

    // Step 4: resolve symlink via realpath and validate both blacklist & whitelist
    const realPath = await resolveExistingRealpath(effectivePath);
    if (!realPath) {
      if (session?.taskMode === 'remote') {
        const hostLabel = session.sshHostId ? `（${session.sshHostId}）` : '';
        return {
          ok: false,
          status: 400,
          code: 'REMOTE_SESSION_UNSUPPORTED',
          message: `当前会话为 SSH 远程主机模式${hostLabel}，目标文件位于远端主机，暂不支持跨 SSH 预览。`,
        };
      }
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: '目标路径无法解析（可能是失效的符号链接）。',
      };
    }

    if (isSensitivePath(realPath) || !isAllowedByRoots(realPath, allowedRoots)) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_PATH',
        message: '目标路径超出允许预览的目录范围，或命中敏感路径保护规则。',
      };
    }

    // Step 5: stat target type (after realpath & security checks)
    let stat;
    try {
      stat = await fs.promises.stat(realPath);
    } catch {
      return {
        ok: false,
        status: 404,
        code: 'NOT_FOUND',
        message: '无法读取目标文件状态。',
      };
    }

    const { homes } = getBlacklistRoots();
    const displayPath = buildDisplayPath(realPath, homes);

    if (stat.isDirectory()) {
      return {
        ok: false,
        status: 400,
        code: 'IS_DIRECTORY',
        message: '该链接指向目录，暂不支持直接预览目录内容。',
        meta: {
          resolvedPath: realPath,
          displayPath,
        },
      };
    }

    if (!stat.isFile()) {
      return {
        ok: false,
        status: 415,
        code: 'UNSUPPORTED_FILE_TYPE',
        message: '不支持预览非常规文件（如命名管道、套接字或设备文件）。',
        meta: {
          resolvedPath: realPath,
          displayPath,
        },
      };
    }

    const { ext, language, renderKind } = detectLanguageAndRenderKind(realPath);
    const mtimeIso = stat.mtime.toISOString();

    if (BINARY_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        status: 415,
        code: 'BINARY_FILE',
        message: `该文件（${ext}）属于二进制格式，不支持文本预览。`,
        meta: {
          resolvedPath: realPath,
          displayPath,
          totalBytes: stat.size,
          mtime: mtimeIso,
        },
      };
    }

    // Step 6: fixed-size / line-window read via FileHandle
    let handle;
    let readResult;
    try {
      handle = await fs.promises.open(realPath, 'r');
      if (stat.size <= maxBytes) {
        readResult = await readFullFile(handle, stat.size);
      } else if (stat.size <= LINE_WINDOW_MAX_FILE_BYTES && lineStart && lineStart > 0) {
        readResult = await readLineWindow(handle, stat.size, lineStart, lineEnd);
      } else {
        readResult = await readHeadCap(handle, stat.size);
      }
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        return {
          ok: false,
          status: 403,
          code: 'FORBIDDEN_PATH',
          message: '服务端当前用户无权限读取该文件。',
        };
      }
      return {
        ok: false,
        status: 500,
        code: 'READ_ERROR',
        message: `读取文件失败: ${err?.message || '未知错误'}`,
      };
    } finally {
      if (handle) {
        try { await handle.close(); } catch {}
      }
    }

    if (readResult.binaryDetected) {
      return {
        ok: false,
        status: 415,
        code: 'BINARY_FILE',
        message: '检测到二进制空字节（NUL），不支持文本预览。',
        meta: {
          resolvedPath: realPath,
          displayPath,
          totalBytes: stat.size,
          mtime: mtimeIso,
        },
      };
    }

    return {
      ok: true,
      status: 200,
      file: {
        requestedPath: String(rawPath || '').trim(),
        resolvedPath: realPath,
        displayPath,
        dirPath: path.dirname(realPath),
        name: path.basename(realPath),
        ext,
        language,
        renderKind,
        totalBytes: stat.size,
        mtime: mtimeIso,
      },
      content: readResult.content,
      truncated: readResult.truncated,
      truncationReason: readResult.truncationReason,
      windowStartLine: readResult.windowStartLine,
      windowEndLine: readResult.windowEndLine,
      targetLineStart: lineStart,
      targetLineEnd: lineEnd,
    };
  }

  return {
    read,
    isSensitivePath,
    computeAllowedRoots,
  };
}

module.exports = {
  createFilePreviewReader,
  parseFilePreviewTarget,
  expandUserPath,
  detectLanguageAndRenderKind,
  trimIncompleteUtf8End,
};
