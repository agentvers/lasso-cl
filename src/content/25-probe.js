/* Page probe: a cheap, local guess at the page type, run BEFORE any detector.
 * It reads URL, structured data, meta tags and a few DOM counts. It never snapshots or mutates the page. */
(() => {
  const L = globalThis.Lasso;
  const PATTERNS = { article: ['article'], docs: ['article'], listing: ['list'], product: ['product'], chat: ['chat'], table: ['table'], contact: ['contact'], unknown: ['article', 'list', 'table', 'text'] };
  const CHAT_HOSTS = /(^|\.)(chatgpt\.com|chat\.openai\.com|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|perplexity\.ai|chat\.deepseek\.com|chat\.mistral\.ai)$/i;

  function jsonld(doc) {
    const count = {};
    const visit = (o, depth) => {
      if (!o || typeof o !== 'object' || depth > 6) return;
      if (Array.isArray(o)) return o.forEach((x) => visit(x, depth + 1));
      for (const t of [].concat(o['@type'] || [])) count[t] = (count[t] || 0) + 1;
      for (const k of ['@graph', 'mainEntity', 'itemListElement', 'item']) visit(o[k], depth + 1);
    };
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) { try { visit(JSON.parse(s.textContent), 0); } catch (_) { /* malformed */ } }
    return count;
  }

  /** Largest group of same-tag, same-class siblings that each hold a link and some text. */
  function cards(doc) {
    let best = 0, seen = 0;
    for (const parent of doc.querySelectorAll('main, section, div, ul, ol')) {
      if (seen++ > 1500) break;
      if (parent.children.length < 6 || parent.closest('nav, header, footer, aside')) continue;
      const groups = new Map();
      for (const k of parent.children) {
        if (!k.querySelector('a[href]') || k.textContent.trim().length < 40) continue;
        const key = k.tagName + '.' + (k.getAttribute('class') || '');
        groups.set(key, (groups.get(key) || 0) + 1);
      }
      for (const n of groups.values()) if (n > best) best = n;
    }
    return best;
  }

  L.probePage = function probePage(doc = document) {
    const loc = doc.location || {}, path = loc.pathname || '/', host = loc.hostname || '';
    const score = {}, why = {};
    const add = (type, pts, note) => { score[type] = (score[type] || 0) + pts; (why[type] = why[type] || []).push(note); };
    const ld = jsonld(doc), og = ((doc.querySelector('meta[property="og:type"]') || {}).content || '').toLowerCase();

    if (CHAT_HOSTS.test(host)) add('chat', 4, 'known AI chat site');
    if (doc.querySelectorAll('[data-message-author-role], [data-message-author], [data-testid^="conversation-turn"]').length >= 2) add('chat', 3, 'chat message markers');

    const isList = ld.ItemList || ld.CollectionPage || ld.SearchResultsPage;
    if (isList) add('listing', 3, 'list structured data');
    if (/\/(search|results|collections?|category|categories|tags?|shop|catalog|archive)(\/|$)/i.test(path)) add('listing', 2, 'listing URL');
    if ((ld.Product || 0) >= 3) add('listing', 3, `${ld.Product} products in structured data`);
    const c = cards(doc);
    if (c >= 6) add('listing', 2, `${c} similar cards`);

    if (!isList && ld.Product && ld.Product < 3) add('product', 4, 'product structured data');
    if (og === 'product' || og === 'product.item') add('product', 4, 'og:type product');
    if (/\/(product|products|dp|sku)\/[^/]+/i.test(path)) add('product', 2, 'product URL');

    if (ld.Article || ld.BlogPosting || ld.NewsArticle || ld.TechArticle) add('article', 4, 'article structured data');
    if (og === 'article') add('article', 3, 'og:type article');
    if (/\/(blog|posts?|articles?|news|story|stories)\/[^/]+|\/(19|20)\d{2}\/\d{1,2}\/|\/@[\w.-]+\/[\w-]{8,}/i.test(path)) add('article', 2, 'article URL');
    let long = 0;
    for (const p of doc.querySelectorAll('p')) if (p.textContent.trim().length > 150 && ++long >= 4) break;
    if (long >= 4) add('article', 2, 'several long paragraphs');

    if (/\/(docs?|documentation|reference|guides?|manual)(\/|$)/i.test(path) || /^docs\./i.test(host)) add('docs', 5, 'documentation URL');
    for (const t of doc.querySelectorAll('table')) {
      const rows = t.rows ? t.rows.length : 0;
      const cols = t.rows && t.rows[0] ? t.rows[0].cells.length : 0;
      if (t.querySelector('th') && rows >= 6 && cols >= 2) {
        const strong = rows >= 20 && cols >= 4;
        add('table', strong ? 7 : 3, `data table with headers (${rows}x${cols})`);
        if (strong) break;
      }
    }

    const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
    const phoneRe = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{3,4})?/g;
    const mailtoLinks = doc.querySelectorAll('a[href^="mailto:"]');
    const telLinks = doc.querySelectorAll('a[href^="tel:"]');
    const bodyText = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
    const emails = new Set([...mailtoLinks].map((a) => (a.getAttribute('href') || '').slice(7).split('?')[0]).filter(Boolean).concat(bodyText.match(emailRe) || []));
    const phones = new Set([...telLinks].map((a) => a.getAttribute('href') || '').concat(bodyText.match(phoneRe) || []).map((s) => String(s).trim()).filter(Boolean));
    const details = emails.size + phones.size;
    const contactHeading = [...doc.querySelectorAll('h1,h2')].some((h) => /^(contact|get in touch)\b/i.test((h.textContent || '').trim()));
    const contactPath = /(\/contact|\/support|\/help)(\/|$)/i.test(path);
    if ((contactHeading || contactPath) && details >= 1) add('contact', 8, 'contact page with contact details');

    let type = 'unknown', top = 1;
    for (const [t, s] of Object.entries(score)) if (s > top) { type = t; top = s; }
    if (doc.querySelector('input[type="password"]')) type = 'unknown';
    const confidence = type === 'unknown' ? 'none' : top >= 5 ? 'high' : top >= 3 ? 'medium' : 'low';
    return { type, confidence, reasons: type === 'unknown' ? [] : why[type], patterns: PATTERNS[type] };
  };
})();
