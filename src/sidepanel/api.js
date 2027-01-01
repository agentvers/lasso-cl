// Thin wrapper around tabs/scripting/messaging. The panel never touches storage directly: it asks the background.
import { CONTENT_FILES } from '../shared/content-files.js';

export async function activeTab() { const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); return t || null; }

export async function send(tabId, type, payload = {}) {
  const r = await chrome.tabs.sendMessage(tabId, { lasso: true, type, ...payload });
  if (!r || !r.ok) throw new Error((r && r.error) || 'No response from page');
  return r.data;
}

/** Inject (or refresh) the engine. Only called when the user acts (Inspect / Run) — never on tab switches. */
export async function ensureEngine(tabId) {
  const version = chrome.runtime.getManifest().version;
  try { const p = await send(tabId, 'PING'); if (p.version === version) return; } catch (_) { /* not injected yet */ }
  await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
}

export async function bg(type, payload = {}) {
  const r = await chrome.runtime.sendMessage({ lasso: true, type, ...payload });
  if (!r || !r.ok) throw new Error((r && r.error) || 'Background error');
  return r.data;
}

/** A long-lived port to the page: when the panel closes, Chrome disconnects it and the page is released. */
export function connectPort(tabId) {
  try { return chrome.tabs.connect(tabId, { name: 'lasso-panel' }); } catch (_) { return null; }
}

export const isPermissionError = (e) => /cannot access|missing host permission|activeTab|permission|not allowed/i.test(String((e && e.message) || e));

export const isRestricted = (url = '') => !url || /^(chrome|edge|about|file|chrome-extension|view-source|devtools):/i.test(url) || /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);

/** Honest message per restricted scheme: a file:// page can never be injected (no host permission). */
export const restrictedMessage = (url = '') => /^file:/i.test(url)
  ? 'Lasso can’t run on file:// pages. Serve the file over http:// instead, or open a regular web page.'
  : 'Lasso can’t run on browser pages or the Web Store. Open a regular web page.';

/** Stage-0 info from the tab itself — no script runs in the page. */
export function lightFromTab(tab) {
  let hostname = '', path = '';
  try { const u = new URL(tab.url); hostname = u.hostname; path = u.pathname; } catch (_) { /* ignore */ }
  const title = tab.title || '';
  const parts = title.split(/\s[|\u2013\u2014-]\s/);
  const siteName = (parts.length > 1 ? parts[parts.length - 1].trim() : '') || hostname.replace(/^www\./, '');
  return { url: tab.url || '', hostname, path, siteName, title };
}

/** "/c/6f2a-11" → "/c/*": ids, numbers and long hex segments become wildcards so a recipe fits sibling pages. */
export function pathPatternOf(url, kind) {
  try {
    if (kind === 'article' || kind === 'product') {
      const parts = new URL(url).pathname.replace(/\/$/, '').split('/');
      // A slug names one page: wildcard it so the recipe fits sibling pages.
      if (parts.length > 1 && parts[parts.length - 1].includes('-')) {
        parts[parts.length - 1] = '*';
        return parts.map((s) => (/^\d+$/.test(s) ? '*' : s)).join('/');
      }
    }
    const segs = new URL(url).pathname.split('/').map((s) => (/^\d+$/.test(s) || /^[0-9a-f-]{8,}$/i.test(s) || (/\d/.test(s) && s.length > 12) ? '*' : s));
    const p = segs.join('/').replace(/(\/\*)+$/, '/*');
    return p || '/';
  } catch (_) { return '*'; }
}
export function pathMatches(pattern, url) {
  try {
    if (!pattern || pattern === '*') return true;
    const path = new URL(url).pathname;
    const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$');
    return re.test(path) || re.test(path.replace(/\/$/, ''));
  } catch (_) { return false; }
}

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** Tiny ZIP writer (stored, no compression) for multi-file exports. */
export function makeZip(files) {
  const enc = new TextEncoder();
  const chunks = [], central = [];
  let offset = 0;
  const d = new Date(), dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    chunks.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}


