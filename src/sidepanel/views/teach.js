import { h } from '../dom.js';
import { state } from '../state.js';

const TRANSFORMS = [
  ['trim', 'Trim'], ['collapse', 'Collapse spaces'], ['lower', 'lowercase'], ['upper', 'UPPERCASE'], ['absoluteUrl', 'Absolute URL'],
  ['number', 'Number (1,234.5 / 1.234,5)'], ['int', 'Integer'], ['date', 'Date → YYYY-MM-DD'], ['regex', 'Regex capture…'], ['replace', 'Replace… (a=>b)'],
  ['prefix', 'Add prefix…'], ['suffix', 'Add suffix…'], ['split', 'Split to list…'], ['join', 'Join list…'], ['default', 'Default if empty…'],
];
const PARAM_HINT = { regex: 'pattern, e.g. /c/([\\w-]+)', replace: 'from=>to', prefix: 'text', suffix: 'text', split: 'separator (,)', join: 'separator (; )', default: 'value' };
const SRC = [['text', 'Text'], ['lines', 'Text (keep lines)'], ['href', 'Link URL'], ['src', 'Image URL'], ['datetime', 'Date/time'], ['ownText', 'Own text only']];
const STRATEGIES = [
  ['static', 'Read what is on the page now'],
  ['scroll', 'Scroll to load more (virtualized / infinite lists)'],
  ['loadMore', 'Click a “Load more” button'],
  ['paginate', 'Click a “Next page” button (same-page pagination)'],
];

const pct = (v) => `${Math.round((v || 0) * 100)}%`;
const step = (n, title, body, opts = {}) => h('section', { class: 'card teach-step' + (opts.dim ? ' dim' : '') },
  h('div', { class: 'teach-step-head' }, h('span', { class: 'step-n' }, String(n)), h('b', {}, title), opts.aside || null), body);

function transformRow(f, actions) {
  const sel = h('select', { class: 'tf-type', 'aria-label': `Add a transform to ${f.name}` }, h('option', { value: '' }, '+ transform…'), ...TRANSFORMS.map(([v, l]) => h('option', { value: v }, l)));
  const input = h('input', { class: 'tf-param', type: 'text', placeholder: '', hidden: true, spellcheck: 'false' });
  const add = h('button', { class: 'small', type: 'button', hidden: true, onclick: () => { actions.teach.addTransform(f.name, sel.value, input.value); } }, 'Add');
  sel.addEventListener('change', () => {
    const t = sel.value, needs = !!PARAM_HINT[t];
    input.hidden = !needs; add.hidden = !t; input.placeholder = PARAM_HINT[t] || '';
    if (t && !needs) { actions.teach.addTransform(f.name, t, ''); sel.value = ''; add.hidden = true; }
  });
  return h('div', { class: 'tf-add' }, sel, input, add);
}
function chip(t) {
  const label = t.type === 'regex' ? `regex ${t.pattern}` : t.type === 'replace' ? `${t.from}→${t.to}` : t.value != null ? `${t.type} “${t.value}”` : t.sep != null ? `${t.type} “${t.sep}”` : t.type;
  return label.length > 34 ? label.slice(0, 33) + '…' : label;
}

function fieldRow(f, d, actions) {
  const T = actions.teach, off = f.selected === false;
  return h('div', { class: 'field-row' + (off ? ' off' : '') },
    h('div', { class: 'field-top' },
      h('input', { type: 'checkbox', checked: !off, 'aria-label': `Include ${f.name}`, onchange: () => T.toggleField(f.name) }),
      h('input', { class: 'field-name', type: 'text', value: f.name, 'aria-label': 'Field name', spellcheck: 'false', onchange: (e) => T.renameField(f.name, e.target.value) }),
      f.from ? h('span', { class: 'muted tiny' }, 'from group header') : h('select', { class: 'field-src', 'aria-label': `Source of ${f.name}`, onchange: (e) => T.setFieldSrc(f.name, e.target.value) },
        ...SRC.map(([v, l]) => h('option', { value: v, selected: f.src === v }, l))),
      !f.from ? h('button', { class: 'icon', type: 'button', title: 'Show this field on the page', onclick: () => T.showField(f.name) }, '◎') : null,
      h('button', { class: 'icon', type: 'button', title: 'Remove field', onclick: () => T.removeField(f.name) }, '✕')),
    h('div', { class: 'field-sample muted tiny' }, (f.sample && f.sample.length ? f.sample.join('  ·  ') : '(no sample)').slice(0, 140), f.coverage !== undefined && f.coverage < 1 ? h('span', { class: 'warn tiny' }, `  · found in ${pct(f.coverage)} of items`) : null),
    f.suggest && !(f.transforms || []).length ? h('div', { class: 'tiny' }, 'Suggested: ', ...f.suggest.map((s) => h('button', { class: 'link', type: 'button', onclick: () => T.addTransform(f.name, s, '') }, `${s} ✓`))) : null,
    (f.transforms || []).length ? h('div', { class: 'chips' }, ...f.transforms.map((t, i) => h('span', { class: 'chip' }, chip(t), h('button', { class: 'chip-x', type: 'button', 'aria-label': 'Remove transform', onclick: () => T.removeTransform(f.name, i) }, '×')))) : null,
    off ? null : h('div', { class: 'field-more' },
      h('label', { class: 'tiny' }, h('input', { type: 'checkbox', checked: !!f.required, onchange: (e) => T.setRequired(f.name, e.target.checked) }), ' required'),
      h('label', { class: 'tiny' }, h('input', { type: 'radio', name: 'keyfield', checked: d.keyField === f.name, onchange: () => T.setKeyField(f.name) }), ' dedupe key'),
      transformRow(f, actions)));
}

