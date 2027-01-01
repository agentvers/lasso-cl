import { h } from '../dom.js';
import { state } from '../state.js';
import { diagBlock } from './teach.js';

const EXPORT_FORMATS = [{ id: 'markdown', label: 'Markdown' }, { id: 'json', label: 'JSON' }, { id: 'csv', label: 'CSV' }];
const MAX_PREVIEW_ROWS = 200;

/** Copy / Download / Format toolbar. */
function toolbar(actions, scope) {
  const fmt = state.format;
  const sel = h('select', { class: 'fmt', 'aria-label': 'Format', onchange: (e) => actions.format(e.target.value) },
    ...EXPORT_FORMATS.map((f) => h('option', { value: f.id, selected: f.id === fmt }, f.label)));
  const bom = fmt === 'csv'
    ? h('label', { class: 'tiny export-bom' }, h('input', { type: 'checkbox', checked: state.bom, onchange: (e) => actions.bom(e.target.checked) }), ' Excel BOM')
    : null;
  return h('div', { class: 'out-actions' }, sel,
    h('button', { class: 'pri small', type: 'button', onclick: () => actions[scope.copy]() }, 'Copy'),
    h('button', { class: 'small', type: 'button', onclick: () => actions[scope.download]() }, 'Download'),
    bom);
}

function filterBar(actions, matched, total) {
  return h('div', { class: 'data-toolbar' },
    h('input', {
      class: 'data-search',
      type: 'search',
      placeholder: 'Filter rows…',
      'aria-label': 'Filter rows',
      value: state.dataFilter || '',
      oninput: (e) => actions.setDataFilter(e.target.value),
    }),
    state.dataFilter
      ? h('span', { class: 'muted tiny' }, `${matched.toLocaleString()} / ${total.toLocaleString()}`)
      : null);
}

/** Read-only preview table with client-side filtering and missing-cell highlights. */
function renderTableView(headers, rows, totalCount, actions, showFilter = true) {
  const headCols = headers && headers.length ? headers : (rows && rows[0] ? rows[0].map((_, i) => `Column ${i + 1}`) : []);
  const allRows = rows || [];
  const q = (state.dataFilter || '').trim().toLowerCase();
  const filtered = q
    ? allRows.filter((row) => row && row.some((cell) => {
        if (cell == null) return false;
        const s = Array.isArray(cell) ? cell.join('; ') : String(cell);
        return s.toLowerCase().includes(q);
      }))
    : allRows;

  const table = h('table', { class: 'data-table' },
    h('thead', {}, h('tr', {}, ...headCols.map((c) => h('th', {}, c == null ? '' : String(c))))));
  const tbody = h('tbody');
  const len = headCols.length || (allRows[0] ? allRows[0].length : 0);
  const shown = filtered.slice(0, MAX_PREVIEW_ROWS);

  for (const row of shown) {
    const tr = h('tr');
    for (let i = 0; i < len; i++) {
      const v = row && row[i] != null ? (Array.isArray(row[i]) ? row[i].join('; ') : String(row[i])) : '';
      const empty = v.trim() === '';
      tr.append(h('td', {
        class: empty ? 'missing' : null,
        title: v.length > 40 ? v.slice(0, 400) : (empty ? 'Missing value' : null),
      }, empty ? '—' : (v.length > 200 ? v.slice(0, 200) + '…' : v)));
    }
    tbody.append(tr);
  }
  table.append(tbody);

  const wrap = h('div', { class: 'table-wrap' }, table);
  const total = Math.max(allRows.length, totalCount || 0);
  const more = (q ? filtered.length : total) - shown.length;
  const parts = [];
  if (showFilter && allRows.length > 3) parts.push(filterBar(actions, filtered.length, total));
  parts.push(shown.length ? wrap : h('div', { class: 'empty' }, h('p', { class: 'muted tiny' }, q ? 'No rows match this filter.' : 'No rows.')));
  if (more > 0) parts.push(h('p', { class: 'muted tiny' }, `Showing first ${shown.length.toLocaleString()} of ${(q ? filtered.length : total).toLocaleString()} rows — Copy and Download include all.`));
  return h('div', {}, ...parts);
}

const cols = (items) => {
  if (!Array.isArray(items) || !items.length) return [];
  const pref = ['title', 'url', 'price', 'date', 'image', 'snippet', 'text'], seen = new Set(items.flatMap((i) => Object.keys(i || {})));
  return [...pref.filter((c) => seen.has(c)), ...[...seen].filter((c) => !pref.includes(c))];
};

function renderDefaultView(kind, rendered, actions) {
  const data = rendered && rendered.data;
  if (kind === 'table' && data && Array.isArray(data.rows)) return renderTableView(data.headers, data.rows, data.rows.length, actions);
  if (kind === 'records' && data) return renderTableView(data.columns, data.records.map((r) => data.columns.map((c) => r[c])), data.records.length, actions);
  if (kind === 'record_list' && data && Array.isArray(data.items) && data.items.length && typeof data.items[0] === 'object') {
    const c = cols(data.items);
    return renderTableView(c, data.items.map((i) => c.map((k) => i[k] ?? '')), data.items.length, actions);
  }
  if (kind === 'chat' && data && Array.isArray(data.messages)) return renderTableView(['role', 'text'], data.messages.map((m) => [m.role || '', m.text || '']), data.messages.length, actions);
  if (kind === 'contact' && data) return renderTableView(['name', 'emails', 'phones', 'addresses', 'links', 'text'], [[data.name || '', (data.emails || []).join('; '), (data.phones || []).join('; '), (data.addresses || []).join('; '), (data.links || []).map((l) => (l && l.url) || l).join('; '), data.text || '']], 1, actions, false);
  return h('pre', { class: 'out-pre' }, rendered && rendered.text ? rendered.text : '');
}

