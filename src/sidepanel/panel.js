import { activeTab, send, bg, ensureEngine, connectPort, isRestricted, isPermissionError, restrictedMessage, lightFromTab, pathPatternOf, makeZip } from './api.js';
import { state, set, subscribe } from './state.js';
import { h } from './dom.js';
import { renderWorkspace } from './views/workspace.js';
import { teach, init as initTeach, onProgress, ensureRunFormat } from './teach.js';

const $ = (id) => document.getElementById(id);
let noticeTimer = 0;
const notice = (msg) => { clearTimeout(noticeTimer); const n = $('notice'); n.hidden = !msg; n.textContent = msg || ''; };
const flash = (msg) => { notice(msg); noticeTimer = setTimeout(() => notice(null), 2000); };
const friendly = (e) => isPermissionError(e)
  ? 'Chrome blocked access to this tab. Check the extension’s site access setting.'
  : /Receiving end|Could not establish|message port|message channel/i.test(e.message) ? 'The page changed or is still loading. Press Reload and try again.' : e.message;

let generation = 0;
const cache = new Map(); // tabId -> results, so switching tabs does not lose them
const urls = new Map();
const ports = new Map();
const KEEP = ['outputItems', 'dataFormatCache', 'expandedResults', 'scanned', 'scanScopeLabel', 'outputMode', 'runOutput'];
const empty = () => ({ outputItems: [], dataFormatCache: {}, expandedResults: [], scanned: [], scanScopeLabel: 'Full page', outputMode: null, runOutput: null, dataFilter: '' });
const idle = () => ({ inspect: { active: false }, selectedId: null, selected: null, breadcrumb: [] });
const current = (id) => !!state.tab && state.tab.id === id;

function attachPort(tabId) {
  if (ports.has(tabId)) return;
  const port = connectPort(tabId);
  if (port) { ports.set(tabId, port); port.onDisconnect.addListener(() => ports.delete(tabId)); }
}

async function load() {
  const my = ++generation;
  if (state.tab) cache.set(state.tab.id, Object.fromEntries(KEEP.map((k) => [k, state[k]])));
  notice(null);
  const tab = await activeTab();
  if (my !== generation) return;
  set({ tab, light: null, probe: null, patternPick: [], userPicked: false, ...idle(), ...empty(), ...(tab && cache.get(tab.id)), busy: false,
    teach: null, teachOpen: false, recipes: [], recipesLoaded: false, recipeTests: {} });
  if (!tab || !tab.id) return;
  urls.set(tab.id, tab.url || '');
  if (isRestricted(tab.url)) { notice(restrictedMessage(tab.url)); return; }
  set({ light: lightFromTab(tab), sections: { recipes: true, scan: true, data: state.outputItems.length > 0 || !!state.runOutput } });
  try {
    await ensureEngine(tab.id);
    const probe = await send(tab.id, 'PROBE');
    if (my !== generation) return;
    set({ probe, patternPick: probe.patterns.slice() });
    const st = await send(tab.id, 'INSPECT_STATE');
    if (my !== generation) return;
    if (st.active) { attachPort(tab.id); set({ inspect: st, selectedId: st.selectedId, selected: st.selected, breadcrumb: st.breadcrumb }); }
  } catch (e) { if (my === generation) notice(friendly(e)); }
  if (my !== generation) return;
  await teach.loadRecipes();
  if (my === generation) await teach.testRecipes();
}

async function startInspect() {
  const id = state.tab && state.tab.id;
  if (!id) return;
  try {
    await ensureEngine(id);
    const st = await send(id, 'INSPECT_START');
    if (!current(id)) return;
    attachPort(id);
    set({ ...idle(), inspect: st });
  } catch (e) { notice(friendly(e)); }
}

async function stopInspect() {
  const id = state.tab && state.tab.id;
  if (!id) return;
  try { await send(id, 'INSPECT_STOP'); } catch (_) { /* page gone */ }
  if (current(id)) set(idle());
}

async function selectNode(nodeId) {
  const id = state.tab && state.tab.id;
  if (!id) return;
  try {
    const res = await send(id, 'INSPECT_SELECT', { nodeId, scroll: true });
    if (current(id)) set({ selectedId: nodeId, selected: res.selected, breadcrumb: res.breadcrumb });
  } catch (e) { notice(friendly(e)); }
}

/** Show a set of detector results in the Results section. */
function showItems(items, label) {
  const ok = items.filter((x) => x.ok);
  set({ outputItems: items, dataFormatCache: {}, scanned: ok.map((x) => x.pattern), expandedResults: ok.length ? [ok[0].pattern] : [],
    scanScopeLabel: label, outputMode: 'scan', runOutput: null, dataFilter: '', sections: { ...state.sections, data: true } });
}