function previewTable(pv) {
  if (!pv.records.length) return h('p', { class: 'warn tiny' }, 'No records matched. Check the scope and items above.');
  const rows = pv.records.slice(0, 8);
  const table = h('table', { class: 'data-table' }, h('thead', {}, h('tr', {}, ...pv.columns.map((c) => h('th', {}, c)))),
    h('tbody', {}, ...rows.map((r) => h('tr', {}, ...pv.columns.map((c) => h('td', { title: String(Array.isArray(r[c]) ? r[c].join('; ') : r[c] ?? '') }, String(Array.isArray(r[c]) ? r[c].join('; ') : r[c] ?? '').slice(0, 60)))))));
  return h('div', { class: 'table-wrap' }, table);
}

export function diagBlock(diag, total) {
  if (!diag) return null;
  const fills = Object.entries(diag.fieldFill || {});
  return h('div', { class: 'diag' },
    h('div', { class: 'tiny' }, h('span', { class: 'pill ' + diag.status }, diag.status), ` ${total ?? diag.itemCount} records · ${diag.ms} ms · ${diag.strategy}${diag.rounds > 1 ? ` · ${diag.rounds} rounds` : ''}`),
    fills.length ? h('div', { class: 'fills' }, ...fills.map(([n, v]) => h('div', { class: 'fill', title: `${n}: ${pct(v)} of records have a value` }, h('span', { class: 'fill-name' }, n), h('span', { class: 'fill-bar' }, h('i', { style: `width:${Math.round(v * 100)}%` })), h('span', { class: 'fill-pct' }, pct(v))))) : null,
    ...(diag.warnings || []).map((w) => h('p', { class: 'warn tiny' }, w)));
}

