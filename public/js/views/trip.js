// OWNED BY AGENT 2 — Screen 7b: one itinerary — e-tickets, hotel voucher, car voucher (what to bring), cruise documents;
// change / cancel (with refund) / add to trip / ask for help; one-tap refund on refund-offered items; printable.
import { h, mount, money, fmtDate, fmtDateTime, errorCard, spinnerCard, statusLabel, toast, modal, field, announce } from '../ui.js';
import { get, post } from '../api.js';
import { t, productLabel } from '../i18n.js';
import { store } from '../store.js';
import { navigate } from '../router.js';
import { onLive } from '../notify.js';

const DOC_LABEL = { 'e-ticket': 'doc.eticket', 'hotel-voucher': 'doc.hotelVoucher', 'car-voucher': 'doc.carVoucher', 'cruise-confirmation': 'doc.cruise' };
const SKIP_KEYS = new Set(['passportNumber', 'licenceNumber', 'licenseNumber', 'cardNumber']);
const human = (k) => (t('docf.' + k) === 'docf.' + k ? k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()) : t('docf.' + k));

function fmtVal(k, v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && /At$/.test(k)) return fmtDateTime(v);
  if (typeof v === 'number' && /Minor$/.test(k)) return money(v);
  if (typeof v === 'boolean') return v ? t('common.yes') : t('common.no');
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? Object.values(x).filter((y) => typeof y !== 'object').join(' ') : x)).join(', ');
  if (typeof v === 'object') return v.name || v.label || Object.values(v).filter((y) => typeof y !== 'object').join(' ');
  return String(v);
}

/** Render one document (e-ticket / voucher / cruise confirmation) as a printable block. */
function docBlock(doc, item) {
  const data = doc.data || {};
  const rows = Object.entries(data).filter(([k, v]) => !SKIP_KEYS.has(k) && k !== 'whatToBring' && k !== 'notes' && k !== 'itinerary' && fmtVal(k, v) != null && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 6));
  const bring = data.whatToBring || (doc.type === 'car-voucher' ? item.data?.whatToBring : null);
  const itin = Array.isArray(data.itinerary) ? data.itinerary : null;
  return h('section', { class: 'doc card flat', 'aria-label': doc.title || t(DOC_LABEL[doc.type] || 'doc.document') },
    h('div', { class: 'row between' }, h('h4', null, t(DOC_LABEL[doc.type] || 'doc.document')), doc.number ? h('span', { class: 'ref' }, doc.number) : null),
    doc.title ? h('p', { class: 'small' }, doc.title) : null,
    rows.length ? h('dl', { class: 'doc-grid small' }, rows.flatMap(([k, v]) => [h('dt', null, human(k)), h('dd', null, fmtVal(k, v))])) : null,
    bring?.length ? h('div', { class: 'bring' }, h('strong', null, t('cars.whatToBring')), h('ul', { class: 'small' }, bring.map((b) => h('li', null, typeof b === 'string' ? b : b.label || b.text)))) : null,
    Array.isArray(data.notes) ? h('ul', { class: 'small muted' }, data.notes.map((n) => h('li', null, n))) : null,
    itin ? h('details', null, h('summary', null, t('cruise.itinerary')), h('ol', { class: 'small' }, itin.map((d) => h('li', null, [d.day != null ? t('cruise.dayN', { n: d.day }) : null, d.portName || d.name || d.port].filter(Boolean).join(': '))))) : null);
}