async function scan() {
  const id = state.tab && state.tab.id;
  if (!id || state.busy) return;
  const wanted = state.patternPick.slice();
  if (!wanted.length) return notice('Tick at least one pattern.');
  const scoped = !!(state.inspect && state.inspect.active && state.selectedId != null);
  const label = scoped && state.selected ? state.selected.label : 'Full page';
  set({ busy: true });
  notice(null);
  try {
    await ensureEngine(id);
    const st = await send(id, 'INSPECT_START'); // returns the running session if there is one
    const nodeId = scoped ? state.selectedId : st.root.id;
    let { results } = await send(id, 'INSPECT_PATTERNS', { nodeId, patterns: wanted });
    let widened = false;
    if (!state.userPicked && !results.some((r) => r.ok)) {
      results = (await send(id, 'INSPECT_PATTERNS', { nodeId, patterns: ['article', 'list', 'table', 'text'] })).results;
      widened = true;
    }
    const { items } = await send(id, 'INSPECT_RENDER_ALL', { format: state.format, results });
    await send(id, 'INSPECT_STOP');
    if (!current(id)) return;
    set(idle());
    showItems(items, label);
    if (widened) notice('The suggested pattern found nothing, so other patterns were tried.');
  } catch (e) { notice(friendly(e)); }
  finally { set({ busy: false }); }
}

/** Fill the cache with `format` renderings of the current results. */
async function reformat(format) {
  const id = state.tab && state.tab.id;
  if (state.outputMode === 'run') return ensureRunFormat(format);
  const next = { ...state.dataFormatCache };
  for (const item of state.outputItems) {
    if (!item.ok || (next[item.pattern] && next[item.pattern][format])) continue;
    const rendered = await send(id, 'RENDER_DATA', { data: item.rendered.data, pattern: item.pattern, format });
    next[item.pattern] = { ...next[item.pattern], [format]: rendered };
  }
  set({ dataFormatCache: next });
}

const renderedFor = (item) => (state.dataFormatCache[item.pattern] || {})[state.format] || item.rendered;
const saveBlob = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};
const bom = () => (state.format === 'csv' && state.bom ? '\uFEFF' : '');
const download = (o) => saveBlob(new Blob([bom() + o.text], { type: o.mime + ';charset=utf-8' }), o.filename);
const copy = async (text) => { try { await navigator.clipboard.writeText(text); flash('Copied.'); } catch (_) { notice('Clipboard blocked. Use Download instead.'); } };
const guarded = (fn) => async (...args) => { try { await fn(...args); } catch (e) { notice(friendly(e)); } };
const find = (pattern) => state.outputItems.find((x) => x.pattern === pattern && x.ok);

const actions = {
  teach,
  scan,
  selectNode,
  retry: load,
  toggleSection: (key) => set({ sections: { ...state.sections, [key]: !state.sections[key] } }),
  toggleInspect: () => (state.inspect && state.inspect.active ? stopInspect() : startInspect()),
  toggleTeach: guarded(async () => { if (state.teachOpen) set({ teachOpen: false }); else await teach.open(); }),
  togglePattern: (id, on) => set({ userPicked: true, patternPick: on ? [...state.patternPick, id] : state.patternPick.filter((x) => x !== id) }),
  setDataFilter: (q) => set({ dataFilter: q }),
  bom: (v) => set({ bom: v }),
  rescan: () => set({ sections: { ...state.sections, scan: true, data: false } }),
  clearRun: () => set({ runOutput: null, outputMode: state.outputItems.length ? 'scan' : null }),
  toggleResult: (p) => set({ expandedResults: state.expandedResults.includes(p) ? state.expandedResults.filter((x) => x !== p) : [...state.expandedResults, p] }),
  format: guarded(async (id) => { set({ format: id }); await reformat(id); }),
  copyResult: (p) => { const item = find(p); if (item) return copy(renderedFor(item).text); },
  downloadResult: (p) => { const item = find(p); if (item) download(renderedFor(item)); },
  copyRun: guarded(async () => { const r = await ensureRunFormat(state.format); if (r) await copy(r.text); }),
  downloadRun: guarded(async () => { const r = await ensureRunFormat(state.format); if (r) download(r); }),
  saveResult: guarded(async (pattern) => {
    const id = state.tab.id, item = find(pattern);
    const site = { hostname: state.light.hostname, pathPattern: pathPatternOf(state.tab.url, pattern) };
    await ensureEngine(id);
    const recipe = await send(id, 'SAVE_DRAFT', { pattern, name: `${state.light.siteName} · ${item.label}`, site });
    const saved = await bg('RECIPE_SAVE', { entry: { name: recipe.name, site: recipe.site, recipe } });
    await teach.loadRecipes();
    await teach.testRecipes();
    set({ sections: { ...state.sections, recipes: true } });
    flash(`Saved “${saved.name}” for ${saved.site.pathPattern}`);
  }),
  exportAll: guarded(async () => {
    await reformat(state.format);
    const items = state.outputItems.filter((x) => x.ok).map((x) => ({ ...x, out: renderedFor(x) }));
    if (!items.length) return;
    if (items.length === 1) return download(items[0].out);
    const host = state.light.hostname.replace(/[^\w.-]+/g, '_') || 'lasso';
    if (state.format === 'csv') return saveBlob(makeZip(items.map((x) => ({ name: x.out.filename, data: bom() + x.out.text }))), `${host}-lasso-csv.zip`);
    if (state.format === 'json') {
      const doc = { source: state.tab.url, results: items.map((x) => ({ pattern: x.pattern, data: x.out.data })) };
      return saveBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `${host}-lasso.json`);
    }
    saveBlob(new Blob([items.map((x) => `## ${x.label}\n\n${x.out.text}`).join('\n\n---\n\n')], { type: 'text/markdown' }), `${host}-lasso.md`);
  }),
};

