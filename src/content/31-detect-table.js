/* Table detector: semantic <table> and ARIA grids. (Div-grids via repetition: Phase 3.) */
(() => {
  const L = globalThis.Lasso, u = L.util;
  const NUM_RE = /^[\s$€£¥]*-?\d(?:[\d\s\u00a0\u202f.,]*\d)?\s?%?\s?(?:[A-Za-z%$€£]{0,3}|[Dd][Hh][Ss]?)$/;

  function rowsOfTable(snap, t) {
    const head = [], body = [];
    (function rec(n, inHead) {
      for (const cid of n.children) {
        const c = snap.nodes[cid];
        if (c.tag === 'TABLE') continue;
        if (c.tag === 'TR') (inHead ? head : body).push(c.children.map((x) => snap.nodes[x]).filter((x) => x.tag === 'TD' || x.tag === 'TH'));
        else rec(c, inHead || c.tag === 'THEAD');
      }
    })(t, false);
    return { head, body };
  }
  function rowsOfGrid(snap, g) {
    const rows = [];
    L.walk(snap, g.id, (n) => {
      if (n !== g && n.role === 'row') { rows.push(n.children.map((x) => snap.nodes[x]).filter((x) => /^(cell|gridcell|columnheader|rowheader)$/.test(x.role))); return false; }
    });
    return { head: [], body: rows };
  }

  /** Public so output + tests can reuse: returns {headers, rows, headerSource} */
  function extractTable(snap, node) {
    let { head, body } = node.tag === 'TABLE' ? rowsOfTable(snap, node) : rowsOfGrid(snap, node);
    const txt = (c) => L.textOf(snap, c.id);
    let headerCells = null, source = 'generated';
    if (head.length) { headerCells = head[head.length - 1]; source = 'thead'; }
    else if (body.length && body[0].length && body[0].every((c) => c.tag === 'TH' || c.role === 'columnheader')) { headerCells = body.shift(); source = 'th-row'; }
    else if (body.length > 2 && body[0].length) {
      const first = body[0].map(txt), numericBelow = body[0].some((_, i) => body.slice(1, 6).some((r) => r[i] && NUM_RE.test(txt(r[i]))));
      if (first.every((t) => t && !NUM_RE.test(t)) && numericBelow) { headerCells = body.shift(); source = 'inferred'; }
    }
    const firstHref = (c) => { let h = ''; L.walk(snap, c.id, (n) => { if (!h && n.tag === 'A') { const v = n.el.getAttribute('href') || ''; if (v && !/^(javascript:|#)/i.test(v)) h = n.el.href || v; } return !h; }); return h; };
    const spanOf = (c, attr, max) => { const v = parseInt(c.el.getAttribute(attr) || '1', 10); return v > 1 && v < max ? v : 1; };
    // Header: colspan pads with empty cells (unchanged behaviour).
    const expandHead = (cells) => { const out = []; for (const c of cells) { out.push(txt(c)); for (let i = 1; i < spanOf(c, 'colspan', 50); i++) out.push(''); } return out; };
    // Body: colspan pads with '', rowspan repeats the value down the spanned rows so columns stay aligned.
    const occ = new Map();   // "row:col" -> {t, l} carried down by rowspan
    const rows = [], links = [];
    body.forEach((cells, ri) => {
      const row = [], lrow = [];
      let col = 0;
      const place = () => { while (occ.has(ri + ':' + col)) { const o = occ.get(ri + ':' + col); row[col] = o.t; lrow[col] = o.l; col++; } };
      for (const c of cells) {
        place();
        const t = txt(c), l = firstHref(c), cs = spanOf(c, 'colspan', 50), rs = spanOf(c, 'rowspan', 200);
        for (let k = 0; k < cs; k++) {
          row[col + k] = k === 0 ? t : ''; lrow[col + k] = k === 0 ? l : '';
          if (rs > 1) for (let r2 = 1; r2 < rs && ri + r2 < body.length; r2++) occ.set((ri + r2) + ':' + (col + k), { t: k === 0 ? t : '', l: k === 0 ? l : '' });
        }
        col += cs;
      }
      place();
      rows.push(Array.from(row, (x) => (x === undefined ? '' : x)));
      links.push(Array.from(lrow, (x) => x || ''));
    });
    const headCells = headerCells ? expandHead(headerCells) : [];
    const width = Math.max(headCells.length, ...rows.map((r) => r.length), 0);
    const headers = headerCells ? headCells : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
    while (headers.length < width) headers.push(`Column ${headers.length + 1}`);
    const pad = (r, fill) => { const o = r.slice(); while (o.length < width) o.push(fill); return o; };
    const linkRows = links.map((r) => pad(r, ''));
    return { headers, rows: rows.map((r) => pad(r, '')), links: linkRows, hasLinks: linkRows.some((r) => r.some(Boolean)), headerSource: source };
  }
  L.extractTable = extractTable;

  L.registerDetector({
    id: 'table', kinds: ['table'],
    detect(ctx) {
      const { snap } = ctx, out = [];
      for (const n of snap.nodes) {
        const isTable = n.tag === 'TABLE', isGrid = !isTable && (n.role === 'grid' || n.role === 'table');
        if (!isTable && !isGrid) continue;
        if (n.role === 'presentation' || n.role === 'none') continue;
        const t = extractTable(snap, n);
        const cols = t.headers.length, rows = t.rows.length;
        if (rows < 2 || cols < 2) continue;
        const modal = (() => { const m = new Map(); for (const r of t.rows) m.set(r.filter(Boolean).length, (m.get(r.filter(Boolean).length) || 0) + 1); return Math.max(...m.values()) / rows; })();
        const cells = t.rows.flat(), nonEmpty = cells.filter(Boolean).length / Math.max(1, cells.length);
        const numeric = cells.filter((c) => NUM_RE.test(c)).length / Math.max(1, cells.length);
        const ev = [
          u.sig('base', .10, 1, 'prior'),
          u.sig('header', .25, t.headerSource === 'thead' || t.headerSource === 'th-row' ? 1 : t.headerSource === 'inferred' ? .5 : 0, `header: ${t.headerSource}`),
          u.sig('consistency', .20, modal, 'rows with the modal cell count'),
          u.sig('size', .15, u.clamp(rows / 8), `${rows} rows x ${cols} cols`),
          u.sig('filled', .10, nonEmpty, 'non-empty cells'),
          u.sig('numeric', .10, u.clamp(numeric * 2), 'numeric cell share'),
          u.sig('caption', .05, n.children.some((c) => snap.nodes[c].tag === 'CAPTION') ? 1 : 0, 'caption'),
          u.sig('semantic', .05, isTable ? 1 : .5, isTable ? '<table>' : 'ARIA grid'),
          u.sig('nested', -.30, n.stats.tableCount > 1 ? 1 : 0, 'contains nested tables (layout smell)'),
          u.sig('boilerplate', -.40, n.bp, 'boilerplate ancestry'),
        ];
        const score = u.round2(u.clamp(ev.reduce((a, e) => a + e.weight * e.value, 0)));
        out.push({ detectorId: 'table', kind: 'table', nodeId: n.id, score, evidence: ev, hints: { rows, cols, headers: t.headers.slice(0, 12), headerSource: t.headerSource } });
      }
      return out;
    },
  });
})();



