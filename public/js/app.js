// OWNED BY AGENT 2 — SPA entry: i18n, meta (FX rates), header, routes, notifications.
import { initLang, setLang, getLang, LANGS, t, onLangChange } from './i18n.js';
import { store } from './store.js';
import { get } from './api.js';
import { h, mount, toast } from './ui.js';
import { route, startRouter, setGuard, rerender, parseHash, navigate } from './router.js';
import { initNotifications, bellButton } from './notify.js';
import { refreshBasketCount } from './basket.js';

const V = (name) => () => import(`./views/${name}.js`);

route('/', V('search'), { titleKey: 'nav.search' });
route('/login', V('auth'), { titleKey: 'auth.login' });
route('/signup', V('auth'), { titleKey: 'auth.signup' });
route('/flights', V('flights'), { titleKey: 'flights.title' });
route('/hotels', V('hotels'), { titleKey: 'hotels.title' });
route('/hotels/:id', V('hotel'), { titleKey: 'hotel.title' });
route('/cars', V('cars'), { titleKey: 'cars.title' });
route('/cruises', V('cruises'), { titleKey: 'cruises.title' });
route('/cruises/:id', V('cruise'), { titleKey: 'cruise.title' });
route('/package', V('package'), { titleKey: 'package.title' });
route('/basket', V('basket'), { titleKey: 'basket.title', auth: true });
route('/checkout', V('checkout'), { titleKey: 'checkout.title', auth: true });
route('/checkout/:id', V('result'), { titleKey: 'result.title', auth: true });
route('/trips', V('trips'), { titleKey: 'trips.title', auth: true });
route('/trips/:ref', V('trip'), { titleKey: 'trip.title', auth: true });
route('/notifications', V('notifications'), { titleKey: 'notif.title', auth: true });

setGuard((r, { path, query }) => {
  if (r.auth && !store.token) return { path: '/login', query: { next: path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : '') } };
  return null;
});

function renderNav() {
  const nav = document.getElementById('top-nav');
  const { path } = parseHash();
  const links = [['/', 'nav.search'], ['/trips', 'nav.trips']];
  mount(nav, links.map(([p, k]) => h('a', { href: '#' + p, 'aria-current': (p === '/' ? path === '/' : path.startsWith(p)) ? 'page' : null }, t(k))));
}

function renderTools() {
  const tools = document.getElementById('header-tools');
  const cur = h('select', { 'aria-label': t('nav.currency'), onchange: (e) => store.setCurrency(e.target.value) },
    store.currencies.map((c) => h('option', { value: c, selected: c === store.currency }, c)));
  const lang = h('select', { 'aria-label': t('nav.language'), onchange: (e) => setLang(e.target.value) },
    LANGS.map((l) => h('option', { value: l.code, selected: l.code === getLang(), lang: l.code }, l.label)));
  const basketBtn = h('a', { class: 'icon-btn', href: '#/basket', 'aria-label': t('nav.basketCount', { n: store.basketCount }) },
    h('span', { 'aria-hidden': 'true' }, '🧳'),
    store.basketCount ? h('span', { class: 'badge-count', 'aria-hidden': 'true' }, String(store.basketCount)) : null);
  const account = store.user
    ? h('button', { class: 'icon-btn', type: 'button', title: store.user.name || '', onclick: logout }, t('auth.logout'))
    : h('a', { class: 'icon-btn', href: '#/login' }, t('auth.login'));
  mount(tools, cur, lang, store.token ? bellButton() : null, basketBtn, account);
}

async function logout() {
  try { await import('./api.js').then((m) => m.post('/api/auth/logout', {})); } catch { /* ignore */ }
  store.setAuth(null, null);
  store.setBasket(null, 0);
  toast(t('auth.loggedOut'));
  navigate('/');
}

function renderChrome() {
  document.getElementById('skip-link').textContent = t('common.skip');
  document.querySelector('.brand-name').textContent = t('app.name');
  renderNav(); renderTools();
}

async function loadMeta() {
  try {
    const meta = await get('/api/meta', null, { timeoutMs: 5000 });
    store.meta = meta || null;
    const fx = meta?.fx || meta?.rates || meta?.fxRates;
    if (fx && typeof fx === 'object') store.rates = { AED: 1, ...store.rates, ...fx, AED: 1 };
    const curr = meta?.currencies;
    if (Array.isArray(curr) && curr.length) store.currencies = curr.map((c) => (typeof c === 'string' ? c : c.code)).filter(Boolean);
    if (!store.currencies.includes(store.currency)) store.setCurrency('AED');
  } catch { /* fallback rates from ARCHITECTURE §12 */ }
}

async function boot() {
  await initLang();
  renderChrome();
  await loadMeta();
  renderChrome();
  onLangChange(() => { renderChrome(); rerender(); });
  store.on('currency', () => { renderTools(); rerender(); });
  store.on('auth', () => { renderChrome(); initNotifications(); refreshBasketCount(); });
  store.on('basket', renderTools);
  store.on('unread', renderTools);
  store.on('unauthorized', () => { toast(t('error.sessionExpired'), 'bad'); });
  document.addEventListener('route', renderNav);
  initNotifications();
  refreshBasketCount();
  startRouter();
}

boot().catch((e) => {
  console.error(e);
  const main = document.getElementById('main');
  main.textContent = 'Teso Skyway could not start. Please reload.';
});