const onPageMessage = guarded(async (m, sender) => {
  if (!m || m.lasso !== true || (sender && sender.tab && !current(sender.tab.id))) return;
  if (m.type === 'INSPECT_STARTED') return load();
  if (m.type === 'RECIPE_PROGRESS') return onProgress(m);
  if (m.type === 'PATTERN_ERROR') return notice(m.error);
  if (!state.inspect || !state.inspect.active) return;
  if (m.type === 'NODE_SELECTED') set({ selectedId: m.selectedId, selected: m.selected, breadcrumb: m.breadcrumb, sections: { ...state.sections, scan: true } });
  else if (m.type === 'PATTERNS_DETECTED') {
    const { items } = await send(state.tab.id, 'INSPECT_RENDER_ALL', { format: state.format, results: m.results });
    showItems(items, m.selected.label);
  } else if (m.type === 'SHOW_OUTPUT') { await stopInspect(); set({ sections: { ...state.sections, scan: false, data: true } }); }
  else if (m.type === 'OPEN_TEACH') await teach.open();
  else if (m.type === 'INSPECT_EXITED') set(idle());
});

let queued = false;
subscribe(() => { if (!queued) { queued = true; queueMicrotask(paint); } });

function paint() {
  queued = false;
  const l = state.light, active = !!(state.inspect && state.inspect.active);
  $('favicon').textContent = l ? (l.siteName || '?').charAt(0).toUpperCase() : '';
  $('favicon').style.visibility = l ? 'visible' : 'hidden';
  $('siteName').textContent = l ? l.siteName : 'Lasso';
  $('siteMeta').textContent = l ? l.hostname : 'Open a web page to extract data.';
  const btn = $('inspectToggle');
  btn.classList.toggle('on', active);
  btn.setAttribute('aria-pressed', String(active));
  btn.disabled = !l || state.busy;
  $('inspectLabel').textContent = active ? 'Selecting' : 'Select';
  // Rebuilding the DOM drops focus: put it back on the same control.
  const at = document.activeElement, key = at && at.getAttribute('aria-label'), pos = at && at.selectionStart;
  renderWorkspace($('workspace'), actions);
  if (key) {
    const again = document.querySelector(`#workspace [aria-label="${CSS.escape(key)}"]`);
    if (again) { again.focus(); if (pos != null && again.setSelectionRange) { try { again.setSelectionRange(pos, pos); } catch (_) {} } }
  }
}

$('inspectToggle').addEventListener('click', () => actions.toggleInspect());
initTeach({ notice, friendly, startInspect, selectNode, reformat });
chrome.runtime.onMessage.addListener((m, sender) => { onPageMessage(m, sender); });
chrome.tabs.onActivated.addListener(() => load());
chrome.tabs.onUpdated.addListener((id, info) => {
  const navigated = !!(info.url && urls.has(id) && info.url !== urls.get(id));
  if (info.url) urls.set(id, info.url);
  if (info.status === 'loading' || navigated) { cache.delete(id); ports.delete(id); if (current(id)) set({ ...empty(), ...idle(), probe: null }); }
  if (current(id) && (info.status === 'complete' || (navigated && info.status !== 'loading'))) { state.tab = null; load(); }
});
chrome.tabs.onRemoved.addListener((id) => { cache.delete(id); urls.delete(id); ports.delete(id); });
paint();
load();
