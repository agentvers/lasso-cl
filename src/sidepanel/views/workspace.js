import { h } from '../dom.js';
import { state, DEFAULT_CATALOG } from '../state.js';
import { renderOutput } from './output.js';
import { renderTeach } from './teach.js';

const TYPE_NAMES = { article: 'an article', docs: 'a documentation page', listing: 'a list of items', product: 'a product page', chat: 'a chat', table: 'a data table' };

function section(id, title, count, actions, ...body) {
  const open = !!state.sections[id];
  return h('section', { class: 'acc-card' + (open ? ' open' : ''), id: `card-${id}` },
    h('button', { class: 'acc-head', type: 'button', 'aria-expanded': String(open), 'aria-label': title, onclick: () => actions.toggleSection(id) },
      h('span', { class: 'acc-title-wrap' }, h('span', { class: 'acc-chev', 'aria-hidden': 'true' }, open ? '▾' : '▸'), h('span', { class: 'acc-title' }, title)),
      count ? h('span', { class: 'acc-count' }, String(count)) : null),
    open ? h('div', { class: 'acc-body' }, ...body) : null);
}

function scanCard(actions) {
  const p = state.probe, active = !!(state.inspect && state.inspect.active);
  const headline = !p ? 'Checking this page…' : p.type === 'unknown' ? 'Page type not recognised' : `This looks like ${TYPE_NAMES[p.type]}`;
  const why = !p ? '' : p.type === 'unknown' ? 'The general patterns are ticked.' : `${p.confidence} confidence: ${p.reasons.join(', ')}.`;
  return h('section', { class: 'verdict ' + (p ? p.confidence : ''), id: 'verdict' },
    h('h2', {}, headline),
    why ? h('p', { class: 'muted tiny' }, why) : null,
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Patterns to extract' }, ...DEFAULT_CATALOG.map((d) => {
      const on = state.patternPick.includes(d.id);
      return h('label', { class: 'chip' + (on ? ' on' : '') },
        h('input', { type: 'checkbox', value: d.id, checked: on, 'aria-label': d.label, onchange: (e) => actions.togglePattern(d.id, e.target.checked) }), d.label);
    })),
    h('p', { class: 'muted tiny' }, active && state.selected ? `Area: ${state.selected.label}` : 'Area: full page'),
    h('div', { class: 'row' },
      h('button', { class: 'pri', type: 'button', id: 'scan', disabled: state.busy || !state.patternPick.length, onclick: actions.scan },
        state.busy ? 'Scanning…' : active && state.selected ? 'Scan selection' : 'Scan page'),
      h('button', { class: 'small', type: 'button', disabled: state.busy, onclick: actions.toggleInspect }, active ? 'Stop selecting' : 'Select an area')));
}

function recipeRow(r, actions) {
  const test = state.recipeTests[r.id] || {}, status = r.health && r.health.status, list = r.kind === 'list';
  const where = test.match === false ? 'For a different page' : test.found === true ? 'Found on this page' : test.found === false ? 'Not found on this page' : '';
  const button = (label, fn, cls = '') => h('button', { class: 'small ' + cls, type: 'button', disabled: state.busy, 'aria-label': `${label} ${r.name}`, onclick: fn }, label);
  return h('div', { class: 'recipe' + (test.match === false ? ' off' : '') },
    h('div', { class: 'row between' }, h('b', {}, r.name), status ? h('span', { class: 'pill ' + status }, status) : null),
    h('div', { class: 'muted tiny' }, `${list ? 'List' : r.kind} recipe for ${r.site.pathPattern}`),
    where ? h('div', { class: 'tiny' }, where) : null,
    r.health && r.health.warnings && r.health.warnings.length ? h('div', { class: 'warn tiny' }, r.health.warnings[0]) : null,
    h('div', { class: 'row' },
      test.match === false ? null : button('Run', () => actions.teach.runSaved(r.id), 'pri'),
      list ? button('Edit', () => actions.teach.edit(r.id)) : null,
      list && test.found === false ? button('Re-anchor', () => actions.teach.reanchor(r.id)) : null,
      button('Delete', () => { if (confirm(`Delete “${r.name}”?`)) actions.teach.remove(r.id); })));
}

export function renderWorkspace(root, actions) {
  root.replaceChildren();
  if (!state.light) {
    root.append(h('div', { class: 'empty' }, h('p', { class: 'muted' }, 'Open a regular web page, then press Reload.'),
      h('button', { class: 'pri', type: 'button', onclick: actions.retry }, 'Reload')));
    return;
  }
  // A saved recipe for this page comes first: running it skips detection.
  const usable = state.recipes.filter((r) => (state.recipeTests[r.id] || {}).match !== false).length;
  if (state.recipes.length) root.append(section('recipes', usable ? 'Saved for this page' : 'Saved for this site', state.recipes.length, actions, ...state.recipes.map((r) => recipeRow(r, actions))));
  root.append(scanCard(actions));

  const results = h('div');
  renderOutput(results, actions);
  const found = state.outputMode === 'run' && state.runOutput ? `${state.runOutput.total} rows` : state.outputItems.length ? `${state.outputItems.filter((x) => x.ok).length} found` : '';
  root.append(section('data', 'Results', found, actions, results));

  if (state.teachOpen) { const t = h('div', { class: 'sub-drawer' }); renderTeach(t, actions); root.append(t); }

  root.append(h('div', { class: 'footnote' },
    h('button', { class: 'link', type: 'button', onclick: actions.toggleTeach }, state.teachOpen ? 'Close list builder' : 'Teach a custom list'),
    h('button', { class: 'link', type: 'button', onclick: () => actions.teach.exportAll() }, 'Export recipes'),
    h('label', { class: 'link filelink' }, 'Import recipes', h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: (e) => { const f = e.target.files[0]; if (f) actions.teach.importFile(f); e.target.value = ''; } }))));
}