export function renderTeach(root, actions) {
  root.replaceChildren();
  const T = actions.teach;
  if (!state.inspect || !state.inspect.active || !state.teach) {
    root.append(h('div', { class: 'empty' },
      h('p', { class: 'muted' }, 'Teach Lasso a list: pick the parent element, confirm the items, name the fields. The result is a recipe you can re-run and save.'),
      h('button', { class: 'pri', disabled: !state.tab || state.busy, onclick: () => T.open() }, 'Start teaching on this page')));
    return;
  }
  const tc = state.teach, d = tc.draft, busy = tc.busy;
  const selLabel = state.selected ? state.selected.label : null;

  root.append(h('div', { class: 'map-head' },
    h('div', {}, h('h2', {}, 'Teach'), h('div', { class: 'muted tiny' }, d.id ? 'Editing a saved recipe' : 'New recipe · pick → confirm → fields → run')),
    h('button', { class: 'link', onclick: () => T.reset() }, 'Start over')));

  // selection bar (shared by every step)
  root.append(h('div', { class: 'selbar' },
    h('span', { class: 'muted tiny' }, 'Selected:'), h('b', { class: 'selbar-label' }, selLabel || '— click an element on the page'),
    h('button', { class: 'small', type: 'button', disabled: !state.breadcrumb || state.breadcrumb.length < 2, onclick: () => T.selectParent(), title: 'Select the parent element' }, '↑ Parent')));

  // 1 · scope
  root.append(step(1, 'Scope — the parent that holds the list',
    h('div', {},
      d.scope ? h('div', { class: 'tiny' }, h('b', {}, d.scope.label), ` · ${d.scope.text.toLocaleString()} chars · ${d.scope.locators.length} locator${d.scope.locators.length === 1 ? '' : 's'} (${d.scope.locators.map((l) => l.by).join(' → ')})`) : h('p', { class: 'muted tiny' }, 'Select the element that contains the whole list (a sidebar, a feed, a results container), then use it as the scope. Detection runs only inside it.'),
      h('div', { class: 'row' },
        h('button', { class: 'pri small', type: 'button', disabled: state.selectedId == null || !!busy, onclick: () => T.setScopeFromSelection() }, d.scope ? 'Use selection as scope instead' : 'Use selection as scope'),
        d.scope ? h('button', { class: 'small', type: 'button', onclick: () => T.showScope() }, 'Show on page') : null))));

  if (!d.scope) { return; }

  // 2 · items
  const props = tc.proposals;
  const itemBody = h('div', {});
  if (busy === 'propose') itemBody.append(h('p', { class: 'muted tiny' }, 'Looking for repeated items inside the scope…'));
  if (props && props.candidates.length) {
    itemBody.append(h('div', { class: 'tiny muted' }, 'Detected inside the scope — pick the one that is your list:'));
    props.candidates.forEach((c, i) => itemBody.append(h('label', { class: 'cand' + (tc.proposalPick === i ? ' on' : '') },
      h('input', { type: 'radio', name: 'cand', checked: tc.proposalPick === i, onchange: () => T.useCandidate(i) }),
      h('span', {}, h('b', {}, `${c.count} items`), h('span', { class: 'muted tiny' }, ` · ${pct(c.coverage)} of the scope's text · ${c.mode === 'runs' ? 'multi-row items' : 'single elements'}${c.headers ? ' · group headers found' : ''}`),
        h('span', { class: 'cand-sample tiny muted' }, c.sample.filter(Boolean).join('  |  '))))));
  } else if (props && props.diagnostics) {
    itemBody.append(h('p', { class: 'warn tiny' }, props.diagnostics.reason));
  }
  const ex = tc.examples;
  itemBody.append(h('div', { class: 'tiny muted', style: 'margin-top:8px' }, 'Or teach by example — select one item on the page, then add it. Add a second one (and anything that is NOT an item) to sharpen the rule:'),
    h('div', { class: 'row' },
      h('button', { class: 'small', type: 'button', disabled: state.selectedId == null || !!busy, onclick: () => T.addExample('pos') }, `＋ This is an item${ex.pos.length ? ` (${ex.pos.length})` : ''}`),
      h('button', { class: 'small', type: 'button', disabled: state.selectedId == null || !!busy, onclick: () => T.addExample('neg') }, `－ Not an item${ex.neg.length ? ` (${ex.neg.length})` : ''}`),
      ex.pos.length || ex.neg.length ? h('button', { class: 'link', type: 'button', onclick: () => T.clearExamples() }, 'Clear examples') : null));
  if (tc.gen) itemBody.append(h('div', { class: 'tiny', style: 'margin-top:6px' }, h('b', {}, `${tc.gen.matchCount} match`), tc.gen.sample && tc.gen.sample.length ? h('span', { class: 'muted' }, ' · ' + tc.gen.sample.filter(Boolean).join(' | ')) : null, ...(tc.gen.notes || []).map((n) => h('p', { class: 'warn tiny' }, n))));
  if (d.item && d.item.context && d.item.context.length) itemBody.append(h('div', { class: 'tiny', style: 'margin-top:6px' }, 'Group headers become a field named ',
    h('input', { class: 'inline-in', type: 'text', value: d.item.context[0].name, onchange: (e) => T.setContextName(e.target.value), 'aria-label': 'Group field name' }), ' ',
    h('button', { class: 'link', type: 'button', onclick: () => T.dropContext() }, 'ignore headers')));
  itemBody.append(h('button', { class: 'link', type: 'button', style: 'margin-top:6px', onclick: () => T.toggleAdvanced() }, tc.advanced ? 'Hide advanced' : 'Advanced: edit the rule (CSS)'));
  if (tc.advanced && d.item) {
    itemBody.append(h('div', { class: 'adv' },
      h('div', { class: 'tiny muted' }, d.item.mode === 'runs' ? `Items start at (siblings of ${d.item.parent || 'the scope'}):` : 'Item selector (relative to the scope):'),
      h('input', { class: 'wide', type: 'text', spellcheck: 'false', value: d.item.mode === 'runs' ? d.item.start : d.item.match, onchange: (e) => (d.item.mode === 'runs' ? T.setRunStart(e.target.value) : T.setMatch(e.target.value)), 'aria-label': 'Item selector' }),
      (d.item.skip || []).length ? h('div', { class: 'tiny muted' }, 'Skipping: ' + d.item.skip.join(', ')) : null));
  }
  root.append(step(2, 'Items — what repeats', itemBody));

  if (!d.item) return;

  // 3 · fields
  const fb = h('div', {});
  if (busy === 'fields') fb.append(h('p', { class: 'muted tiny' }, 'Finding fields…'));
  if (!d.fields.length && busy !== 'fields') fb.append(h('p', { class: 'muted tiny' }, 'No fields found yet. Select an element inside an item on the page and add it below.'));
  for (const f of d.fields) fb.append(fieldRow(f, d, actions));
  fb.append(h('div', { class: 'row' },
    h('button', { class: 'small', type: 'button', disabled: !!busy, onclick: () => T.suggestFields() }, 'Re-suggest'),
    h('button', { class: 'small', type: 'button', disabled: state.selectedId == null || !!busy, onclick: () => T.addFieldFromSelection('text') }, '＋ Selected as field'),
    h('button', { class: 'small', type: 'button', disabled: state.selectedId == null || !!busy, onclick: () => T.addFieldFromSelection('href') }, '＋ Selected link URL')));
  root.append(step(3, 'Fields — what to extract', fb));

  // 4 · collect
  const c = d.collect, cb = h('div', {});
  cb.append(h('select', { class: 'wide', 'aria-label': 'How to collect', onchange: (e) => T.setCollect({ strategy: e.target.value }) }, ...STRATEGIES.map(([v, l]) => h('option', { value: v, selected: c.strategy === v }, l))));
  if (c.strategy !== 'static') cb.append(h('p', { class: 'warn tiny' }, 'This mode acts on the page while a run is in progress (' + (c.strategy === 'scroll' ? 'it scrolls' : 'it clicks the button you name') + '). It only happens when you press Run, and Cancel stops it.'));
  if (c.strategy === 'loadMore' || c.strategy === 'paginate') cb.append(h('div', {}, h('div', { class: 'tiny muted' }, 'Button selector (CSS):'), h('input', { class: 'wide', type: 'text', spellcheck: 'false', value: c.clickSel || '', placeholder: c.strategy === 'loadMore' ? 'button.load-more' : 'a[rel="next"]', onchange: (e) => T.setCollect({ clickSel: e.target.value.trim() }), 'aria-label': 'Button selector' })));
  if (c.strategy === 'scroll') cb.append(h('label', { class: 'tiny' }, 'Direction ', h('select', { onchange: (e) => T.setCollect({ direction: e.target.value }) }, h('option', { value: 'down', selected: c.direction !== 'up' }, 'down (newer → older)'), h('option', { value: 'up', selected: c.direction === 'up' }, 'up (history loads upward)'))));
  cb.append(h('label', { class: 'tiny' }, 'Stop after ', h('input', { class: 'num', type: 'number', min: 1, max: 20000, value: c.maxItems, onchange: (e) => T.setCollect({ maxItems: +e.target.value || 2000 }) }), ' items'));
  root.append(step(4, 'Collect', cb));

  // 5 · preview / run / save
  const pb = h('div', {});
  pb.append(h('div', { class: 'row' },
    h('button', { class: 'small', type: 'button', disabled: !!busy, onclick: () => T.preview() }, busy === 'preview' ? 'Previewing…' : 'Preview'),
    busy === 'run' ? h('button', { class: 'small', type: 'button', onclick: () => T.cancel() }, 'Cancel run') : h('button', { class: 'pri small', type: 'button', disabled: !!busy, onclick: () => T.run() }, 'Run & open Output'),
    h('button', { class: 'small', type: 'button', disabled: !!busy, onclick: () => T.save() }, d.id ? 'Save changes' : 'Save recipe')));
  if (tc.progress) pb.append(h('p', { class: 'tiny' }, `Collecting… ${tc.progress.count} records · round ${tc.progress.round}`));
  pb.append(h('div', { class: 'tiny muted', style: 'margin-top:6px' }, 'Name '), h('input', { class: 'wide', type: 'text', value: d.name, onchange: (e) => T.setName(e.target.value), 'aria-label': 'Recipe name' }));
  pb.append(h('div', { class: 'tiny muted', style: 'margin-top:4px' }, `Applies to ${(d.site && d.site.hostname) || 'this site'} · path`), h('input', { class: 'wide', type: 'text', value: (d.site && d.site.pathPattern) || '*', onchange: (e) => T.setPathPattern(e.target.value.trim() || '*'), 'aria-label': 'Path pattern', spellcheck: 'false' }));
  if (tc.preview) { pb.append(previewTable(tc.preview), diagBlock(tc.preview.diagnostics, tc.preview.total)); }
  root.append(step(5, 'Preview, run, save', pb));
}


