// OWNED BY AGENT 2 — Screen 6b: checkout. Traveller / passport, driver licence, cruise guests, extras, card →
// tokenize at /api/payments/tokenize FIRST (the PAN never goes to checkout), then POST checkout with a stable
// Idempotency-Key per basket attempt; the pay button is disabled while in flight (double-tap safe).
import { h, mount, money, fmtDate, errorCard, spinnerCard, field, select, announce, isoDay } from '../ui.js';
import { post } from '../api.js';
import { t, productLabel } from '../i18n.js';
import { store } from '../store.js';
import { navigate } from '../router.js';
import { loadBasket } from '../basket.js';
import { countdown, totalsTable } from './basket.js';

// Payment token is reused for retries of the same attempt (same key ⇒ same request body ⇒ replay, not mismatch).
const attemptTokens = new Map(); // idempotencyKey -> { fingerprint, token }

function luhn(num) {
  let sum = 0, alt = false;
  for (let i = num.length - 1; i >= 0; i--) { let n = +num[i]; if (alt) { n *= 2; if (n > 9) n -= 9; } sum += n; alt = !alt; }
  return sum % 10 === 0;
}

export default async function checkoutView(el) {
  mount(el, spinnerCard());
  let b;
  try { b = await loadBasket(); } catch (e) { mount(el, errorCard(e, () => checkoutView(el))); return; }
  if (!b || !(b.items || []).some((i) => i.status === 'held')) { navigate('/basket'); return; }
  if (b.status !== 'open' && b.checkout?.id) { navigate('/checkout/' + encodeURIComponent(b.checkout.id)); return; }
  const items = b.items.filter((i) => i.status === 'held');
  const has = (p) => items.some((i) => i.product === p);
  const needPassport = has('flights') || has('cruises');
  const count = Math.max(1, ...items.map((i) => Number(i.params?.passengers ?? i.meta?.passengers ?? i.params?.guests ?? i.meta?.guests ?? 1)));
  const cruiseEnd = Math.max(0, ...items.filter((i) => i.product === 'cruises').map((i) => Number(i.meta?.returnAt ?? i.endAt) || 0));
  const passportMin = cruiseEnd ? (() => { const d = new Date(cruiseEnd); d.setMonth(d.getMonth() + 6); return isoDay(d); })() : null;
  const cd = countdown(b, { onExpire: () => { payBtn.disabled = true; } });

  const errBox = h('div', { class: 'card card-error', role: 'alert', hidden: true, tabindex: '-1' });
  const showErr = (msg) => { errBox.hidden = !msg; errBox.textContent = msg || ''; if (msg) errBox.focus(); };

  // ---------- travellers ----------
  const travellerSets = [];
  for (let i = 0; i < count; i++) {
    const p = `tv${i}-`;
    const inputs = {
      firstName: h('input', { type: 'text', name: p + 'firstName', autocomplete: i === 0 ? 'given-name' : 'off', required: true }),
      lastName: h('input', { type: 'text', name: p + 'lastName', autocomplete: i === 0 ? 'family-name' : 'off', required: true }),
      dob: h('input', { type: 'date', name: p + 'dob', max: isoDay(new Date()), required: needPassport }),
      nationality: h('input', { type: 'text', name: p + 'nationality', autocomplete: i === 0 ? 'country-name' : 'off', required: needPassport }),
      type: select(p + 'type', [['adult', t('pax.adult')], ['child', t('pax.child')], ['infant', t('pax.infant')]], 'adult'),
      passportNumber: needPassport ? h('input', { type: 'text', name: p + 'passportNumber', autocomplete: 'off', required: true, spellcheck: 'false', maxlength: '20' }) : null,
      passportExpiry: needPassport ? h('input', { type: 'date', name: p + 'passportExpiry', required: true, min: passportMin || isoDay(new Date()) }) : null,
      meal: has('flights') ? select(p + 'meal', [['', t('extras.mealStandard')], ['VGML', t('extras.mealVeg')], ['MOML', t('extras.mealHalal')], ['KSML', t('extras.mealKosher')], ['GFML', t('extras.mealGluten')], ['CHML', t('extras.mealChild')]], '') : null,
      assistance: h('input', { type: 'checkbox', name: p + 'assist' }),
    };
    travellerSets.push(inputs);
  }
  const travellersFs = travellerSets.map((x, i) => h('fieldset', { class: 'card flat' },
    h('legend', null, i === 0 ? t('checkout.leadTraveller') : t('checkout.travellerN', { n: i + 1 })),
    h('div', { class: 'grid grid-2' }, field(t('checkout.firstName'), x.firstName), field(t('checkout.lastName'), x.lastName)),
    h('div', { class: 'grid grid-3' }, field(t('checkout.dob'), x.dob), field(t('checkout.nationality'), x.nationality), field(t('checkout.paxType'), x.type)),
    needPassport ? h('div', { class: 'grid grid-2' }, field(t('checkout.passportNumber'), x.passportNumber, t('checkout.passportHint')),
      field(t('checkout.passportExpiry'), x.passportExpiry, passportMin ? t('checkout.passportCruise', { date: fmtDate(passportMin) }) : null)) : null,
    x.meal ? field(t('extras.meal'), x.meal) : null,
    h('label', { class: 'check' }, x.assistance, t('extras.assistance'))));

  // ---------- contact ----------
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'email', required: true, value: store.user?.email || '' });
  const phone = h('input', { type: 'tel', name: 'phone', autocomplete: 'tel', required: true });

  // ---------- driver ----------
  let driver = null;
  if (has('cars')) {
    driver = {
      who: select('driverWho', travellerSets.map((_, i) => [String(i), i === 0 ? t('checkout.leadTraveller') : t('checkout.travellerN', { n: i + 1 })]), '0'),
      licenceNumber: h('input', { type: 'text', name: 'licenceNumber', autocomplete: 'off', required: true, spellcheck: 'false', maxlength: '30' }),
      licenceCountry: h('input', { type: 'text', name: 'licenceCountry', autocomplete: 'off', required: true }),
      licenceExpiry: h('input', { type: 'date', name: 'licenceExpiry', required: true, min: isoDay(new Date()) }),
    };
  }
  const carItems = items.filter((i) => i.product === 'cars');
  const driverFs = driver ? h('fieldset', { class: 'card flat' }, h('legend', null, t('checkout.driver')),
    h('p', { class: 'small muted' }, t('checkout.driverHint', { age: carItems[0]?.meta?.driverAge ?? carItems[0]?.params?.driverAge ?? '' })),
    field(t('checkout.mainDriver'), driver.who),
    h('div', { class: 'grid grid-3' }, field(t('checkout.licenceNumber'), driver.licenceNumber), field(t('checkout.licenceCountry'), driver.licenceCountry), field(t('checkout.licenceExpiry'), driver.licenceExpiry))) : null;

  // ---------- cruise guests / extras ----------
  const dining = has('cruises') ? select('dining', [['', t('extras.diningAny')], ['early', t('extras.diningEarly')], ['late', t('extras.diningLate')], ['anytime', t('extras.diningAnytime')]], '') : null;
  const hotelReq = has('hotels') ? h('textarea', { name: 'hotelRequests', rows: '2', maxlength: '300' }) : null;
  const arrival = has('hotels') ? h('input', { type: 'time', name: 'arrivalTime' }) : null;
  const extrasFs = (dining || hotelReq) ? h('fieldset', { class: 'card flat' }, h('legend', null, t('checkout.extras')),
    dining ? h('div', null, h('p', { class: 'small muted' }, t('checkout.cruiseGuestsHint', { n: Math.max(...items.filter((i) => i.product === 'cruises').map((i) => Number(i.params?.guests ?? 2))) })), field(t('extras.dining'), dining)) : null,
    hotelReq ? h('div', { class: 'grid grid-2' }, field(t('extras.hotelRequests'), hotelReq), field(t('extras.arrivalTime'), arrival)) : null) : null;

  // ---------- card ----------
  const card = {
    number: h('input', { type: 'text', name: 'cc-number', inputmode: 'numeric', autocomplete: 'cc-number', required: true, maxlength: '23', placeholder: '4242 4242 4242 4242', dir: 'ltr' }),
    holder: h('input', { type: 'text', name: 'cc-name', autocomplete: 'cc-name', required: true }),
    exp: h('input', { type: 'text', name: 'cc-exp', inputmode: 'numeric', autocomplete: 'cc-exp', required: true, placeholder: 'MM/YY', maxlength: '5', dir: 'ltr' }),
    cvc: h('input', { type: 'password', name: 'cc-csc', inputmode: 'numeric', autocomplete: 'cc-csc', required: true, maxlength: '4', dir: 'ltr' }),
  };
  card.number.addEventListener('input', () => { const d = card.number.value.replace(/\D/g, '').slice(0, 19); card.number.value = d.replace(/(.{4})/g, '$1 ').trim(); });
  card.exp.addEventListener('input', () => { const d = card.exp.value.replace(/\D/g, '').slice(0, 4); card.exp.value = d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d; });
  const cardFs = h('fieldset', { class: 'card flat' }, h('legend', null, t('checkout.payment')),
    field(t('checkout.cardNumber'), card.number, t('checkout.testCards')),
    field(t('checkout.cardHolder'), card.holder),
    h('div', { class: 'grid grid-2' }, field(t('checkout.expiry'), card.exp), field(t('checkout.cvc'), card.cvc)),
    h('p', { class: 'small muted' }, '🔒 ', t('checkout.secureNote')));

  const policy = select('onPartialFailure', [['ask', t('checkout.policyAsk')], ['keep_rest', t('checkout.policyKeep')], ['release_all', t('checkout.policyRelease')]], 'ask');
  const payBtn = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, t('checkout.pay', { total: totalLabel(b) }));

  function collect() {
    const travellers = travellerSets.map((x, i) => {
      const tv = { type: x.type.value, firstName: x.firstName.value.trim(), lastName: x.lastName.value.trim(), dob: x.dob.value || undefined, nationality: x.nationality.value.trim() || undefined };
      if (x.passportNumber) { tv.passportNumber = x.passportNumber.value.replace(/\s/g, '').toUpperCase(); tv.passportExpiry = x.passportExpiry.value; }
      if (x.meal?.value) tv.mealPreference = x.meal.value;
      if (x.assistance.checked) tv.specialAssistance = true;
      if (i === 0) { tv.email = email.value.trim(); tv.phone = phone.value.trim(); tv.lead = true; }
      return tv;
    });
    if (driver) {
      const d = travellers[Number(driver.who.value) || 0];
      d.driver = true; d.licenceNumber = driver.licenceNumber.value.replace(/\s/g, '').toUpperCase();
      d.licenceCountry = driver.licenceCountry.value.trim(); d.licenceExpiry = driver.licenceExpiry.value;
    }
    if (dining?.value) travellers.forEach((tv) => { tv.diningPreference = dining.value; });
    if (hotelReq?.value.trim()) travellers[0].hotelRequests = hotelReq.value.trim();
    if (arrival?.value) travellers[0].arrivalTime = arrival.value;
    return travellers;
  }

  function validate() {
    for (const inp of form.querySelectorAll('input, select, textarea')) inp.removeAttribute('aria-invalid');
    const bad = [...form.querySelectorAll('input[required], select[required]')].find((i) => !i.value.trim());
    if (bad) { bad.setAttribute('aria-invalid', 'true'); bad.focus(); return t('checkout.fillRequired'); }
    if (passportMin) for (const x of travellerSets) if (x.passportExpiry && x.passportExpiry.value < passportMin) { x.passportExpiry.setAttribute('aria-invalid', 'true'); x.passportExpiry.focus(); return t('checkout.passportCruise', { date: fmtDate(passportMin) }); }
    const pan = card.number.value.replace(/\D/g, '');
    if (pan.length < 13 || !luhn(pan)) { card.number.setAttribute('aria-invalid', 'true'); card.number.focus(); return t('checkout.cardInvalid'); }
    const [mm, yy] = card.exp.value.split('/').map(Number);
    const expEnd = new Date(2000 + (yy || 0), mm || 0, 1);
    if (!mm || mm > 12 || !yy || expEnd <= new Date()) { card.exp.setAttribute('aria-invalid', 'true'); card.exp.focus(); return t('checkout.expiryInvalid'); }
    if (!/^\d{3,4}$/.test(card.cvc.value)) { card.cvc.setAttribute('aria-invalid', 'true'); card.cvc.focus(); return t('checkout.cvcInvalid'); }
    return null;
  }

  let busy = false;
  const form = h('form', {
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      if (busy) return; // double-tap safe
      showErr(null);
      const v = validate();
      if (v) { showErr(v); return; }
      busy = true; payBtn.disabled = true; payBtn.setAttribute('aria-busy', 'true');
      const label = payBtn.textContent;
      payBtn.textContent = t('checkout.processing');
      announce(t('checkout.processing'));
      const key = store.checkoutKey(b.id);
      try {
        // 1) tokenize the card (PAN only ever goes to the payments module)
        const pan = card.number.value.replace(/\D/g, '');
        const [mm, yy] = card.exp.value.split('/').map(Number);
        const fp = pan.slice(-4) + '|' + mm + '|' + yy + '|' + card.holder.value.trim();
        let tok = attemptTokens.get(key);
        if (!tok || tok.fingerprint !== fp) {
          const r = await post('/api/payments/tokenize', { cardNumber: pan, expMonth: mm, expYear: 2000 + yy, cvc: card.cvc.value, holder: card.holder.value.trim() });
          tok = { fingerprint: fp, token: r.token || r.paymentToken || r.id };
          attemptTokens.set(key, tok);
        }
        card.cvc.value = ''; // never keep the CVC around
        // 2) checkout with a stable Idempotency-Key
        const body = { travellers: collect(), paymentToken: tok.token, onPartialFailure: policy.value };
        let chk;
        try { chk = await post(`/api/baskets/${encodeURIComponent(b.id)}/checkout`, body, { idempotencyKey: key, timeoutMs: 60000 }); }
        catch (err) {
          if (err.code === 'IDEMPOTENCY_MISMATCH') {
            // Details changed after a previous attempt: start a new attempt (DB still allows only one live checkout per basket).
            store.resetCheckoutKey(b.id);
            const k2 = store.checkoutKey(b.id);
            attemptTokens.set(k2, tok);
            chk = await post(`/api/baskets/${encodeURIComponent(b.id)}/checkout`, body, { idempotencyKey: k2, timeoutMs: 60000 });
          } else throw err;
        }
        cd.stop();
        navigate('/checkout/' + encodeURIComponent(chk.id));
      } catch (err) {
        busy = false; payBtn.disabled = false; payBtn.removeAttribute('aria-busy'); payBtn.textContent = label;
        if (err.status === 0) { showErr(t('checkout.networkRetry')); return; } // same key on retry ⇒ never charged twice
        const det = err.details?.problems?.map((p) => p.message).join(' ');
        showErr(det || err.message || t('error.generic'));
        if (err.code === 'TOKENIZE_FAILED' || err.details?.field) card.number.focus();
      }
    },
  },
  h('section', { class: 'stack', 'aria-labelledby': 'trav-h' }, h('h2', { id: 'trav-h' }, t('checkout.travellers')), travellersFs),
  h('fieldset', { class: 'card flat' }, h('legend', null, t('checkout.contact')), h('div', { class: 'grid grid-2' }, field(t('auth.email'), email), field(t('checkout.phone'), phone))),
  driverFs, extrasFs, cardFs,
  field(t('checkout.ifFails'), policy, t('checkout.ifFailsHint')),
  payBtn);

  mount(el,
    h('nav', { class: 'small' }, h('a', { href: '#/basket' }, '← ' + t('checkout.backToBasket'))),
    h('h1', null, t('checkout.title')),
    cd.el, errBox,
    h('div', { class: 'picker-layout' }, form,
      h('aside', { class: 'card sticky-summary', 'aria-label': t('basket.summary') },
        h('h2', { class: 'h3' }, t('basket.summary')),
        h('ul', { class: 'plain-list small' }, items.map((i) => h('li', { class: 'row between' }, h('span', null, productLabel(i.product) + ': ' + i.title), h('span', null, money(i.priceMinor))))),
        totalsTable(b.totals, { itemsById: new Map(items.map((i) => [i.id, i])) }),
        has('cruises') ? h('p', { class: 'small muted' }, t('checkout.cruiseDepositNote')) : null)));
  return () => cd.stop();
}

function totalLabel(b) {
  const d = b.totals?.display;
  if (d?.totalMinor != null) {
    try { return new Intl.NumberFormat(document.documentElement.lang === 'ar' ? 'ar-AE-u-nu-latn' : 'en-GB', { style: 'currency', currency: b.totals.currency || 'AED' }).format(d.totalMinor / 100); } catch { /* fallthrough */ }
  }
  return money(b.totals?.aed?.totalMinor);
}
