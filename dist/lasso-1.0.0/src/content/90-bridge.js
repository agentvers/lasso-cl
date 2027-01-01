/* Bridge: message API between the side panel and the engine. All messages carry {lasso:true, type}. */
(() => {
  const L = globalThis.Lasso;
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) return;
  if (globalThis.__lassoListener) chrome.runtime.onMessage.removeListener(globalThis.__lassoListener);
  if (globalThis.__lassoConnect && chrome.runtime.onConnect) chrome.runtime.onConnect.removeListener(globalThis.__lassoConnect);

  const R = () => L.recipe;
  const need = (v, msg) => { if (!v) throw new Error(msg); return v; };
  const node = (id) => need(L.inspect.elementOf(id), 'That element is no longer on the page');
  const scopeOf = (m) => need(R().scopeEl(m.scope), 'The scope element is no longer on this page. Pick it again.');
  const els = (ids) => (ids || []).map((id) => L.inspect.elementOf(id)).filter(Boolean);
  const progress = (p) => { try { const r = chrome.runtime.sendMessage({ lasso: true, type: 'RECIPE_PROGRESS', ...p }); if (r && r.catch) r.catch(() => {}); } catch (_) { /* panel closed */ } };
  const summarize = (run, cap = 200) => ({ name: run.name, columns: run.columns, records: run.records.slice(0, cap), total: run.records.length, diagnostics: run.diagnostics });
  const withPaused = async (fn) => { L.overlay.pause(); try { return await fn(); } finally { L.overlay.resume(); } };

  const handlers = {
    PING: () => ({ ok: true, version: L.version }),
    PROBE: () => L.probePage(document),
    INSPECT_START: () => { const info = L.inspect.start(); L.overlay.inspectStart(); return info; },
    INSPECT_STATE: () => L.inspect.info(),
    INSPECT_STOP: () => { L.overlay.setHighlights(null); const info = L.inspect.stop(); L.overlay.inspectStop(); return info; },
    INSPECT_SELECT: (m) => { const res = L.inspect.select(m.nodeId); L.overlay.inspectSelect(m.nodeId, m.scroll !== false); return res; },
    INSPECT_PATTERNS: (m) => L.inspect.detectPatterns(m.nodeId, m.patterns),
    INSPECT_RENDER_ALL: (m) => L.output.renderInspectResults(m.format, m.results),
    RENDER_DATA: (m) => L.output.renderData(m.data, m.pattern, m.format),

    SAVE_DRAFT: (m) => L.anyRecipe.draft(m.pattern, m.name, m.site),
    REPLAY: (m) => L.anyRecipe.replay(m.recipe),
    ANCHOR_TEST: (m) => ({ found: !!R().scopeEl(m.recipe.scope) }),

    RECIPE_SCOPE: (m) => R().scopeInfo(node(m.nodeId)),
    RECIPE_REFRESH_SCOPE: (m) => R().refreshScope(m.recipe),
    RECIPE_NORMALIZE: (m) => R().normalize(m.recipe),
    RECIPE_PROPOSE: (m) => R().propose(scopeOf(m)),
    RECIPE_GENERALIZE: (m) => R().generalize(scopeOf(m), els(m.positives), els(m.negatives)),
    RECIPE_SUGGEST_FIELDS: (m) => R().suggestFields(m.recipe),
    RECIPE_FIELD_FROM_NODE: (m) => R().fieldFromElement(m.recipe, node(m.nodeId)),
    RECIPE_TEST: (m) => R().test(m.recipe),
    RECIPE_HIGHLIGHT: (m) => {
      const t = R().targets(m.recipe, m.what || 'items', m.field);
      L.overlay.setHighlights({ scope: t.scope, items: m.what === 'scope' ? [] : t.items, field: t.field }, !!m.scrollTo);
      return { scope: t.scope.length, items: t.items.length, field: t.field.length };
    },
    RECIPE_CLEAR_HIGHLIGHT: () => { L.overlay.setHighlights(null); return { ok: true }; },
    RECIPE_PREVIEW: (m) => withPaused(async () => summarize(await R().run(m.recipe, { limit: m.limit || 30 }), 60)),
    RECIPE_RUN: (m) => withPaused(async () => summarize(await R().run(m.recipe, { onProgress: progress }), 200)),
    RECIPE_CANCEL: () => { R().cancel(); return { ok: true }; },
    RECIPE_RENDER: (m) => L.output.renderRecords(need(R().lastRun(), 'Run the recipe first'), m.format),
  };

  globalThis.__lassoListener = (msg, _sender, send) => {
    if (!msg || msg.lasso !== true || !Object.prototype.hasOwnProperty.call(handlers, msg.type)) return false;
    Promise.resolve().then(() => handlers[msg.type](msg)).then((r) => send({ ok: true, data: r }), (e) => send({ ok: false, error: String((e && e.message) || e) }));
    return true;
  };
  chrome.runtime.onMessage.addListener(globalThis.__lassoListener);

  if (chrome.runtime.onConnect) {
    globalThis.__lassoConnect = (port) => {
      if (!port || port.name !== 'lasso-panel') return;
      port.onDisconnect.addListener(() => { // panel closed: leave the page exactly as it was
        try { R().cancel(); L.overlay.setHighlights(null); L.inspect.stop(); L.overlay.inspectStop(); } catch (_) { /* already gone */ }
      });
    };
    chrome.runtime.onConnect.addListener(globalThis.__lassoConnect);
  }
})();
