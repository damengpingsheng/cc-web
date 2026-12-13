(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.CcWebDiffView = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
  const DIFF_LANGS = new Set(['diff', 'patch', 'udiff']);
  const SNIFF_HUNK_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;
  const SNIFF_GIT_RE = /^diff --git /m;
  const SNIFF_FILE_PAIR_RE = /^--- \S.*\n\+\+\+ \S/m;
  const FILE_HEADER_PREFIXES = [
    'diff --git ',
    'index ',
    'old mode ',
    'new mode ',
    'deleted file mode ',
    'new file mode ',
    'copy from ',
    'copy to ',
    'rename from ',
    'rename to ',
    'similarity index ',
    'dissimilarity index ',
    'Binary files ',
    'GIT binary patch',
  ];

  function normalizeNewlines(text) {
    return String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function isFileHeaderLine(line) {
    return FILE_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix));
  }

  /**
   * Parse Unified / Git diff text into structured rows for split rendering.
   * Preserves physical 1-based rawLine numbers so file preview line jumps stay aligned.
   *
   * @param {string} text
   * @param {{ startRawLine?: number }} [options]
   */
  function parseUnifiedDiff(text, options = {}) {
    const normalized = normalizeNewlines(text);
    const lines = normalized.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const startRawLine = Number(options.startRawLine) > 0 ? Number(options.startRawLine) : 1;

    const rows = [];
    let inHunk = false;
    let oldLine = null;
    let newLine = null;
    let remOld = 0;
    let remNew = 0;
    let sawMinusHeader = false;
    let pendingDels = [];
    let pendingAdds = [];
    let hunkCount = 0;
    let addCount = 0;
    let delCount = 0;
    let contextCount = 0;
    let fileHeaderCount = 0;

    function flushPending() {
      const count = Math.max(pendingDels.length, pendingAdds.length);
      for (let i = 0; i < count; i += 1) {
        rows.push({
          type: 'pair',
          isContext: false,
          left: pendingDels[i] || null,
          right: pendingAdds[i] || null,
        });
      }
      pendingDels = [];
      pendingAdds = [];
    }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const rawLine = startRawLine + i;

      if (line.startsWith('diff --git ')) {
        flushPending();
        inHunk = false;
        oldLine = null;
        newLine = null;
        remOld = 0;
        remNew = 0;
        sawMinusHeader = false;
        fileHeaderCount += 1;
        rows.push({ type: 'file-header', rawLine, text: line });
        continue;
      }

      const hunkMatch = HUNK_HEADER_RE.exec(line);
      if (hunkMatch) {
        flushPending();
        inHunk = true;
        oldLine = Number.parseInt(hunkMatch[1], 10);
        remOld = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
        newLine = Number.parseInt(hunkMatch[3], 10);
        remNew = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
        sawMinusHeader = false;
        hunkCount += 1;
        rows.push({
          type: 'hunk',
          rawLine,
          text: line,
          oldStart: oldLine,
          oldCount: remOld,
          newStart: newLine,
          newCount: remNew,
        });
        continue;
      }

      const activeHunkWithLines = inHunk && (remOld > 0 || remNew > 0);
      const nextLine = i + 1 < lines.length ? lines[i + 1] : '';

      if (!activeHunkWithLines && line.startsWith('--- ') && nextLine.startsWith('+++ ')) {
        flushPending();
        inHunk = false;
        sawMinusHeader = true;
        fileHeaderCount += 1;
        rows.push({ type: 'file-header', rawLine, text: line });
        continue;
      }

      if (!activeHunkWithLines && sawMinusHeader && line.startsWith('+++ ')) {
        flushPending();
        inHunk = false;
        sawMinusHeader = false;
        fileHeaderCount += 1;
        rows.push({ type: 'file-header', rawLine, text: line });
        continue;
      }

      if (!activeHunkWithLines && isFileHeaderLine(line)) {
        flushPending();
        inHunk = false;
        sawMinusHeader = false;
        fileHeaderCount += 1;
        rows.push({ type: 'file-header', rawLine, text: line });
        continue;
      }

      sawMinusHeader = false;

      if (line.startsWith('\\')) {
        flushPending();
        rows.push({ type: 'meta', rawLine, text: line });
        continue;
      }

      if (line[0] === '-') {
        pendingDels.push({
          lineNum: oldLine !== null ? oldLine : null,
          text: line.slice(1),
          rawLine,
        });
        if (oldLine !== null) oldLine += 1;
        if (remOld > 0) remOld -= 1;
        delCount += 1;
        inHunk = true;
        continue;
      }

      if (line[0] === '+') {
        pendingAdds.push({
          lineNum: newLine !== null ? newLine : null,
          text: line.slice(1),
          rawLine,
        });
        if (newLine !== null) newLine += 1;
        if (remNew > 0) remNew -= 1;
        addCount += 1;
        inHunk = true;
        continue;
      }

      if (line[0] === ' ' || (activeHunkWithLines && line === '')) {
        flushPending();
        const content = line.length > 0 ? line.slice(1) : '';
        rows.push({
          type: 'pair',
          isContext: true,
          left: {
            lineNum: oldLine !== null ? oldLine : null,
            text: content,
            rawLine,
          },
          right: {
            lineNum: newLine !== null ? newLine : null,
            text: content,
            rawLine,
          },
        });
        if (oldLine !== null) oldLine += 1;
        if (newLine !== null) newLine += 1;
        if (remOld > 0) remOld -= 1;
        if (remNew > 0) remNew -= 1;
        contextCount += 1;
        continue;
      }

      flushPending();
      inHunk = false;
      oldLine = null;
      newLine = null;
      remOld = 0;
      remNew = 0;
      rows.push({ type: 'meta', rawLine, text: line });
    }

    flushPending();

    return {
      rows,
      hunkCount,
      addCount,
      delCount,
      contextCount,
      fileHeaderCount,
    };
  }

  function isDiffContent(text, lang) {
    const normalizedLang = String(lang || '').trim().toLowerCase();
    const normalizedText = normalizeNewlines(text);
    if (!normalizedText.trim()) return false;

    if (DIFF_LANGS.has(normalizedLang)) {
      const parsed = parseUnifiedDiff(normalizedText);
      return parsed.hunkCount > 0 || parsed.addCount > 0 || parsed.delCount > 0;
    }

    if (normalizedLang && normalizedLang !== 'plaintext' && normalizedLang !== 'text' && normalizedLang !== 'txt') {
      return false;
    }

    const looksLikeDiff = SNIFF_HUNK_RE.test(normalizedText)
      || (SNIFF_GIT_RE.test(normalizedText) && SNIFF_FILE_PAIR_RE.test(normalizedText))
      || SNIFF_FILE_PAIR_RE.test(normalizedText);
    if (!looksLikeDiff) return false;

    const parsed = parseUnifiedDiff(normalizedText);
    return (parsed.hunkCount > 0 && (parsed.addCount > 0 || parsed.delCount > 0 || parsed.contextCount > 0))
      || (parsed.fileHeaderCount > 0 && (parsed.addCount > 0 || parsed.delCount > 0));
  }

  /**
   * Compute common-prefix/common-suffix split for intra-line change highlight.
   * Returns null if there is no meaningful partial overlap.
   */
  function computeInlineChangeRange(oldText, newText) {
    if (typeof oldText !== 'string' || typeof newText !== 'string') return null;
    if (oldText === newText) return null;
    if (oldText.length + newText.length > 2000) return null;

    const minLen = Math.min(oldText.length, newText.length);
    let prefix = 0;
    while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
      prefix += 1;
    }

    let suffix = 0;
    while (
      suffix < minLen - prefix
      && oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
    ) {
      suffix += 1;
    }

    if (prefix === 0 && suffix === 0) return null;

    return {
      oldStart: prefix,
      oldEnd: oldText.length - suffix,
      newStart: prefix,
      newEnd: newText.length - suffix,
    };
  }

  function appendHighlightedLineContent(codeEl, text, rangeStart, rangeEnd, highlightClass) {
    if (!text) {
      codeEl.textContent = ' ';
      return;
    }
    if (rangeStart === null || rangeEnd === null || rangeEnd <= rangeStart) {
      codeEl.textContent = text;
      return;
    }
    if (rangeStart > 0) {
      codeEl.appendChild(document.createTextNode(text.slice(0, rangeStart)));
    }
    const span = document.createElement('span');
    span.className = highlightClass;
    span.textContent = text.slice(rangeStart, rangeEnd);
    codeEl.appendChild(span);
    if (rangeEnd < text.length) {
      codeEl.appendChild(document.createTextNode(text.slice(rangeEnd)));
    }
  }

  function createSplitLineCell(side, role, sideKind, inlineRange, options) {
    const numEl = document.createElement('div');
    const codeEl = document.createElement('div');

    if (!side) {
      numEl.className = `cc-diff-num cc-diff-empty ${sideKind}`;
      numEl.textContent = '';
      codeEl.className = `cc-diff-code cc-diff-empty ${sideKind}`;
      const emptyCode = document.createElement('span');
      emptyCode.className = 'cc-diff-text';
      emptyCode.textContent = ' ';
      codeEl.appendChild(emptyCode);
      return { numEl, codeEl };
    }

    const stateClass = role === 'context' ? 'cc-diff-ctx' : (role === 'del' ? 'cc-diff-del' : 'cc-diff-add');
    numEl.className = `cc-diff-num ${stateClass} ${sideKind}` + (options.clickableLineNumbers ? ' fp-line-num' : '');
    numEl.textContent = side.lineNum !== null ? String(side.lineNum) : '';
    numEl.dataset.line = String(side.rawLine);
    if (options.clickableLineNumbers && options.filePath) {
      const codeLineLabel = side.lineNum !== null ? ` · 代码 L${side.lineNum}` : '';
      numEl.title = `点击复制 ${options.filePath}:${side.rawLine}${codeLineLabel}`;
    }

    codeEl.className = `cc-diff-code ${stateClass} ${sideKind}`;
    codeEl.dataset.line = String(side.rawLine);
    const codeInner = document.createElement('span');
    codeInner.className = 'cc-diff-text';
    if (role === 'del' && inlineRange) {
      appendHighlightedLineContent(codeInner, side.text, inlineRange.oldStart, inlineRange.oldEnd, 'cc-diff-word-del');
    } else if (role === 'add' && inlineRange) {
      appendHighlightedLineContent(codeInner, side.text, inlineRange.newStart, inlineRange.newEnd, 'cc-diff-word-add');
    } else {
      codeInner.textContent = side.text || ' ';
    }
    codeEl.appendChild(codeInner);

    return { numEl, codeEl };
  }

  const DIFF_VIEW_STATE = new WeakMap();

  function createFullRowBar(row, isMirror) {
    const bar = document.createElement('div');
    bar.className = `cc-diff-row-full cc-diff-${row.type}` + (isMirror ? ' cc-diff-row-full-mirror' : '');
    bar.dataset.line = String(row.rawLine);
    if (isMirror && typeof bar.setAttribute === 'function') {
      bar.setAttribute('aria-hidden', 'true');
    }
    const span = document.createElement('span');
    span.className = 'cc-diff-row-full-text';
    span.textContent = isMirror ? '\u00a0' : (row.text || ' ');
    bar.appendChild(span);
    return bar;
  }

  function setScrollLeftSilent(el, value, expectedMap) {
    if (!el) return;
    if (Math.abs((el.scrollLeft || 0) - value) < 1) return;
    el.scrollLeft = value;
    expectedMap.set(el, el.scrollLeft);
  }

  function createStickyScrollBar(leftPane, rightPane, leftGrid, rightGrid, root) {
    const bar = document.createElement('div');
    bar.className = 'cc-diff-sticky-scroll';
    bar.hidden = true;

    const leftTrack = document.createElement('div');
    leftTrack.className = 'cc-diff-sticky-track cc-diff-sticky-left';
    const leftSpacer = document.createElement('div');
    leftSpacer.className = 'cc-diff-sticky-spacer';
    leftTrack.appendChild(leftSpacer);

    const rightTrack = document.createElement('div');
    rightTrack.className = 'cc-diff-sticky-track cc-diff-sticky-right';
    const rightSpacer = document.createElement('div');
    rightSpacer.className = 'cc-diff-sticky-spacer';
    rightTrack.appendChild(rightSpacer);

    bar.appendChild(leftTrack);
    bar.appendChild(rightTrack);

    const expectedMap = new WeakMap();
    const bindSync = (src, targets) => {
      if (typeof src.addEventListener !== 'function') return;
      src.addEventListener('scroll', () => {
        if (expectedMap.has(src)) {
          const expected = expectedMap.get(src);
          expectedMap.delete(src);
          if (Math.abs((src.scrollLeft || 0) - expected) <= 1) return;
        }
        const val = src.scrollLeft || 0;
        for (const t of targets) {
          setScrollLeftSilent(t, val, expectedMap);
        }
      }, { passive: true });
    };

    bindSync(leftPane, [rightPane, leftTrack, rightTrack]);
    bindSync(rightPane, [leftPane, leftTrack, rightTrack]);
    bindSync(leftTrack, [leftPane, rightPane, rightTrack]);
    bindSync(rightTrack, [rightPane, leftPane, leftTrack]);

    const updateMetrics = () => {
      const lw = leftGrid.scrollWidth || leftPane.scrollWidth || 0;
      const rw = rightGrid.scrollWidth || rightPane.scrollWidth || 0;
      if (leftSpacer.style) leftSpacer.style.width = `${lw}px`;
      if (rightSpacer.style) rightSpacer.style.width = `${rw}px`;

      const hasOverflow = (lw - (leftPane.clientWidth || 0) > 1)
        || (rw - (rightPane.clientWidth || 0) > 1);
      const prevHidden = bar.hidden;
      bar.hidden = !hasOverflow;

      setScrollLeftSilent(leftTrack, leftPane.scrollLeft || 0, expectedMap);
      setScrollLeftSilent(rightTrack, rightPane.scrollLeft || 0, expectedMap);

      if (prevHidden !== bar.hidden && root && typeof root.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        root.dispatchEvent(new CustomEvent('cc-diff-layout-change', { bubbles: true }));
      }
    };

    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updateMetrics);
      observer.observe(leftPane);
      observer.observe(rightPane);
      observer.observe(leftGrid);
      observer.observe(rightGrid);
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(updateMetrics);
    }

    return { bar, observer, updateMetrics };
  }

  function populateSplitDiffContent(root, parsed, options) {
    const state = DIFF_VIEW_STATE.get(root);
    if (state && state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }

    const wrap = Boolean(options.wrap);
    const bodyNodes = [];

    if (!wrap) {
      // Two independent 50%-width horizontal-scroll panes keep left and right always side-by-side.
      const panes = document.createElement('div');
      panes.className = 'cc-diff-split-panes';

      const leftPane = document.createElement('div');
      leftPane.className = 'cc-diff-pane cc-diff-pane-left';
      const leftGrid = document.createElement('div');
      leftGrid.className = 'cc-diff-pane-grid';
      const leftFrag = document.createDocumentFragment();

      const rightPane = document.createElement('div');
      rightPane.className = 'cc-diff-pane cc-diff-pane-right';
      const rightGrid = document.createElement('div');
      rightGrid.className = 'cc-diff-pane-grid';
      const rightFrag = document.createDocumentFragment();

      for (const row of parsed.rows) {
        if (row.type === 'file-header' || row.type === 'hunk' || row.type === 'meta') {
          leftFrag.appendChild(createFullRowBar(row, false));
          rightFrag.appendChild(createFullRowBar(row, true));
          continue;
        }
        if (row.type === 'pair') {
          const inlineRange = !row.isContext && row.left && row.right
            ? computeInlineChangeRange(row.left.text, row.right.text)
            : null;
          const leftRole = row.isContext ? 'context' : 'del';
          const rightRole = row.isContext ? 'context' : 'add';
          const left = createSplitLineCell(row.left, leftRole, 'is-left', inlineRange, options);
          const right = createSplitLineCell(row.right, rightRole, 'is-right', inlineRange, options);
          leftFrag.appendChild(left.numEl);
          leftFrag.appendChild(left.codeEl);
          rightFrag.appendChild(right.numEl);
          rightFrag.appendChild(right.codeEl);
        }
      }

      leftGrid.appendChild(leftFrag);
      leftPane.appendChild(leftGrid);
      rightGrid.appendChild(rightFrag);
      rightPane.appendChild(rightGrid);
      panes.appendChild(leftPane);
      panes.appendChild(rightPane);
      bodyNodes.push(panes);

      const sticky = createStickyScrollBar(leftPane, rightPane, leftGrid, rightGrid, root);
      if (state) state.observer = sticky.observer;
      bodyNodes.push(sticky.bar);
    } else {
      const grid = document.createElement('div');
      grid.className = 'cc-diff-grid';
      const frag = document.createDocumentFragment();

      for (const row of parsed.rows) {
        if (row.type === 'file-header' || row.type === 'hunk' || row.type === 'meta') {
          frag.appendChild(createFullRowBar(row, false));
          continue;
        }
        if (row.type === 'pair') {
          const inlineRange = !row.isContext && row.left && row.right
            ? computeInlineChangeRange(row.left.text, row.right.text)
            : null;
          const leftRole = row.isContext ? 'context' : 'del';
          const rightRole = row.isContext ? 'context' : 'add';
          const left = createSplitLineCell(row.left, leftRole, 'is-left', inlineRange, options);
          const right = createSplitLineCell(row.right, rightRole, 'is-right', inlineRange, options);
          frag.appendChild(left.numEl);
          frag.appendChild(left.codeEl);
          frag.appendChild(right.numEl);
          frag.appendChild(right.codeEl);
        }
      }

      grid.appendChild(frag);
      bodyNodes.push(grid);
    }

    if (typeof root.replaceChildren === 'function') {
      root.replaceChildren(...bodyNodes);
    } else {
      while (root.firstChild) root.removeChild(root.firstChild);
      bodyNodes.forEach((node) => root.appendChild(node));
    }
  }

  /**
   * Build the split-diff DOM container using CSS Grid (no <table>, avoiding .msg-bubble table collisions).
   *
   * @param {ReturnType<typeof parseUnifiedDiff>} parsed
   * @param {{ wrap?: boolean, clickableLineNumbers?: boolean, filePath?: string, extraClass?: string }} [options]
   */
  function renderSplitDiffElement(parsed, options = {}) {
    const savedOptions = {
      wrap: Boolean(options.wrap),
      clickableLineNumbers: Boolean(options.clickableLineNumbers),
      filePath: options.filePath || '',
      extraClass: options.extraClass || '',
    };
    const root = document.createElement('div');
    root.className = 'cc-diff-view'
      + (savedOptions.wrap ? '' : ' cc-diff-wrap-off')
      + (savedOptions.extraClass ? ` ${savedOptions.extraClass}` : '');

    DIFF_VIEW_STATE.set(root, { parsed, options: savedOptions });
    populateSplitDiffContent(root, parsed, savedOptions);
    return root;
  }

  function setSplitDiffWrap(root, enabled) {
    if (!root) return false;
    const wrap = Boolean(enabled);
    const state = DIFF_VIEW_STATE.get(root);
    if (!state) {
      if (root.classList && typeof root.classList.toggle === 'function') {
        root.classList.toggle('cc-diff-wrap-off', !wrap);
      }
      return false;
    }

    const targetLines = new Set();
    if (typeof root.querySelectorAll === 'function') {
      root.querySelectorAll('.is-target[data-line]').forEach((el) => {
        if (el.dataset && el.dataset.line) targetLines.add(el.dataset.line);
      });
    }

    state.options.wrap = wrap;
    root.className = 'cc-diff-view'
      + (wrap ? '' : ' cc-diff-wrap-off')
      + (state.options.extraClass ? ` ${state.options.extraClass}` : '');
    populateSplitDiffContent(root, state.parsed, state.options);

    if (targetLines.size > 0 && typeof root.querySelectorAll === 'function') {
      root.querySelectorAll('[data-line]').forEach((el) => {
        if (el.dataset && targetLines.has(el.dataset.line) && el.classList) {
          el.classList.add('is-target');
        }
      });
    }
    return true;
  }

  return {
    parseUnifiedDiff,
    isDiffContent,
    computeInlineChangeRange,
    renderSplitDiffElement,
    setSplitDiffWrap,
  };
}));
