// OWNED BY AGENT 2 — accessible seat map (role=grid, roving tabindex, arrow keys; free / taken / extra-legroom / exit row).
import { h, mount, money, spinnerCard, errorCard, pick } from './ui.js';
import { get, listOf } from './api.js';
import { t } from './i18n.js';

/** Normalise GET /api/flights/:id/seatmap into { rows: [{row, cells:[seat|null(aisle)]}], letters } */
export function normaliseSeatmap(data) {
  let seats = listOf(data, 'seats');
  if (!seats.length && Array.isArray(data?.rows)) {
    seats = data.rows.flatMap((r) => (r.seats || r.cells || []).filter(Boolean).map((s) => ({ row: r.row ?? r.number, ...s })));
  }
  if (!seats.length && Array.isArray(data?.cabins)) {
    seats = data.cabins.flatMap((c) => (c.seats || (c.rows || []).flatMap((r) => (r.seats || []).map((s) => ({ row: r.row, ...s })))).map((s) => ({ cabin: c.cabin || c.name, ...s })));
  }
  const norm = seats.map((s) => {
    const id = s.seat || s.id || s.code || `${s.row}${s.letter}`;
    const m = String(id).match(/^(\d+)([A-Z])$/);
    const status = s.state || s.status || (s.blocked ? 'taken' : null) || (s.taken || s.occupied || s.available === false || s.free === false ? 'taken' : 'free');
    return {
      id, row: Number(s.row ?? m?.[1]), letter: s.letter || m?.[2], cabin: s.cabin || 'economy',
      type: s.type || (s.exitRow || s.exit ? 'exit_row' : s.extraLegroom ? 'extra_legroom' : 'standard'),
      taken: status !== 'free' && status !== 'available', block: s.block, col: s.col,
      window: !!s.window, aisle: !!s.aisle, feeMinor: s.feeMinor ?? pick(s, 'priceMinor', 'seatFeeMinor') ?? null,
    };
  }).filter((s) => s.row && s.letter);
  const letters = [...new Set(norm.map((s) => s.letter))].sort();
  // Column layout: use `col` when provided (includes aisle gaps), else letters with aisle from `block` changes.
  const hasCol = norm.every((s) => Number.isInteger(s.col));
  const rowsMap = new Map();
  for (const s of norm) { if (!rowsMap.has(s.row)) rowsMap.set(s.row, []); rowsMap.get(s.row).push(s); }
  const rows = [...rowsMap.keys()].sort((a, b) => a - b).map((r) => {
    const list = rowsMap.get(r).sort((a, b) => (hasCol ? a.col - b.col : a.letter.localeCompare(b.letter)));
    const cells = [];
    list.forEach((s, i) => {
      const prev = list[i - 1];
      if (prev && ((hasCol && s.col - prev.col > 1) || (!hasCol && s.block != null && s.block !== prev.block))) cells.push(null);
      cells.push(s);
    });
    return { row: r, cabin: list[0]?.cabin, cells };
  });
  return { rows, letters, seats: norm };
}

/**
 * Render a seat picker for one flight. Calls onChange(selectedSeatIds) when the selection changes.
 * @param {{flightId:string, count:number, fare?:string, cabin?:string, seatFee?:(seat)=>number|null, onChange:(ids:string[])=>void, label?:string}} o
 */
