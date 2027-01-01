/* Recipe engine (layer 3). One format, one executor:
 *   scope (locator set + fingerprint) → item rule → fields (+transforms) → collect → validate/health.
 * Auto-detection produces DRAFT recipes; the Teach UI edits them; replay executes them. All DOM work happens
 * on the LIVE page relative to the scope element, so a recipe never depends on a snapshot or on node ids.
 * The engine only reads the page; the one exception is the opt-in collect strategies (scroll / load more /
 * paginate), which act on the page only while a user-started run is in progress. */
(() => {
  const L = globalThis.Lasso, u = L.util;
  if (!L || !L.inspect) return;

  const LIMITS = { fields: 40, transforms: 8, selector: 400, maxItems: 20000, name: 80, locators: 6, skip: 12 };
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK']);
  const KEY_ATTRS = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'data-automation-id', 'itemprop', 'role', 'aria-label', 'name'];
  const STATEY = /^(active|selected|open|opened|closed|hover|focus|focused|current|show|shown|hide|hidden|visible|disabled|checked|expanded|collapsed|loading|loaded|is-.+|has-.+|js-.+|ng-.+|v-.+)$/i;
  const UTIL_RE = /^(?:[a-z0-9-]+:)*-?(?:m[trblxy]?|p[trblxy]?|w|h|gap|space-[xy]|text|bg|border|rounded|font|flex|grid|items|justify|self|min-w|max-w|min-h|max-h|top|left|right|bottom|inset|z|opacity|shadow|overflow|leading|tracking|col|row|order|basis|grow|shrink|transition|duration|ease|cursor|select|pointer-events|whitespace|break|line-clamp|ring|outline|fill|stroke|object|aspect|sr|hidden|block|inline|relative|absolute|fixed|sticky|truncate|underline|uppercase|lowercase|capitalize|italic|container)(?:-.*)?$/;

  // ───────────────────────── DOM helpers ─────────────────────────
  const cssEsc = (s) => (globalThis.CSS && typeof CSS.escape === 'function' ? CSS.escape(s) : String(s).replace(/[^\w-]/g, (c) => '\\' + c));
  const attrEsc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const tagOf = (el) => el.tagName.toLowerCase();
  const clamp = u.clamp;
  const qsa = (root, sel) => { try { return [...root.querySelectorAll(sel)]; } catch (_) { return []; } };
  const qs1 = (root, sel) => { try { return root.querySelector(sel); } catch (_) { return null; } };
  const matches = (el, sel) => { try { return el.matches(sel); } catch (_) { return false; } };
  const validSel = (s) => { if (typeof s !== 'string' || !s || s.length > LIMITS.selector) return false; try { document.createDocumentFragment().querySelector(s); return true; } catch (_) { return false; } };

  function isHidden(el) {
    if (el.hidden) return true;
    if (typeof el.checkVisibility === 'function') return !el.checkVisibility({ checkVisibilityCSS: true });
    try { const cs = getComputedStyle(el); return cs.display === 'none' || cs.visibility === 'hidden'; } catch (_) { return false; }
  }
  function textOf(el, mode) {
    const t = typeof el.innerText === 'string' ? el.innerText : (el.textContent || '');
    if (mode === 'lines') return t.split(/\r?\n/).map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim()).filter(Boolean).join('\n');
    return t.replace(/\s+/g, ' ').trim();
  }
  const ownText = (el) => { let s = ''; for (const c of el.childNodes) if (c.nodeType === 3) s += c.nodeValue; return s.replace(/\s+/g, ' ').trim(); };
  const textLen = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().length;
  const depthOf = (el) => { let d = 0; for (let e = el; e && e.parentElement; e = e.parentElement) d++; return d; };
  const abs = (v, el) => { try { return new URL(v, (el && el.baseURI) || document.baseURI).href; } catch (_) { return v; } };

  /** Outermost elements only (document order): nested matches inside an already accepted element are dropped. */
  function outermost(list) {
    const out = []; let last = null;
    for (const e of list) { if (last && last.contains(e)) continue; out.push(e); last = e; }
    return out;
  }

  // ───────────────────────── class / selector building ─────────────────────────
  function classesFor(el, o = {}) {
    const all = [...(el.classList || [])].filter((c) => c && c.length <= 40 && !u.isHashy(c) && !STATEY.test(c) && !/\d{3,}/.test(c));
    const strong = all.filter((c) => !UTIL_RE.test(c));
    return o.allowUtil ? [...strong, ...all.filter((c) => UTIL_RE.test(c))] : strong;
  }
  function selfSel(el, o = {}) {
    let s = tagOf(el);
    const id = el.getAttribute('id');
    if (o.useId !== false && id && /^[A-Za-z][\w-]*$/.test(id) && !u.isHashy(id) && !/\d{3,}/.test(id)) return s + '#' + cssEsc(id);
    if (o.attrs !== false) for (const a of KEY_ATTRS) {
      const v = el.getAttribute(a);
      if (v && v.length <= 60 && !/\d{4,}/.test(v)) { s += `[${a}="${attrEsc(v)}"]`; if (!o.allAttrs) break; }
    }
    if (o.classes !== false) for (const c of classesFor(el, o).slice(0, o.maxClasses || 3)) s += '.' + cssEsc(c);
    return s;
  }
  function pathSel(el, root) {
    const steps = [];
    for (let cur = el; cur && cur !== root && cur.parentElement; cur = cur.parentElement) {
      let step = tagOf(cur);
      const sibs = [...cur.parentElement.children].filter((c) => c.tagName === cur.tagName);
      if (sibs.length > 1) step += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
      steps.unshift(step);
    }
    const head = root === document.body || root === document.documentElement || root === document ? 'body > ' : ':scope > ';
    return steps.length ? head + steps.join(' > ') : (root === document.body ? 'body' : ':scope');
  }
  /** A selector for `el` that is unique inside `root`: attributes → classes → ancestor chain → positional path. */
  function relSel(el, root) {
    if (el === root) return ':scope';
    const unique = (sel) => { const m = qsa(root, sel); return m.length === 1 && m[0] === el; };
    for (const v of [{ classes: false }, {}, { allowUtil: true, maxClasses: 2 }, { allAttrs: true, allowUtil: true }]) {
      const s = selfSel(el, v); if (unique(s)) return s;
    }
    for (let depth = 1; depth <= 5; depth++) {
      const steps = []; let cur = el, ok = true;
      for (let i = 0; i <= depth; i++) {
        if (!cur || cur === root) { ok = false; break; }
        steps.unshift(selfSel(cur, { allowUtil: true, maxClasses: 2 })); cur = cur.parentElement;
      }
      if (!ok) break;
      const s = steps.join(' > ');
      if (unique(s)) return s;
    }
    return pathSel(el, root);
  }
  const shapeKey = (el, d = 2) => (d === 0 || !el.children.length ? el.tagName : el.tagName + '[' + [...el.children].slice(0, 6).map((c) => shapeKey(c, d - 1)).join(',') + ']');

  // ───────────────────────── scope: locator set, fingerprint, re-anchoring ─────────────────────────
  function scopeLocators(el) {
    if (el === document.body) return [{ by: 'path', sel: 'body' }];
    const out = [], uniq = (sel) => { const m = qsa(document, sel); return m.length === 1 && m[0] === el; };
    const add = (by, sel) => { if (sel && sel.length <= LIMITS.selector && !out.some((o) => o.sel === sel)) out.push({ by, sel }); };
    const id = el.getAttribute('id');
    if (id && /^[A-Za-z][\w-]*$/.test(id) && !u.isHashy(id) && !/\d{3,}/.test(id) && uniq('#' + cssEsc(id))) add('id', '#' + cssEsc(id));
    for (const a of KEY_ATTRS) {
      const v = el.getAttribute(a);
      if (v && v.length <= 60 && !/\d{4,}/.test(v)) { const s = tagOf(el) + `[${a}="${attrEsc(v)}"]`; if (uniq(s)) add('attr', s); }
    }
    for (const v of [{}, { allowUtil: true, maxClasses: 2 }]) {
      const s = selfSel(el, { ...v, attrs: false, useId: false });
      if (s !== tagOf(el) && uniq(s)) { add('class', s); break; }
    }
    const rel = relSel(el, document.body);
    if (rel && !rel.startsWith(':scope') && uniq(rel)) add('path', rel);
    add('path', pathSel(el, document.body));
    return out.slice(0, LIMITS.locators);
  }
  function fingerprint(el) {
    return { tag: tagOf(el), role: el.getAttribute('role') || '', label: (el.getAttribute('aria-label') || '').slice(0, 60), classes: classesFor(el, { allowUtil: false }).slice(0, 6), depth: depthOf(el), children: el.children.length };
  }
  const jaccard = (a, b) => { if (!a.length && !b.length) return 1; const A = new Set(a); let i = 0; for (const x of new Set(b)) if (A.has(x)) i++; return i / (A.size + new Set(b).size - i || 1); };
  function similarity(fp, el) {
    const f = fingerprint(el);
    return .3 * (fp.label && fp.label === f.label ? 1 : fp.label ? 0 : .5) + .25 * jaccard(fp.classes || [], f.classes) + .15 * (fp.role === f.role ? 1 : 0) +
      .15 * (1 - Math.min(1, Math.abs((fp.depth || 0) - f.depth) / 6)) + .15 * (1 - Math.min(1, Math.abs((fp.children || 0) - f.children) / Math.max(4, fp.children || 4)));
  }
  function resolveScope(scope, item) {
    if (!scope) return null;
    const locs = scope.locators || [];
    let ambiguous = null;
    for (let i = 0; i < locs.length; i++) {
      const list = qsa(document, locs[i].sel);
      if (list.length === 1) return { el: list[0], via: i, how: locs[i].by, score: 1 };
      if (list.length > 1 && !ambiguous) ambiguous = { list, via: i, how: locs[i].by };
    }
    if (ambiguous) {   // prefer the candidate that actually holds items, then the most similar one
      let best = null;
      for (const el of ambiguous.list) {
        const n = item ? findItems(item, el).length : 1;
        const sc = (n > 0 ? 1 : 0) + (scope.fingerprint ? similarity(scope.fingerprint, el) : 0);
        if (!best || sc > best.sc) best = { el, sc };
      }
      if (best) return { el: best.el, via: ambiguous.via, how: ambiguous.how, score: .8, ambiguous: true };
    }
    // Re-anchor: any element of the same tag that yields items and looks like the old scope.
    const fp = scope.fingerprint;
    if (fp && item) {
      let best = null, holders = 0;
      for (const el of qsa(document, fp.tag).slice(0, 3000)) {
        if (isHidden(el) || !findItems(item, el).length) continue;
        holders++;
        const sc = similarity(fp, el);
        if (!best || sc > best.sc) best = { el, sc };
      }
      // Several look-alikes need real similarity; if exactly one element of that tag still yields the items, that is evidence too.
      if (best && best.sc >= (holders === 1 ? .25 : .5)) return { el: best.el, via: -1, how: 'reanchor', score: u.round2(best.sc) };
    }
    return null;
  }

  // ───────────────────────── items ─────────────────────────
  function findItems(item, scope) {
    const skip = item.skip || [];
    const skipped = (e) => skip.some((s) => matches(e, s));
    const ctxDefs = (item.context || []).filter((c) => c && c.from);
    const headerOf = (e) => ctxDefs.find((c) => matches(e, c.from));
    let items = [];
    if (item.mode === 'runs') {
      const parents = item.parent ? qsa(scope, item.parent) : [scope];
      for (const parent of parents) {
        let cur = null;
        for (const kid of parent.children) {
          if (SKIP_TAGS.has(kid.tagName.toUpperCase()) || isHidden(kid)) continue;
          if (headerOf(kid)) { cur = null; items.push({ header: kid, def: headerOf(kid) }); continue; }
          if (skipped(kid)) continue;
          if (item.start && matches(kid, item.start)) { cur = { els: [kid] }; items.push(cur); } else if (cur) cur.els.push(kid);
        }
      }
    } else {
      const list = outermost(qsa(scope, item.match || '')).filter((e) => e !== scope && !skipped(e) && !isHidden(e));
      items = list.map((e) => ({ els: [e] }));
    }
    // context (sticky) headers: document order, applies to the items that follow
    if (ctxDefs.length) {
      const itemElList = items.filter((i) => i.els).flatMap((i) => i.els);
      const headers = [];
      for (const d of ctxDefs) for (const h of qsa(scope, d.from)) if (!isHidden(h) && !itemElList.some((e) => e.contains(h))) headers.push({ header: h, def: d });
      for (const i of items) if (i.header && !headers.some((h) => h.header === i.header)) headers.push(i);
      const seq = [...items.filter((i) => i.els), ...headers];
      seq.sort((a, b) => { const x = a.els ? a.els[0] : a.header, y = b.els ? b.els[0] : b.header; const p = x.compareDocumentPosition(y); return p & 4 ? -1 : p & 2 ? 1 : 0; });
      const cur = {};
      for (const s of seq) { if (s.header) cur[s.def.name || 'group'] = textOf(s.header); else s.ctx = { ...cur }; }
    }
    return items.filter((i) => i.els);
  }
  const queryItem = (els, sel) => {
    if (sel === ':scope') return els[0] || null;
    for (const e of els) { if (matches(e, sel)) return e; const q = qs1(e, sel); if (q) return q; }
    return null;
  };
  const queryItemAll = (els, sel) => { const out = []; for (const e of els) { if (matches(e, sel)) out.push(e); for (const q of qsa(e, sel)) out.push(q); } return out; };

  // ───────────────────────── value reading + transforms ─────────────────────────
  function readSrc(el, src) {
    switch (src) {
      case 'text': return textOf(el);
      case 'lines': return textOf(el, 'lines');
      case 'ownText': return ownText(el);
      case 'href': { const a = el.matches && el.matches('a[href]') ? el : (el.closest && el.closest('a[href]')) || qs1(el, 'a[href]'); const v = a ? a.getAttribute('href') || '' : ''; return v && !/^\s*javascript:/i.test(v) ? abs(v, a) : ''; }
      case 'src': { const im = el.tagName === 'IMG' ? el : qs1(el, 'img'); if (im) return u.imageSrc(im); const v = el.getAttribute('src') || ''; return v ? abs(v, el) : ''; }
      case 'datetime': { const t = el.matches('time') ? el : qs1(el, 'time'); return (t && t.getAttribute('datetime')) || el.getAttribute('datetime') || textOf(el); }
      case 'value': return el.value != null ? String(el.value) : el.getAttribute('value') || '';
      default: return src.startsWith('attr:') ? el.getAttribute(src.slice(5)) || '' : '';
    }
  }
  const DIGITS = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9', '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };
  const latin = (s) => String(s).replace(/[٠-٩۰-۹]/g, (d) => DIGITS[d]);
  function parseNumber(s, decimal) {
    const m = latin(s).match(/-?\d[\d\s.,'’\u00a0]*/);
    if (!m) return null;
    let t = m[0].trim().replace(/[\s'’\u00a0]/g, '');
    const dot = t.lastIndexOf('.'), com = t.lastIndexOf(',');
    // One separator followed by three digits is ambiguous: an explicit setting wins, then the currency.
    const dotGroups = decimal === ',' || (!decimal && /(?:\bDHS?\b|\bMAD\b|€|درهم)/i.test(String(s)));
    if (decimal === '.') t = t.replace(/,/g, '');
    else if (decimal === ',') t = t.replace(/\./g, '').replace(',', '.');
    else if (/^-?0[.,]/.test(t)) t = t.replace(',', '.');
    else if (dot > -1 && com > -1) { const dec = dot > com ? '.' : ',', th = dec === '.' ? ',' : '.'; t = t.split(th).join('').replace(dec, '.'); }
    else if (com > -1) { const p = t.split(','); t = p.length === 2 && p[1].length <= 2 ? p[0] + '.' + p[1] : p.join(''); }
    else if (dot > -1) { const p = t.split('.'); if (p.length > 2 || (dotGroups && p[1].length === 3)) t = p.join(''); }
    t = t.replace(/[.,]+$/, '');
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  const MONTHS = { jan: 1, january: 1, janvier: 1, janv: 1, feb: 2, february: 2, fevrier: 2, février: 2, fév: 2, fevr: 2, mar: 3, march: 3, mars: 3, apr: 4, april: 4, avril: 4, avr: 4, may: 5, mai: 5, jun: 6, june: 6, juin: 6, jul: 7, july: 7, juillet: 7, juil: 7, aug: 8, august: 8, août: 8, aout: 8, sep: 9, sept: 9, september: 9, septembre: 9, oct: 10, october: 10, octobre: 10, nov: 11, november: 11, novembre: 11, dec: 12, december: 12, décembre: 12, decembre: 12, déc: 12 };
  const pad2 = (n) => String(n).padStart(2, '0');
  const realDate = (y, mo, d) => { const x = new Date(Date.UTC(+y, mo - 1, +d)); return x.getUTCMonth() === mo - 1 && x.getUTCDate() === +d ? `${y}-${pad2(mo)}-${pad2(d)}` : null; };
  function parseDate(s, order) {
    const t = latin(String(s)).trim();
    let m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = t.match(/\b(\d{1,2})(?:er)?\s+([A-Za-zÀ-ÿ.]+)\s+(\d{4})\b/i);
    if (m && MONTHS[m[2].toLowerCase().replace('.', '')]) return realDate(m[3], MONTHS[m[2].toLowerCase().replace('.', '')], m[1]);
    m = t.match(/\b([A-Za-zÀ-ÿ.]+)\s+(\d{1,2}),?\s+(\d{4})\b/);
    if (m && MONTHS[m[1].toLowerCase().replace('.', '')]) return realDate(m[3], MONTHS[m[1].toLowerCase().replace('.', '')], m[2]);
    m = t.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/);
    if (m) {
      let a = +m[1], b = +m[2], y = +m[3]; if (y < 100) y += 2000;
      const [d, mo] = order === 'mdy' ? [b, a] : [a, b];
      if (mo >= 1 && mo <= 12 && d >= 1) return realDate(y, mo, d);
    }
    return null;
  }
  /** Reject patterns that are obviously catastrophic (nested quantifiers) and absurdly long. */
  /** (a|a)* and (a|ab)+ backtrack exponentially: refuse repeated groups whose alternatives share a prefix. */
  function overlappingRepeat(pattern) {
    for (const m of pattern.matchAll(/\((?:\?:)?([^()]*\|[^()]*)\)\s*(?:[+*]|\{\d+,)/g)) {
      const alts = m[1].split('|');
      if (alts.some((a, i) => alts.some((b, j) => i !== j && b.startsWith(a)))) return true;
    }
    return false;
  }
  /** A repeated group must not contain a variable quantifier, a wildcard/class alternation, or a group that does. */
  function riskyRepeat(pattern) {
    const variable = (s) => /^(?:[*+?]|\{\d+,\d*\})/.test(s), repeats = (s) => /^(?:[*+]|\{\d+,\d*\}|\{(?:[2-9]|\d\d)\})/.test(s);
    const stack = [{ vary: false, alt: false, wild: false }];
    let unbounded = 0, inClass = false;
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i], top = stack[stack.length - 1];
      if (c === '\\') { top.wild = true; i++; }
      else if (inClass) { if (c === ']') inClass = false; continue; }
      else if (c === '[') { inClass = true; top.wild = true; continue; }
      else if (c === '(') { stack.push({ vary: false, alt: false, wild: false }); if (pattern[i + 1] === '?') i++; continue; }
      else if (c === ')' && stack.length > 1) {
        const g = stack.pop(), parent = stack[stack.length - 1];
        if (repeats(pattern.slice(i + 1)) && (g.vary || (g.alt && g.wild))) return true;
        parent.vary = parent.vary || g.vary; parent.alt = parent.alt || g.alt; parent.wild = parent.wild || g.wild;
      } else if (c === '|') { top.alt = true; continue; }
      else if (c === '.') top.wild = true;
      const next = pattern.slice(i + 1);
      if (variable(next)) stack[stack.length - 1].vary = true;
      if (/^(?:[*+]|\{\d+,\})/.test(next)) unbounded++;
    }
    return unbounded > 3;
  }
  function safeRegex(pattern, flags) {
    if (typeof pattern !== 'string' || pattern.length > 200) throw new Error('regex too long');
    if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern) || /\([^)]*\|[^)]*\)\s*[+*]\s*[+*]/.test(pattern)) throw new Error('regex looks unsafe (nested quantifiers)');
    if (riskyRepeat(pattern)) throw new Error('regex looks unsafe (repeated or too many open-ended quantifiers)');
    if (overlappingRepeat(pattern)) throw new Error('regex looks unsafe (overlapping alternatives)');
    return new RegExp(pattern, String(flags || '').replace(/[^gimsuy]/g, '').replace(/g/g, ''));
  }
  const NOARG = new Set(['trim', 'collapse', 'lower', 'upper', 'absoluteUrl', 'number', 'int', 'date', 'title', 'first', 'last', 'count', 'strip']);
  function applyTransform(v, t, ctx) {
    if (Array.isArray(v)) return v.map((x) => applyTransform(x, t, ctx));
    if (v == null) return v;
    const type = t.type;
    let s = typeof v === 'string' ? v : String(v);
    if (s.length > 20000) s = s.slice(0, 20000);
    switch (type) {
      case 'trim': return s.trim();
      case 'collapse': return s.replace(/\s+/g, ' ').trim();
      case 'strip': return s.replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
      case 'lower': return s.toLowerCase();
      case 'upper': return s.toUpperCase();
      case 'title': return s.toLowerCase().replace(/(^|\s)(\S)/g, (_, a, b) => a + b.toUpperCase());
      case 'absoluteUrl': return s ? abs(s) : s;
      case 'number': { const n = parseNumber(s, t.decimal); if (n === null) { if (s.trim()) ctx.invalid.number = (ctx.invalid.number || 0) + 1; return s.trim() ? s : ''; } return n; }
      case 'int': { const n = parseNumber(s, t.decimal); return n === null ? '' : Math.trunc(n); }
      case 'date': { const d = parseDate(s, t.order); if (d === null) { if (s.trim()) ctx.invalid.date = (ctx.invalid.date || 0) + 1; return s; } return d; }
      case 'regex': {
        const re = safeRegex(t.pattern, (t.flags || '') + (t.all ? 'g' : ''));
        if (t.all) { const all = [...s.matchAll(new RegExp(re.source, re.flags + 'g'))].map((m) => m[t.group == null ? (m.length > 1 ? 1 : 0) : t.group]); return all; }
        const m = s.match(re);
        if (!m) return t.keep ? s : '';
        return m[t.group == null ? (m.length > 1 ? 1 : 0) : t.group] || '';
      }
      case 'replace': return t.regex ? s.replace(new RegExp(safeRegex(t.from, t.flags).source, (t.flags || '').replace(/[^gimsuy]/g, '') + (/g/.test(t.flags || '') ? '' : 'g')), t.to || '') : s.split(t.from).join(t.to || '');
      case 'prefix': return s ? (t.value || '') + s : s;
      case 'suffix': return s ? s + (t.value || '') : s;
      case 'split': return s.split(t.sep == null ? ',' : t.sep).map((x) => x.trim()).filter(Boolean);
      case 'default': return s === '' ? (t.value == null ? '' : t.value) : s;
      default: return v;
    }
  }
  function applyTransforms(v, list, ctx) {
    let cur = v;
    for (const t of list || []) {
      if (t.type === 'join') { cur = Array.isArray(cur) ? cur.join(t.sep == null ? '; ' : t.sep) : cur; continue; }
      if (t.type === 'first') { cur = Array.isArray(cur) ? cur[0] ?? '' : cur; continue; }
      if (t.type === 'last') { cur = Array.isArray(cur) ? cur[cur.length - 1] ?? '' : cur; continue; }
      if (t.type === 'count') { cur = Array.isArray(cur) ? cur.length : cur === '' || cur == null ? 0 : 1; continue; }
      try { cur = applyTransform(cur, t, ctx); } catch (e) { ctx.errors.add(String((e && e.message) || e)); }
    }
    return cur;
  }

  // ───────────────────────── recipe validation / normalisation ─────────────────────────
  const SRC_OK = (s) => ['text', 'lines', 'ownText', 'href', 'src', 'datetime', 'value'].includes(s) || /^attr:[A-Za-z_:][\w:.-]{0,60}$/.test(s);
  const uniqueName = (name, used) => {
    let base = String(name || 'field').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'field';
    if (!/^[a-z]/.test(base)) base = 'f_' + base;
    let n = base, i = 2; while (used.has(n)) n = base + '_' + i++;
    used.add(n); return n;
  };
  function normalizeTransform(t) {
    if (typeof t === 'string') { if (!NOARG.has(t)) throw new Error('Unknown transform: ' + t); return { type: t }; }
    if (!t || typeof t !== 'object' || typeof t.type !== 'string') throw new Error('Bad transform');
    const ok = new Set([...NOARG, 'regex', 'replace', 'prefix', 'suffix', 'split', 'join', 'default']);
    if (!ok.has(t.type)) throw new Error('Unknown transform: ' + t.type);
    const o = { type: t.type };
    if (t.type === 'regex') { safeRegex(t.pattern, t.flags); o.pattern = t.pattern; o.flags = String(t.flags || '').replace(/[^imsu]/g, ''); if (t.group != null) o.group = Math.max(0, Math.min(9, +t.group | 0)); if (t.all) o.all = true; if (t.keep) o.keep = true; }
    if (t.type === 'replace') { o.from = String(t.from == null ? '' : t.from).slice(0, 200); o.to = String(t.to == null ? '' : t.to).slice(0, 200); if (t.regex) { safeRegex(o.from, t.flags); o.regex = true; o.flags = String(t.flags || '').replace(/[^gimsu]/g, ''); } }
    if (t.type === 'prefix' || t.type === 'suffix' || t.type === 'default') o.value = t.value == null ? '' : String(t.value).slice(0, 200);
    if (t.type === 'split' || t.type === 'join') o.sep = t.sep == null ? (t.type === 'split' ? ',' : '; ') : String(t.sep).slice(0, 20);
    if ((t.type === 'number' || t.type === 'int') && (t.decimal === ',' || t.decimal === '.')) o.decimal = t.decimal;
    if (t.type === 'date' && (t.order === 'mdy' || t.order === 'dmy')) o.order = t.order;
    return o;
  }
  function normalize(r, o = {}) {
    if (!r || typeof r !== 'object') throw new Error('Recipe is empty');
    const out = { v: 1, name: String(r.name || 'Untitled recipe').slice(0, LIMITS.name), site: r.site && typeof r.site === 'object' ? { hostname: String(r.site.hostname || '').slice(0, 120), pathPattern: String(r.site.pathPattern || '*').slice(0, 200) } : { hostname: '', pathPattern: '*' } };
    const sc = r.scope || {};
    const locators = (Array.isArray(sc.locators) ? sc.locators : []).filter((l) => l && validSel(l.sel)).slice(0, LIMITS.locators).map((l) => ({ by: String(l.by || 'path').slice(0, 12), sel: l.sel }));
    if (!locators.length) throw new Error('The scope has no valid locator — pick the parent element again');
    out.scope = { locators, fingerprint: sc.fingerprint && typeof sc.fingerprint === 'object' ? sc.fingerprint : null };
    const it = r.item || {};
    const mode = it.mode === 'runs' ? 'runs' : 'selector';
    out.item = { mode, skip: (Array.isArray(it.skip) ? it.skip : []).filter(validSel).slice(0, LIMITS.skip), context: [], key: it.key ? String(it.key).slice(0, 40) : null };
    if (mode === 'selector') { if (!validSel(it.match)) throw new Error('The item selector is invalid or empty'); out.item.match = it.match; }
    else { if (!validSel(it.start)) throw new Error('The item start selector is invalid or empty'); out.item.start = it.start; out.item.parent = it.parent && validSel(it.parent) ? it.parent : ''; }
    const ctxNames = new Set();
    for (const c of Array.isArray(it.context) ? it.context.slice(0, 4) : []) if (c && validSel(c.from)) out.item.context.push({ name: uniqueName(c.name || 'group', ctxNames), from: c.from, applyTo: 'following' });
    const used = new Set(), fields = [];
    for (const f of (Array.isArray(r.fields) ? r.fields : []).slice(0, LIMITS.fields)) {
      if (!f || typeof f !== 'object') continue;
      const nf = { name: uniqueName(f.name, used), src: SRC_OK(f.src) ? f.src : 'text', loc: (Array.isArray(f.loc) ? f.loc : []).filter((s) => s === ':scope' || validSel(s)).slice(0, 3), transforms: [] };
      if (f.from && /^(context\.[a-z][a-z0-9_]*|[a-z][a-z0-9_]*)$/.test(f.from)) nf.from = f.from;
      if (!nf.loc.length && !nf.from) continue;
      if (f.multi) nf.multi = true;
      if (f.required) nf.required = true;
      for (const t of (Array.isArray(f.transforms) ? f.transforms : []).slice(0, LIMITS.transforms)) nf.transforms.push(normalizeTransform(t));
      fields.push(nf);
    }
    if (!fields.length && !o.draft) throw new Error('Add at least one field');
    out.fields = fields;
    const c = r.collect || {}, strat = ['static', 'scroll', 'loadMore', 'paginate'].includes(c.strategy) ? c.strategy : 'static';
    out.collect = { strategy: strat, maxItems: clamp(+c.maxItems || 2000, 1, LIMITS.maxItems), maxRounds: clamp(+c.maxRounds || 60, 1, 500), maxMs: clamp(+c.maxMs || 60000, 2000, 300000), settleMs: clamp(+c.settleMs || 500, 100, 5000), direction: c.direction === 'up' ? 'up' : 'down' };
    if (c.scroller && validSel(c.scroller)) out.collect.scroller = c.scroller;
    if (c.clickSel && validSel(c.clickSel)) out.collect.clickSel = c.clickSel;
    if (!o.draft) if (strat === 'loadMore' || strat === 'paginate') if (!out.collect.clickSel) throw new Error(`"${strat === 'loadMore' ? 'Load more' : 'Next page'}" needs a button selector`);
    out.validate = { required: (r.validate && Array.isArray(r.validate.required) ? r.validate.required : fields.filter((f) => f.required).map((f) => f.name)).filter((n) => used.has(n)), unique: r.validate && used.has(r.validate.unique) ? r.validate.unique : null };
    if (out.item.key && !used.has(out.item.key) && !['href'].includes(out.item.key)) out.item.key = null;
    out.baseline = r.baseline && typeof r.baseline === 'object' ? { itemCount: +r.baseline.itemCount || 0, fieldFill: r.baseline.fieldFill && typeof r.baseline.fieldFill === 'object' ? r.baseline.fieldFill : {}, at: +r.baseline.at || 0 } : null;
    return out;
  }

  // ───────────────────────── extraction ─────────────────────────
  function readField(f, els, ctxVals, rec, ctx) {
    if (f.from) {
      const v = f.from.startsWith('context.') ? ctxVals[f.from.slice(8)] : rec[f.from];
      return applyTransforms(v == null ? '' : v, f.transforms, ctx);
    }
    let fallback = '';
    for (const sel of f.loc) {
      if (f.multi) { const all = queryItemAll(els, sel); if (all.length) return applyTransforms(all.map((e) => readSrc(e, f.src)), f.transforms, ctx); continue; }
      const e = queryItem(els, sel);
      if (!e) continue;
      const v = applyTransforms(readSrc(e, f.src), f.transforms, ctx);
      if (v !== '' && v != null) return v;
      fallback = v;
    }
    return f.multi ? [] : (fallback !== '' ? fallback : applyTransforms('', f.transforms, ctx));   // 'default' etc. still apply when nothing was found
  }
  function extractRecords(recipe, scope, limit) {
    const items = findItems(recipe.item, scope);
    const ctx = { invalid: {}, errors: new Set() };
    const records = [];
    for (const it of items) {
      const rec = {};
      for (const f of recipe.fields) rec[f.name] = readField(f, it.els, it.ctx || {}, rec, ctx);
      records.push({ rec, el: it.els[0] });
      if (limit && records.length >= limit) break;
    }
    return { records, ctx, total: items.length };
  }
  const isContext = (f) => !!f.from && f.from.startsWith('context.');
  const keyOf = (recipe, rec) => JSON.stringify(recipe.fields.filter((f) => !isContext(f)).map((f) => rec[f.name]));
  const isEmpty = (v) => v === '' || v == null || (Array.isArray(v) && !v.length);
  /** True when `next` is `prev` with some empty values filled in (lazy loading). */
  const fills = (prev, next) => Object.keys(prev).some((k) => !isEmpty(prev[k])) &&
    Object.keys(prev).every((k) => isEmpty(prev[k]) || JSON.stringify(prev[k]) === JSON.stringify(next[k]));

  /** Longest common subsequence, weighted so that "same element" beats "same content". Returns [entryIndex, windowIndex]. */
  function align(entries, win, weight) {
    const n = entries.length, m = win.length, pairs = [];
    let head = 0;
    while (head < n && head < m && weight(entries[head], win[head]) === 2) { pairs.push([head, head]); head++; }
    const rows = n - head, cols = m - head;
    if (!rows || !cols || rows * cols > 4e6) return pairs;
    const t = Array.from({ length: rows + 1 }, () => new Int32Array(cols + 1));
    for (let i = rows - 1; i >= 0; i--) for (let j = cols - 1; j >= 0; j--) {
      const w = weight(entries[head + i], win[head + j]);
      t[i][j] = Math.max(t[i + 1][j], t[i][j + 1], w ? t[i + 1][j + 1] + w : 0);
    }
    for (let i = 0, j = 0; i < rows && j < cols;) {
      const w = weight(entries[head + i], win[head + j]);
      if (w && t[i][j] === t[i + 1][j + 1] + w) { pairs.push([head + i, head + j]); i++; j++; }
      else if (t[i + 1][j] >= t[i][j + 1]) i++;
      else j++;
    }
    return pairs;
  }

  /**
   * How many rows the new reading shares with the neighbouring end of what we already have.
   * Scrolling down or loading more: our tail is its head. Scrolling up: our head is its tail.
   */
  function edgeOverlap(list, win, up, same) {
    for (let k = Math.min(list.length, win.length); k > 0; k--) {
      let i = 0;
      while (i < k && same(up ? list[i] : list[list.length - k + i], up ? win[win.length - k + i] : win[i])) i++;
      if (i === k) return k;
    }
    return 0;
  }

  /**
   * Collects successive readings of a list, in page order. Readings are stitched together where they
   * overlap, so equal values are not collapsed. With an explicit dedupe key, the key alone decides
   * what is a repeat.
   */
  function collector(recipe, strategy, direction) {
    const list = [], seenEls = new WeakMap(), keys = new Set();
    const up = strategy === 'scroll' && direction === 'up';
    const ctxNames = recipe.fields.filter(isContext).map((f) => f.name);
    let previous = 0; // size of the previous reading
    const dedupe = (rec) => (recipe.item.key && !isEmpty(rec[recipe.item.key]) ? String(rec[recipe.item.key]) : null);
    const bare = (rec) => Object.fromEntries(Object.entries(rec).filter(([k]) => !ctxNames.includes(k)));
    const same = (e, w) => e.key === w.key || (seenEls.get(w.el) === e && fills(bare(e.rec), w.rec));

    function matches(win) {
      let k = edgeOverlap(list, win, up, same);
      // Pages do not overlap partially: accept only a re-read of the same (or a half-loaded) page.
      if (strategy === 'paginate') { if (k !== win.length && k !== previous) k = 0; }
      const out = new Map();
      if (k) { for (let i = 0; i < k; i++) out.set(up ? win.length - k + i : i, up ? list[i] : list[list.length - k + i]); return out; }
      if (strategy === 'paginate') return out;
      // No clean overlap (pinned rows, items inserted mid-list): align near the matching end.
      const span = Math.max(50, win.length * 3);
      const from = up ? 0 : Math.max(0, list.length - span);
      const slice = list.slice(from, from + span);
      const weight = (e, w) => (!same(e, w) ? 0 : seenEls.get(w.el) === e ? 2 : 1);
      for (const [i, j] of align(slice, win, weight)) out.set(j, slice[i]);
      return out;
    }

    function add(records) {
      const win = records.map(({ rec, el }) => ({ rec, el, key: keyOf(recipe, rec) }));
      const matched = matches(win);
      let added = 0, pending = [], last = null;
      const insert = (at) => { list.splice(at, 0, ...pending); added += pending.length; pending = []; };
      win.forEach((w, j) => {
        const hit = matched.get(j);
        if (hit) {
          if (pending.length) insert(last ? list.indexOf(last) + 1 : list.indexOf(hit));
          for (const n of ctxNames) if (isEmpty(w.rec[n])) w.rec[n] = hit.rec[n]; // a recycled header must not erase its group
          Object.assign(hit, w); seenEls.set(w.el, hit); last = hit;
          return;
        }
        const k = dedupe(w.rec);
        if (k !== null) { if (keys.has(k)) return; keys.add(k); }
        seenEls.set(w.el, w); pending.push(w);
      });
      if (pending.length) insert(last ? list.indexOf(last) + 1 : up ? 0 : list.length);
      previous = win.length;
      return added;
    }
    return {
      add,
      get size() { return list.length; },
      /** At most `cap` records. Scrolling up keeps the ones nearest where the run started. */
      records: (cap) => {
        const carry = {};
        for (const { rec } of list) for (const n of ctxNames) { if (isEmpty(rec[n])) { if (!isEmpty(carry[n])) rec[n] = carry[n]; } else carry[n] = rec[n]; }
        return (up ? list.slice(-cap) : list.slice(0, cap)).map((e) => e.rec);
      },
    };
  }
  const fillOf = (recipe, recs) => {
    const out = {};
    for (const f of recipe.fields) out[f.name] = recs.length ? u.round2(recs.filter((r) => { const v = r[f.name]; return v !== '' && v != null && !(Array.isArray(v) && !v.length); }).length / recs.length) : 0;
    return out;
  };

  let cancelFlag = false, lastRun = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function settle(target, ms, maxMs) {
    return new Promise((resolve) => {
      let timer, cap, done = false;
      const finish = () => { if (done) return; done = true; obs.disconnect(); clearTimeout(timer); clearTimeout(cap); resolve(); };
      const obs = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(finish, ms); });
      try { obs.observe(target, { childList: true, subtree: true, characterData: true }); } catch (_) { /* detached */ }
      timer = setTimeout(finish, ms); cap = setTimeout(finish, maxMs);
    });
  }
  function findScroller(scope, sel) {
    if (sel) { const e = qs1(document, sel); if (e) return e; }
    for (let e = scope; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      let cs; try { cs = getComputedStyle(e); } catch (_) { continue; }
      if (/(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 4) return e;
    }
    return null;
  }
  const clickable = (sel) => qsa(document, sel).find((b) => !isHidden(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
  const submitsForm = (b) => { const el = b.closest('button, input'); return !!(el && el.form && (el.type === 'submit' || el.type === 'image')); };
  /** Click without leaving the page: a link the page does not handle itself is blocked. Returns true if blocked. */
  function clickInPage(btn) {
    let blocked = false;
    const guard = (ev) => {
      const a = ev.target.closest && ev.target.closest('a[href]');
      if (!a || ev.defaultPrevented || /^\s*javascript:/i.test(a.getAttribute('href'))) return;
      if (a.target === '_blank' || a.href.split('#')[0] !== location.href.split('#')[0]) { ev.preventDefault(); blocked = true; }
    };
    window.addEventListener('click', guard);
    try { btn.click(); } finally { window.removeEventListener('click', guard); }
    return blocked;
  }

  async function run(input, opts = {}) {
    const recipe = normalize(input);
    const limit = opts.limit || 0, onProgress = opts.onProgress || (() => {});
    cancelFlag = false;
    const t0 = u.now();
    const diag = { scope: { found: false, via: null, how: '', score: 0, reanchored: false }, itemCount: 0, fieldFill: {}, requiredMissing: {}, uniqueRatio: 1, invalid: {}, warnings: [], strategy: limit ? 'preview' : recipe.collect.strategy, rounds: 0, ms: 0, status: 'ok', cancelled: false };
    const columns = recipe.fields.map((f) => f.name);
    const finish = (records) => {
      diag.ms = Math.round(u.now() - t0); diag.itemCount = records.length; diag.fieldFill = fillOf(recipe, records);
      for (const n of recipe.validate.required) diag.requiredMissing[n] = records.filter((r) => isEmpty(r[n])).length;
      if (recipe.validate.unique) { const vals = records.map((r) => String(r[recipe.validate.unique])); diag.uniqueRatio = vals.length ? u.round2(new Set(vals).size / vals.length) : 1; if (diag.uniqueRatio < 1) diag.warnings.push(`“${recipe.validate.unique}” is not unique (${Math.round(diag.uniqueRatio * 100)}% distinct)`); }
      for (const [k, n] of Object.entries(diag.invalid)) diag.warnings.push(`${n} value${n === 1 ? '' : 's'} could not be read as ${k}`);
      for (const [k, n] of Object.entries(diag.requiredMissing)) if (n) diag.warnings.push(`${n} record${n === 1 ? '' : 's'} missing required “${k}”`);
      const blank = Math.max(0, ...recipe.fields.filter(isContext).map((f) => records.filter((r) => isEmpty(r[f.name])).length));
      if (blank) diag.warnings.push(`${blank} record${blank === 1 ? '' : 's'} without a group header`);
      if (diag.incomplete) diag.warnings.unshift(diag.incomplete);
      diag.status = assess(recipe, diag);
      if (diag.status === 'ok' && (diag.incomplete || blank > records.length * .3)) diag.status = 'degraded';
      lastRun = { name: recipe.name, url: location.href, columns, records, diagnostics: diag, recipe };
      return lastRun;
    };
    const sc = resolveScope(recipe.scope, recipe.item);
    if (!sc) { diag.warnings.push('Scope not found on this page'); diag.status = 'broken'; return finish([]); }
    diag.scope = { found: true, via: sc.via, how: sc.how, score: sc.score, reanchored: sc.how === 'reanchor', ambiguous: !!sc.ambiguous };
    if (sc.how === 'reanchor') diag.warnings.push('Scope was re-anchored by similarity — re-save the recipe to keep it');
    else if (sc.via > 0) diag.warnings.push(`Primary scope locator failed; matched fallback #${sc.via + 1}`);
    const scope = sc.el;
    const c = recipe.collect, deadline = t0 + c.maxMs, cap = limit || c.maxItems;
    const seen = collector(recipe, limit ? 'static' : c.strategy, c.direction);
    const take = () => {
      const { records, ctx } = extractRecords(recipe, scope, 0);
      for (const k of Object.keys(ctx.invalid)) diag.invalid[k] = Math.max(diag.invalid[k] || 0, ctx.invalid[k]);
      for (const e of ctx.errors) if (!diag.warnings.includes(e)) diag.warnings.push(e);
      return seen.add(records);
    };
    const stop = () => cancelFlag || u.now() > deadline || seen.size >= cap;
    if (limit || c.strategy === 'static') { take(); diag.rounds = 1; }
    else if (c.strategy === 'scroll') {
      const first = findItems(recipe.item, scope)[0];
      const scroller = findScroller(first ? first.els[0].parentElement : scope, c.scroller);
      const pos = () => (scroller ? scroller.scrollTop : window.scrollY), view = () => (scroller ? scroller.clientHeight : window.innerHeight) || 600;
      const start = pos();
      let stale = 0;
      for (let r = 0; r < c.maxRounds && !stop(); r++) {
        diag.rounds = r + 1;
        const added = take(); stale = added ? 0 : stale + 1;
        onProgress({ phase: 'scroll', round: r + 1, count: seen.size });
        if (stale >= 3) break;
        const before = pos(), step = Math.round(view() * .9) * (c.direction === 'up' ? -1 : 1);
        if (scroller) scroller.scrollTop = before + step; else window.scrollBy(0, step);
        await settle(scope, c.settleMs, c.settleMs * 4);
        if (pos() === before) { stale++; await sleep(80); }
      }
      const page = document.scrollingElement || document.documentElement;
      const atEnd = c.direction === 'up' ? pos() <= 4 : pos() + view() >= (scroller || page).scrollHeight - 4;
      if (!atEnd && !cancelFlag && seen.size < cap) diag.incomplete = 'Scrolling stopped before the end of the list';
      if (scroller) scroller.scrollTop = start; else window.scrollTo(0, start);
    } else {
      let stale = 0;
      for (let r = 0; r < c.maxRounds && !stop(); r++) {
        diag.rounds = r + 1;
        const added = take(); stale = added ? 0 : stale + 1;
        onProgress({ phase: c.strategy, round: r + 1, count: seen.size });
        if (stale >= 2) { if (c.strategy === 'loadMore' && clickable(c.clickSel)) diag.incomplete = 'The “load more” button is still there but added nothing'; break; }
        const btn = clickable(c.clickSel);
        if (!btn) { diag.warnings.push(c.strategy === 'paginate' ? 'No next-page button left' : 'No “load more” button left'); break; }
        if (submitsForm(btn)) { diag.incomplete = 'Refused to click a form submit button'; break; }
        if (clickInPage(btn)) { diag.incomplete = 'That link opens another page, which Lasso can’t collect across yet'; break; }
        await settle(document.body, c.settleMs, c.settleMs * 6);
      }
    }
    if (cancelFlag) { diag.cancelled = true; diag.warnings.push('Run cancelled — partial result'); }
    else if (seen.size >= cap && !limit) diag.warnings.push(`Stopped at the ${cap.toLocaleString()}-item limit`);
    else if (u.now() > deadline) diag.warnings.push('Stopped at the time limit');
    return finish(seen.records(cap));
  }
  function assess(recipe, diag) {
    if (!diag.scope.found || diag.itemCount === 0) return 'broken';
    const b = recipe.baseline;
    let status = diag.scope.reanchored || diag.scope.ambiguous || diag.scope.via > 0 ? 'degraded' : 'ok';
    if (b && b.itemCount) {
      if (diag.itemCount < b.itemCount * .5 && diag.strategy === recipe.collect.strategy) status = 'degraded';
      for (const [name, was] of Object.entries(b.fieldFill || {})) { const now = diag.fieldFill[name]; if (was >= .6 && now !== undefined && was - now > .3) status = status === 'broken' ? status : 'degraded'; }
    }
    for (const [, n] of Object.entries(diag.requiredMissing)) if (n && n > diag.itemCount * .3) status = 'degraded';
    return status;
  }
  function baselineOf(run) { return { itemCount: run.diagnostics.itemCount, fieldFill: run.diagnostics.fieldFill, at: Date.now() }; }

  // ───────────────────────── mining: propose item definitions inside a scope ─────────────────────────
  const headerLike = (el) => /^H[1-6]$/.test(el.tagName) || el.tagName === 'HR' || /^(heading|separator|presentation)$/.test(el.getAttribute('role') || '') ||
    (textLen(el) <= 40 && !qs1(el, 'a[href], img, button, input') && el.children.length <= 1);
  const sigK1 = (el) => el.tagName + '.' + classesFor(el).join('.') + '|' + shapeKey(el, 2);
  const sigK2 = (el) => shapeKey(el, 2);
  const sigK3 = (el) => el.tagName;
  const mineState = () => ({ bestMiss: null });

  function analyzeParent(parent, minItems, miss) {
    const kids = [...parent.children].filter((k) => !SKIP_TAGS.has(k.tagName.toUpperCase()) && k.tagName !== 'BR' && k.tagName !== 'HR' && !isHidden(k));
    if (kids.length < minItems) return [];
    const out = [];
    let single = null;
    for (const [name, fn, need] of [['k1', sigK1, .5], ['k2', sigK2, .5], ['k3', sigK3, .75]]) {
      const buckets = new Map();
      for (const k of kids) { const key = fn(k); if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(k); }
      let best = null; for (const b of buckets.values()) if (!best || b.length > best.length) best = b;
      const bestSet = new Set(best);
      const separators = kids.filter((k) => !bestSet.has(k) && headerLike(k));
      const ratio = best.length / Math.max(1, kids.length - separators.length);
      if (best.length >= minItems && ratio >= need) { single = { mode: 'single', parent, els: best, separators, consistency: u.round2(ratio), key: name }; break; }
      if (best.length >= 2 && (!miss.best || best.length / kids.length > miss.best.ratio)) miss.best = { parent, kids: kids.length, count: best.length, ratio: best.length / kids.length, key: name };
    }
    if (single) out.push(single);
    // runs: items made of several adjacent siblings (dt/dd, title row + meta row, header + body)
    if (kids.length >= minItems * 2 && !(single && single.consistency >= .8 && single.els.length * 2 > kids.length)) {
      const bySig = new Map();
      kids.forEach((k, i) => { const key = sigK2(k); if (!bySig.has(key)) bySig.set(key, []); bySig.get(key).push(i); });
      let bestRun = null;
      for (const idxs of bySig.values()) {
        if (idxs.length < minItems || idxs.length > kids.length / 2) continue;
        const chunks = idxs.map((s, j) => kids.slice(s, j + 1 < idxs.length ? idxs[j + 1] : kids.length));
        const sig = (c) => c.map((e) => e.tagName).join(',');
        const freq = new Map(); for (const c of chunks) freq.set(sig(c), (freq.get(sig(c)) || 0) + 1);
        const top = Math.max(...freq.values()), cons = top / chunks.length;
        if (cons >= .6 && (!bestRun || chunks.length * cons > bestRun.chunks.length * bestRun.cons)) bestRun = { chunks, cons, starts: idxs.map((i) => kids[i]) };
      }
      if (bestRun) {
        const leading = kids.slice(0, kids.indexOf(bestRun.starts[0]));
        out.push({ mode: 'runs', parent, chunks: bestRun.chunks, starts: bestRun.starts, els: bestRun.chunks.map((c) => c[0]), separators: leading.filter(headerLike), consistency: u.round2(bestRun.cons) });
      }
    }
    return out;
  }

  function mine(scope, o = {}) {
    const minItems = o.minItems || 3, miss = mineState();
    const parents = [scope];
    const NF = globalThis.NodeFilter || { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
    const walker = document.createTreeWalker(scope, NF.SHOW_ELEMENT, { acceptNode: (n) => (SKIP_TAGS.has(n.tagName.toUpperCase()) ? NF.FILTER_REJECT : NF.FILTER_ACCEPT) });
    let n = 0, cur;
    while ((cur = walker.nextNode()) && n++ < 4000) if (cur.children.length >= minItems && !isHidden(cur)) parents.push(cur);
    const scopeText = Math.max(1, textLen(scope)), scopeDepth = depthOf(scope);
    const cands = [];
    for (const p of parents) {
      for (const c of analyzeParent(p, minItems, miss)) {
        const itemEls = c.mode === 'runs' ? c.chunks.flat() : c.els;
        const cov = clamp(itemEls.reduce((a, e) => a + textLen(e), 0) / scopeText);
        const rich = c.els.filter((e) => qs1(e, 'a[href], img') || e.matches('a[href]') || textLen(e) >= 3).length / c.els.length;
        const count = c.els.length;
        c.coverage = u.round2(cov);
        c.score = u.round2(.35 * cov + .25 * c.consistency + .2 * clamp(Math.log2(count) / 5) + .1 * (1 - Math.min(1, (depthOf(p) - scopeDepth) / 8)) + .1 * rich);
        c.count = count;
        cands.push(c);
      }
    }
    cands.sort((a, b) => b.score - a.score);
    const picked = [];
    for (const c of cands) { if (picked.some((p) => p.mode === c.mode && p.els.length === c.els.length && p.els[0] === c.els[0])) continue; picked.push(c); if (picked.length >= 6) break; }
    return { candidates: picked, miss: miss.best };
  }

  // ───────────────────────── generalisation: examples → selector ─────────────────────────
  const featuresOf = (el) => ({ tag: tagOf(el), classes: classesFor(el), attrs: Object.fromEntries(KEY_ATTRS.map((a) => [a, el.getAttribute(a)]).filter(([, v]) => v && v.length <= 60 && !/\d{4,}/.test(v))), href: el.getAttribute('href') || '' });
  function hrefPrefix(hrefs) {
    if (!hrefs.length || hrefs.some((h) => !h || /^(#|javascript:)/i.test(h))) return '';
    let p = hrefs[0];
    for (const h of hrefs) { let i = 0; while (i < p.length && i < h.length && p[i] === h[i]) i++; p = p.slice(0, i); }
    if (hrefs.length === 1) { const m = p.match(/^(.*\/)[^/]*$/); p = m ? m[1] : ''; } else { const k = Math.max(p.lastIndexOf('/'), p.lastIndexOf('?'), p.lastIndexOf('=')); p = k >= 0 ? p.slice(0, k + 1) : ''; }
    return p.length >= 2 && !/^https?:\/\/[^/]*\/?$/.test(p) && p !== '/' ? p : '';
  }
  function deriveSkip(neg, pos) {
    const f = featuresOf(neg), common = pos.map(featuresOf).map((x) => x.classes).reduce((a, b) => a.filter((c) => b.includes(c)));
    const tries = [];
    for (const c of f.classes) if (!common.includes(c)) tries.push(tagOf(neg) + '.' + cssEsc(c));
    for (const [a, v] of Object.entries(f.attrs)) tries.push(`${tagOf(neg)}[${a}="${attrEsc(v)}"]`);
    tries.push(selfSel(neg, { allowUtil: true }), tagOf(neg));
    return tries.find((s) => validSel(s) && matches(neg, s) && !pos.some((p) => matches(p, s))) || '';
  }
  function generalize(scope, pos0, neg0 = [], o = {}) {
    const pos = pos0.filter((p) => p && p !== scope && scope.contains(p));
    if (!pos.length) return { error: 'Pick at least one element inside the scope.' };
    const neg = neg0.filter((n) => n && n !== scope && scope.contains(n) && !pos.includes(n));
    const F = pos.map(featuresOf), posSet = new Set(pos);
    const tag = F.every((f) => f.tag === F[0].tag) ? F[0].tag : '*';
    const classes = F.map((f) => f.classes).reduce((a, b) => a.filter((x) => b.includes(x)));
    const attrs = {}; for (const a of KEY_ATTRS) { const vs = F.map((f) => f.attrs[a]); if (vs.every((v) => v && v === vs[0])) attrs[a] = vs[0]; }
    const hp = tag === 'a' ? hrefPrefix(F.map((f) => f.href)) : '';
    const sameParent = pos.every((p) => p.parentElement === pos[0].parentElement) && pos[0].parentElement && pos[0].parentElement !== scope;
    const parentSel = sameParent ? selfSel(pos[0].parentElement, { allowUtil: true, maxClasses: 2 }) : '';
    const mk = (o) => tag + (o.attrs ? Object.entries(attrs).map(([k, v]) => `[${k}="${attrEsc(v)}"]`).join('') : '') + (o.cls ? classes.slice(0, 3).map((c) => '.' + cssEsc(c)).join('') : '') + (o.href && hp ? `[href^="${attrEsc(hp)}"]` : '');
    const cands = [];
    const push = (sel, disc) => { if (validSel(sel) && !cands.some((c) => c.sel === sel)) cands.push({ sel, disc }); };
    push(mk({}), false);
    if (classes.length) push(mk({ cls: 1 }), true);
    if (Object.keys(attrs).length) push(mk({ attrs: 1, cls: 1 }), true);
    if (hp) push(mk({ attrs: 1, cls: 1, href: 1 }), true);
    if (parentSel) for (const b of cands.map((c) => c.sel)) push(parentSel + ' > ' + b, true);
    const shapes = new Set(pos.map((p) => shapeKey(p)));
    const evalC = (c) => {
      const m = outermost(qsa(scope, c.sel)), covers = pos.every((p) => m.includes(p));
      const extras = m.filter((e) => !posSet.has(e));
      const cons = extras.length ? extras.filter((e) => shapes.has(shapeKey(e))).length / extras.length : 1;
      return { ...c, m, covers, cons, negHit: neg.some((n) => m.includes(n)) };
    };
    const ev = cands.map(evalC);
    // exhaustive: the examples ARE the whole set (auto-mining) → the least specific selector that matches exactly them
    let chosen = o.exhaustive ? ev.find((c) => c.covers && !c.negHit && c.m.length === pos.length) : null;
    if (!chosen) chosen = ev.find((c) => c.covers && !c.negHit && c.cons >= .6 && (c.disc || (c.cons >= .85 && c.m.length >= 3)));
    const notes = [];
    let skip = [];
    if (!chosen) {
      const loose = ev.find((c) => c.covers && !c.negHit) || ev.filter((c) => c.covers).pop();
      if (loose) { chosen = loose; if (loose.negHit) { for (const n of neg) if (loose.m.includes(n)) { const s = deriveSkip(n, pos); if (s && !skip.includes(s)) skip.push(s); } } }
    }
    if (!chosen) {   // exact fallback: the examples themselves
      const sel = pos.map((p) => relSel(p, scope)).join(', ');
      chosen = evalC({ sel, disc: true }); notes.push('Examples are too different to generalise — matching exactly these elements.');
    }
    if (chosen.cons < .6 && chosen.m.length > pos.length) notes.push(`Matches ${chosen.m.length - pos.length} other element(s) that look different — mark them “not an item” to exclude.`);
    const final = skip.length ? chosen.m.filter((e) => !skip.some((s) => matches(e, s))) : chosen.m;
    return { item: { mode: 'selector', match: chosen.sel, skip }, matchCount: final.length, covered: pos.filter((p) => final.includes(p)).length, sample: final.slice(0, 3).map((e) => textOf(e).slice(0, 60)), notes };
  }

  // ───────────────────────── fields ─────────────────────────
  const PRICE_RE = u.PRICE_RE, DATE_RE = u.DATE_RE;
  function guessName(el, vals, kind, taken) {
    const sample = vals.filter(Boolean).slice(0, 8);
    let n = '';
    if (kind === 'image') n = 'image';
    else if (kind === 'url') n = 'url';
    else if (kind === 'time' || (sample.length && sample.every((v) => DATE_RE.test(v) || /^\d{4}-\d{2}-\d{2}/.test(v)))) n = 'date';
    else if (sample.length && sample.every((v) => PRICE_RE.test(v))) n = 'price';
    else if (sample.length && sample.every((v) => /^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(v))) n = 'email';
    else if (/^H[1-6]$/.test(el.tagName) || /(title|name|heading|headline)/i.test(el.className || '')) n = 'title';
    else if (/(desc|summary|excerpt|snippet|body|text)/i.test(el.className || '')) n = 'description';
    else if (/(author|byline|user)/i.test(el.className || '')) n = 'author';
    else n = taken.has('title') ? 'text' : 'title';
    return uniqueName(n, taken);
  }
  function suggestFields(recipe, opts = {}) {
    const sc = resolveScope(recipe.scope, recipe.item);
    if (!sc) return { error: 'Scope not found on this page', fields: [] };
    const items = findItems(recipe.item, sc.el).slice(0, opts.sample || 30);
    if (!items.length) return { error: 'No items match yet — define the items first', fields: [] };
    const N = items.length, need = N <= 3 ? 1 : Math.max(2, Math.ceil(N * .5));
    const clusters = new Map();   // sig -> {kind, els:[perItem el], vals:[], sels:Map}
    items.forEach((it, idx) => {
      const counts = new Map();
      for (const root of it.els) {
        const all = [root, ...qsa(root, '*')];
        for (const e of all) {
          if (SKIP_TAGS.has(e.tagName.toUpperCase()) || isHidden(e)) continue;
          const kinds = [];
          if (e.tagName === 'IMG' && u.imageSrc(e)) kinds.push('image');
          if (e.tagName === 'A' && e.getAttribute('href') && !/^(#|javascript:)/i.test(e.getAttribute('href'))) kinds.push('url');
          if (e.tagName === 'TIME') kinds.push('time');
          if (ownText(e)) kinds.push('text');
          for (const kind of kinds) {
            const rootIdx = it.els.indexOf(e);
            const sig = kind + '|' + (rootIdx === 0 ? ':scope' : rootIdx > 0 ? ':root' + rootIdx + selfSel(e, { allowUtil: true, useId: false, maxClasses: 2 }) : selfSel(e, { classes: true, attrs: true, useId: false, maxClasses: 2 }));
            const k2 = sig + '#' + (counts.get(sig) || 0);
            counts.set(sig, (counts.get(sig) || 0) + 1);
            let c = clusters.get(k2); if (!c) { c = { kind, byItem: new Map(), sample: e }; clusters.set(k2, c); }
            if (!c.byItem.has(idx)) c.byItem.set(idx, e);
          }
        }
      }
    });
    const taken = new Set(), out = [], seenValues = new Set();
    const ordered = [...clusters.values()].filter((c) => c.byItem.size >= need).map((c) => {
      const vals = items.map((_, i) => { const e = c.byItem.get(i); return e ? (c.kind === 'url' ? readSrc(e, 'href') : c.kind === 'image' ? readSrc(e, 'src') : c.kind === 'time' ? readSrc(e, 'datetime') : textOf(e)) : ''; });
      return { ...c, vals };
    }).filter((c) => new Set(c.vals.filter(Boolean)).size >= (N >= 3 ? 2 : 1));
    // document order of the first item's elements
    ordered.sort((a, b) => { const x = a.byItem.values().next().value, y = b.byItem.values().next().value; const p = x.compareDocumentPosition(y); return p & 4 ? -1 : p & 2 ? 1 : 0; });
    const itemEls = items.map((i) => i.els);
    for (const c of ordered) {
      // choose the selector that resolves in the most items
      const cand = new Map();
      for (const [idx, e] of c.byItem) {
        const root = itemEls[idx];
        let sels;
        if (e === root[0]) sels = [':scope'];
        else if (root.includes(e)) sels = [selfSel(e, { allowUtil: true, useId: false, maxClasses: 2 })];   // a later element of a multi-element item
        else sels = [...new Set(root.map((r) => (r.contains(e) ? relSel(e, r) : null)).filter(Boolean))];
        for (const s of sels) cand.set(s, (cand.get(s) || 0) + 1);
      }
      const scored = [...cand.keys()].map((s) => ({ s, cov: items.filter((it) => { const q = queryItem(it.els, s); return q && (c.kind === 'text' ? textOf(q) : true); }).length / N })).sort((a, b) => b.cov - a.cov || a.s.length - b.s.length);
      if (!scored.length || scored[0].cov < .5) continue;
      const loc = scored.filter((x) => x.cov >= scored[0].cov - .05).slice(0, 2).map((x) => x.s);
      const src = c.kind === 'url' ? 'href' : c.kind === 'image' ? 'src' : c.kind === 'time' ? 'datetime' : 'text';
      const sameAs = src + JSON.stringify(c.vals);   // e.g. image link and title link with one address
      if (seenValues.has(sameAs)) continue;
      seenValues.add(sameAs);
      const proto = c.sample;
      const f = { name: guessName(proto, c.vals, c.kind, taken), src, loc, transforms: [], sample: c.vals.filter(Boolean).slice(0, 3), coverage: u.round2(scored[0].cov), kind: c.kind, selected: true };
      if (f.name === 'price' || (c.kind === 'text' && c.vals.filter(Boolean).every((v) => /^[\s$€£¥]*\d[\d\s.,]*\s?(?:[$€£¥]|[A-Za-z]{2,4})?$/.test(v)) && c.vals.filter(Boolean).length >= 2)) f.suggest = ['number'];
      if (f.name === 'date') f.suggest = ['date'];
      out.push(f);
    }
    // a text cluster whose values merely repeat a link cluster on the same element is redundant (keep the link's text)
    const urlLocs = new Set(out.filter((f) => f.kind === 'url').map((f) => f.loc[0]));
    for (const f of out) if (f.kind === 'text' && urlLocs.has(f.loc[0]) && f.name === 'text' && !taken.has('title')) { f.name = 'title'; taken.add('title'); }
    // context (sticky headers) as a field
    for (const c of recipe.item.context || []) out.push({ name: c.name, from: 'context.' + c.name, src: 'text', loc: [], transforms: [], sample: [...new Set(findItems(recipe.item, sc.el).slice(0, 30).map((i) => (i.ctx || {})[c.name]).filter(Boolean))].slice(0, 3), coverage: 1, kind: 'context', selected: true });
    return { fields: out, itemCount: items.length };
  }
  function fieldFromElement(recipe, el) {
    const sc = resolveScope(recipe.scope, recipe.item);
    if (!sc) return { error: 'Scope not found on this page' };
    const items = findItems(recipe.item, sc.el);
    const it = items.find((i) => i.els.some((r) => r === el || r.contains(el)));
    if (!it) return { error: 'That element is not inside an item. Click inside one of the highlighted items.' };
    const root = it.els.find((r) => r === el || r.contains(el));
    const loc = el === root ? ':scope' : relSel(el, root);
    const sels = [loc];
    const N = items.length, cov = items.filter((i) => queryItem(i.els, loc)).length / Math.max(1, N);
    let src = 'text', kind = 'text';
    if (el.tagName === 'IMG') { src = 'src'; kind = 'image'; } else if (el.tagName === 'TIME') { src = 'datetime'; kind = 'time'; }
    else if (el.tagName === 'A' && el.getAttribute('href')) { src = 'text'; kind = 'url'; }
    const taken = new Set((recipe.fields || []).map((f) => f.name));
    const vals = items.slice(0, 5).map((i) => { const q = queryItem(i.els, loc); return q ? readSrc(q, src) : ''; });
    return { field: { name: guessName(el, vals, kind === 'url' ? 'text' : kind, taken), src, loc: sels, transforms: [], sample: vals.filter(Boolean).slice(0, 3), coverage: u.round2(cov), kind, selected: true, canHref: el.tagName === 'A' || !!el.closest('a[href]') || !!qs1(el, 'a[href]') } };
  }

  // ───────────────────────── drafts / API used by the bridge ─────────────────────────
  function itemSpecFor(c, scope) {
    const sep = c.separators.slice(0, 6);
    if (c.mode === 'runs') {
      const g = generalize(scope, c.starts.slice(0, 300), sep, { exhaustive: true });
      const parent = c.parent === scope ? '' : relSel(c.parent, scope);
      const spec = { mode: 'runs', parent: parent === ':scope' ? '' : parent, start: g.item ? g.item.match : tagOf(c.starts[0]), skip: [], context: [] };
      return withContext(spec, c, scope);
    }
    const g = generalize(scope, c.els.slice(0, 300), sep, { exhaustive: true });
    const spec = { mode: 'selector', match: g.item ? g.item.match : '', skip: g.item ? g.item.skip : [], context: [] };
    return withContext(spec, c, scope);
  }
  function headingContext(spec, scope, itemEls) {
    const heads = qsa(scope, 'h1, h2, h3, h4, h5, h6, [role="heading"]').filter((h) => !isHidden(h) && !itemEls.some((e) => e.contains(h)));
    if (!heads.length || heads.length > Math.max(1, itemEls.length / 2)) return spec;
    const first = itemEls[0];
    if (!(heads[0].compareDocumentPosition(first) & 4)) return spec;   // the first heading must precede the first item
    const g = generalize(scope, heads, itemEls.slice(0, 4), { exhaustive: true });
    if (g.item && g.matchCount === heads.length) spec.context = [{ name: 'group', from: g.item.match, applyTo: 'following' }];
    return spec;
  }
  function withContext(spec, c, scope) {
    const seps = c.separators;
    if (seps.length >= 1 && seps.length <= Math.max(2, c.els.length / 2)) {
      const g = generalize(scope, seps.slice(0, 300), c.els.slice(0, 4), { exhaustive: true });
      if (g.item && g.matchCount >= seps.length && g.matchCount <= c.els.length) spec.context = [{ name: 'group', from: g.item.match, applyTo: 'following' }];
    }
    if (!spec.context.length) { const items = findItems(spec, scope); if (items.length) headingContext(spec, scope, items.map((i) => i.els[0])); }
    return spec;
  }
  const describeEl = (el) => tagOf(el) + (el.id ? '#' + el.id : '') + (classesFor(el)[0] ? '.' + classesFor(el)[0] : '');

  const scopeInfo = (el) => ({ locators: scopeLocators(el), fingerprint: fingerprint(el), label: describeEl(el), text: textLen(el), children: el.children.length });

  L.recipe = {
    LIMITS, normalize,
    scopeInfo: (el) => {
      if (el.getRootNode() !== el.ownerDocument) throw new Error('This list is inside a shadow DOM, which Teach does not support yet');
      return scopeInfo(el);
    },
    propose(scope) {
      const { candidates, miss } = mine(scope);
      const scopeText = Math.max(1, textLen(scope)), byKey = new Map();
      for (const c of candidates) {
        const spec = itemSpecFor(c, scope);
        if (!(spec.match || spec.start)) continue;
        const real = findItems(spec, scope);               // what the saved rule will really match, scope-wide
        if (real.length < 2) continue;
        const cov = clamp(real.reduce((a, i) => a + i.els.reduce((x, e) => x + textLen(e), 0), 0) / scopeText);
        const score = u.round2(c.score - .35 * c.coverage + .35 * cov + .05 * clamp(Math.log2(real.length) / 5) - .05 * clamp(Math.log2(c.count) / 5));
        const key = JSON.stringify([spec.mode, spec.match, spec.start, spec.parent, spec.skip]);
        const cand = { mode: c.mode, count: real.length, consistency: c.consistency, coverage: u.round2(cov), score, headers: c.separators.length + (spec.context.length ? 1 : 0), parent: describeEl(c.parent),
          sample: real.slice(0, 3).map((i) => i.els.map((x) => textOf(x)).join(' · ').slice(0, 70)), item: spec };
        if (!byKey.has(key) || byKey.get(key).score < cand.score) byKey.set(key, cand);
      }
      const out = [...byKey.values()].sort((a, b) => b.score - a.score).slice(0, 5).map((c, i) => ({ id: i, ...c }));
      const diagnostics = out.length ? null : (miss
        ? { reason: `Closest group: ${miss.count} of ${miss.kids} children under <${describeEl(miss.parent)}> look alike (${Math.round(miss.ratio * 100)}%), below the threshold. Use “Pick examples” to define the items yourself.`, parent: describeEl(miss.parent), count: miss.count, kids: miss.kids }
        : { reason: 'No element in this scope has 3 or more similar children. Pick a smaller parent, or use “Pick examples”.' });
      return { candidates: out, diagnostics };
    },
    generalize(scope, pos, neg) { return generalize(scope, pos, neg); },
    suggestFields: (recipe, o) => suggestFields(normalize(recipe, { draft: true }), o),
    fieldFromElement: (recipe, el) => fieldFromElement(normalize(recipe, { draft: true }), el),
    draft: (r) => normalize(r, { draft: true }),
    scopeEl(spec) { const sc = resolveScope(spec, null); return sc ? sc.el : null; },
    refreshScope(recipe) { const r = normalize(recipe); const sc = resolveScope(r.scope, r.item); if (!sc) throw new Error('Scope not found on this page'); return { ...scopeInfo(sc.el), via: sc.via, how: sc.how }; },
    resolve(recipe) { const r = normalize(recipe); const sc = resolveScope(r.scope, r.item); return sc ? { ...sc, recipe: r } : null; },
    test(input) {
      const r = normalize(input, { draft: true }), t0 = u.now(), sc = resolveScope(r.scope, r.item);
      if (!sc) return { found: false, itemCount: 0, ms: 0 };
      const n = findItems(r.item, sc.el).length;
      return { found: true, via: sc.via, how: sc.how, itemCount: n, ms: Math.round(u.now() - t0) };
    },
    targets(input, what, fieldName) {
      const r = normalize(input, { draft: true }), sc = resolveScope(r.scope, r.item);
      if (!sc) return { scope: [], items: [], field: [] };
      const out = { scope: [sc.el], items: [], field: [] };
      if (what === 'items' || what === 'field') {
        const items = findItems(r.item, sc.el);
        out.items = items.slice(0, 300).flatMap((i) => i.els);
        if (what === 'field') {
          const f = r.fields.find((x) => x.name === fieldName);
          if (f) for (const it of items.slice(0, 300)) for (const s of f.loc) { const e = queryItem(it.els, s); if (e) { out.field.push(e); break; } }
        }
      }
      return out;
    },
    run, cancel() { cancelFlag = true; }, lastRun: () => lastRun, baselineOf,
    listFallback(el) {
      try { const r = mine(el, { minItems: 3 }), top = r.candidates.find((c) => c.mode === 'single'); return top ? { els: top.els, parent: top.parent } : null; } catch (_) { return null; }
    },
    internals: { relSel, parseNumber, parseDate, safeRegex, findItems, resolveScope, scopeLocators, textOf },
  };
})();


