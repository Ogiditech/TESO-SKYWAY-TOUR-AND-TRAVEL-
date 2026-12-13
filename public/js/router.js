// OWNED BY AGENT 2 — hash router with lazy view modules + focus management on route change.
import { mount, spinnerCard, errorCard, announce } from './ui.js';
import { t } from './i18n.js';

const routes = []; // { pattern: RegExp, keys: [], load: () => import(...), titleKey, auth }
let current = { cleanup: null, token: 0 };
let guard = null;

/** route('/flights/:id', () => import('./views/x.js'), { titleKey, auth }) */
export function route(path, load, opts = {}) {
  const keys = [];
  const pattern = new RegExp('^' + path.replace(/\/:(\w+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '/?$');
  routes.push({ path, pattern, keys, load, ...opts });
}
export function setGuard(fn) { guard = fn; }

export function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [p, qs = ''] = raw.split('?');
  return { path: p || '/', query: Object.fromEntries(new URLSearchParams(qs)) };
}
export function navigate(path, query) {
  let h = '#' + path;
  if (query) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    if (qs) h += '?' + qs;
  }
  if (location.hash === h) render(); else location.hash = h;
}
export function rerender() { render(); }

async function render() {
  const main = document.getElementById('main');
  const { path, query } = parseHash();
  let match = null, params = {};
  for (const r of routes) {
    const m = path.match(r.pattern);
    if (m) { match = r; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); break; }
  }
  const token = ++current.token;
  if (current.cleanup) { try { current.cleanup(); } catch { /* ignore */ } current.cleanup = null; }
  document.dispatchEvent(new CustomEvent('route', { detail: { path } }));
  if (!match) { mount(main, errorCard({ status: 404 })); focusMain(t('error.notFound')); return; }
  if (guard) { const redirect = guard(match, { path, query }); if (redirect) { navigate(redirect.path, redirect.query); return; } }
  mount(main, spinnerCard());
  try {
    const mod = await match.load();
    if (token !== current.token) return;
    const container = document.createElement('div');
    container.className = 'view stack';
    mount(main, container);
    const title = match.titleKey ? t(match.titleKey) : 'Teso Skyway';
    document.title = `${title} · Teso Skyway`;
    const cleanup = await mod.default(container, { params, query, path });
    if (token !== current.token) { if (typeof cleanup === 'function') cleanup(); return; }
    current.cleanup = typeof cleanup === 'function' ? cleanup : null;
    focusMain(title);
  } catch (e) {
    console.error(e);
    if (token === current.token) mount(main, errorCard(e, () => render()));
  }
}

let first = true;
function focusMain(title) {
  const main = document.getElementById('main');
  if (first) { first = false; return; } // don't steal focus on initial load
  const hdr = main.querySelector('h1');
  if (hdr) { hdr.setAttribute('tabindex', '-1'); hdr.focus({ preventScroll: false }); } else main.focus();
  window.scrollTo(0, 0);
  announce(title);
}

export function startRouter() {
  window.addEventListener('hashchange', render);
  render();
}
