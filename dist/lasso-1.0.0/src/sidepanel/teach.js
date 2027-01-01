// Teach controller: owns the recipe DRAFT and every action that edits, previews, runs and saves it.
// The engine does all page work (messages RECIPE_*); this file only keeps the draft and the UI state.
import { state, set } from './state.js';
import { send, bg, ensureEngine, pathPatternOf, pathMatches } from './api.js';

let deps = { notice: () => {}, friendly: (e) => e.message, startInspect: async () => {}, selectNode: async () => {} };
export const init = (d) => { deps = { ...deps, ...d }; };
let flashTimer = 0;
const flash = (msg, ms = 1800) => { clearTimeout(flashTimer); deps.notice(msg); flashTimer = setTimeout(() => deps.notice(null), ms); };

const clone = (x) => JSON.parse(JSON.stringify(x));
const tabId = () => (state.tab ? state.tab.id : null);
const defaultCollect = () => ({ strategy: 'static', maxItems: 2000, maxRounds: 60, maxMs: 60000, settleMs: 500, direction: 'down' });
const blankDraft = () => ({ id: null, name: '', site: null, scope: null, item: null, fields: [], collect: defaultCollect(), keyField: null, baseline: null });
const blankTeach = () => ({ draft: blankDraft(), proposals: null, proposalPick: null, examples: { pos: [], neg: [] }, gen: null, preview: null, busy: '', progress: null, advanced: false, loadedFrom: null });

const T = () => state.teach || blankTeach();
const patch = (p) => set({ teach: { ...T(), ...p } });
const patchDraft = (p) => patch({ draft: { ...T().draft, ...p } });

/** The draft as an engine recipe. Only ticked fields are included. */
export function toRecipe(d = T().draft) {
  const fields = d.fields.filter((f) => f.selected !== false).map((f) => ({ name: f.name, src: f.src, loc: f.loc, from: f.from, transforms: f.transforms || [], multi: !!f.multi, required: !!f.required }));
  const item = d.item ? { ...d.item, key: d.keyField || null } : null;
  return {
    v: 1, name: d.name || 'Untitled recipe', site: d.site || { hostname: '', pathPattern: '*' },
    scope: d.scope ? { locators: d.scope.locators, fingerprint: d.scope.fingerprint } : null, item, fields, collect: d.collect,
    validate: { required: fields.filter((f) => f.required).map((f) => f.name), unique: d.keyField && fields.some((f) => f.name === d.keyField) ? d.keyField : null },
    baseline: d.baseline,
  };
}
const ready = (d = T().draft) => !!(d.scope && d.item);

async function guard(label, fn) {
  const id = tabId();
  if (!id) return;
  patch({ busy: label });
  deps.notice(null);
  try { return await fn(id); }
  catch (e) { clearTimeout(flashTimer); flashTimer = 0; deps.notice(deps.friendly(e)); }
  finally { if (tabId() === id) patch({ busy: '' }); }
}

// ── page highlights (best effort; never blocks the UI) ──
let hlTimer = 0;
export function highlight(what = 'items', field, scrollTo = false) {
  clearTimeout(hlTimer);
  hlTimer = setTimeout(async () => {
    const id = tabId(), d = T().draft;
    if (!id || !state.inspect || !state.inspect.active || !d.scope || (what !== 'scope' && !d.item)) return;
    try { await send(id, 'RECIPE_HIGHLIGHT', { recipe: toRecipe(d), what, field, scrollTo }); } catch (_) { /* page gone */ }
  }, 60);
}
export async function clearHighlight() { const id = tabId(); if (id) try { await send(id, 'RECIPE_CLEAR_HIGHLIGHT'); } catch (_) { /* ignore */ } }

const uniqueName = (name, taken) => { let n = name, i = 2; while (taken.has(n)) n = name + '_' + i++; taken.add(n); return n; };