export function seatPicker(o) {
  const box = h('div', { class: 'seatmap-wrap' }, spinnerCard());
  const selected = [];
  (async () => {
    let data;
    try { data = await get(`/api/flights/${encodeURIComponent(o.flightId)}/seatmap`, { fare: o.fare, cabin: o.cabin }); } catch (e) { mount(box, errorCard(e)); return; }
    const map = normaliseSeatmap(data);
    const rows = o.cabin ? map.rows.filter((r) => !r.cabin || r.cabin === o.cabin) : map.rows;
    if (!rows.length) { mount(box, h('p', { class: 'muted' }, t('seat.none'))); return; }
    const status = h('p', { class: 'small', 'aria-live': 'polite' });
    const cellsFlat = [];
    const grid = h('div', { class: 'seatmap', role: 'grid', 'aria-label': o.label || t('seat.mapLabel'), 'aria-describedby': 'seat-legend' },
      rows.map((r, ri) => h('div', { class: 'seat-row', role: 'row' },
        h('span', { class: 'seat-rownum', role: 'rowheader' }, String(r.row)),
        r.cells.map((s) => {
          if (!s) return h('span', { class: 'seat-aisle', role: 'presentation' });
          const fee = o.seatFee ? o.seatFee(s) : (typeof s.feeMinor === 'object' ? null : s.feeMinor);
          const desc = [t('seat.seat', { id: s.id }), s.window ? t('seat.window') : s.aisle ? t('seat.aisle') : null,
            s.type !== 'standard' ? t('seat.' + s.type) : null, s.taken ? t('seat.taken') : t('seat.free'),
            !s.taken && fee ? money(fee) : !s.taken ? t('seat.noCharge') : null].filter(Boolean).join(', ');
          const btn = h('button', {
            type: 'button', class: `seat seat-${s.type}${s.taken ? ' taken' : ''}`, 'aria-label': desc, 'aria-pressed': 'false',
            'aria-disabled': s.taken ? 'true' : null, tabindex: '-1', dataset: { seat: s.id, ri: String(ri) },
            onclick: () => toggle(s, btn), onkeydown: (e) => nav(e, btn),
          }, s.letter);
          cellsFlat.push(btn);
          return h('span', { role: 'gridcell' }, btn);
        }))));
    const firstFree = cellsFlat.find((b) => b.getAttribute('aria-disabled') !== 'true') || cellsFlat[0];
    if (firstFree) firstFree.tabIndex = 0;

    function toggle(s, btn) {
      if (s.taken) { status.textContent = t('seat.takenMsg', { id: s.id }); return; }
      const i = selected.indexOf(s.id);
      if (i >= 0) { selected.splice(i, 1); btn.setAttribute('aria-pressed', 'false'); btn.classList.remove('selected'); }
      else {
        if (selected.length >= o.count) {
          const drop = selected.shift();
          const old = grid.querySelector(`[data-seat="${drop}"]`);
          old?.setAttribute('aria-pressed', 'false'); old?.classList.remove('selected');
        }
        selected.push(s.id); btn.setAttribute('aria-pressed', 'true'); btn.classList.add('selected');
      }
      status.textContent = t('seat.selected', { list: selected.join(', ') || '—', n: selected.length, total: o.count });
      o.onChange([...selected]);
    }
    function nav(e, btn) {
      const rowsEls = [...grid.querySelectorAll('.seat-row')];
      const ri = Number(btn.dataset.ri);
      const rowBtns = [...rowsEls[ri].querySelectorAll('.seat')];
      const ci = rowBtns.indexOf(btn);
      const rtl = false; // the cabin is always drawn left-to-right (dir="ltr"), like the real aircraft
      let target = null;
      if (e.key === 'ArrowRight') target = rowBtns[ci + (rtl ? -1 : 1)];
      else if (e.key === 'ArrowLeft') target = rowBtns[ci + (rtl ? 1 : -1)];
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const nr = rowsEls[ri + (e.key === 'ArrowDown' ? 1 : -1)];
        if (nr) { const nb = [...nr.querySelectorAll('.seat')]; target = nb.find((b) => b.textContent === btn.textContent) || nb[Math.min(ci, nb.length - 1)]; }
      } else if (e.key === 'Home') target = rowBtns[0];
      else if (e.key === 'End') target = rowBtns[rowBtns.length - 1];
      else return;
      e.preventDefault();
      if (target) { btn.tabIndex = -1; target.tabIndex = 0; target.focus(); }
    }
    const legend = h('ul', { class: 'plain-list seat-legend row small', id: 'seat-legend' },
      [['free', 'seat-standard'], ['taken', 'seat-standard taken'], ['extra_legroom', 'seat-extra_legroom'], ['exit_row', 'seat-exit_row'], ['yourSeat', 'seat-standard selected']]
        .map(([k, cls]) => h('li', { class: 'row' }, h('span', { class: 'seat seat-swatch ' + cls, 'aria-hidden': 'true' }), t('seat.' + k))));
    mount(box, h('p', { class: 'small muted' }, t('seat.instructions', { n: o.count })), legend,
      h('div', { class: 'seatmap-scroll', dir: 'ltr' }, grid), status);
  })();
  return box;
}