const metaLine = (rendered) => h('div', { class: 'out-meta' },
  h('span', {}, `${(rendered.chars || 0).toLocaleString()} chars · ~${(rendered.tokenEstimate || 0).toLocaleString()} tokens`),
  h('span', { class: 'muted tiny' }, rendered.tokenEstimateNote || ''));

function renderRun(root, actions) {
  const r = state.runOutput;
  const rendered = r.rendered[state.format] || r.rendered.markdown;
  root.append(h('div', { class: 'row between' },
    h('div', {}, h('b', {}, r.name || 'Recipe'), h('div', { class: 'muted tiny' }, `${r.total.toLocaleString()} records · recipe run`)),
    h('button', { class: 'link', type: 'button', onclick: () => actions.clearRun() }, 'Close')));
  root.append(toolbar(actions, { copy: 'copyRun', download: 'downloadRun' }));
  root.append(diagBlock(r.diagnostics, r.total));
  if (rendered) {
    root.append(renderTableView(r.columns, r.records.map((rec) => r.columns.map((c) => rec[c])), r.total, actions));
    root.append(metaLine(rendered));
  }
}

function getItemRendered(item) {
  const cached = state.dataFormatCache && state.dataFormatCache[item.pattern];
  if (cached && cached[state.format]) return cached[state.format];
  return item.rendered || null;
}

function renderGroupedTree(root, actions) {
  const fmt = state.format;
  const items = state.outputItems || [];
  const okCount = items.filter((x) => x.ok).length;
  const scopeLabel = state.scanScopeLabel || 'Full page';

  root.append(h('div', { class: 'row between' },
    h('span', { class: 'muted tiny' }, `${okCount} of ${items.length} patterns matched in ${scopeLabel}`),
    h('button', { class: 'link', type: 'button', onclick: actions.rescan }, 'Scan again')));

  root.append(h('div', { class: 'out-actions' },
    h('select', { class: 'fmt', 'aria-label': 'Format', onchange: (e) => actions.format(e.target.value) },
      ...EXPORT_FORMATS.map((f) => h('option', { value: f.id, selected: f.id === fmt }, f.label))),
    h('button', { class: 'pri small', type: 'button', onclick: () => actions.exportAll(fmt) }, fmt === 'csv' ? 'Download all (.zip)' : 'Download all'),
    fmt === 'csv' ? h('label', { class: 'tiny export-bom' }, h('input', { type: 'checkbox', checked: state.bom, onchange: (e) => actions.bom(e.target.checked) }), ' Excel BOM') : null));

  const tree = h('div', { class: 'res-tree', role: 'tree', 'aria-label': 'Scan results by pattern' });
  for (const item of items) {
    const open = (state.expandedResults || []).includes(item.pattern);
    const rendered = getItemRendered(item);
    const head = h('button', {
      class: 'res-node-head',
      type: 'button',
      'aria-expanded': String(open),
      onclick: () => actions.toggleResult(item.pattern),
    },
      h('span', { class: 'res-node-left' },
        h('span', { class: 'res-node-branch', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        h('span', { class: 'res-node-label' }, item.label),
        h('span', { class: 'res-node-sum' }, item.ok ? (item.summary || 'matched') : 'not found')),
      item.ok
        ? h('span', { class: 'pill ok' }, 'ok')
        : h('span', { class: 'pill' }, 'none'));

    const body = h('div', { class: 'res-node-body', hidden: !open });
    if (!item.ok || !rendered) {
      body.append(h('p', { class: 'muted tiny' }, item.reason || 'No matching structure found in this scope.'));
    } else {
      body.append(h('div', { class: 'out-actions' },
        h('button', { class: 'pri small', type: 'button', onclick: () => actions.copyResult(item.pattern) }, 'Copy'),
        h('button', { class: 'small', type: 'button', onclick: () => actions.downloadResult(item.pattern) }, 'Download'),
        state.scanned.includes(item.pattern)
          ? h('button', { class: 'small', type: 'button', onclick: () => actions.saveResult(item.pattern) }, 'Save recipe')
          : null));
      if (item.reason && /low confidence|small table|tolerant/.test(item.reason)) {
        body.append(h('p', { class: 'warn tiny' }, item.reason));
      }
      body.append(renderDefaultView(item.kind, rendered, actions), metaLine(rendered));
    }
    tree.append(h('div', { class: 'res-node' + (open ? ' open' : ''), role: 'treeitem', 'aria-expanded': String(open) }, head, body));
  }
  root.append(tree);
}

export function renderOutput(root, actions) {
  root.replaceChildren();
  if (state.runOutput && state.outputMode === 'run') { renderRun(root, actions); return; }
  if (state.outputItems && state.outputItems.length) { renderGroupedTree(root, actions); return; }
  root.append(h('div', { class: 'empty' },
    h('p', { class: 'muted tiny' }, 'Nothing extracted yet. Press Scan page, or run a saved recipe.')));
}


