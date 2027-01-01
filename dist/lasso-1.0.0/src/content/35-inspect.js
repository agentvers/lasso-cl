/* Inspect: per-tab session state, live tree serialisation and scoped patterns.
 * This file is classic-script layer 3: it may use snapshot/segment/detectors but
 * never extension APIs. The overlay and bridge drive it; the panel only sees messages.
 * Node ids are per session and die with stop()/navigation, as the charter requires. */
(() => {
  const L = globalThis.Lasso, u = L.util;
  const MIN_ARTICLE_PROSE = 200;      // below this we still return the region, flagged as low confidence
  const MAX_CHILDREN = 400;
  const PATTERN_ID = /^[a-z][a-z0-9_-]{1,24}$/;
  const state = { dirty: false, observer: null, active: false, snap: null, startedAt: 0, selectedId: null, lastResult: null, stats: null, detectedFor: null, detectedPatterns: [], detectedResults: [] };
  const registry = new Map();

  const get = (id) => (state.snap ? state.snap.nodes[id] : null);
  const parentOf = (n) => (n && n.parentId !== null ? get(n.parentId) : null);
  const prose = (n) => n.stats.textLength - n.stats.linkTextLength;

  /** Tree/overlay label. Hashed (CSS-in-JS) classes are dropped, so the badge and the
   *  tree row always read the same. Exported for the overlay as nodeLabel. */
  function label(n) {
    if (!n) return '';
    const toks = u.stableTokens(n.cls || '');
    return n.tag.toLowerCase() + (n.el && n.el.id ? '#' + n.el.id : '') + (toks.length ? '.' + toks[0] : '');
  }

  function directText(n) {
    const s = n.parts.filter((p) => typeof p === 'string').join(' ');
    return u.collapse(s).trim().slice(0, 90);
  }

  function serialize(n) {
    return {
      id: n.id, parentId: n.parentId, tag: n.tag, role: n.role || '', label: label(n), preview: directText(n),
      depth: n.depth, childCount: n.children.length, textLength: n.stats.textLength,
      wordCount: n.stats.wordCount, linkCount: n.stats.linkCount, bp: u.round2(n.bp),
    };
  }

  function selectedInfo(n) {
    return { ...serialize(n), text: L.textOf(state.snap, n.id).slice(0, 500) };
  }

  function breadcrumb(id) {
    const out = [];
    let n = get(id);
    while (n) { out.push({ id: n.id, label: label(n), tag: n.tag }); n = parentOf(n); }
    return out.reverse();
  }

  function stats() {
    return state.stats ? { ...state.stats, active: state.active } : null;
  }

  function info() {
    if (!state.active || !state.snap) return { active: false, stats: null, selected: null, selectedId: null, breadcrumb: [], patterns: [], patternsReady: false, root: null, rootChildren: [], lastResult: null, results: [], catalog: catalog() };
    const root = state.snap.root ? serialize(state.snap.root) : null;
    const sel = state.selectedId !== null ? get(state.selectedId) : null;
    return {
      active: true, dirty: state.dirty, url: state.snap.url, title: state.snap.meta ? state.snap.meta.title : '',
      root, rootChildren: root ? childrenOf(root.id).children : [],
      selectedId: state.selectedId, selected: sel ? selectedInfo(sel) : null,
      breadcrumb: sel ? breadcrumb(sel.id) : [],
      patterns: sel && state.detectedFor === sel.id ? state.detectedPatterns : [],
      patternsReady: !!(sel && state.detectedFor === sel.id),
      results: sel && state.detectedFor === sel.id ? state.detectedResults : [],
      catalog: catalog(),
      lastResult: state.lastResult, stats: stats(),
    };
  }

  function childrenOf(id) {
    const n = get(id);
    if (!n) return { nodeId: id, children: [], total: 0, truncated: false };
    const ids = n.children.slice(0, MAX_CHILDREN);
    return { nodeId: id, children: ids.map((cid) => serialize(get(cid))), total: n.children.length, truncated: ids.length < n.children.length };
  }

  function nodeAt(el) {
    if (!state.active || !state.snap) return null;
    let e = el;
    while (e && e.nodeType === 1) {
      const n = state.snap.byEl.get(e);
      if (n) return n;
      e = e.parentElement || (e.getRootNode && e.getRootNode().host) || null;   // climb out of shadow roots
    }
    return null;
  }

  const elementOf = (id) => { const n = get(id); return n && n.el && n.el.isConnected !== false ? n.el : null; };

  function bestDescendant(start, pred) {
    let best = null;
    L.walk(state.snap, start.id, (n) => {
      if (n !== start && pred(n) && (!best || n.stats.textLength > best.stats.textLength)) best = n;
    });
    return best;
  }

  /** On a full-page scan, use the scored detectors instead of the local subtree heuristics. */
  function detectBest(kind, startId) {
    if (!state.snap.root || startId !== state.snap.root.id) return null;
    const d = L.detectors.find((x) => x.id === kind);
    const found = d.detect({ snap: state.snap, groups: L.segment.mineRepetition(state.snap), meta: state.snap.meta });
    return found.filter((c) => c.score >= (kind === 'record_list' ? .5 : .45)).sort((a, b) => b.score - a.score)[0] || null;
  }

  function articleFor(startId) {
    const start = get(startId);
    if (!start) return { ok: false, reason: 'element not found' };
    const best = detectBest('article', startId);
    if (best) {
      const node = get(best.nodeId);
      return { ok: true, nodeId: node.id, reason: `${prose(node)} chars of prose`, meta: { wordCount: node.stats.wordCount, title: (best.hints && best.hints.title) || '', page: true } };
    }
    let target = null;
    // An <article> ancestor genuinely contains the selection, so climbing to it
    // is in scope. <main> is only a page wrapper: never climb to it and then
    // extract a sibling <article> from elsewhere in the page.
    for (let p = start; p; p = parentOf(p)) {
      if (p.tag === 'ARTICLE' || p.role === 'article') { target = p; break; }
    }
    if (!target) {
      // If the selection itself (or a wrapper inside it) contains an article,
      // use that contained article. Otherwise process only the selected subtree.
      const inner = bestDescendant(start, (n) => n.tag === 'ARTICLE' || n.role === 'article');
      if (!inner && state.snap.root.id === startId) return { ok: false, reason: 'no article found on this page' };
      target = inner || start;
    }
    const pr = prose(target);
    const h = L.articleHints ? L.articleHints(state.snap, target, { scopeOnly: true }) : {};
    const title = h.title ? ` · ${h.title}` : '';
    const low = pr < MIN_ARTICLE_PROSE;
    return { ok: pr >= 20, nodeId: target.id, reason: pr < 20 ? `only ${pr} chars of prose here` : `${pr} chars of prose${title}${low ? ' · short, low confidence' : ''}`, meta: { wordCount: target.stats.wordCount, title: h.title || '' } };
  }

  function tableFor(startId) {
    const start = get(startId);
    if (!start) return { ok: false, reason: 'element not found' };
    const best = detectBest('table', startId);
    let target = best ? get(best.nodeId) : null;
    for (let p = start; !target && p; p = parentOf(p)) {
      if (p.tag === 'TABLE' || p.role === 'grid' || p.role === 'table') { target = p; break; }
    }
    if (!target) target = bestDescendant(start, (n) => n.tag === 'TABLE' || n.role === 'grid' || n.role === 'table');
    if (!target) return { ok: false, reason: 'no table in this selection' };
    if (target.role === 'presentation' || target.role === 'none') return { ok: false, reason: 'presentation table' };
    let t;
    try { t = L.extractTable(state.snap, target); } catch (_) { return { ok: false, reason: 'table could not be read' }; }
    if (!t || t.rows.length < 1 || t.headers.length < 1) return { ok: false, reason: 'table has no readable rows' };
    const small = t.rows.length < 2 || t.headers.length < 2;
    return { ok: true, nodeId: target.id, reason: `${t.rows.length} rows × ${t.headers.length} cols${small ? ' · small table' : ''}`, meta: { rows: t.rows.length, cols: t.headers.length } };
  }

  function listFor(startId) {
    const start = get(startId);
    if (!start) return { ok: false, reason: 'element not found' };
    const best = detectBest('record_list', startId);
    if (best) return { ok: true, nodeId: best.nodeId, itemIds: best.itemIds.slice(), reason: `${best.itemIds.length} items`, meta: { count: best.itemIds.length, flavor: best.hints.flavor } };
    const seen = new Set(), groups = [];
    const tryParent = (p) => {
      if (!p || seen.has(p.id)) return;
      seen.add(p.id);
      const g = L.segment.groupForParent(state.snap, p);
      if (g) groups.push(g);
    };
    let p = start;
    for (let i = 0; i < 4 && p; i++) { tryParent(p); p = parentOf(p); }
    let walked = 0;
    L.walk(state.snap, start.id, (n) => {
      if (walked++ > 4000) return false;
      if (n !== start && n.children.length >= 3) tryParent(n);
    });
    if (!groups.length) {
      // Tolerant fallback: header-separated runs, multi-element items, mixed classes (see 38-recipe).
      const fb = L.recipe && L.recipe.listFallback ? L.recipe.listFallback(start.el) : null;
      if (fb) {
        const ids = fb.els.map((el) => state.snap.byEl.get(el)).filter(Boolean).map((n) => n.id);
        const par = fb.parent ? state.snap.byEl.get(fb.parent) : null;
        if (ids.length >= 2 && par) return { ok: true, nodeId: par.id, itemIds: ids, reason: `${ids.length} items · tolerant match`, meta: { count: ids.length, flavor: 'generic' } };
      }
      return { ok: false, reason: 'no repeated items in this selection — use Teach to define the items' };
    }
    // Share of the selection's text that the group's items cover.
    const coverage = (g) => u.clamp(g.itemIds.map(get).filter((n) => start.el.contains(n.el))
      .reduce((a, n) => a + n.stats.textLength, 0) / Math.max(1, start.stats.textLength));
    const rank = (g) => {
      const rich = Math.max(g.fields.link, g.fields.image, g.fields.heading);
      const menuLike = g.avgLinkDensity > .85 && g.avgText < 45 && g.fields.image < .3;
      return Math.log2(g.itemIds.length) * 2 + g.ratio * 2 + rich * 2 + g.fields.image * 2 + g.fields.heading * 2 +
        Math.round(coverage(g) * 5) * 1.6 - (menuLike ? 6 : 0) + (g.parentId === start.id ? 1 : 0);
    };
    // Prefer lists that are no more "boilerplate" than what the user selected.
    // A group that would be rejected below must not hide a usable one.
    const usable = groups.filter((g) => Math.max(g.fields.link, g.fields.image, g.fields.heading, g.fields.price, g.fields.date) >= .5 ||
      /^(UL|OL|DL)$/.test(get(g.parentId).tag));
    const content = usable.filter((g) => get(g.parentId).bp <= start.bp);
    const pool = content.length ? content : usable.length ? usable : groups;
    pool.sort((a, b) => rank(b) - rank(a));
    const g = pool[0], parent = get(g.parentId);
    const rich = Math.max(g.fields.link, g.fields.image, g.fields.heading, g.fields.price, g.fields.date);
    const listTag = parent && (parent.tag === 'UL' || parent.tag === 'OL' || parent.tag === 'DL');
    if (!listTag && rich < .5) return { ok: false, reason: 'items have no link, image, heading, price or date' };
    if (g.itemIds.length < 2 || g.avgText < 3) return { ok: false, reason: 'not enough repeated content' };
    const flavor = g.fields.price >= .5 ? 'product' : g.fields.date >= .5 && g.fields.heading >= .5 ? 'post' : g.fields.link >= .6 && g.fields.heading >= .5 ? 'result' : 'generic';
    return { ok: true, nodeId: g.parentId, itemIds: g.itemIds.slice(), reason: `${g.itemIds.length} items`, meta: { count: g.itemIds.length, flavor } };
  }

  function textFor(startId) {
    const n = get(startId);
    if (!n) return { ok: false, reason: 'element not found' };
    const text = L.textOf(state.snap, n.id);
    return { ok: !!text, nodeId: n.id, reason: `${text.length} chars`, meta: { chars: text.length } };
  }

  /** Extension point: add an inspect pattern (loaded after this file, layer 3). */
  function registerPattern(def) {
    if (!def || !PATTERN_ID.test(def.id || '')) throw new Error('Pattern needs a lowercase id');
    if (typeof def.detect !== 'function') throw new Error('Pattern ' + def.id + ' needs detect()');
    registry.set(def.id, {
      id: def.id, label: def.label || def.id, order: Number.isFinite(def.order) ? def.order : 100,
      detect: def.detect, build: typeof def.build === 'function' ? def.build : null,
    });
    return def.id;
  }
  const patternDefs = () => [...registry.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  const catalog = () => patternDefs().map((d) => ({ id: d.id, label: d.label, order: d.order }));

  /** The single wording for a built result — the panel, the Map and the overlay all use
   *  this one, so the same selection can never be described two different ways. */
  function resultSummary(result) {
    if (!result) return '';
    const n = (v) => (v || 0).toLocaleString();
    const count = (v, one, many) => `${n(v)} ${v === 1 ? one : many}`;
    switch (result.kind) {
      case 'article': return count(result.wordCount, 'word', 'words');
      case 'table': return `${n(result.rows)} rows × ${n(result.cols)} cols`;
      case 'record_list': return `${n(result.count)} items${result.flavor ? ` · ${result.flavor}` : ''}`;
      case 'chat': return count(result.count, 'message', 'messages');
      case 'contact': return `${count((result.emails || []).length, 'email', 'emails')} · ${count((result.phones || []).length, 'phone', 'phones')}`;
      case 'text': return `${n(result.chars)} chars`;
      default: return result.label || '';
    }
  }

  function start() {
    if (state.active) return info();
    const snap = L.snapshot(document, { maxNodes: 25000 });
    if (!snap.root) throw new Error('No visible page body to inspect');
    state.snap = snap;
    state.active = true;
    state.startedAt = Date.now();
    state.selectedId = null;
    state.lastResult = null;
    state.detectedFor = null;
    state.detectedPatterns = [];
    state.detectedResults = [];
    state.dirty = false;
    try {
      state.observer = new MutationObserver((muts) => {
        if (state.dirty) return;
        for (const m of muts) {
          const t = m.target && (m.target.nodeType === 1 ? m.target : m.target.parentElement);
          if (t && t.closest && t.closest('[data-lasso-overlay]')) continue;
          state.dirty = true; return;
        }
      });
      state.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (_) { state.observer = null; }
    state.stats = {
      startedAt: state.startedAt, nodes: snap.nodes.length, snapshotMs: snap.ms,
      truncated: snap.truncated, hiddenSkipped: snap.hiddenSkipped, opaque: snap.opaque, srOnly: snap.srOnly,
      selections: 0, patternsApplied: 0, lastPattern: null,
    };
    return info();
  }

  /** Re-take the snapshot (the page changed) and keep the selection when its element survives. */
  function refresh() {
    if (!state.active) throw new Error('Inspect is not active');
    const prevEl = state.selectedId !== null && get(state.selectedId) ? get(state.selectedId).el : null;
    const snap = L.snapshot(document, { maxNodes: 25000 });
    if (!snap.root) throw new Error('No visible page body to inspect');
    state.snap = snap; state.dirty = false;
    state.stats = { ...state.stats, nodes: snap.nodes.length, snapshotMs: snap.ms, truncated: snap.truncated, hiddenSkipped: snap.hiddenSkipped, opaque: snap.opaque, srOnly: snap.srOnly };
    const n = prevEl ? snap.byEl.get(prevEl) : null;
    state.selectedId = n ? n.id : null;
    state.detectedFor = null; state.detectedPatterns = []; state.detectedResults = []; state.lastResult = null;
    return info();
  }

  function stop() {
    if (state.observer) { try { state.observer.disconnect(); } catch (_) {} state.observer = null; }
    state.dirty = false;
    state.active = false;
    state.snap = null;
    state.startedAt = 0;
    state.selectedId = null;
    state.lastResult = null;
    state.detectedFor = null;
    state.detectedPatterns = [];
    state.detectedResults = [];
    state.stats = null;
    return { active: false, stats: null, selected: null, selectedId: null, breadcrumb: [], patterns: [], patternsReady: false, root: null, rootChildren: [], lastResult: null, results: [], catalog: catalog() };
  }

  function select(id) {
    const n = get(id);
    if (!n) throw new Error('That element is no longer in the page snapshot');
    if (state.selectedId !== id) {
      state.stats.selections += 1;
      state.detectedFor = null;
      state.detectedPatterns = [];
      state.detectedResults = [];
      state.lastResult = null;
    }
    state.selectedId = id;
    const ready = state.detectedFor === id;
    return {
      selectedId: id, selected: selectedInfo(n), breadcrumb: breadcrumb(id),
      patterns: ready ? state.detectedPatterns : [], patternsReady: ready,
      results: ready ? state.detectedResults : [], catalog: catalog(), stats: stats(),
    };
  }

  // Explicit user action: run only the chosen patterns against the selected
  // region, build each result, and cache the result list for the menu/panel.
  function detectPatterns(id, requested) {
    const n = get(id);
    if (!n) throw new Error('That element is no longer in the page snapshot');
    const wanted = Array.isArray(requested) ? new Set(requested) : new Set(['text']);
    const selected = patternDefs().filter((d) => wanted.has(d.id));
    const results = selected.map((def) => {
      let r;
      try { r = def.detect(id); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
      if (!r.ok) return { pattern: def.id, label: def.label, ok: false, reason: r.reason || 'not applicable', summary: r.reason || 'not applicable', result: null };
      if (!def.build) return { pattern: def.id, label: def.label, ok: false, reason: 'no builder', summary: 'no builder', result: null };
      try {
        const result = { pattern: def.id, ...def.build(r, id) };
        if (!result.label) result.label = label(get(result.nodeId));
        return { pattern: def.id, label: def.label, ok: true, reason: r.reason || '', summary: resultSummary(result), result };
      } catch (e) {
        const reason = String((e && e.message) || e);
        return { pattern: def.id, label: def.label, ok: false, reason, summary: reason, result: null };
      }
    });
    // Remember where each result came from, so it can be saved after the inspect session ends.
    L.lastScan = L.lastScan || {};
    for (const r of results) if (r.ok) L.lastScan[r.pattern] = { el: get(r.result.nodeId).el, count: r.result.count || 0 };
    state.detectedFor = id;
    state.detectedPatterns = results.map((r) => ({ id: r.pattern, label: r.label, applicable: r.ok, reason: r.reason, meta: null }));
    state.detectedResults = results;
    state.lastResult = results.length === 1 && results[0].ok ? results[0].result : null;
    const applied = results.filter((r) => r.ok);
    if (state.stats) {
      state.stats.patternsApplied += applied.length;
      state.stats.lastPattern = applied.length ? applied[applied.length - 1].pattern : null;
    }
    return {
      selectedId: id, selected: selectedInfo(n), breadcrumb: breadcrumb(id),
      patterns: state.detectedPatterns, patternsReady: true, results, catalog: catalog(),
      lastResult: state.lastResult, stats: stats(),
    };
  }

  L.inspect = {
    start, stop, select, detectPatterns, refresh, info, childrenOf, nodeAt, elementOf, isDirty: () => state.dirty,
    snapshot: () => state.snap, lastResult: () => state.lastResult,
    detectedResults: () => state.detectedResults.slice(), catalog,
    selectedId: () => state.selectedId, isActive: () => state.active,
    summary: resultSummary, nodeLabel: label,
    registerPattern, patternDefs: () => catalog(),
  };

  registerPattern({ id: 'article', label: 'Article', order: 10, detect: articleFor, build: (r) => ({ kind: 'article', nodeId: r.nodeId, wordCount: r.meta.wordCount, title: r.meta.title || '', page: !!r.meta.page }) });
  registerPattern({ id: 'table', label: 'Table', order: 20, detect: tableFor, build: (r) => ({ kind: 'table', nodeId: r.nodeId, rows: r.meta.rows, cols: r.meta.cols }) });
  registerPattern({ id: 'list', label: 'List', order: 30, detect: listFor, build: (r) => ({ kind: 'record_list', nodeId: r.nodeId, itemIds: r.itemIds, count: r.meta.count, flavor: r.meta.flavor }) });
  registerPattern({ id: 'text', label: 'Text', order: 90, detect: textFor, build: (r) => ({ kind: 'text', nodeId: r.nodeId, chars: r.meta.chars }) });
})();



