/* ReadWake content script.
 *
 * Idea: the user clicks where they want to start reading, then walks a "read
 * cursor" forward with the arrow keys. Read text is underlined using the CSS
 * Custom Highlight API, so we never touch the page's DOM (no wrapping words in
 * spans, no layout shifts). A thin caret marks the exact spot.
 *
 * Reading can be split across multiple sections: clicking somewhere new starts a
 * fresh section from that point without erasing the sections you already marked.
 * The arrow keys always extend the most recently placed ("active") section.
 * Progress is saved per URL so you can pick up where you left off.
 */

(() => {
  "use strict";

  if (window.__readwakeLoaded) return;
  window.__readwakeLoaded = true;

  const HIGHLIGHT_NAME = "readwake-read";
  const SETTINGS_KEY = "rw:settings";
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "CODE", "PRE",
    "SVG", "CANVAS", "VIDEO", "AUDIO", "IFRAME", "SELECT", "OPTION",
  ]);
  const supportsHighlight = typeof CSS !== "undefined" && !!CSS.highlights;

  const DEFAULT_SETTINGS = {
    color: "rgba(37, 99, 235, 0.55)", // soft blue
    thickness: 2,
    offset: 2,
    dim: false,
    dimColor: "rgba(100, 116, 139, 0.85)",
    caret: true,
  };

  // ---- session state -------------------------------------------------------
  let tokens = [];        // [{ node, start, end }] one per whitespace-delimited word
  // A "segment" is one read section: { s: startIndex, c: cursor } where read
  // words are [s, c). c === s means an empty section (a placed caret, nothing
  // read yet). The union of all segments is what gets underlined.
  let segments = [];
  let activeSeg = null;   // the segment the arrow keys currently extend
  let active = false;     // reading mode is on (we capture arrow keys)
  let settings = { ...DEFAULT_SETTINGS };

  let caretEl = null;
  let pillEl = null;
  let styleEl = null;
  let saveTimer = null;
  let rafPending = false;

  // ---- storage key per page ------------------------------------------------
  // For the bundled PDF viewer the real document is in the ?file= param, so key
  // by that — otherwise every PDF would share one viewer.html entry.
  function computeDocKey() {
    try {
      if (location.protocol === "chrome-extension:") {
        const f = new URLSearchParams(location.search).get("file");
        if (f) return "pdf:" + f;
      }
    } catch (e) { /* ignore */ }
    return location.origin + location.pathname;
  }
  const pageKey = "rw:" + computeDocKey();

  const hasProgress = () => segments.some((s) => s.c > s.s);

  // ==========================================================================
  // Tokenization
  // ==========================================================================
  function buildTokens() {
    tokens = [];
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !/\S/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (p.isContentEditable) return NodeFilter.FILTER_REJECT;
        if (p.closest(".readwake-ui")) return NodeFilter.FILTER_REJECT;
        // Cheap hidden check: display:none (and ancestors) yields null offsetParent.
        if (p.offsetParent === null && p.tagName !== "BODY") {
          const cs = window.getComputedStyle(p);
          if (cs.display === "none" || cs.visibility === "hidden") return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let n;
    const re = /\S+/g;
    while ((n = walker.nextNode())) {
      const text = n.nodeValue;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        tokens.push({ node: n, start: m.index, end: m.index + m[0].length });
      }
    }
  }

  function ensureTokens() {
    if (!tokens.length) buildTokens();
  }

  function wordAt(i) {
    if (i < 0 || i >= tokens.length) return null;
    const t = tokens[i];
    const v = t.node.nodeValue;
    return v ? v.slice(t.start, t.end) : null;
  }

  function tokenRange(i) {
    const t = tokens[i];
    const r = document.createRange();
    r.setStart(t.node, t.start);
    r.setEnd(t.node, t.end);
    return r;
  }

  // ==========================================================================
  // Click -> nearest word
  // ==========================================================================
  function tokenIndexAtPoint(x, y) {
    let node = null, offset = 0;
    if (document.caretPositionFromPoint) {
      const c = document.caretPositionFromPoint(x, y);
      if (c) { node = c.offsetNode; offset = c.offset; }
    } else if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) { node = r.startContainer; offset = r.startOffset; }
    }
    if (!node) return -1;

    const target = document.createRange();
    try {
      target.setStart(node, offset);
      target.collapse(true);
    } catch (e) {
      return -1;
    }

    // Binary search for the first token starting at/after the click point.
    let lo = 0, hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const t = tokens[mid];
      const r = document.createRange();
      r.setStart(t.node, t.start);
      r.collapse(true);
      if (r.compareBoundaryPoints(Range.START_TO_START, target) < 0) lo = mid + 1;
      else hi = mid;
    }

    // If the click fell inside the previous word, prefer that word.
    if (lo > 0) {
      try {
        const prev = tokenRange(lo - 1);
        if (prev.comparePoint(node, offset) === 0) return lo - 1;
      } catch (e) { /* cross-tree comparePoint can throw; ignore */ }
    }
    return Math.min(lo, tokens.length - 1);
  }

  // ==========================================================================
  // Segment bookkeeping
  // ==========================================================================
  // Merge overlapping/adjacent read sections in a plain {s,c} list.
  function mergeList(list) {
    const content = list
      .filter((x) => x.c > x.s)
      .sort((a, b) => a.s - b.s || a.c - b.c);
    const out = [];
    for (const x of content) {
      const last = out[out.length - 1];
      if (last && x.s <= last.c) {
        if (x.c > last.c) last.c = x.c;
      } else {
        out.push({ s: x.s, c: x.c });
      }
    }
    return out;
  }

  // Merge live segments, preserving the active reference (and the active empty
  // section, which represents a just-placed caret with nothing read yet).
  function mergeSegments() {
    const content = segments
      .filter((s) => s.c > s.s)
      .sort((a, b) => a.s - b.s || a.c - b.c);
    const out = [];
    for (const s of content) {
      const last = out[out.length - 1];
      if (last && s.s <= last.c) {
        if (s.c > last.c) last.c = s.c;
        if (activeSeg === s) activeSeg = last;
      } else {
        out.push(s);
      }
    }
    if (activeSeg && activeSeg.c === activeSeg.s && !out.includes(activeSeg)) {
      out.push(activeSeg);
    }
    segments = out;
  }

  // ==========================================================================
  // Highlight + caret rendering
  // ==========================================================================
  function renderHighlight() {
    if (!supportsHighlight) return;
    const hl = new Highlight();
    for (const s of segments) {
      if (s.c <= s.s || !tokens[s.s] || !tokens[s.c - 1]) continue;
      try {
        const r = document.createRange();
        r.setStart(tokens[s.s].node, tokens[s.s].start);
        r.setEnd(tokens[s.c - 1].node, tokens[s.c - 1].end);
        hl.add(r);
      } catch (e) { /* node detached on dynamic page */ }
    }
    CSS.highlights.set(HIGHLIGHT_NAME, hl);
  }

  function renderCaret() {
    if (!settings.caret || !active || !activeSeg) {
      if (caretEl) caretEl.style.display = "none";
      return;
    }
    ensureCaretEl();
    const idx = activeSeg.c;
    let rect = null;
    try {
      if (idx >= tokens.length) {
        rect = tokenRange(tokens.length - 1).getBoundingClientRect();
        caretEl.style.left = rect.right + "px";
      } else {
        const r = document.createRange();
        r.setStart(tokens[idx].node, tokens[idx].start);
        r.collapse(true);
        rect = r.getBoundingClientRect();
        if (!rect.height) rect = tokenRange(idx).getBoundingClientRect();
        caretEl.style.left = rect.left + "px";
      }
    } catch (e) {
      caretEl.style.display = "none";
      return;
    }
    if (!rect || (!rect.height && !rect.top)) {
      caretEl.style.display = "none";
      return;
    }
    caretEl.style.display = "block";
    caretEl.style.top = rect.top + "px";
    caretEl.style.height = (rect.height || 18) + "px";
  }

  function render() {
    renderHighlight();
    renderCaret();
  }

  function scheduleCaret() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderCaret();
    });
  }

  // ==========================================================================
  // Navigation (operates on the active segment)
  // ==========================================================================
  function clampActive() {
    if (!activeSeg) return;
    if (activeSeg.c < activeSeg.s) activeSeg.c = activeSeg.s;
    if (activeSeg.c > tokens.length) activeSeg.c = tokens.length;
  }

  function lineTopOf(i) {
    try { return tokenRange(i).getBoundingClientRect().top; }
    catch (e) { return NaN; }
  }

  function readWord(dir) {
    activeSeg.c += dir;
    clampActive();
    after();
  }

  function jumpLineDown() {
    if (activeSeg.c >= tokens.length) return;
    const top = lineTopOf(activeSeg.c);
    let i = activeSeg.c;
    while (i < tokens.length && Math.abs(lineTopOf(i) - top) < 3) i++;
    activeSeg.c = i;
    clampActive();
    after();
  }

  function jumpLineUp() {
    if (activeSeg.c <= activeSeg.s) return;
    let i = activeSeg.c - 1;
    const top = lineTopOf(i);
    while (i > activeSeg.s && Math.abs(lineTopOf(i - 1) - top) < 3) i--;
    if (i === activeSeg.c - 1 || i >= activeSeg.c) {
      // already at a line start; step the whole previous line back
      let j = i;
      const ptop = lineTopOf(j - 1);
      while (j > activeSeg.s && Math.abs(lineTopOf(j - 1) - ptop) < 3) j--;
      activeSeg.c = Math.max(activeSeg.s, j);
    } else {
      activeSeg.c = i;
    }
    clampActive();
    after();
  }

  function after() {
    mergeSegments();
    render();
    ensureVisible();
    save();
  }

  function ensureVisible() {
    if (!active || !activeSeg || activeSeg.c >= tokens.length) return;
    let rect;
    try { rect = tokenRange(activeSeg.c).getBoundingClientRect(); }
    catch (e) { return; }
    const margin = 90;
    if (rect.bottom > window.innerHeight - margin || rect.top < margin) {
      const targetTop = window.scrollY + rect.top - window.innerHeight * 0.45;
      window.scrollTo({ top: targetTop, behavior: "auto" });
      scheduleCaret();
    }
  }

  // ==========================================================================
  // Event handlers
  // ==========================================================================
  function isEditable(t) {
    return t && (t.isContentEditable ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ""));
  }

  const NAV_KEYS = new Set(["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"]);

  // The page rewrote its content and our word list now points at nodes that are
  // no longer in the document.
  function isStale() {
    if (!segments.length || !tokens.length) return false;
    for (const s of segments) {
      const a = tokens[s.s];
      const b = tokens[Math.min(s.c, tokens.length - 1)];
      if ((a && !a.node.isConnected) || (b && !b.node.isConnected)) return true;
    }
    return false;
  }

  // After a rewrite, try to find each section again from its text snippet. Drop
  // the ones whose text is gone; if none survive, clear and wait for a click.
  function relocateOrReset() {
    const specs = segments.map((s) => ({
      anchor: anchorSnippetFor(s),
      readCount: s.c - s.s,
      hint: s.c - 1,
      wasActive: s === activeSeg,
    }));
    buildTokens();
    const out = [];
    let newActive = null;
    for (const spec of specs) {
      if (!spec.anchor) continue;
      const idx = findAnchor(spec.anchor, spec.hint);
      if (idx < 0) continue;
      const seg = { s: Math.max(0, idx + 1 - (spec.readCount || 1)), c: idx + 1 };
      out.push(seg);
      if (spec.wasActive) newActive = seg;
    }
    segments = out;
    activeSeg = newActive || out[out.length - 1] || null;
    if (segments.length) {
      mergeSegments();
      render();
      flashPill("Page changed — picked your spots back up");
      return true;
    }
    if (supportsHighlight) CSS.highlights.delete(HIGHLIGHT_NAME);
    renderCaret();
    flashPill("Page changed — click where you want to continue", true);
    return false;
  }

  function onKeydown(e) {
    if (!active) return;
    if (isEditable(e.target)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") { stopMode(); e.preventDefault(); return; }
    if (!activeSeg) return; // nothing placed yet
    if (NAV_KEYS.has(e.key) && isStale()) {
      const relocated = relocateOrReset();
      e.preventDefault();
      e.stopPropagation();
      if (!relocated) return;
      // relocated successfully: fall through and apply this keypress
    }
    switch (e.key) {
      case "ArrowRight": readWord(+1); break;
      case "ArrowLeft": readWord(-1); break;
      case "ArrowDown": jumpLineDown(); break;
      case "ArrowUp": jumpLineUp(); break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  // If the page rewrote itself, rebuild the word list and re-anchor the sections
  // we already have so a fresh click/selection lands in the same coordinate
  // space as the existing ones (otherwise their indices would be stale).
  function refreshTokensIfStale() {
    if (tokens.length && !isStale()) return;
    const specs = segments.map((s) => ({
      anchor: anchorSnippetFor(s),
      readCount: s.c - s.s,
      hint: s.c - 1,
    }));
    buildTokens();
    const out = [];
    for (const spec of specs) {
      if (!spec.anchor) continue;
      const found = findAnchor(spec.anchor, spec.hint);
      if (found >= 0) out.push({ s: Math.max(0, found + 1 - (spec.readCount || 1)), c: found + 1 });
    }
    segments = mergeList(out);
    activeSeg = null;
  }

  function onClick(e) {
    if (!active) return;
    if (justErased) { justErased = false; return; } // drag-erase, not a click
    const t = e.target;
    if (!t || (t.closest && t.closest(".readwake-ui"))) return;
    // Don't hijack clicks on interactive elements.
    if (t.closest && t.closest("a, button, input, textarea, select, label, summary, [contenteditable], [role='button']")) return;

    refreshTokensIfStale();

    const idx = tokenIndexAtPoint(e.clientX, e.clientY);
    if (idx < 0) { render(); return; }

    // Drop a previously placed-but-unused caret (an empty active section).
    if (activeSeg && activeSeg.c === activeSeg.s) {
      segments = segments.filter((x) => x !== activeSeg);
    }
    const seg = { s: idx, c: idx };
    segments.push(seg);
    activeSeg = seg;
    mergeSegments();
    render();
    save();
    flashPill(
      hasProgress()
        ? "New section started — press → to mark words read"
        : "Start set — press → to mark words read"
    );
  }

  // ==========================================================================
  // Erase: drag-select across underlined text to clear it
  // ==========================================================================
  let justErased = false;

  // Index of the first token whose start is at/after the given boundary.
  function firstTokenAtOrAfter(node, offset) {
    const target = document.createRange();
    try { target.setStart(node, offset); target.collapse(true); }
    catch (e) { return -1; }
    let lo = 0, hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const t = tokens[mid];
      const r = document.createRange();
      r.setStart(t.node, t.start);
      r.collapse(true);
      if (r.compareBoundaryPoints(Range.START_TO_START, target) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  // Map a DOM selection range to a half-open [from, to) span of word indices.
  function selectionTokenSpan(range) {
    let from = firstTokenAtOrAfter(range.startContainer, range.startOffset);
    if (from < 0) return null;
    // Include a word the selection starts partway through.
    if (from > 0) {
      try {
        if (tokenRange(from - 1).comparePoint(range.startContainer, range.startOffset) === 0) from--;
      } catch (e) { /* ignore */ }
    }
    const endLo = firstTokenAtOrAfter(range.endContainer, range.endOffset);
    const to = endLo; // half-open: words [from, to) are within the selection
    if (to <= from) return null;
    return { from, to };
  }

  // Subtract [from, to) from every section, splitting where needed.
  function eraseSpan(from, to) {
    const next = [];
    let newActive = activeSeg;
    for (const s of segments) {
      if (s.c <= s.s) { next.push(s); continue; }          // empty caret: keep
      if (s.c <= from || s.s >= to) { next.push(s); continue; } // no overlap
      let left = null, right = null;
      if (s.s < from) { left = { s: s.s, c: from }; next.push(left); }
      if (s.c > to) { right = { s: to, c: s.c }; next.push(right); }
      if (s === activeSeg) newActive = right || left || null;
    }
    segments = next;
    activeSeg = newActive;
  }

  function onMouseUp() {
    if (!active) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    if (!sel.toString().trim()) return;

    refreshTokensIfStale();
    const span = selectionTokenSpan(sel.getRangeAt(0));
    if (!span) return;

    // Only act if the selection actually covers an underline — otherwise leave
    // the selection alone so normal select-to-copy still works.
    const overlaps = segments.some((s) => s.c > s.s && s.s < span.to && s.c > span.from);
    if (!overlaps) return;

    eraseSpan(span.from, span.to);
    justErased = true;            // suppress the click that may follow
    setTimeout(() => { justErased = false; }, 0);
    sel.removeAllRanges();
    render();
    save();
    flashPill("Erased underline in selection");
  }

  function onScrollOrResize() {
    scheduleCaret();
  }

  // ==========================================================================
  // Mode toggling + UI
  // ==========================================================================
  function ensureCaretEl() {
    if (caretEl) return;
    caretEl = document.createElement("div");
    caretEl.className = "readwake-ui readwake-caret";
    caretEl.style.display = "none";
    caretEl.style.setProperty("--rw-caret-color", solidify(settings.color));
    (document.body || document.documentElement).appendChild(caretEl);
  }

  function ensurePill() {
    if (pillEl) return;
    pillEl = document.createElement("div");
    pillEl.className = "readwake-ui readwake-pill";
    pillEl.innerHTML =
      '<span class="readwake-dot"></span>' +
      '<span class="readwake-text"></span>';
    (document.body || document.documentElement).appendChild(pillEl);
  }

  let pillTimer = null;
  function flashPill(msg, persist) {
    ensurePill();
    pillEl.querySelector(".readwake-text").innerHTML = msg;
    pillEl.classList.add("readwake-show");
    clearTimeout(pillTimer);
    if (!persist) {
      pillTimer = setTimeout(() => pillEl.classList.remove("readwake-show"), 2600);
    }
  }

  function hidePill() {
    if (pillEl) pillEl.classList.remove("readwake-show");
  }

  function startMode() {
    if (active) return;
    active = true;
    buildTokens(); // fresh: the page may have changed since the script loaded
    loadProgress(() => {
      render();
      const msg = hasProgress()
        ? 'Resumed · <span class="readwake-kbd">→</span> word · <span class="readwake-kbd">↓</span> line · click for a new section · select to erase · <span class="readwake-kbd">Esc</span> exit'
        : 'Reading mode on — click where you want to start';
      flashPill(msg);
    });
    document.addEventListener("keydown", onKeydown, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize, true);
    notifyState();
  }

  function stopMode() {
    if (!active) return;
    active = false;
    document.removeEventListener("keydown", onKeydown, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("mouseup", onMouseUp, true);
    window.removeEventListener("scroll", onScrollOrResize, true);
    window.removeEventListener("resize", onScrollOrResize, true);
    renderCaret(); // hides caret
    hidePill();
    notifyState();
  }

  function clearProgress() {
    segments = [];
    activeSeg = null;
    if (supportsHighlight) CSS.highlights.delete(HIGHLIGHT_NAME);
    renderCaret();
    chrome.storage.local.remove(pageKey);
    flashPill("Progress cleared");
    notifyState();
  }

  // ==========================================================================
  // Persistence
  // ==========================================================================
  function anchorSnippetFor(seg) {
    if (seg.c <= seg.s) return "";
    const a = Math.max(seg.s, seg.c - 5);
    const words = [];
    for (let i = a; i < seg.c; i++) words.push(wordAt(i));
    return words.filter(Boolean).join(" ");
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const segs = segments
        .filter((s) => s.c > s.s)
        .map((s) => ({
          startIndex: s.s,
          cursor: s.c,
          readCount: s.c - s.s,
          anchor: anchorSnippetFor(s),
        }));
      if (!segs.length) {
        try { chrome.storage.local.remove(pageKey); } catch (e) { /* ctx gone */ }
        return;
      }
      const data = { version: 2, total: tokens.length, segments: segs, ts: Date.now() };
      try { chrome.storage.local.set({ [pageKey]: data }); } catch (e) { /* ctx gone */ }
    }, 250);
  }

  // Find the last-read word of a snippet. If `hint` is given and the snippet
  // occurs more than once, return the match nearest the hint index (keeps
  // unchanged pages stable when the same phrase appears multiple times).
  function findAnchor(anchor, hint) {
    if (!anchor) return -1;
    const words = anchor.split(/\s+/).filter(Boolean);
    if (!words.length) return -1;
    const last = words[words.length - 1];
    let best = -1, bestDist = Infinity;
    for (let i = 0; i < tokens.length; i++) {
      if (wordAt(i) !== last) continue;
      let ok = true;
      for (let k = 1; k < words.length; k++) {
        if (wordAt(i - k) !== words[words.length - 1 - k]) { ok = false; break; }
      }
      if (!ok) continue;
      if (hint == null) return i;       // index of the last-read word
      const d = Math.abs(i - hint);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    return best;
  }

  // Turn a stored payload (v2 list, or the v1 single-range format) into segments.
  function restoreSegments(s) {
    const specs = Array.isArray(s.segments)
      ? s.segments
      : [{ startIndex: s.startIndex, cursor: s.cursor, readCount: s.readCount, anchor: s.anchor }];
    const exact = s.total === tokens.length;
    const out = [];
    for (const sp of specs) {
      if (sp == null || sp.cursor == null) continue;
      if (exact && tokens[sp.startIndex] && sp.cursor <= tokens.length && sp.cursor >= sp.startIndex) {
        out.push({ s: sp.startIndex, c: sp.cursor });
      } else {
        const idx = findAnchor(sp.anchor, sp.cursor != null ? sp.cursor - 1 : null);
        if (idx >= 0) out.push({ s: Math.max(0, idx + 1 - (sp.readCount || 1)), c: idx + 1 });
      }
    }
    return mergeList(out);
  }

  function loadProgress(done) {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; done && done(); } };
    try {
      chrome.storage.local.get(pageKey, (obj) => {
        const s = obj && obj[pageKey];
        if (s) {
          ensureTokens();
          segments = restoreSegments(s);
          activeSeg = segments[segments.length - 1] || null;
        }
        finish();
      });
    } catch (e) {
      finish();
    }
  }

  // ==========================================================================
  // Settings / dynamic highlight style
  // ==========================================================================
  function applyStyleCss() {
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "readwake-style";
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent =
      `::highlight(${HIGHLIGHT_NAME}) {` +
      `text-decoration-line: underline;` +
      `text-decoration-style: solid;` +
      `text-decoration-color: ${settings.color};` +
      `text-decoration-thickness: ${settings.thickness}px;` +
      `text-underline-offset: ${settings.offset}px;` +
      (settings.dim ? `color: ${settings.dimColor};` : ``) +
      `}`;
    if (caretEl) caretEl.style.setProperty("--rw-caret-color", solidify(settings.color));
  }

  // Make the caret a slightly more opaque version of the underline color.
  function solidify(rgba) {
    const m = /rgba?\(([^)]+)\)/.exec(rgba);
    if (!m) return rgba;
    const parts = m[1].split(",").map((s) => s.trim());
    if (parts.length === 4) parts[3] = "0.9";
    return "rgba(" + parts.slice(0, 3).join(", ") + ", " + (parts[3] || "0.9") + ")";
  }

  function loadSettings(done) {
    try {
      chrome.storage.sync.get(SETTINGS_KEY, (obj) => {
        const s = obj && obj[SETTINGS_KEY];
        if (s) settings = { ...DEFAULT_SETTINGS, ...s };
        applyStyleCss();
        done && done();
      });
    } catch (e) {
      applyStyleCss();
      done && done();
    }
  }

  // ==========================================================================
  // Messaging with popup / background
  // ==========================================================================
  function notifyState() {
    try {
      chrome.runtime.sendMessage({ type: "state", active, started: hasProgress(), supportsHighlight });
    } catch (e) { /* no listener open */ }
  }

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    switch (msg && msg.type) {
      case "toggle":
        active ? stopMode() : startMode();
        respond({ active, started: hasProgress(), supportsHighlight, contentType: document.contentType });
        break;
      case "getState":
        respond({ active, started: hasProgress(), supportsHighlight, contentType: document.contentType });
        break;
      case "clear":
        clearProgress();
        respond({ ok: true });
        break;
      default:
        respond && respond({});
    }
    return true;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes[SETTINGS_KEY]) {
      settings = { ...DEFAULT_SETTINGS, ...changes[SETTINGS_KEY].newValue };
      applyStyleCss();
      render();
    }
  });

  // ==========================================================================
  // Init
  // ==========================================================================
  function init() {
    loadSettings(() => {
      // Passive resume: if we have saved progress for this page, show the
      // underline immediately (read-only) without capturing keys.
      try {
        chrome.storage.local.get(pageKey, (obj) => {
          if (obj && obj[pageKey]) {
            ensureTokens();
            loadProgress(() => renderHighlight());
          }
        });
      } catch (e) { /* ignore */ }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }

  // ==========================================================================
  // Public hooks for the bundled PDF viewer (same-page, no messaging needed).
  // The viewer renders its text layer asynchronously, so it calls rebuild()
  // once the words exist, then start() to begin a reading session.
  // ==========================================================================
  window.__readwake = {
    rebuild() {
      buildTokens();
      loadProgress(() => render());
    },
    start: startMode,
    stop: stopMode,
    toggle() { active ? stopMode() : startMode(); },
    clear: clearProgress,
    isActive() { return active; },
    hasProgress,
  };
})();
