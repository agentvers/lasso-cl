// Tiny observable store.
const listeners = new Set();
export const DEFAULT_CATALOG = [
  { id: 'article', label: 'Article' }, { id: 'product', label: 'Product' }, { id: 'table', label: 'Table' },
  { id: 'list', label: 'List' }, { id: 'chat', label: 'Chat' }, { id: 'contact', label: 'Contact' }, { id: 'text', label: 'Text' },
];
export const state = {
  tab: null, light: null, probe: null, patternPick: [], userPicked: false,
  inspect: null, selectedId: null, selected: null, breadcrumb: [],
  outputItems: [], dataFormatCache: {}, expandedResults: [], scanned: [], scanScopeLabel: 'Full page', outputMode: null, runOutput: null, dataFilter: '',
  format: 'markdown', bom: true, busy: false,
  sections: { recipes: true, scan: true, data: false },
  teachOpen: false, teach: null, recipes: [], recipesLoaded: false, recipeTests: {},
};
export const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const set = (patch) => { Object.assign(state, patch); for (const fn of listeners) fn(state); };
