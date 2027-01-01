/* Output formats: json, csv, markdown (+ token estimate). New formats: L.registerFormat(id, {...}). */
(() => {
  const L = globalThis.Lasso, u = L.util;
  const INLINE = new Set(['A','SPAN','STRONG','B','EM','I','CODE','SMALL','MARK','U','SUB','SUP','TIME','ABBR','LABEL','FONT','S','DEL','INS','Q','CITE','KBD','BR','IMG','PICTURE']);
  const DROP = new Set(['BUTTON', 'FORM', 'SELECT', 'INPUT', 'TEXTAREA', 'NAV', 'ASIDE', 'SVG', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO']);
  const esc = (s) => s.replace(/([\\`*\[\]])/g, '\\$1');
  // Link/image destinations: wrap in <...> when they contain characters that end or break a bare destination.
  const mdUrl = (h) => (/[\s()<>]/.test(h) ? '<' + h.replace(/[<>\s]/g, (c) => encodeURIComponent(c)) + '>' : h);
  const codeSpan = (s) => {
    const t = String(s).replace(/\s+/g, ' ').trim();
    const runs = t.match(/`+/g) || [];
    const fence = '`'.repeat(Math.max(1, ...runs.map((r) => r.length + 1)));
    const pad = /^`|`$/.test(t) ? ' ' : '';
    return fence + pad + t + pad + fence;
  };
  const fenceLang = (n) => {
    const code = n.el && n.el.querySelector ? n.el.querySelector('code') : null;
    const cls = (code && code.getAttribute('class')) || '';
    const m = cls.match(/(?:language|lang)-([\w-]+)/);
    const raw = (m && m[1]) || (code && (code.getAttribute('data-language') || code.getAttribute('data-lang'))) || '';
    return String(raw).replace(/[^\w-]/g, '').slice(0, 32);
  };
  const fence = (text) => '`'.repeat(Math.max(3, ...(text.match(/`+/g) || []).map((r) => r.length + 1)));

  // Boilerplate pruning is relative to the converted root: a selection INSIDE an aside/nav/dialog
  // is what the user asked for, so only content that is *more* boilerplate than the root is cut.
  let ROOT = -1, BASE = 0;
  const pruned = (n) => (n.bp >= .8 && n.bp > BASE) || (n.id !== ROOT && DROP.has(n.tag));

  function inlineMd(snap, n) {
    if (pruned(n)) return '';
    const kids = () => n.parts.map((p) => {
      if (typeof p === 'string') return esc(p);
      const c = snap.nodes[p], t = inlineMd(snap, c);
      return t && L.BLOCK.has(c.tag) ? ' ' + t + ' ' : t;   // block children inside inline wrappers (link-wrapped cards)
    }).join('');
    switch (n.tag) {
      case 'BR': return '  \n';
      case 'IMG': { const src = u.imageSrc(n.el); return src ? `![${(n.el.getAttribute('alt') || '').replace(/[\[\]]/g, '')}](${mdUrl(src)})` : ''; }
      case 'A': { const t = kids().replace(/\s+/g, ' ').trim(), href = n.el.href || n.el.getAttribute('href') || ''; return t && href && !/^javascript:/i.test(href) ? `[${t}](${mdUrl(href)})` : t; }
      case 'STRONG': case 'B': { const t = kids().trim(); return t ? `**${t}**` : ''; }
      case 'EM': case 'I': { const t = kids().trim(); return t ? `*${t}*` : ''; }
      case 'CODE': case 'KBD': return codeSpan(L.textOf(snap, n.id));
      default: return kids();
    }
  }

  function listMd(snap, n, out, depth) {
    let i = 0;
    for (const c of n.children) {
      const li = snap.nodes[c];
      if (li.tag !== 'LI' || pruned(li)) continue;
      let text = '';
      const nested = [];
      for (const p of li.parts) {
        if (typeof p === 'string') { text += esc(p); continue; }
        const ch = snap.nodes[p];
        if (ch.tag === 'UL' || ch.tag === 'OL') listMd(snap, ch, nested, depth + 1);
        else if (pruned(ch)) continue;
        else if (L.BLOCK.has(ch.tag) && !/^H[1-6]$/.test(ch.tag) && ch.tag !== 'P' && ch.tag !== 'DIV' && ch.tag !== 'SPAN') text += ' ' + inlineMd(snap, { ...ch, tag: 'SPAN' }) + ' ';
        else text += ' ' + inlineMd(snap, { ...ch, tag: ch.tag === 'DIV' || ch.tag === 'P' || /^H[1-6]$/.test(ch.tag) ? 'SPAN' : ch.tag }) + ' ';
      }
      const bullet = n.tag === 'OL' ? `${++i}. ` : '- ';
      out.push('  '.repeat(depth) + bullet + text.replace(/\s+/g, ' ').trim());
      out.push(...nested);
    }
  }

  function blockMd(snap, n, out, listDepth = 0) {
    if (pruned(n)) return;
    const push = (s) => { s = s.replace(/[ \t]+\n/g, '\n').trim(); if (s) out.push(s); };
    const tag = n.tag;
    if (/^H[1-6]$/.test(tag)) { const t = inlineMd(snap, { ...n, tag: 'SPAN' }).trim(); return t ? push('#'.repeat(+tag[1]) + ' ' + t) : undefined; }
    if (tag === 'P' || tag === 'FIGCAPTION') return push(inlineMd(snap, { ...n, tag: 'SPAN' }));
    if (tag === 'PRE') { const text = L.rawTextOf(snap, n.id), f = fence(text); return push(f + fenceLang(n) + '\n' + text + '\n' + f); }
    if (tag === 'HR') return push('---');
    if (tag === 'BLOCKQUOTE') { const sub = []; blockMd(snap, { ...n, tag: 'DIV' }, sub, listDepth); return push(sub.join('\n\n').split('\n').map((l) => '> ' + l).join('\n')); }
    if (tag === 'UL' || tag === 'OL') { const lines = []; listMd(snap, n, lines, listDepth); return lines.length ? out.push(lines.join('\n')) : undefined; }
    if (tag === 'TABLE' || n.role === 'grid') { const t = L.extractTable(snap, n); return push(mdTable(t.headers, t.rows, t.links)); }
    // generic container: group consecutive inline content into paragraphs
    let buf = '';
    const flush = () => { push(buf); buf = ''; };
    for (const p of n.parts) {
      if (typeof p === 'string') { buf += esc(p); continue; }
      const c = snap.nodes[p];
      if (INLINE.has(c.tag)) buf += inlineMd(snap, c);
      else { flush(); blockMd(snap, c, out, listDepth); }
    }
    flush();
  }

  function mdTable(headers, rows, links) {
    const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const h = headers.length ? headers : (rows[0] || []).map((_, i) => `Column ${i + 1}`);
    const body = rows.map((r, ri) => '| ' + h.map((_, i) => {
      const href = links && links[ri] && links[ri][i], txt = String(r[i] ?? '');
      return href && txt ? `[${cell(txt).replace(/([\[\]])/g, '\\$1')}](${mdUrl(href)})` : cell(txt);
    }).join(' | ') + ' |');
    return ['| ' + h.map(cell).join(' | ') + ' |', '| ' + h.map(() => '---').join(' | ') + ' |', ...body].join('\n');
  }

  function toMarkdown(snap, id) {
    const n = snap.nodes[id], prev = [ROOT, BASE];
    ROOT = id; BASE = n.bp;
    try { const out = []; blockMd(snap, n, out); return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim(); } finally { [ROOT, BASE] = prev; }
  }
  L.toMarkdown = toMarkdown;

  const formulaRisk = (s) => { if (/^[=@\t\r]/.test(s)) return true; const t = s.replace(/^\s+/, ''); return /^[=@]|^\+.*[+*/^&]|^\+[A-Za-z(]|^-.*[+*/^&]|^-[A-Za-z(\s]/.test(t); };
  const csvCell = (v) => { let s = v == null ? '' : String(v); if (formulaRisk(s)) s = "'" + s; return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const toCsv = (headers, rows) => [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  L.toCsv = toCsv;
  const cellText = (v) => (v == null ? '' : Array.isArray(v) ? v.join('; ') : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const tokens = (s) => Math.ceil(s.length / 4);

  /** Structured data for an inspect result (point-selected + pattern). */
  function dataForInspect(result) {
    const snap = L.inspect.snapshot(), n = snap.nodes[result.nodeId];
    if (!n) throw new Error('The selected element is no longer in the page snapshot');
    if (result.kind === 'article') {
      const h = L.articleHints(snap, n, { scopeOnly: !result.page }), body = toMarkdown(snap, n.id);
      return { kind: 'article', url: snap.url, title: h.title, author: h.author, publishedAt: h.publishedAt, image: h.image, headings: h.headings, wordCount: h.wordCount, markdown: body };
    }
    if (result.kind === 'table') { const t = L.extractTable(snap, n); return { kind: 'table', url: snap.url, headers: t.headers, rows: t.rows, links: t.hasLinks ? t.links : undefined }; }
    if (result.kind === 'record_list') {
      const items = result.itemIds.map((id) => L.extractRecordItem(snap, id));
      return { kind: 'record_list', url: snap.url, flavor: result.flavor, count: items.length, items };
    }
    if (result.kind === 'chat') {
      return { kind: 'chat', url: snap.url, count: result.count, messages: result.messages };
    }
    if (result.kind === 'contact') {
      return { kind: 'contact', url: snap.url, name: result.name, emails: result.emails, phones: result.phones, addresses: result.addresses, links: result.links, text: result.text };
    }
    if (result.kind === 'product') {
      const { kind, nodeId, pattern, label, ...fields } = result;
      return { kind, url: snap.url, ...fields };
    }
    return { kind: 'text', url: snap.url, label: result.label, text: L.textOf(snap, n.id) };
  }

  L.registerFormat('json', { label: 'JSON', mime: 'application/json', ext: 'json', render: (d) => JSON.stringify(d, null, 2) });
  L.registerFormat('csv', {
    label: 'CSV', mime: 'text/csv', ext: 'csv',
    render(d) {
      if (d.kind === 'table') return toCsv(d.headers, d.rows);
      if (d.kind === 'records') return toCsv(d.columns, d.records.map((r) => d.columns.map((c) => cellText(r[c]))));
      if (d.kind === 'record_list') {
        const pref = ['title', 'url', 'price', 'date', 'image', 'snippet', 'text'], seen = new Set(d.items.flatMap((i) => Object.keys(i)));
        const cols = [...pref.filter((c) => seen.has(c)), ...[...seen].filter((c) => !pref.includes(c))];
        return toCsv(cols, d.items.map((i) => cols.map((c) => i[c] ?? '')));
      }
      if (d.kind === 'chat') return toCsv(['role', 'text'], d.messages.map((m) => [m.role, m.text]));
      if (d.kind === 'contact') return toCsv(['name', 'emails', 'phones', 'addresses', 'links', 'text'], [[
        d.name || '', d.emails.join('; '), d.phones.join('; '), d.addresses.join('; '), d.links.map((l) => l.url).join('; '), d.text,
      ]]);
      if (d.kind === 'text') return toCsv(['text'], [[d.text]]);
      if (d.kind === 'product') { const keys = Object.keys(d).filter((k) => k !== 'kind'); return toCsv(keys, [keys.map((k) => d[k])]); }
      return toCsv(['title', 'author', 'publishedAt', 'url', 'wordCount', 'markdown'], [[d.title, d.author, d.publishedAt, d.url, d.wordCount, d.markdown]]);
    },
  });
  L.registerFormat('markdown', {
    label: 'Markdown', mime: 'text/markdown', ext: 'md',
    render(d) {
      if (d.kind === 'text') return d.text;
      if (d.kind === 'product') return [`# ${d.name}`, ...Object.entries(d).filter(([k, v]) => v && !['kind', 'name'].includes(k)).map(([k, v]) => `- **${k}:** ${v}`)].join('\n');
      if (d.kind === 'chat') return d.messages.map((m) => `**${m.role}:**\n\n${m.markdown || m.text}`).join('\n\n');
      if (d.kind === 'contact') {
        const lines = [];
        if (d.name) lines.push(`# ${d.name}`);
        if (d.emails.length) lines.push(d.emails.join(' · '));
        if (d.phones.length) lines.push(d.phones.join(' · '));
        for (const a of d.addresses) lines.push(a);
        const links = d.links.filter((l) => !/^mailto:|^tel:/i.test(l.url));
        if (links.length) lines.push(links.map((l) => `[${l.text || l.url}](${l.url})`).join(' · '));
        if (d.text) lines.push(d.text);
        return lines.join('\n\n');
      }
      if (d.kind === 'table') return mdTable(d.headers, d.rows, d.links);
      if (d.kind === 'records') return mdTable(d.columns, d.records.map((r) => d.columns.map((c) => cellText(r[c]))));
      if (d.kind === 'record_list') {
        const cols = ['title', 'price', 'date', 'url', 'snippet', 'image'].filter((c) => d.items.some((i) => i[c]));
        return cols.length ? mdTable(cols, d.items.map((i) => cols.map((c) => i[c] || ''))) : d.items.map((i) => '- ' + (i.text || i.snippet || '')).join('\n');
      }
      const md = d.markdown, meta = [d.author, d.publishedAt].filter(Boolean).filter((x) => !md.includes(x));
      const metaLine = meta.length ? `*${meta.join(' · ')}*` : '';
      if (/^#\s/.test(md)) { const i = md.indexOf('\n\n'); return metaLine && i > 0 ? md.slice(0, i) + '\n\n' + metaLine + md.slice(i) : md; }
      return (d.title ? `# ${d.title}\n\n` : '') + (metaLine ? metaLine + '\n\n' : '') + md;
    },
  });

  L.output = {
    /** Re-render already extracted data in another format (no page snapshot needed). */
    renderData(data, pattern, formatId) {
      const fmt = L.formats[formatId];
      if (!fmt) throw new Error('Unknown format ' + formatId);
      const text = fmt.render(data);
      let host = 'page';
      try { host = new URL(data.url).hostname.replace(/[^\w.-]+/g, '_'); } catch (_) {}
      return { text, mime: fmt.mime, filename: `${host}-${pattern}.${fmt.ext}`, chars: text.length, tokenEstimate: tokens(text), tokenEstimateNote: 'estimate (chars/4)', data, kind: data.kind };
    },
    renderInspectResult(result, formatId) {
      const snap = L.inspect.snapshot();
      if (!result || !snap) throw new Error('No inspect result yet');
      const fmt = L.formats[formatId];
      if (!fmt) throw new Error('Unknown format ' + formatId);
      const data = dataForInspect(result);
      const text = fmt.render(data);
      let host = 'page';
      try { host = new URL(snap.url).hostname; } catch (_) {}
      host = host.replace(/[^\w.-]+/g, '_') || 'page';
      return { text, mime: fmt.mime, filename: `${host}-${result.pattern}.${fmt.ext}`, chars: text.length, tokenEstimate: tokens(text), tokenEstimateNote: 'estimate (chars/4)', data, kind: data.kind };
    },
    /** Render a recipe run ({name, columns, records, url, diagnostics}) in any registered format. */
    renderRecords(run, formatId) {
      const fmt = L.formats[formatId];
      if (!fmt) throw new Error('Unknown format ' + formatId);
      const data = { kind: 'records', url: run.url || '', name: run.name || 'recipe', count: run.records.length, columns: run.columns, records: run.records };
      const text = fmt.render(data);
      let host = 'page';
      try { host = new URL(run.url).hostname; } catch (_) {}
      const base = String(run.name || 'recipe').toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'recipe';
      return { text, mime: fmt.mime, filename: `${host.replace(/[^\w.-]+/g, '_') || 'page'}-${base}.${fmt.ext}`, chars: text.length, tokenEstimate: tokens(text), tokenEstimateNote: 'estimate (chars/4)', data, kind: 'records' };
    },
    renderInspectResults(formatId, provided) {
      const results = Array.isArray(provided) ? provided : (L.inspect.detectedResults ? L.inspect.detectedResults() : []);
      if (!results.length) return { items: [] };
      if (!L.formats[formatId]) throw new Error('Unknown format ' + formatId);
      return {
        items: results.map((item) => {
          if (!item.ok) return { pattern: item.pattern, label: item.label, summary: item.summary, ok: false, reason: item.reason, rendered: null, kind: item.kind };
          try {
            const rendered = this.renderInspectResult(item.result, formatId);
            return {
              pattern: item.pattern, label: item.label, summary: item.summary, ok: true, reason: item.reason,
              rendered,
              kind: rendered.kind || item.kind,
            };
          } catch (e) {
            return { pattern: item.pattern, label: item.label, summary: item.summary, ok: false, reason: e.message, rendered: null };
          }
        }),
      };
    },
    formats: () => Object.entries(L.formats).map(([id, f]) => ({ id, label: f.label })),
  };
})();