export const teach = {
  // ───── entering / leaving ─────
  async open() {
    if (!state.teach) set({ teach: blankTeach() });
    if (!state.inspect || !state.inspect.active) await deps.startInspect();
    set({ teachOpen: true, sections: { ...state.sections, scan: true } });
  },
  reset() { clearHighlight(); set({ teach: blankTeach() }); },

  // ───── 1. scope ─────
  setName: (name) => patchDraft({ name }),
  setPathPattern: (pathPattern) => patchDraft({ site: { ...(T().draft.site || {}), pathPattern } }),
  async setScopeFromSelection() {
    if (state.selectedId === null || state.selectedId === undefined) return deps.notice('Select the parent element first — click it on the page');
    await guard('scope', async (id) => {
      const info = await send(id, 'RECIPE_SCOPE', { nodeId: state.selectedId });
      const host = (state.light && state.light.hostname) || '';
      const prev = T().draft;
      set({ teach: { ...blankTeach(), draft: { ...blankDraft(), name: prev.name || `${(state.light && state.light.siteName) || host} · ${info.label}`, site: { hostname: host, pathPattern: pathPatternOf(state.tab.url || '') }, scope: info } } });
      highlight('scope', undefined, true);
      await teach.propose();
    });
  },
  async selectParent() {
    const bc = state.breadcrumb || [];
    if (bc.length > 1) await deps.selectNode(bc[bc.length - 2].id, true);
  },

  // ───── 2. items ─────
  async propose() {
    const d = T().draft;
    if (!d.scope) return;
    await guard('propose', async (id) => {
      const res = await send(id, 'RECIPE_PROPOSE', { scope: d.scope });
      patch({ proposals: res, proposalPick: null });
      if (res.candidates.length) await teach.useCandidate(0);
    });
  },
  async useCandidate(i) {
    const c = T().proposals && T().proposals.candidates[i];
    if (!c) return;
    patch({ proposalPick: i, examples: { pos: [], neg: [] }, gen: null, draft: { ...T().draft, item: clone(c.item), fields: T().draft.fields.filter((f) => f.manual) } });
    await teach.suggestFields();
    highlight('items', undefined, true);
  },
  async addExample(kind) {
    const d = T().draft, node = state.selectedId;
    if (!d.scope) return deps.notice('Pick the scope first.');
    if (node === null || node === undefined) return deps.notice('Click an item on the page first.');
    const ex = clone(T().examples);
    const other = kind === 'pos' ? 'neg' : 'pos';
    ex[other] = ex[other].filter((x) => x !== node);
    if (!ex[kind].includes(node)) ex[kind].push(node);
    patch({ examples: ex });
    await teach.generalize();
  },
  async clearExamples() { patch({ examples: { pos: [], neg: [] }, gen: null }); },
  async generalize() {
    const { examples } = T(), d = T().draft;
    if (!examples.pos.length) return;
    await guard('generalize', async (id) => {
      const res = await send(id, 'RECIPE_GENERALIZE', { scope: d.scope, positives: examples.pos, negatives: examples.neg });
      if (res.error) return deps.notice(res.error);
      patch({ gen: res, proposalPick: null, draft: { ...T().draft, item: { ...res.item, context: (T().draft.item && T().draft.item.context) || [] } } });
      await teach.suggestFields();
      highlight('items', undefined, true);
    });
  },
  async setRunStart(sel) {
    const d = T().draft, item = { ...(d.item || { mode: 'runs', parent: '', skip: [], context: [] }), mode: 'runs', start: sel };
    patch({ draft: { ...d, item }, gen: null, proposalPick: null });
    const id = tabId();
    if (id && sel.trim()) { try { const t = await send(id, 'RECIPE_TEST', { recipe: toRecipe({ ...T().draft }) }); patch({ gen: { matchCount: t.itemCount, sample: [], notes: t.found ? [] : ['Scope not found'] } }); } catch (_) { /* invalid selector while typing */ } }
    highlight('items');
  },
  async setMatch(sel) {
    const d = T().draft, item = { ...(d.item || { mode: 'selector', skip: [], context: [] }), mode: 'selector', match: sel };
    patch({ draft: { ...d, item }, gen: null, proposalPick: null });
    const id = tabId();
    if (id && sel.trim()) { try { const t = await send(id, 'RECIPE_TEST', { recipe: toRecipe({ ...T().draft }) }); patch({ gen: { matchCount: t.itemCount, sample: [], notes: t.found ? [] : ['Scope not found'] } }); } catch (_) { /* invalid selector while typing */ } }
    highlight('items');
  },
  toggleAdvanced: () => patch({ advanced: !T().advanced }),
  setContextName(name) {
    const d = T().draft; if (!d.item || !d.item.context || !d.item.context.length) return;
    const old = d.item.context[0].name, nn = (name || 'group').toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 30) || 'group';
    const item = { ...d.item, context: d.item.context.map((c, i) => (i ? c : { ...c, name: nn })) };
    patch({ draft: { ...d, item, fields: d.fields.map((f) => (f.from === 'context.' + old ? { ...f, from: 'context.' + nn, name: f.name === old ? nn : f.name } : f)) } });
  },
  dropContext() { const d = T().draft; if (!d.item) return; patch({ draft: { ...d, item: { ...d.item, context: [] }, fields: d.fields.filter((f) => !(f.from || '').startsWith('context.')) } }); highlight('items'); },

  // ───── 3. fields ─────
  async suggestFields() {
    const d = T().draft;
    if (!ready(d)) return;
    await guard('fields', async (id) => {
      const res = await send(id, 'RECIPE_SUGGEST_FIELDS', { recipe: toRecipe({ ...d, fields: [] }) });
      if (res.error) { deps.notice(res.error); return; }
      const manual = d.fields.filter((f) => f.manual), taken = new Set(manual.map((f) => f.name));
      const fresh = res.fields.map((f) => ({ ...f, name: uniqueName(f.name, taken), selected: true }));
      const fields = [...fresh, ...manual];
      const key = fields.find((f) => f.name === 'url') || fields.find((f) => f.name === 'id');
      patch({ draft: { ...T().draft, fields, keyField: T().draft.keyField && fields.some((f) => f.name === T().draft.keyField) ? T().draft.keyField : key ? key.name : null } });
    });
  },
  async addFieldFromSelection(src) {
    const d = T().draft;
    if (!ready(d)) return deps.notice('Define the items first.');
    if (state.selectedId === null || state.selectedId === undefined) return deps.notice('Click the element inside an item that holds the value.');
    await guard('field', async (id) => {
      const res = await send(id, 'RECIPE_FIELD_FROM_NODE', { recipe: toRecipe({ ...d, fields: [] }), nodeId: state.selectedId });
      if (res.error) return deps.notice(res.error);
      const f = { ...res.field, manual: true, selected: true };
      if (src === 'href') { f.src = 'href'; f.name = 'url'; f.kind = 'url'; }
      const taken = new Set(d.fields.map((x) => x.name));
      f.name = uniqueName(f.name, taken);
      patchDraft({ fields: [...d.fields, f] });
      highlight('field', f.name);
    });
  },
  toggleField(name) { patchDraft({ fields: T().draft.fields.map((f) => (f.name === name ? { ...f, selected: f.selected === false } : f)) }); },
  removeField(name) { const d = T().draft; patchDraft({ fields: d.fields.filter((f) => f.name !== name), keyField: d.keyField === name ? null : d.keyField }); },
  renameField(name, next) {
    const d = T().draft, nn = String(next || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
    if (!nn || nn === name || d.fields.some((f) => f.name === nn)) return;
    patchDraft({ fields: d.fields.map((f) => (f.name === name ? { ...f, name: nn } : (f.from === name ? { ...f, from: nn } : f))), keyField: d.keyField === name ? nn : d.keyField });
  },
  setFieldSrc(name, src) { patchDraft({ fields: T().draft.fields.map((f) => (f.name === name ? { ...f, src, kind: src === 'href' ? 'url' : src === 'src' ? 'image' : f.kind } : f)) }); },
  setRequired(name, v) { patchDraft({ fields: T().draft.fields.map((f) => (f.name === name ? { ...f, required: !!v } : f)) }); },
  setKeyField: (name) => patchDraft({ keyField: name || null }),
  addTransform(name, type, param) {
    const t = buildTransform(type, param);
    if (!t) return deps.notice('That transform needs a value.');
    patchDraft({ fields: T().draft.fields.map((f) => (f.name === name ? { ...f, transforms: [...(f.transforms || []), t].slice(0, 8) } : f)) });
  },
  removeTransform(name, i) { patchDraft({ fields: T().draft.fields.map((f) => (f.name === name ? { ...f, transforms: f.transforms.filter((_, k) => k !== i) } : f)) }); },
  showField(name) { highlight('field', name, true); },
  showItems() { highlight('items', undefined, true); },
  showScope() { highlight('scope', undefined, true); },

  // ───── 4. collect ─────
  setCollect(p) { patchDraft({ collect: { ...T().draft.collect, ...p } }); },

  // ───── 5. preview / run / save ─────
  async preview() {
    const d = T().draft;
    if (!ready(d)) return deps.notice('Pick a scope and define the items first.');
    if (!d.fields.some((f) => f.selected !== false)) return deps.notice('Tick at least one field.');
    await guard('preview', async (id) => {
      const res = await send(id, 'RECIPE_PREVIEW', { recipe: toRecipe(d), limit: 30 });
      patch({ preview: res });
    });
  },
  async run() {
    const d = T().draft;
    if (!ready(d)) return deps.notice('Pick a scope and define the items first.');
    await runRecipe(toRecipe(d), { fromTeach: true });
  },
  async cancel() { const id = tabId(); if (id) try { await send(id, 'RECIPE_CANCEL'); } catch (_) { /* ignore */ } },
  async save() {
    const d = T().draft;
    if (!ready(d)) return deps.notice('Pick a scope and define the items first.');
    await guard('save', async (id) => {
      const recipe = toRecipe(d);
      const t = await send(id, 'RECIPE_TEST', { recipe });
      let baseline = d.baseline;
      const pv = T().preview;
      if (pv && recipe.collect.strategy === 'static') baseline = { itemCount: t.itemCount, fieldFill: pv.diagnostics.fieldFill, at: Date.now() };
      else if (state.runOutput && state.runOutput.recipeName === recipe.name) baseline = { itemCount: state.runOutput.total, fieldFill: state.runOutput.diagnostics.fieldFill, at: Date.now() };
      const normalized = await send(id, 'RECIPE_NORMALIZE', { recipe: { ...recipe, baseline } });
      const saved = await bg('RECIPE_SAVE', { entry: { id: d.id, name: normalized.name, site: normalized.site, recipe: normalized } });
      patchDraft({ id: saved.id, baseline });
      flash(`Saved “${saved.name}”.`, 1800);
      await teach.loadRecipes();
    });
  },

  // ───── saved recipes ─────
  async loadRecipes() {
    const host = state.light && state.light.hostname;
    try {
      const list = await bg('RECIPE_LIST', { hostname: host || '' });
      set({ recipes: list, recipesLoaded: true });
    } catch (e) { deps.notice(deps.friendly(e)); }
  },
  async testRecipes() {
    const id = tabId();
    if (!id || !state.recipes.length) return;
    try { await ensureEngine(id); } catch (_) { return; } // cannot test: say nothing rather than "not found"
    const tests = {};
    for (const r of state.recipes) {
      if (!pathMatches(r.site.pathPattern, state.tab.url || '')) { tests[r.id] = { match: false }; continue; }
      try { const e = await bg('RECIPE_GET', { id: r.id }); const t = await send(id, r.kind === 'list' ? 'RECIPE_TEST' : 'ANCHOR_TEST', { recipe: e.recipe }); tests[r.id] = { match: true, ...t }; }
      catch (_) { tests[r.id] = { match: true }; }
    }
    set({ recipeTests: tests });
  },
  async edit(id) {
    const e = await bg('RECIPE_GET', { id });
    const r = e.recipe;
    const draft = {
      id: e.id, untrusted: !!e.untrusted, name: e.name, site: e.site, scope: { ...r.scope, label: (r.scope.fingerprint && r.scope.fingerprint.tag) || 'scope' }, item: clone(r.item),
      fields: r.fields.map((f) => ({ ...clone(f), selected: true, manual: true, sample: [], coverage: 1, kind: f.src === 'href' ? 'url' : f.src === 'src' ? 'image' : 'text' })),
      collect: { ...defaultCollect(), ...r.collect }, keyField: r.item.key || null, baseline: r.baseline || null,
    };
    set({ teach: { ...blankTeach(), draft, loadedFrom: e.id }, teachOpen: true, sections: { ...state.sections, scan: true } });
    if (!state.inspect || !state.inspect.active) await deps.startInspect();
    set({ teachOpen: true, sections: { ...state.sections, scan: true } });
    highlight('items', undefined, true);
  },
  async runSaved(id) {
    try {
      const e = await bg('RECIPE_GET', { id });
      // A saved recipe only runs on the site and path it was made for (it may click things).
      const url = (state.tab && state.tab.url) || '';
      const host = (state.light && state.light.hostname) || '';
      if (!e.site || e.site.hostname !== host || !pathMatches(e.site.pathPattern, url)) throw new Error(`“${e.name}” was made for ${(e.site && e.site.hostname) || 'another site'}${(e.site && e.site.pathPattern) || ''}, not this page.`);
      if (e.recipe.kind && e.recipe.kind !== 'list') await replayAny(id, e);
      else await runRecipe({ ...e.recipe, name: e.name }, { savedId: id, untrusted: e.untrusted });
    } catch (err) { deps.notice(deps.friendly(err)); }
  },
  async reanchor(id) {
    const tid = tabId();
    if (!tid) return;
    try {
      const e = await bg('RECIPE_GET', { id });
      await ensureEngine(tid);
      const info = await send(tid, 'RECIPE_REFRESH_SCOPE', { recipe: e.recipe });
      const recipe = { ...e.recipe, scope: { locators: info.locators, fingerprint: info.fingerprint } };
      const normalized = await send(tid, 'RECIPE_NORMALIZE', { recipe });
      await bg('RECIPE_SAVE', { entry: { id, name: e.name, site: e.site, recipe: normalized, health: null } });
      flash('Locators refreshed and saved.', 1800);
      await teach.loadRecipes(); teach.testRecipes();
    } catch (err) { deps.notice(deps.friendly(err)); }
  },
  async remove(id) { try { await bg('RECIPE_DELETE', { id }); await teach.loadRecipes(); } catch (e) { deps.notice(deps.friendly(e)); } },
  async exportAll() {
    try {
      const data = await bg('RECIPES_EXPORT');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a'); a.href = url; a.download = 'lasso-recipes.json'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { deps.notice(deps.friendly(e)); }
  },
  async importFile(file) {
    try {
      const text = await file.text();
      if (text.length > 5 * 1024 * 1024) throw new Error('That file is too large to be a recipe file');
      const data = JSON.parse(text);
      const res = await bg('RECIPES_IMPORT', { recipes: Array.isArray(data) ? data : data.recipes });
      flash(`Imported ${res.added} recipe${res.added === 1 ? '' : 's'}.`, 2200);
      await teach.loadRecipes(); teach.testRecipes();
    } catch (e) { deps.notice(e instanceof SyntaxError ? 'That file is not valid JSON.' : deps.friendly(e)); }
  },
};

function buildTransform(type, param) {
  const p = String(param == null ? '' : param);
  switch (type) {
    case 'regex': return p ? { type: 'regex', pattern: p, flags: 'i' } : null;
    case 'replace': { const i = p.indexOf('=>'); return p && i >= 0 ? { type: 'replace', from: p.slice(0, i).trim(), to: p.slice(i + 2).trim() } : null; }
    case 'prefix': case 'suffix': return p ? { type, value: p } : null;
    case 'split': case 'join': return { type, sep: p || (type === 'split' ? ',' : '; ') };
    case 'default': return { type: 'default', value: p };
    case 'date': return p === 'mdy' ? { type: 'date', order: 'mdy' } : { type: 'date' };
    default: return { type };
  }
}

/** Render one format for the current runOutput on demand and cache it. */
export async function ensureRunFormat(format) {
  const r = state.runOutput;
  if (!r) return null;
  if (r.rendered && r.rendered[format]) return r.rendered[format];
  const id = tabId();
  if (!id) return null;
  const out = await send(id, 'RECIPE_RENDER', { format });
  if (state.runOutput === r) {
    set({ runOutput: { ...r, rendered: { ...(r.rendered || {}), [format]: out } } });
  }
  return out;
}

async function replayAny(savedId, entry) {
  const id = tabId();
  await ensureEngine(id);
  const res = await send(id, 'REPLAY', { recipe: entry.recipe });
  await bg('RECIPE_HEALTH', { id: savedId, health: { status: res.status, lastRunAt: Date.now(), itemCount: res.item ? 1 : 0, warnings: res.reason ? [res.reason] : [] } });
  await teach.loadRecipes();
  if (!res.item) throw new Error(`“${entry.name}” found nothing here: ${res.reason}`);
  set({ outputItems: [res.item], dataFormatCache: {}, expandedResults: [res.item.pattern], runOutput: null, outputMode: 'scan', scanned: [], scanScopeLabel: entry.name, sections: { ...state.sections, scan: false, data: true } });
  if (state.format !== 'markdown') await deps.reformat(state.format);
}

/** Shared by Teach and saved recipes: run on the page, render the active format, show in Output. */
export async function runRecipe(recipe, opts = {}) {
  const id = tabId();
  if (!id) return;
  const s = recipe.collect && recipe.collect.strategy;
  const untrusted = opts.untrusted || (opts.fromTeach && state.teach && state.teach.draft.untrusted);
  if (untrusted && (s === 'loadMore' || s === 'paginate')) {
    if (!confirm(`This imported recipe will repeatedly click:\n\n${recipe.collect.clickSel}\n\nRun it only if you trust whoever sent it.`)) return;
    const savedId = opts.savedId || state.teach.draft.id;
    if (savedId) await bg('RECIPE_TRUST', { id: savedId });
    if (opts.fromTeach) patch({ draft: { ...state.teach.draft, untrusted: false } });
  }
  if (opts.fromTeach) patch({ busy: 'run', progress: { phase: s || 'static', count: 0, round: 0 } }); else set({ busy: true });
  deps.notice(null);
  try {
    await ensureEngine(id);
    const run = await send(id, 'RECIPE_RUN', { recipe });
    const fmt = state.format || 'markdown';
    const rendered = {};
    try { rendered[fmt] = await send(id, 'RECIPE_RENDER', { format: fmt }); } catch (_) { /* ignore */ }
    set({ runOutput: { name: run.name, recipeName: recipe.name, columns: run.columns, records: run.records, total: run.total, diagnostics: run.diagnostics, rendered, savedId: opts.savedId || null }, dataFilter: '', outputMode: 'run', teachOpen: false, sections: { ...state.sections, scan: false, data: true } });
    if (opts.savedId) {
      try { await bg('RECIPE_HEALTH', { id: opts.savedId, health: { status: run.diagnostics.status, lastRunAt: Date.now(), itemCount: run.diagnostics.itemCount, warnings: run.diagnostics.warnings.slice(0, 4) } }); await teach.loadRecipes(); } catch (_) { /* bookkeeping only */ }
    }
  } catch (e) { deps.notice(deps.friendly(e)); }
  finally { if (opts.fromTeach) patch({ busy: '', progress: null }); else set({ busy: false }); }
}

export function onProgress(m) { if (state.teach && state.teach.busy === 'run') patch({ progress: { phase: m.phase, count: m.count, round: m.round } }); }