export default async function tripView(el, { params }) {
  const ref = params.ref;
  async function load() {
    let trip;
    try { trip = await get('/api/trips/' + encodeURIComponent(ref)); } catch (e) { mount(el, errorCard(e, load)); return; }
    render(trip);
  }

  function helpDialog(item) {
    const reason = h('textarea', { rows: '3', maxlength: '500', required: true });
    const send = h('button', { class: 'btn btn-primary', type: 'submit' }, t('trip.sendHelp'));
    const dlg = modal(item ? t('trip.changeTitle', { title: item.title }) : t('trip.helpTitle'), h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); send.disabled = true;
        try {
          await post(`/api/trips/${encodeURIComponent(ref)}/help`, { reason: (item ? `[${t('trip.change')}] ${item.title}: ` : '') + reason.value.trim(), itemId: item?.id });
          dlg.close(); toast(t('trip.helpSent'), 'ok'); announce(t('trip.helpSent'));
        } catch (err) { send.disabled = false; toast(err.message || t('error.generic'), 'bad'); }
      },
    }, h('p', { class: 'small muted' }, item ? t('trip.changeHint') : t('trip.helpHint')), field(t('trip.message'), reason), send));
  }

  /** Self-service date change: quote first (allowed? fee + VAT), then move by N days. Falls back to a help request. */
  async function changeDialog(trip, item) {
    let quote;
    try { quote = await get(`/api/trips/${encodeURIComponent(ref)}/items/${encodeURIComponent(item.id)}/change`); }
    catch { helpDialog(item); return; }
    if (!quote.allowed) {
      const dlg = modal(t('trip.changeTitle', { title: item.title }), h('div', { class: 'stack' },
        h('p', null, quote.reason || t('trip.changeNotAllowed')),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-primary', type: 'button', onclick: () => { dlg.close(); helpDialog(item); } }, t('trip.askConsultant')),
          h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => dlg.close() }, t('trip.close')))));
      return;
    }
    const days = h('input', { type: 'number', min: '-30', max: '30', step: '1', value: '1', required: true, inputmode: 'numeric' });
    const preview = h('p', { class: 'small', 'aria-live': 'polite' });
    const upd = () => {
      const n = Number(days.value) || 0;
      const base = item.startAt ? fmtDateTime(item.startAt + n * 86_400_000) : '';
      preview.textContent = n ? t('trip.changeNewDate', { date: base }) : '';
    };
    days.addEventListener('input', upd); upd();
    const key = 'chg-' + item.id + '-' + Math.random().toString(36).slice(2); // one key per dialog → a double tap changes once
    const go = h('button', { class: 'btn btn-primary', type: 'submit' }, t('trip.confirmChange'));
    const feeText = quote.feeAedMinor ? t('trip.changeFee', { fee: money(quote.feeAedMinor), vat: money(quote.vatAedMinor), total: money(quote.totalAedMinor) }) : t('trip.changeFree');
    const dlg = modal(t('trip.changeTitle', { title: item.title }), h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); go.disabled = true;
        try {
          await post(`/api/trips/${encodeURIComponent(ref)}/items/${encodeURIComponent(item.id)}/change`, { days: Number(days.value) }, { idempotencyKey: key });
          dlg.close(); toast(t('trip.changed'), 'ok'); announce(t('trip.changed')); load();
        } catch (err) { go.disabled = false; toast(err.message || t('error.generic'), 'bad'); }
      },
    },
      h('p', { class: 'small muted' }, quote.note || ''),
      h('p', { class: 'small' }, feeText),
      field(t('trip.changeDays'), days), preview,
      h('p', { class: 'small muted' }, t('trip.changeLinked')),
      h('div', { class: 'row' }, go,
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => { dlg.close(); helpDialog(item); } }, t('trip.askConsultant')))));
  }

  function cancelDialog(trip, item) {
    const btn = h('button', { class: 'btn btn-danger', type: 'button' }, t('trip.confirmCancel'));
    const policy = item.data?.cancellation || item.data?.summary?.cancellation || item.data?.refundPolicy;
    const dlg = modal(t('trip.cancelTitle', { title: item.title }), h('div', { class: 'stack' },
      h('p', null, t('trip.cancelText')),
      policy ? h('p', { class: 'small' }, typeof policy === 'string' ? policy : policy.text || '') : null,
      h('p', { class: 'small muted' }, t('trip.paid', { amount: money(item.paidAedMinor) })),
      h('div', { class: 'row' }, btn, h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => dlg.close() }, t('trip.keepBooking')))));
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { const tr = await post(`/api/trips/${encodeURIComponent(ref)}/items/${encodeURIComponent(item.id)}/cancel`); dlg.close(); toast(t('trip.cancelled'), 'ok'); render(tr); }
      catch (e) { btn.disabled = false; toast(e.message || t('error.generic'), 'bad'); }
    });
  }

  async function acceptRefund(item, btn) {
    if (btn.dataset.busy) return; btn.dataset.busy = '1'; btn.disabled = true;
    try { const tr = await post(`/api/trips/${encodeURIComponent(ref)}/items/${encodeURIComponent(item.id)}/refund`); toast(t('trip.refunded'), 'ok'); announce(t('trip.refunded')); render(tr); }
    catch (e) { btn.disabled = false; delete btn.dataset.busy; toast(e.message || t('error.generic'), 'bad'); }
  }

  function render(trip) {
    const items = trip.items || [];
    const offers = trip.refundOffers || [];
    const links = trip.links || [];
    const itemCard = (it) => {
      const offer = offers.find((o) => o.itemId === it.id && o.status === 'offered');
      const linkedFrom = links.filter((l) => l.to === it.id).map((l) => items.find((x) => x.id === l.from)).filter(Boolean);
      const active = !['cancelled', 'refunded', 'cancelling'].includes(it.status);
      const refundBtn = offer ? h('button', { class: 'btn btn-primary', type: 'button' }, t('trip.oneTapRefund') + ' · ' + money(offer.amountAedMinor)) : null;
      refundBtn?.addEventListener('click', () => acceptRefund(it, refundBtn));
      const last = (it.history || []).slice(-1)[0];
      return h('article', { class: 'card trip-item' + (it.status === 'refund_offered' || it.status === 'needs_human' ? ' card-warn' : it.status === 'rebooked' ? ' card-info' : '') },
        h('div', { class: 'row between' },
          h('div', null, h('span', { class: 'chip' }, productLabel(it.product)), h('h3', null, it.title)),
          statusLabel(it.status)),
        h('p', { class: 'small' }, fmtDateTime(it.startAt), it.endAt ? ' – ' + fmtDateTime(it.endAt) : ''),
        it.supplierRef ? h('p', { class: 'small muted' }, t('trip.supplierRef', { ref: it.supplierRef })) : null,
        linkedFrom.length ? h('p', { class: 'small muted' }, t('trip.linkedTo', { title: linkedFrom.map((x) => x.title).join(', ') })) : null,
        it.status === 'rebooked' && last ? h('p', { class: 'small' }, t('trip.rebookedNote')) : null,
        it.status === 'needs_human' ? h('p', { class: 'small warn-text' }, t('trip.needsHuman')) : null,
        offer ? h('div', { class: 'card flat card-warn' }, h('p', null, t('trip.refundOffered', { amount: money(offer.amountAedMinor) })), refundBtn) : null,
        (it.documents || []).length ? h('div', { class: 'stack docs' }, it.documents.map((d) => docBlock(d, it))) : h('p', { class: 'small muted' }, t('trip.noDocs')),
        active ? h('div', { class: 'row no-print' },
          h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => changeDialog(trip, it) }, t('trip.change')),
          h('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: () => cancelDialog(trip, it) }, t('trip.cancel'))) : null);
    };
    const addToTrip = () => { store.scratch.addToTripRef = trip.ref; store.setBasket(null, 0); toast(t('trip.addingTo', { ref: trip.ref })); navigate('/'); };
    mount(el,
      h('nav', { class: 'small no-print' }, h('a', { href: '#/trips' }, '← ' + t('trips.title'))),
      h('div', { class: 'card' },
        h('div', { class: 'row between' }, h('h1', null, t('trips.tripRef', { ref: trip.ref })), statusLabel(trip.status)),
        h('p', { class: 'small muted' }, t('trip.booked', { date: fmtDate(trip.createdAt) }), ' · ', t('trips.total'), ' ', money(trip.totalAedMinor)),
        (trip.travellers || []).length ? h('p', { class: 'small' }, t('trip.travellers'), ': ', trip.travellers.map((x) => `${x.firstName || ''} ${x.lastName || ''}`.trim()).join(', ')) : null,
        h('div', { class: 'row no-print' },
          h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => window.print() }, t('trip.print')),
          h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: addToTrip }, t('trip.addToTrip')),
          h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => helpDialog(null) }, t('trip.askHelp')))),
      h('section', { class: 'stack', 'aria-label': t('trip.itinerary') }, items.length ? items.map(itemCard) : h('div', { class: 'card empty' }, t('trip.noItems'))));
  }

  mount(el, spinnerCard());
  await load();
  const unsub = onLive('notification', (n) => { const d = n?.data || {}; if (!d.tripRef || d.tripRef === ref) load(); });
  return unsub;
}
