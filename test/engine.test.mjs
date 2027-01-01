import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { CONTENT_FILES } from '../src/shared/content-files.js';
import { pathPatternOf, pathMatches } from '../src/sidepanel/api.js';

const para = 'This is a long paragraph of real article prose that explains things in detail, sentence after sentence, for readers. '.repeat(3);
const post = (title) => `<html><head><title>${title} - Blog</title><meta property="og:type" content="article"></head><body>
<div class="top"><a href="/a">Home</a> <a href="/b">Pricing</a></div>
<div class="post"><h1>${title}</h1>${`<p>${para}</p>`.repeat(6)}</div>
<div class="more">${[1, 2, 3, 4].map((i) => `<div class="card"><a href="/x${i}"><h4>Other story ${i}</h4></a><p>Teaser text for another story number ${i}.</p></div>`).join('')}</div></body></html>`;

function load(html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  for (const f of CONTENT_FILES) if (!/70-overlay|90-bridge/.test(f)) dom.window.eval(fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8'));
  return dom.window.Lasso;
}
const scan = (L, patterns) => { const s = L.inspect.start(); return L.inspect.detectPatterns(s.root.id, patterns).results; };
const markdown = (L, r) => L.output.renderInspectResults('markdown', [r]).items[0].rendered.text;

test('a blog post is typed as article and extracts only the post', () => {
  const L = load(post('First post'), 'https://b.example/blog/first-post');
  const probe = L.probePage();
  assert.equal(probe.type, 'article');
  assert.deepEqual([...probe.patterns], ['article']);
  const [r] = scan(L, ['article']);
  assert.ok(r.ok);
  assert.ok(!markdown(L, r).includes('Other story'));
});

test('a blog post is not reported as a chat', () => {
  const L = load(post('First post'), 'https://b.example/blog/first-post');
  assert.equal(scan(L, ['chat'])[0].ok, false);
});

test('an article recipe saved on one post works on a sibling post', () => {
  const a = load(post('First post'), 'https://b.example/blog/first-post');
  scan(a, ['article']);
  const site = { hostname: 'b.example', pathPattern: pathPatternOf('https://b.example/blog/first-post', 'article') };
  const recipe = a.anyRecipe.draft('article', 'Blog', site);
  assert.equal(site.pathPattern, '/blog/*');
  assert.ok(pathMatches(site.pathPattern, 'https://b.example/blog/second-post'));
  const b = load(post('Second post'), 'https://b.example/blog/second-post');
  const res = b.anyRecipe.replay(recipe);
  assert.equal(res.status, 'ok');
  assert.ok(res.item.rendered.text.includes('Second post'));
});

test('a product page is typed and read from structured data', () => {
  const ld = JSON.stringify({ '@type': 'Product', name: 'Argan oil', offers: { price: '120', priceCurrency: 'MAD' } });
  const L = load(`<script type="application/ld+json">${ld}</script><h1>Argan oil</h1><p>100 ml</p>`, 'https://s.example/products/argan-oil');
  assert.equal(L.probePage().type, 'product');
  const [r] = scan(L, ['product']);
  assert.ok(markdown(L, r).includes('120'));
});

test('a card grid is typed as listing and saved as a list recipe', () => {
  const cards = [1, 2, 3, 4, 5, 6, 7].map((i) => `<li class="p"><a href="/products/item-${i}"><h3>Item number ${i}</h3></a><span class="price">${i}0 DH</span><p>A short description of item ${i}.</p></li>`).join('');
  const L = load(`<main><ul class="grid">${cards}</ul></main>`, 'https://s.example/collections/all');
  assert.equal(L.probePage().type, 'listing');
  const [r] = scan(L, ['list']);
  assert.ok(r.ok);
  const recipe = L.anyRecipe.draft('list', 'Items', { hostname: 's.example', pathPattern: '/collections/all' });
  assert.equal(recipe.kind, 'list');
  assert.equal(L.recipe.test(recipe).itemCount, 7);
});

test('a page with no signals falls back to general patterns', () => {
  const L = load('<p>Hello</p>', 'https://x.example/');
  assert.equal(L.probePage().type, 'unknown');
});

test('a semantic table is typed and extracted with headers', () => {
  const L = load(`<table><thead><tr><th>Product</th><th>Price</th></tr></thead><tbody>
<tr><td>Argan oil</td><td>120</td></tr><tr><td>Shea cream</td><td>80</td></tr></tbody></table>`, 'https://s.example/shop');
  const [r] = scan(L, ['table']);
  assert.ok(r.ok);
  const text = markdown(L, r);
  assert.ok(text.includes('Product') && text.includes('Argan oil') && text.includes('120'));
});

test('a threaded chat is typed and read as messages', () => {
  const L = load(`<div class="thread">
<div data-role="user">Hello there, I need help with my order today please.</div>
<div data-role="assistant">Hi! Of course, what can I help you with right now?</div>
<div data-role="user">I would like to know the status of my recent order please.</div>
<div data-role="assistant">Sure, I can check that for you as soon as you confirm the order number.</div>
</div>`, 'https://c.example/chat');
  const [r] = scan(L, ['chat']);
  assert.ok(r.ok);
  assert.ok(markdown(L, r).includes('Hello there'));
});

test('a footer contact block is typed and read with email and phone', () => {
  const L = load(`<footer><h3>Acme</h3><a href="mailto:hello@acme.example">Email us</a><a href="tel:+15551234567">Call</a><address>123 Main St</address></footer>`, 'https://a.example/about');
  const [r] = scan(L, ['contact']);
  assert.ok(r.ok);
  assert.ok(markdown(L, r).includes('hello@acme.example'));
});

test('a large data table outranks article prose in the probe', () => {
  const rows = Array.from({ length: 24 }, (_, i) => `<tr><td>Row ${i + 1}</td><td>Alpha</td><td>Beta</td><td>100</td></tr>`).join('');
  const L = load(`<html><head><title>Population</title><script type="application/ld+json">${JSON.stringify({ '@type': 'Article', headline: 'Population' })}</script></head><body>${`<p>${para}</p>`.repeat(4)}<table><thead><tr><th>A</th><th>B</th><th>C</th><th>D</th></tr></thead><tbody>${rows}</tbody></table></body></html>`, 'https://example.com/list');
  assert.equal(L.probePage().type, 'table');
});

test('a contact page is probed as contact', () => {
  const L = load('<h1>Contact us</h1><p>Call +1 555 0100 or email hello@example.com</p>', 'https://example.com/contact');
  assert.equal(L.probePage().type, 'contact');
});

test('a footer phone alone does not make an about page a contact page', () => {
  const L = load('<h1>About</h1><p>We build things.</p><footer>Call +1 555 0100</footer>', 'https://example.com/about');
  assert.notEqual(L.probePage().type, 'contact');
});

test('a support heading alone does not make a product page a contact page', () => {
  const L = load('<h1>iPhone</h1><h2>Support</h2><p>Call +1 555 0100</p>', 'https://example.com/iphone/');
  assert.notEqual(L.probePage().type, 'contact');
});

test('a support URL with contact details is probed as contact', () => {
  const L = load('<h1>Support</h1><p>Call +1 555 0100</p>', 'https://example.com/support');
  assert.equal(L.probePage().type, 'contact');
});

test('a headerless table of results is extracted as a list', () => {
  const rows = Array.from({ length: 15 }, (_, i) => `<tr><td>${i + 1}</td><td><a href="/s${i + 1}">Story number ${i + 1}</a></td><td>Description text for story number ${i + 1} with enough words to count.</td></tr>`).join('');
  const nav = Array.from({ length: 5 }, (_, i) => `<a href="/n${i}">Link number ${i + 1} with a little text</a>`).join('');
  const L = load(`<div class="nav">${nav}</div><table>${rows}</table>`, 'https://example.com/list');
  const [r] = scan(L, ['list']);
  assert.ok(r.ok);
  const text = markdown(L, r);
  assert.ok(text.includes('Story number 15'));
  assert.ok(!text.includes('Link number 5'));
});
