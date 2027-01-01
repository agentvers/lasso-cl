"""Real Chromium, real panel/worker/engine code, stand-in chrome.* APIs: detect, scan, save, navigate, replay."""
import asyncio, functools, http.server, pathlib, tempfile, threading
from playwright.async_api import async_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parent.parent
PARA = 'This is a long paragraph of real article prose that explains things in detail, sentence after sentence. ' * 3
def post(title):
    return (f'<meta charset="utf-8"><meta property="og:type" content="article"><title>{title} - Blog</title><nav><a href="/">Home</a></nav>'
            f'<div class="post"><h1>{title}</h1>' + f'<p>{PARA}</p>' * 6 + '</div>')

class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.startswith('/blog/'):
            body = post(self.path.split('/')[-1].replace('-', ' ').title()).encode()
            self.send_response(200); self.send_header('Content-Type', 'text/html'); self.end_headers(); self.wfile.write(body)
        else:
            super().do_GET()

PAGE_SHIM = """
window.__listeners = [];
window.chrome = { runtime: { id: 'test',
  onMessage: { addListener: (f) => __listeners.push(f), removeListener() {} },
  onConnect: { addListener() {}, removeListener() {} },
  sendMessage: (m) => window.__toPanel(m) } };
window.__dispatch = (m) => new Promise((res) => { if (!__listeners.length) return res(null); __listeners[0](m, {}, res); });
"""
PANEL_SHIM = """
const store = {}, mine = [], updated = [], none = { addListener() {} };
let background;
window.chrome = {
  runtime: { getManifest: () => ({ version: '1.0.0' }), onInstalled: none, onStartup: none,
    onMessage: { addListener: (f) => mine.push(f) },
    sendMessage: async (m) => { await (background ||= import('/src/background/service-worker.js'));
      return new Promise((res) => { for (const f of mine) if (f(m, {}, res)) return; res(undefined); }); } },
  sidePanel: { setPanelBehavior: async () => {} },
  storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, JSON.parse(JSON.stringify(o))), remove: async (k) => delete store[k] } },
  scripting: { executeScript: ({ files }) => window.__inject(files) },
  tabs: { query: async () => [await window.__tab()], onActivated: none, onRemoved: none, onUpdated: { addListener: (f) => updated.push(f) },
    sendMessage: async (_id, m) => { const r = await window.__toTab(m); if (r === null) throw new Error('Receiving end does not exist'); return r; },
    connect: () => ({ onDisconnect: none, disconnect() {} }) },
};
window.__navigated = (url) => { for (const f of updated) { f(1, { url, status: 'loading' }); f(1, { status: 'complete' }); } };
"""

async def main():
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{server.server_port}'
    async with async_playwright() as p:
        browser = await p.chromium.launch(channel='chromium', headless=False, args=['--no-sandbox', '--no-proxy-server'])
        page, panel = await browser.new_page(), await browser.new_page(viewport={'width': 380, 'height': 900})
        errors = []
        for x in (page, panel):
            x.on('pageerror', lambda e: errors.append(str(e)))

        async def tab():
            return {'id': 1, 'url': page.url, 'title': await page.title(), 'windowId': 1}
        async def inject(files):
            for f in files:
                await page.add_script_tag(content=(ROOT / f).read_text())
        await page.expose_function('__toPanel', lambda m: None)
        await page.add_init_script(PAGE_SHIM)
        await panel.expose_function('__tab', tab)
        await panel.expose_function('__inject', inject)
        await panel.expose_function('__toTab', lambda m: page.evaluate('m => window.__dispatch(m)', m))
        await panel.add_init_script(PANEL_SHIM)

        await page.goto(base + '/blog/first-post')
        await panel.goto(base + '/src/sidepanel/index.html')
        await expect(panel.locator('#verdict h2')).to_have_text('This looks like an article')
        await panel.click('#scan')
        await expect(panel.locator('#card-data')).to_contain_text('1 found')
        await panel.click('text=Save recipe')
        await expect(panel.locator('#card-recipes')).to_contain_text('article recipe for /blog/*')
        await page.goto(base + '/blog/second-post')
        await panel.evaluate('u => window.__navigated(u)', page.url)
        await expect(panel.locator('#card-recipes')).to_contain_text('Found on this page')
        await panel.click('#card-recipes button:has-text("Run")')
        await expect(panel.locator('#card-data')).to_contain_text('Second Post')
        await panel.locator('#card-data select.fmt').first.select_option('json')
        await expect(panel.locator('#card-data')).to_contain_text('"kind": "article"')
        assert await panel.evaluate("Math.max(...[...document.querySelectorAll('.acc-card, .verdict, #inspectToggle')].map(e => e.getBoundingClientRect().right)) <= innerWidth"), 'panel overflows sideways'
        await panel.screenshot(path=str(pathlib.Path(tempfile.gettempdir()) / 'lasso-panel.png'), full_page=True)
        await panel.click('text=Teach a custom list')
        await expect(panel.locator('.sub-drawer')).to_be_visible()
        assert not errors, errors
        await browser.close()
    server.shutdown()
    print('browser test passed')

asyncio.run(main())
