// OWNED BY AGENT 2 — app state (auth, currency, meta rates, basket id, recent searches) + tiny pub/sub.
const LS = {
  get(k, d = null) { try { const v = localStorage.getItem('skyway.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { if (v == null) localStorage.removeItem('skyway.' + k); else localStorage.setItem('skyway.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const listeners = new Map();

export const store = {
  token: LS.get('token'),
  user: LS.get('user'),
  currency: LS.get('currency', 'AED'),
  currencies: ['AED', 'USD', 'EUR', 'GBP'],
  // Fallback FX = ARCHITECTURE §12 (AED per 1 unit); replaced by GET /api/meta.
  rates: { AED: 1, USD: 3.6725, EUR: 4.02, GBP: 4.68 },
  meta: null,
  basketId: LS.get('basketId'),
  basketCount: 0,
  unread: 0,

  on(evt, fn) { if (!listeners.has(evt)) listeners.set(evt, new Set()); listeners.get(evt).add(fn); return () => listeners.get(evt).delete(fn); },
  emit(evt, data) { for (const fn of listeners.get(evt) || []) { try { fn(data); } catch (e) { console.error(e); } } },

  setAuth(token, user) {
    this.token = token || null; this.user = user || null;
    LS.set('token', this.token); LS.set('user', this.user);
    if (!token) { this.basketId = null; LS.set('basketId', null); }
    this.emit('auth', this.user);
  },
  setCurrency(c) {
    if (!this.currencies.includes(c)) return;
    this.currency = c; LS.set('currency', c); this.emit('currency', c);
  },
  setBasket(id, count) {
    if (id !== undefined) { this.basketId = id; LS.set('basketId', id); }
    if (count !== undefined) this.basketCount = count;
    this.emit('basket', { id: this.basketId, count: this.basketCount });
  },
  setUnread(n) { this.unread = Math.max(0, n | 0); this.emit('unread', this.unread); },

  recent() { return LS.get('recent', []); },
  addRecent(entry) {
    const list = this.recent().filter((r) => r.hash !== entry.hash);
    list.unshift({ ...entry, at: Date.now() });
    LS.set('recent', list.slice(0, 6));
  },
  clearRecent() { LS.set('recent', []); },

  /** Per-basket checkout attempt key: stable across retries/double taps until the attempt is resolved. */
  checkoutKey(basketId, create = true) {
    const all = LS.get('chkKeys', {});
    if (!all[basketId] && create) {
      const a = new Uint8Array(16); crypto.getRandomValues(a);
      all[basketId] = 'chk-' + basketId + '-' + [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
      LS.set('chkKeys', all);
    }
    return all[basketId] || null;
  },
  resetCheckoutKey(basketId) { const all = LS.get('chkKeys', {}); delete all[basketId]; LS.set('chkKeys', all); },

  /** Session scratch (selected offers between screens). */
  scratch: {},
};

export { LS };
