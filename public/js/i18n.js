// OWNED BY AGENT 2 — i18n: en (default) + ar (RTL). All UI text goes through t().
import en from './i18n/en.js';

const LS_KEY = 'skyway.lang';
let lang = 'en';
let dict = en;
const listeners = new Set();

export const LANGS = [{ code: 'en', label: 'English' }, { code: 'ar', label: 'العربية' }];

/** Translate key, interpolating {name} placeholders. Falls back to English, then the key. */
export function t(key, vars) {
  let s = dict[key] ?? en[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? vars[k] === 0 ? String(vars[k]) : m));
  return s;
}

export function getLang() { return lang; }
export function isRtl() { return lang === 'ar'; }
/** BCP-47 locale for Intl (Latin digits in Arabic for readability of prices/times). */
export function locale() { return lang === 'ar' ? 'ar-AE-u-nu-latn' : 'en-GB'; }

export async function setLang(code) {
  if (!LANGS.some((l) => l.code === code)) code = 'en';
  if (code === 'ar') {
    try { dict = (await import('./i18n/ar.js')).default; } catch { dict = en; code = 'en'; }
  } else dict = en;
  lang = code;
  try { localStorage.setItem(LS_KEY, code); } catch { /* private mode */ }
  const html = document.documentElement;
  html.lang = code;
  html.dir = code === 'ar' ? 'rtl' : 'ltr';
  for (const fn of listeners) { try { fn(code); } catch { /* ignore */ } }
}

export function onLangChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export async function initLang() {
  let saved = null;
  try { saved = localStorage.getItem(LS_KEY); } catch { /* ignore */ }
  if (!saved) saved = (navigator.language || 'en').toLowerCase().startsWith('ar') ? 'ar' : 'en';
  await setLang(saved);
}

/** Localised product label. */
export function productLabel(p) { return t('product.' + p); }
