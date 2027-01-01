// Background service worker: panel behaviour + the ONLY place that touches chrome.storage (charter rule).
// Stored data: saved recipes only (what the user taught Lasso). No browsing history, no page content.
import { CONTENT_FILES } from '../shared/content-files.js';
const RECIPES_KEY = 'recipes';   // { [id]: { id, name, site:{hostname,pathPattern}, recipe, createdAt, updatedAt, health } }
const MAX_RECIPES = 200;
const MAX_RECIPE_BYTES = 256 * 1024;
const utf8Bytes = (s) => new TextEncoder().encode(s).length;
const KINDS = ['article', 'table', 'chat', 'contact', 'text', 'product'];
const validRecipeShape = (r) => !!(r && typeof r === 'object' && r.scope &&
  (KINDS.includes(r.kind) ? Array.isArray(r.scope.locators) : r.item && Array.isArray(r.fields)));

function enablePanelOnActionClick() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(() => {
  enablePanelOnActionClick();
});
chrome.runtime.onStartup.addListener(enablePanelOnActionClick);
async function toggleInspect(tabId) {
  const ask = (type) => chrome.tabs.sendMessage(tabId, { lasso: true, type });
  const version = chrome.runtime.getManifest().version;
  const ping = await ask('PING').catch(() => null);
  if (!ping || !ping.data || ping.data.version !== version) await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
  const state = await ask('INSPECT_STATE');
  await ask(state && state.data && state.data.active ? 'INSPECT_STOP' : 'INSPECT_START');
  await chrome.runtime.sendMessage({ lasso: true, type: 'INSPECT_STARTED' }).catch(() => {}); // an open panel re-syncs
}
if (chrome.commands && chrome.commands.onCommand) chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd !== 'toggle-inspect' || !tab || !tab.id) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});   // must run inside the key press, before any await
  toggleInspect(tab.id).catch((e) => console.warn('Lasso: cannot inspect this page', e.message));
});

const readAll = async () => (await chrome.storage.local.get(RECIPES_KEY))[RECIPES_KEY] || {};

// Serialize read-modify-write updates so two panels can never lose each other's writes.
let queue = Promise.resolve();
const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

const newId = () => 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const meta = (e) => ({ id: e.id, kind: e.recipe.kind || 'list', name: e.name, site: e.site, createdAt: e.createdAt, updatedAt: e.updatedAt, health: e.health || null, untrusted: !!e.untrusted, fields: (e.recipe.fields || []).length, strategy: (e.recipe.collect || {}).strategy || 'static' });

const handlers = {
  async RECIPE_LIST({ hostname }) {
    const all = await readAll();
    return Object.values(all).filter((e) => !hostname || (e.site && e.site.hostname === hostname)).sort((a, b) => b.updatedAt - a.updatedAt).map(meta);
  },
  async RECIPE_GET({ id }) { const e = (await readAll())[id]; if (!e) throw new Error('Recipe not found'); return e; },
  RECIPE_SAVE({ entry }) {
    return serial(async () => {
      if (!entry || typeof entry !== 'object' || !validRecipeShape(entry.recipe)) throw new Error('Nothing to save');
      if (utf8Bytes(JSON.stringify(entry.recipe)) > MAX_RECIPE_BYTES) throw new Error('Recipe is too large');
      const all = await readAll(), now = Date.now();
      const prev = entry.id && all[entry.id];
      if (!prev && Object.keys(all).length >= MAX_RECIPES) throw new Error(`You can keep up to ${MAX_RECIPES} recipes — delete one first`);
      const id = prev ? entry.id : newId();
      all[id] = {
        id, name: String(entry.name || entry.recipe.name || 'Untitled recipe').slice(0, 80),
        site: { hostname: String((entry.site && entry.site.hostname) || '').slice(0, 120), pathPattern: String((entry.site && entry.site.pathPattern) || '*').slice(0, 200) },
        recipe: entry.recipe, untrusted: !!(prev && prev.untrusted), createdAt: prev ? prev.createdAt : now, updatedAt: now, health: entry.health || (prev && prev.health) || null,
      };
      await chrome.storage.local.set({ [RECIPES_KEY]: all });
      return meta(all[id]);
    });
  },
  RECIPE_TRUST({ id }) {
    return serial(async () => {
      const all = await readAll();
      if (!all[id]) return null;
      all[id].untrusted = false;
      await chrome.storage.local.set({ [RECIPES_KEY]: all });
      return meta(all[id]);
    });
  },
  RECIPE_HEALTH({ id, health }) {
    return serial(async () => {
      const all = await readAll();
      if (!all[id]) return null;
      all[id].health = health;   // health is bookkeeping, not an edit
      await chrome.storage.local.set({ [RECIPES_KEY]: all });
      return meta(all[id]);
    });
  },
  RECIPE_DELETE({ id }) { return serial(async () => { const all = await readAll(); delete all[id]; await chrome.storage.local.set({ [RECIPES_KEY]: all }); return { ok: true }; }); },
  async RECIPES_EXPORT() { return { format: 'lasso-recipes', version: 1, recipes: Object.values(await readAll()) }; },
  RECIPES_IMPORT({ recipes }) {
    return serial(async () => {
      if (!Array.isArray(recipes)) throw new Error('Not a Lasso recipe file');
      const all = await readAll(), now = Date.now();
      let added = 0;
      for (const e of recipes) {
        if (!e || typeof e !== 'object' || !validRecipeShape(e.recipe)) continue;
        if (utf8Bytes(JSON.stringify(e.recipe)) > MAX_RECIPE_BYTES || Object.keys(all).length >= MAX_RECIPES) continue;
        const id = newId();
        all[id] = { id, name: String(e.name || e.recipe.name || 'Imported recipe').slice(0, 80), site: { hostname: String((e.site && e.site.hostname) || '').slice(0, 120), pathPattern: String((e.site && e.site.pathPattern) || '*').slice(0, 200) }, recipe: e.recipe, untrusted: true, createdAt: now, updatedAt: now, health: null };
        added++;
      }
      await chrome.storage.local.set({ [RECIPES_KEY]: all });
      return { added };
    });
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (!msg || msg.lasso !== true || !Object.prototype.hasOwnProperty.call(handlers, msg.type)) return false;   // page → panel messages are not ours
  Promise.resolve().then(() => handlers[msg.type](msg)).then((data) => send({ ok: true, data }), (e) => send({ ok: false, error: String((e && e.message) || e) }));
  return true;
});


