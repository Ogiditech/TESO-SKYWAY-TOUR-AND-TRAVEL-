// OWNED BY AGENT 2 — login (password → authenticator code) and sign-up (shows otpauth URI / secret for enrolment).
import { h, mount, field, toast, pick } from '../ui.js';
import { get, post } from '../api.js';
import { store } from '../store.js';
import { t } from '../i18n.js';
import { navigate } from '../router.js';

/** Try several endpoint spellings until one exists (security module is built in parallel). */
async function postFirst(paths, body) {
  let last;
  for (const p of paths) {
    try { return await post(p, body); } catch (e) {
      last = e;
      if (!(e.code === 'MISSING_ENDPOINT' || (e.status === 404 && !e.code?.startsWith?.('NOT_FOUND')))) throw e;
    }
  }
  throw last;
}

/** RFC 6238 TOTP via WebCrypto — only used to auto-fill codes for DEMO accounts that publish their secret. */
async function totpNow(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(base32).replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = '';
  for (const c of clean) { const v = alphabet.indexOf(c); if (v < 0) continue; bits += v.toString(2).padStart(5, '0'); }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Math.floor(Date.now() / 30000);
  const msg = new ArrayBuffer(8); const dv = new DataView(msg);
  dv.setUint32(0, Math.floor(counter / 2 ** 32)); dv.setUint32(4, counter >>> 0);
  const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const off = sig[sig.length - 1] & 15;
  const code = ((sig[off] & 127) << 24 | sig[off + 1] << 16 | sig[off + 2] << 8 | sig[off + 3]) % 1e6;
  return String(code).padStart(6, '0');
}

function finishLogin(res, next) {
  const token = pick(res, 'token', 'accessToken', 'access_token', 'session.token');
  const user = pick(res, 'user') || { id: pick(res, 'userId'), name: pick(res, 'name'), role: pick(res, 'role') };
  if (!token) return false;
  store.setAuth(token, user);
  toast(t('auth.welcome', { name: user?.name || '' }), 'ok');
  navigate(next && next.startsWith('/') && !next.startsWith('/login') ? next.split('?')[0] : '/', next && next.includes('?') ? Object.fromEntries(new URLSearchParams(next.split('?')[1])) : undefined);
  return true;
}

