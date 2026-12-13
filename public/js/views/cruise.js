// OWNED BY AGENT 2 — Screen 5b: sailing details + cabin picker on the deck plan (size, max guests, category colours),
// deposit now + final payment due date.
import { h, mount, money, fmtDate, errorCard, spinnerCard, pick } from '../ui.js';
import { get } from '../api.js';
import { t } from '../i18n.js';
import { addToBasket } from '../basket.js';

export default async function cruiseView(el, { params, query }) {
  const guests = Math.min(8, Math.max(1, Number(query.guests || 2)));
  mount(el, spinnerCard());
  let s, plan;
  try {
    [s, plan] = await Promise.all([
      get(`/api/cruises/sailings/${encodeURIComponent(params.id)}`, { guests }),
      get(`/api/cruises/sailings/${encodeURIComponent(params.id)}/deckplan`, { guests }),
    ]);
  } catch (e) { mount(el, errorCard(e, () => cruiseView(el, { params, query }))); return; }

  const cats = new Map((s.categories || []).map((c) => [c.category, c]));
  const decks = plan?.decks || [];
  let deckIdx = Math.max(0, decks.findIndex((d) => (d.counts?.free ?? 1) > 0));
  let catFilter = '';
  let chosen = null;
  const deckBox = h('div');
  const summary = h('div', { class: 'card sticky-summary', 'aria-live': 'polite' });
  const addBtn = h('button', { class: 'btn btn-primary btn-block', type: 'button', disabled: true }, t('basket.add'));
  addBtn.addEventListener('click', () => chosen && addToBasket('cruises', { sailingId: s.sailingId ?? params.id, cabinId: chosen.cabinId, guests }, { button: addBtn }));

  function renderSummary() {
    const terms = s.paymentTerms || {};
    if (!chosen) {
      addBtn.disabled = true;
      mount(summary, h('h2', { class: 'h3' }, t('cruise.yourCabin')), h('p', { class: 'muted' }, t('cruise.pickCabin')), terms.text ? h('p', { class: 'small' }, termsText(terms)) : null, addBtn);
      return;
    }
    const c = cats.get(chosen.category) || {};
    const total = chosen.totalPriceMinor ?? c.fromPriceMinor;
    const deposit = terms.fullPaymentNow ? total : (total != null ? Math.ceil((total * (terms.depositRate ?? 0.2)) / 100) * 100 : null);
    addBtn.disabled = false;
    mount(summary,
      h('h2', { class: 'h3' }, t('cruise.cabinN', { n: chosen.number })),
      h('p', { class: 'small' }, [t('cat.' + chosen.category), t('cruise.deckN', { n: chosen.deck }), chosen.sizeM2 ? t('cruise.size', { m: chosen.sizeM2 }) : null, t('cruise.maxGuests', { n: chosen.maxGuests }), chosen.side ? t('cruise.side.' + chosen.side) : null].filter(Boolean).join(' · ')),
      h('table', { class: 'small' }, h('tbody', null,
        c.breakdown ? [
          h('tr', null, h('th', { scope: 'row' }, t('cruise.cabinFare')), h('td', { class: 'text-end' }, money(c.breakdown.cabinFareMinor))),
          h('tr', null, h('th', { scope: 'row' }, t('cruise.portTaxes')), h('td', { class: 'text-end' }, money(c.breakdown.portTaxesMinor))),
          h('tr', null, h('th', { scope: 'row' }, t('cruise.gratuities')), h('td', { class: 'text-end' }, money(c.breakdown.gratuitiesMinor))),
        ] : null,
        h('tr', null, h('th', { scope: 'row' }, t('cruise.total', { n: guests })), h('td', { class: 'text-end' }, h('strong', null, money(total)))),
        !terms.fullPaymentNow ? h('tr', null, h('th', { scope: 'row' }, t('cruise.depositToday')), h('td', { class: 'text-end' }, h('strong', null, money(deposit)))) : null,
        !terms.fullPaymentNow && terms.finalDueAt ? h('tr', null, h('th', { scope: 'row' }, t('cruise.balanceDue', { date: fmtDate(terms.finalDueAt) })), h('td', { class: 'text-end' }, money(total - deposit))) : null)),
      c.breakdown ? h('p', { class: 'small muted' }, t('cruise.breakdownNote')) : null,
      h('p', { class: 'small' }, termsText(terms)),
      h('p', { class: 'small muted' }, t('cruise.holdNote')),
      addBtn);
  }
  function termsText(terms) {
    if (terms.fullPaymentNow) return t('cruise.fullNow');
    return t('cruise.depositTerms', { pct: Math.round((terms.depositRate ?? 0.2) * 100), date: fmtDate(terms.finalDueAt) });
  }

  function renderDeck() {
    const d = decks[deckIdx];
    if (!d) { mount(deckBox, h('p', { class: 'muted' }, t('cruise.noPlan'))); return; }
    const cabins = d.cabins.filter((c) => !catFilter || c.category === catFilter);
    // Two sides (port / starboard) when known, else one strip.
    const sides = [...new Set(cabins.map((c) => c.side || 'all'))];
    mount(deckBox,
      h('div', { class: 'deck-tabs row', role: 'group', 'aria-label': t('cruise.decks') }, decks.map((x, i) => h('button', {
        type: 'button', class: 'btn btn-sm ' + (i === deckIdx ? 'btn-primary' : 'btn-secondary'), 'aria-pressed': i === deckIdx ? 'true' : 'false',
        onclick: () => { deckIdx = i; renderDeck(); deckBox.querySelector('[aria-pressed="true"]')?.focus(); },
      }, `${x.name}${x.counts ? ' (' + x.counts.free + ')' : ''}`))),
      h('p', { class: 'small muted' }, t('cruise.deckHelp')),
      h('div', { class: 'deckplan', dir: 'ltr' }, h('div', { class: 'ship-bow', 'aria-hidden': 'true' }, t('cruise.bow')),
        sides.map((side) => h('div', { class: 'deck-side' },
          side !== 'all' ? h('div', { class: 'small muted' }, t('cruise.side.' + side)) : null,
          h('ul', { class: 'plain-list cabin-grid' }, cabins.filter((c) => (c.side || 'all') === side).sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.number).localeCompare(String(b.number))).map((c) => {
            const unavailable = c.state !== 'free' || c.fitsGuests === false;
            const label = [t('cruise.cabinN', { n: c.number }), t('cat.' + c.category), c.sizeM2 ? t('cruise.size', { m: c.sizeM2 }) : null, t('cruise.maxGuests', { n: c.maxGuests }),
              c.state === 'free' ? (c.fitsGuests === false ? t('cruise.tooSmall') : money(c.totalPriceMinor)) : t('cruise.state.' + c.state)].filter(Boolean).join(', ');
            return h('li', null, h('button', {
              type: 'button', class: `cabin cat-${c.category} state-${c.state}${chosen?.cabinId === c.cabinId ? ' selected' : ''}${c.fitsGuests === false ? ' small-cabin' : ''}`,
              'aria-label': label, title: label, 'aria-pressed': chosen?.cabinId === c.cabinId ? 'true' : 'false', 'aria-disabled': unavailable ? 'true' : null,
              onclick: (e) => { if (unavailable) return; chosen = c; renderDeck(); renderSummary(); deckBox.querySelector(`[data-cabin="${CSS.escape(String(c.cabinId))}"]`)?.focus(); e.preventDefault(); },
              dataset: { cabin: String(c.cabinId) },
            }, String(c.number)));
          }))))),
      legend());
  }
  function legend() {
    return h('ul', { class: 'plain-list row small cabin-legend' },
      ['inside', 'oceanview', 'balcony', 'suite'].map((c) => h('li', { class: 'row' }, h('span', { class: `cabin swatch cat-${c}`, 'aria-hidden': 'true' }), t('cat.' + c))),
      h('li', { class: 'row' }, h('span', { class: 'cabin swatch state-held', 'aria-hidden': 'true' }), t('cruise.state.held')),
      h('li', { class: 'row' }, h('span', { class: 'cabin swatch state-sold', 'aria-hidden': 'true' }), t('cruise.state.sold')));
  }

  const itinerary = s.itinerary || [];
  mount(el,
    h('nav', { class: 'small' }, h('a', { href: '#/cruises?guests=' + guests }, '← ' + t('cruise.back'))),
    h('div', { class: 'card' },
      h('h1', null, s.route?.name || t('cruise.title')),
      h('p', { class: 'small muted' }, [s.line?.name, s.ship?.name, s.departurePort?.name ? t('cruises.from', { port: s.departurePort.name }) : null].filter(Boolean).join(' · ')),
      h('p', null, `${fmtDate(s.departAt)} – ${fmtDate(s.returnAt)} · ${t('cruises.nightsN', { n: s.nights })} · ${t('cruises.guestsN', { n: guests })}`),
      s.status && s.status !== 'scheduled' ? h('p', { class: 'status status-bad' }, t('status.' + s.status)) : null,
      itinerary.length ? h('details', null, h('summary', null, t('cruise.itinerary')),
        h('ol', { class: 'small itinerary' }, itinerary.map((d) => h('li', null, `${t('cruise.dayN', { n: pick(d, 'day') ?? '' })}: ${pick(d, 'portName', 'name', 'port') ?? (d.atSea ? t('cruise.atSea') : '')}${d.arrive || d.depart ? ' (' + [d.arrive, d.depart].filter(Boolean).join('–') + ')' : ''}`)))) : null),
    h('section', { class: 'card', 'aria-labelledby': 'cat-h' },
      h('h2', { id: 'cat-h', class: 'h3' }, t('cruise.categories')),
      h('div', { class: 'grid grid-2 cat-grid' }, (s.categories || []).map((c) => h('button', {
        type: 'button', class: `cat-card cat-border-${c.category}${catFilter === c.category ? ' selected' : ''}`, 'aria-pressed': catFilter === c.category ? 'true' : 'false',
        onclick: () => { catFilter = catFilter === c.category ? '' : c.category; el.querySelectorAll('.cat-card').forEach((b) => { b.classList.toggle('selected', b.dataset.cat === catFilter); b.setAttribute('aria-pressed', String(b.dataset.cat === catFilter)); }); renderDeck(); },
        dataset: { cat: c.category },
      }, h('strong', null, t('cat.' + c.category)),
      h('span', { class: 'small' }, c.sizeM2 ? t('cruise.sizeRange', { min: c.sizeM2.min, max: c.sizeM2.max }) : '', ' · ', t('cruise.maxGuests', { n: c.maxGuests ?? '' })),
      h('span', { class: 'small' }, c.fromPriceMinor != null ? t('results.from') + ' ' + money(c.fromPriceMinor) : t('cruises.soldOut')),
      h('span', { class: 'small muted' }, t('cruise.availableN', { n: c.available ?? 0 })))))),
    h('div', { class: 'picker-layout' }, h('section', { class: 'card', 'aria-label': t('cruise.deckPlan') }, h('h2', { class: 'h3' }, t('cruise.deckPlan')), deckBox), summary));
  renderDeck();
  renderSummary();
}
