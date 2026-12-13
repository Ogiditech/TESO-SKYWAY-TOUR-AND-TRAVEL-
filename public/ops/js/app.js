// Teso Skyway staff app — shell: login (password + authenticator code), hash router, live ops stream.
import { api, session, login, loginTotp, logout, openOpsStream, setUnauthorizedHandler } from './api.js';
import { h, clear, field, toast } from './util.js';
import { renderDashboard } from './dashboard.js';
import { renderQueue } from './queue.js';

const STAFF = ['consultant', 'ops', 'finance', 'admin'];
const main = document.getElementById('main');
const nav = document.getElementById('nav');
const userbox = document.getElementById('userbox');
const liveEl = document.getElementById('live-state');

// ---- live event bus (one SSE connection shared by all screens) ----
const listeners = new Set();
export const bus = {
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  live: false,
};
let stream = null;
function startStream() {
  stream?.close();
  stream = openOpsStream({
    onEvent: (type, data) => { for (const l of listeners) { try { l(type, data); } catch (e) { console.error(e); } } },
    onState: (s) => {
      bus.live = s === 'live';
      liveEl.textContent = s === 'live' ? 'live' : s === 'reconnecting' ? 'reconnecting' : 'offline';
      liveEl.className = `live-dot ${s === 'live' ? 'is-live' : s === 'reconnecting' ? 'is-reconnecting' : ''}`;
    },
  });
}

let cleanup = null;
function setScreenCleanup(fn) { cleanup = fn; }

function renderLogin(message) {
  nav.hidden = true; userbox.hidden = true;
  stream?.close();
  let challenge = null;
  let email = '';
  const err = h('p.error', { role: 'alert', 'aria-live': 'assertive' }, message || '');
  const emailIn = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true });
  const passIn = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true });
  const codeIn = h('input', { type: 'text', name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: '6', required: true });
  const step1 = h('div', field('Work email', emailIn), field('Password', passIn));
  const newPassIn = h('input', { type: 'password', name: 'new-password', autocomplete: 'new-password', minlength: '12' });
  const enrolInfo = h('div');
  const newPassField = field('New password (required by admin reset)', newPassIn);
  newPassField.hidden = true;
  const step2 = h('div', { hidden: true }, enrolInfo, field('Authenticator code', codeIn, 'Open your authenticator app and type the 6-digit code.'), newPassField);
  const submit = h('button.btn', { type: 'submit' }, 'Sign in');
  const form = h('form', { novalidate: false },
    step1, step2, err, submit);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.textContent = '';
    submit.disabled = true;
    try {
      let r;
      if (!challenge) {
        email = emailIn.value.trim();
        r = await login(email, passIn.value);
        if (!r.done) {
          challenge = r.challenge;
          if (challenge.enrolmentRequired && challenge.totp) {
            const t = challenge.totp;
            clear(enrolInfo, h('p.small', 'First sign-in: add this key to your authenticator app, then enter the code it shows.'),
              h('p', h('code', t.secret || t.base32 || '')), t.otpauthUri || t.uri ? h('p.small.muted', { style: 'word-break:break-all' }, t.otpauthUri || t.uri) : null);
          }
          if (challenge.mustReset) { newPassField.hidden = false; newPassIn.required = true; }
          step1.hidden = true; step2.hidden = false; submit.textContent = 'Verify';
          codeIn.focus();
          return;
        }
      } else {
        r = await loginTotp(challenge, codeIn.value.trim(), email, challenge.mustReset ? newPassIn.value : undefined);
      }
      if (!r.user || !STAFF.includes(r.user.role)) {
        await logout();
        err.textContent = 'This app is for Teso Skyway staff only.';
        challenge = null; step1.hidden = false; step2.hidden = true; submit.textContent = 'Sign in';
        return;
      }
      passIn.value = ''; codeIn.value = ''; newPassIn.value = '';
      route();
    } catch (e) {
      err.textContent = e.status === 429 ? 'Too many attempts — wait a minute and try again.' : (e.message || 'Sign-in failed');
    } finally { submit.disabled = false; }
  });
  clear(main, h('section.card.login', { 'aria-labelledby': 'login-h' }, h('h1#login-h', 'Staff sign-in'),
    h('p.muted', 'Operations, consultants, finance and admins. Two-step login with your authenticator app.'), form));
  emailIn.focus();
}

function route() {
  const user = session.user;
  if (!session.token || !user) return renderLogin();
  if (!STAFF.includes(user.role)) { session.clear(); return renderLogin('This app is for Teso Skyway staff only.'); }
  nav.hidden = false; userbox.hidden = false;
  document.getElementById('user-name').textContent = `${user.name || user.email || 'Staff'} · ${user.role}`;
  if (!stream) startStream();
  const name = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('?')[0];
  for (const a of nav.querySelectorAll('a')) { if (a.dataset.route === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  try { cleanup?.(); } catch { /* ignore */ }
  cleanup = null;
  const ctx = { user, bus, main, setCleanup: setScreenCleanup };
  if (name === 'queue') renderQueue(ctx);
  else renderDashboard(ctx);
  main.focus({ preventScroll: true });
}

setUnauthorizedHandler(() => { session.clear(); stream?.close(); stream = null; renderLogin('Your session has ended. Please sign in again.'); });
document.getElementById('logout').addEventListener('click', async () => {
  await logout(); stream?.close(); stream = null; toast('Signed out');
  location.hash = '#/dashboard';
  renderLogin();
});
window.addEventListener('hashchange', route);
route();