export default async function authView(el, { path, query }) {
  const next = query.next || '/';
  const isSignup = path === '/signup';
  const state = { step: 'password', challenge: null, email: '', demoSecret: null, enrol: null };

  const errBox = h('div', { role: 'alert', class: 'error-text', 'aria-live': 'assertive' });
  const showErr = (e) => { errBox.textContent = e ? (e.status === 429 ? t('error.rateLimited') : e.status === 401 ? t('auth.badCredentials') : (e.message || t('error.generic'))) : ''; };

  const demoBox = h('div');
  const formBox = h('div');
  mount(el,
    h('h1', null, isSignup ? t('auth.signup') : t('auth.login')),
    h('div', { class: 'grid grid-2' }, h('div', { class: 'card' }, formBox, errBox), demoBox));

  function passwordForm() {
    const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true, value: state.email });
    const pw = h('input', { type: 'password', name: 'password', autocomplete: isSignup ? 'new-password' : 'current-password', required: true, minlength: isSignup ? '8' : null });
    const name = isSignup ? h('input', { type: 'text', name: 'name', autocomplete: 'name', required: true }) : null;
    const submit = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, isSignup ? t('auth.createAccount') : t('auth.continue'));
    const form = h('form', {
      novalidate: false,
      onsubmit: async (e) => {
        e.preventDefault(); showErr(null);
        submit.disabled = true;
        state.email = email.value.trim();
        try {
          if (isSignup) {
            const res = await postFirst(['/api/auth/signup', '/api/auth/register'], { name: name.value.trim(), email: state.email, password: pw.value });
            const secret = pick(res, 'totp.secret', 'totpSecret', 'secret', 'mfa.secret', 'enrolment.secret', 'enrollment.secret');
            const uri = pick(res, 'totp.otpauthUri', 'totp.otpauthUrl', 'totp.uri', 'otpauthUri', 'otpauthUrl', 'otpauth', 'mfa.otpauthUri', 'enrolment.otpauthUri', 'enrollment.otpauthUri');
            state.enrol = { secret, uri, password: pw.value, res, pendingToken: pick(res, 'token', 'accessToken') };
            state.challenge = pick(res, 'ticket', 'challenge', 'challengeId', 'challengeToken', 'mfaToken', 'enrollmentToken', 'enrolmentToken');
            if (!secret && !uri && finishLogin(res, next)) return;
            state.step = 'enrol';
            render();
          } else {
            const res = await post('/api/auth/login', { email: state.email, password: pw.value });
            if (finishLogin(res, next)) return;
            state.challenge = pick(res, 'ticket', 'challenge', 'challengeId', 'challengeToken', 'mfaToken', 'loginToken', 'tempToken');
            if (res?.enrolmentRequired) {
              state.enrol = { secret: pick(res, 'totp.secret'), uri: pick(res, 'totp.otpauthUri'), password: pw.value, viaTicket: true };
              state.step = 'enrol';
            } else state.step = 'totp';
            render();
          }
        } catch (err) { showErr(err); } finally { submit.disabled = false; }
      },
    },
    name ? field(t('auth.name'), name) : null,
    field(t('auth.email'), email),
    field(t('auth.password'), pw, isSignup ? t('auth.passwordHint') : null),
    submit,
    h('p', { class: 'small' }, isSignup ? h('a', { href: '#/login' + (query.next ? '?next=' + encodeURIComponent(next) : '') }, t('auth.haveAccount'))
      : h('a', { href: '#/signup' + (query.next ? '?next=' + encodeURIComponent(next) : '') }, t('auth.noAccount'))));
    return form;
  }

  function totpForm(extra) {
    const code = h('input', { type: 'text', name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: '6', required: true });
    const submit = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, t('auth.verify'));
    const fill = state.demoSecret ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => { code.value = await totpNow(state.demoSecret); code.focus(); } }, t('auth.fillDemoCode')) : null;
    return h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); showErr(null);
        if (!/^\d{6}$/.test(code.value.trim())) { showErr({ message: t('auth.codeInvalid') }); code.setAttribute('aria-invalid', 'true'); code.focus(); return; }
        submit.disabled = true;
        const body = { ticket: state.challenge || undefined, code: code.value.trim() };
        try {
          let res;
          if (state.step === 'enrol') {
            const pending = state.enrol?.pendingToken;
            if (pending && !body.ticket) store.token = pending; // session from sign-up, used only for this call
            try { res = await post('/api/auth/totp/verify', body); } finally { if (pending && !body.ticket) store.token = null; }
            if (pending && !res?.token && res?.totpEnabled !== false) res = { ...res, token: pending, user: res?.user || state.enrol.res?.user };
            if (!finishLogin(res, next)) {
              // Enrolment confirmed but no session → log in with password + fresh code.
              const login = await post('/api/auth/login', { email: state.email, password: state.enrol.password });
              if (finishLogin(login, next)) return;
              state.challenge = pick(login, 'ticket', 'challenge', 'challengeId', 'challengeToken', 'mfaToken');
              state.step = 'totp'; render(); toast(t('auth.enrolDone'), 'ok');
            }
          } else {
            res = await post('/api/auth/login/totp', body);
            if (!finishLogin(res, next)) showErr({ message: t('error.generic') });
          }
        } catch (err) { showErr(err.status === 401 ? { message: t('auth.codeWrong') } : err); code.value = ''; code.focus(); } finally { submit.disabled = false; }
      },
    },
    extra,
    field(t('auth.code'), code, t('auth.codeHint')),
    fill, submit,
    h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { state.step = 'password'; render(); } }, t('common.back')));
  }

  function enrolBlock() {
    const { secret, uri } = state.enrol || {};
    return h('div', { class: 'stack' },
      h('h2', null, t('auth.enrolTitle')),
      h('ol', { class: 'small' }, h('li', null, t('auth.enrolStep1')), h('li', null, t('auth.enrolStep2')), h('li', null, t('auth.enrolStep3'))),
      secret ? h('div', null, h('div', { class: 'label' }, t('auth.secret')), h('code', { class: 'secret-code', dir: 'ltr' }, secret.replace(/(.{4})/g, '$1 ').trim())) : null,
      uri ? h('div', null, h('div', { class: 'label' }, t('auth.otpauth')), h('a', { href: uri, class: 'small break', dir: 'ltr' }, uri)) : null,
      !secret && !uri ? h('p', { class: 'muted small' }, t('auth.enrolNoSecret')) : null);
  }

  function render() {
    showErr(null);
    if (state.step === 'password') mount(formBox, passwordForm());
    else if (state.step === 'enrol') mount(formBox, totpForm(enrolBlock()));
    else mount(formBox, totpForm(h('div', null, h('h2', null, t('auth.twoStep')), h('p', { class: 'small muted' }, t('auth.twoStepHint')))));
    formBox.querySelector('input')?.focus();
  }
  render();

  // Demo accounts (only available when the server runs in demo mode).
  try {
    const data = await get('/api/auth/demo-accounts', null, { timeoutMs: 4000 });
    const accounts = Array.isArray(data) ? data : data?.accounts || data?.users || [];
    const travellers = accounts.filter((a) => !a.role || a.role === 'traveller').concat(accounts.filter((a) => a.role && a.role !== 'traveller'));
    if (travellers.length && !isSignup) {
      mount(demoBox, h('div', { class: 'card card-info' },
        h('h2', null, t('auth.demoTitle')), h('p', { class: 'small muted' }, t('auth.demoHint')),
        h('ul', { class: 'plain-list' }, travellers.map((a) => h('li', null,
          h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => {
            state.email = a.email || a.username || '';
            state.demoSecret = a.totpSecret || a.secret || a.totp?.secret || null;
            state.step = 'password'; render();
            const pw = formBox.querySelector('input[name=password]');
            if (pw && a.password) pw.value = a.password;
            formBox.querySelector('button[type=submit]')?.focus();
          } }, `${a.name || a.email} · ${t('role.' + (a.role || 'traveller'))}`))))));
    }
  } catch { /* not in demo mode */ }
}
