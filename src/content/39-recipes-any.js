/* Recipes for every pattern, plus the Product pattern.
 * kind "list" uses the recipe engine (38); all other kinds store where the result was found and re-run that pattern there. */
(() => {
  const L = globalThis.Lasso;

  // ── Product (structured data first, then meta tags / microdata) ──
  function findProduct(list) {
    for (const o of list) {
      if (!o || typeof o !== 'object') continue;
      if ([].concat(o['@type'] || []).includes('Product')) return o;
      const inner = findProduct([].concat(o['@graph'] || [], o.mainEntity || []));
      if (inner) return inner;
    }
    return null;
  }
  const str = (v) => { const x = [].concat(v || [])[0]; return x && typeof x === 'object' ? String(x.name || x.url || '') : x == null ? '' : String(x); };
  function readProduct() {
    const snap = L.inspect.snapshot(), p = findProduct(snap.meta.jsonld) || {};
    const offer = [].concat(p.offers || [])[0] || {};
    const meta = (k) => snap.meta.og[k.replace('og:', '')] || snap.meta.meta[k] || '';
    const micro = (k) => { const e = document.querySelector(`[itemprop="${k}"]`); return e ? (e.getAttribute('content') || e.textContent || '').trim().slice(0, 500) : ''; };
    const h1 = (document.querySelector('h1') || {}).textContent || '';
    return {
      name: str(p.name) || micro('name') || h1.trim() || meta('og:title'),
      price: str(offer.price || offer.lowPrice) || meta('product:price:amount') || micro('price'),
      currency: str(offer.priceCurrency) || meta('product:price:currency') || micro('priceCurrency'),
      availability: (str(offer.availability) || micro('availability')).split('/').pop(),
      brand: str(p.brand) || micro('brand'), sku: str(p.sku) || micro('sku'),
      image: str(p.image) || meta('og:image'), description: (str(p.description) || meta('og:description')).slice(0, 2000),
      rating: str(p.aggregateRating && p.aggregateRating.ratingValue),
    };
  }
  L.inspect.registerPattern({
    id: 'product', label: 'Product', order: 15,
    detect(id) {
      const data = readProduct();
      if (!data.name || !(data.price || data.sku)) return { ok: false, reason: 'no product data on this page' };
      return { ok: true, nodeId: id, reason: data.price ? `${data.price} ${data.currency}`.trim() : data.sku, data };
    },
    build: (r) => ({ kind: 'product', nodeId: r.nodeId, ...r.data }),
  });

  // ── Saving a scan result ──
  function listRecipe(el, base, wanted) {
    const scope = L.recipe.scopeInfo(el), found = L.recipe.propose(el).candidates;
    if (!found.length) throw new Error('Could not build a list rule here. Use “Teach a custom list”.');
    const best = [...found].sort((a, b) => Math.abs(a.count - wanted) - Math.abs(b.count - wanted))[0];
    const draft = { ...base, scope, item: best.item, fields: [] };
    const fields = L.recipe.suggestFields(draft).fields.filter((f) => f.selected !== false);
    if (!fields.length) throw new Error('No fields found in these items. Use “Teach a custom list”.');
    return L.recipe.normalize({ ...draft, fields });
  }

  function draft(pattern, name, site) {
    const hit = L.lastScan && L.lastScan[pattern];
    if (!hit || !hit.el || !hit.el.isConnected) throw new Error('Scan the page again before saving');
    const base = { v: 1, name, site };
    if (pattern === 'list') return { ...listRecipe(hit.el, base, hit.count), kind: 'list' };
    const scope = L.recipe.scopeInfo(hit.el);
    return { v: 2, kind: pattern, name, site, scope: { locators: scope.locators, fingerprint: scope.fingerprint } };
  }

  // ── Replaying a non-list recipe ──
  function replay(recipe) {
    const wasActive = L.inspect.isActive();
    if (wasActive) L.inspect.refresh(); else L.inspect.start();
    try {
      const snap = L.inspect.snapshot(), root = snap.root.id;
      const el = L.recipe.scopeEl(recipe.scope), node = el && snap.byEl.get(el);
      let res = L.inspect.detectPatterns(node ? node.id : root, [recipe.kind]).results[0];
      let degraded = !node;
      if ((!res || !res.ok) && node) { res = L.inspect.detectPatterns(root, [recipe.kind]).results[0]; degraded = true; }
      if (!res || !res.ok) return { status: 'broken', reason: (res && res.reason) || 'this pattern is not available', item: null };
      const item = L.output.renderInspectResults('markdown', [res]).items[0];
      return { status: degraded ? 'degraded' : 'ok', reason: degraded ? 'The saved spot was not found, so the whole page was searched' : '', item };
    } finally {
      if (!wasActive) L.inspect.stop();
    }
  }

  L.anyRecipe = { draft, replay };
})();
