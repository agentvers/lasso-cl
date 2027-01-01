/* Contact pattern: public name/email/phone/address/social links, usually a footer.
 * Layer 3 extension loaded after 35-inspect; registers through L.inspect.registerPattern. */
(() => {
  const L = globalThis.Lasso, u = L.util;
  if (!L || !L.inspect || typeof L.inspect.registerPattern !== 'function') return;
  const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
  const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{1,4}\)?[\s.-]?){2,6}\d{2,4}/g;
  const FOOTER_WORDS = new Set(['footer', 'contact', 'contacts', 'about', 'imprint', 'legal', 'colophon']);
  const GENERIC_NAMES = new Set(['contact', 'contacts', 'contact us', 'get in touch', 'about', 'about us', 'imprint', 'legal', 'legal notice', 'colophon', 'footer']);
  const MAX_LINKS = 30;

  const uniq = (xs) => [...new Set(xs.map((x) => String(x).trim()).filter(Boolean))];

  function isFooterish(n) {
    if (!n) return false;
    if (n.tag === 'FOOTER' || n.role === 'contentinfo') return true;
    return u.pieces((n.cls || '') + ' ' + ((n.el && n.el.id) || '')).some((x) => FOOTER_WORDS.has(x));
  }

  function targetFor(snap, start) {
    let p = start;
    for (let i = 0; i < 6 && p; i++) {
      if (isFooterish(p)) return p;
      p = p.parentId !== null ? snap.nodes[p.parentId] : null;
    }
    let found = null;
    L.walk(snap, start.id, (n) => {
      if (!found && n !== start && isFooterish(n)) { found = n; return false; }
    });
    return found || start;
  }

  function readName(el) {
    if (!el || !el.querySelector) return '';
    const clean = (x) => String(x || '').replace(/\s+/g, ' ').trim();
    const explicit = clean((el.querySelector('[itemprop="name"]') || {}).textContent);
    if (explicit) return explicit.slice(0, 120);
    for (const node of [...el.querySelectorAll('h1, h2, h3, h4')]) {
      const text = clean(node.textContent);
      if (text && !GENERIC_NAMES.has(text.toLowerCase())) return text.slice(0, 120);
    }
    for (const node of [...el.querySelectorAll('p, strong, b')]) {
      const text = clean(node.textContent);
      if (text.length < 2 || text.length > 120) continue;
      if (GENERIC_NAMES.has(text.toLowerCase()) || /@|https?:\/\/|^\+?[\d\s().-]{7,}$/.test(text)) continue;
      return text;
    }
    return '';
  }

  /** Reject dates, year ranges and bare numbers that the loose PHONE_RE also matches. */
  function looksPhone(s) {
    const t = s.trim(), d = t.replace(/\D/g, '');
    if (d.length < 7 || d.length > 15) return false;
    if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(t) || /^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/.test(t)) return false;
    if (/^(?:19|20)\d{2}\s*[-–/ ]\s*(?:19|20)?\d{2,4}$/.test(t)) return false;
    if (/^[+(]/.test(t) || /\(\d/.test(t)) return true;
    if (/[\s.-]/.test(t) && /\d[\s.-]+\d/.test(t) && d.length >= 8) return true;
    return /^0\d{8,11}$/.test(t);
  }

  function readLinks(el) {
    if (!el || !el.querySelectorAll) return [];
    const out = [];
    for (const a of [...el.querySelectorAll('a[href]')].slice(0, MAX_LINKS)) {
      const href = a.getAttribute('href') || '';
      const text = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!/^(mailto:|tel:)/i.test(href) && !text) continue;
      let url = href;
      try { url = new URL(href, el.ownerDocument.baseURI).href; } catch (_) {}
      out.push({ text, url: url.slice(0, 500) });
    }
    return out;
  }

  function detect(startId) {
    const snap = L.inspect.snapshot(), start = snap && snap.nodes[startId];
    if (!start) return { ok: false, reason: 'element not found' };
    const target = targetFor(snap, start);
    const text = L.textOf(snap, target.id);
    const links = readLinks(target.el);
    // mailto:/tel: links are authoritative; text matching is the fallback (and filtered).
    const hrefEmails = links.filter((l) => /^mailto:/i.test(l.url)).map((l) => decodeURIComponent(l.url.slice(7).split('?')[0]).toLowerCase());
    const hrefPhones = links.filter((l) => /^tel:/i.test(l.url)).map((l) => decodeURIComponent(l.url.slice(4)).replace(/\s+/g, ' ').trim());
    const emails = uniq([...hrefEmails, ...(text.match(EMAIL_RE) || []).map((s) => s.toLowerCase())]);
    const phones = uniq([...hrefPhones, ...(text.match(PHONE_RE) || []).filter(looksPhone).map((s) => s.replace(/\s+/g, ' ').trim())]);
    const footer = isFooterish(target);
    const addresses = uniq(target.el && target.el.querySelectorAll ? [...target.el.querySelectorAll('address')].map((a) => (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300)) : []);
    if (!emails.length && !phones.length && !addresses.length && !footer) {
      return { ok: false, reason: 'no contact details in this selection' };
    }
    const name = readName(target.el);
    const parts = [];
    if (emails.length) parts.push(`${emails.length} email${emails.length > 1 ? 's' : ''}`);
    if (phones.length) parts.push(`${phones.length} phone${phones.length > 1 ? 's' : ''}`);
    if (!parts.length && footer) parts.push('footer');
    return {
      ok: true, nodeId: target.id,
      reason: parts.join(' · ') + (links.length ? ` · ${links.length} links` : ''),
      meta: { name, emails, phones, addresses, links, text, footer },
    };
  }

  function build(r) {
    const m = r.meta;
    return {
      kind: 'contact', nodeId: r.nodeId, name: m.name || '', emails: m.emails, phones: m.phones,
      addresses: m.addresses, links: m.links, text: m.text, footer: m.footer,
    };
  }

  L.inspect.registerPattern({ id: 'contact', label: 'Contact', order: 55, detect, build });
})();



