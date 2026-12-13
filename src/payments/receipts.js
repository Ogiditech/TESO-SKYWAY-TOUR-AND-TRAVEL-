// OWNED BY AGENT 7 (Payments) — in-app receipts (pay_receipts) + PDF rendering.
import { newId } from '../core/ids.js';
import { createPdf } from './pdf.js';

const PURPOSE_LABEL = {
  checkout: 'Trip payment', final_payment: 'Cruise final payment', change_fee: 'Change fee', fare_difference: 'Fare difference', refund: 'Refund',
};

/** Insert a receipt row. MUST run inside ctx.tx(). Idempotent per charge (payment) / refund. */
export function insertReceipt(db, r) {
  const existing = r.kind === 'payment'
    ? db.get(`SELECT id FROM pay_receipts WHERE charge_id = ? AND kind = 'payment'`, r.chargeId)
    : db.get('SELECT id FROM pay_receipts WHERE refund_id = ?', r.refundId);
  if (existing) return { id: existing.id, created: false };
  const year = new Date(r.at).getUTCFullYear();
  const seq = db.get('SELECT COUNT(*) AS n FROM pay_receipts').n + 1;
  const number = `TS-${r.kind === 'refund' ? 'RF' : 'PM'}-${year}-${String(seq).padStart(6, '0')}`;
  const id = newId('rcp');
  db.run(`INSERT INTO pay_receipts (id, number, kind, purpose, user_id, charge_id, refund_id, checkout_id, trip_item_id, currency, amount_minor,
            amount_aed_minor, lines_json, card_brand, card_last4, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  id, number, r.kind, r.purpose ?? null, r.userId ?? null, r.chargeId ?? null, r.refundId ?? null, r.checkoutId ?? null, r.tripItemId ?? null,
  r.currency, r.amountMinor, r.amountAedMinor, JSON.stringify(r.lines || []), r.brand ?? null, r.last4 ?? null,
  r.description ?? PURPOSE_LABEL[r.purpose] ?? null, r.at);
  return { id, number, created: true };
}

/** Public JSON view. tripRef resolved from core tables (read-only). */
export function receiptView(db, row) {
  if (!row) return null;
  let tripRef = null;
  try {
    if (row.checkout_id) tripRef = db.get('SELECT t.ref FROM checkouts c JOIN trips t ON t.id = c.trip_id WHERE c.id = ?', row.checkout_id)?.ref ?? null;
    if (!tripRef && row.trip_item_id) tripRef = db.get('SELECT t.ref FROM trip_items i JOIN trips t ON t.id = i.trip_id WHERE i.id = ?', row.trip_item_id)?.ref ?? null;
    if (!tripRef && row.charge_id) {
      const ch = db.get('SELECT checkout_id, trip_item_id FROM pay_charges WHERE id = ?', row.charge_id);
      if (ch?.checkout_id) tripRef = db.get('SELECT t.ref FROM checkouts c JOIN trips t ON t.id = c.trip_id WHERE c.id = ?', ch.checkout_id)?.ref ?? null;
      if (!tripRef && ch?.trip_item_id) tripRef = db.get('SELECT t.ref FROM trip_items i JOIN trips t ON t.id = i.trip_id WHERE i.id = ?', ch.trip_item_id)?.ref ?? null;
    }
  } catch { /* core tables absent (isolated tests) */ }
  const lines = JSON.parse(row.lines_json || '[]');
  const sum = (k) => lines.filter((l) => l.kind === k).reduce((a, l) => a + l.amountMinor, 0);
  return {
    id: row.id, number: row.number, kind: row.kind, purpose: row.purpose, description: row.description, userId: row.user_id,
    chargeId: row.charge_id, refundId: row.refund_id, checkoutId: row.checkout_id, tripItemId: row.trip_item_id, tripRef,
    currency: row.currency, amountMinor: row.amount_minor, amountAedMinor: row.amount_aed_minor,
    totals: { itemsMinor: sum('item'), feesMinor: sum('fee'), vatMinor: sum('vat'), discountMinor: -sum('discount'), totalMinor: row.amount_minor },
    lines,
    card: row.card_last4 ? { brand: row.card_brand, last4: row.card_last4, masked: `•••• ${row.card_last4}` } : null,
    createdAt: row.created_at,
    pdfUrl: `/api/payments/receipts/${row.id}.pdf`,
  };
}

const money = (minor, cur) => `${cur} ${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function fitText(pdf, s, maxW, size, bold) {
  let t = String(s ?? '');
  if (pdf.textWidth(t, size, bold) <= maxW) return t;
  while (t.length > 1 && pdf.textWidth(`${t}...`, size, bold) > maxW) t = t.slice(0, -1);
  return `${t}...`;
}

/** Render a receipt (view object) as a PDF Buffer. */
export function renderReceiptPdf(v, { vatRate = 0.05 } = {}) {
  const pdf = createPdf({ title: `Receipt ${v.number}` });
  const L = 50;
  const R = pdf.width - 50;
  const BLUE = '#0B4F8A';
  const ORANGE = '#FF6B35';
  const GREY = '#555555';

  pdf.addPage();
  pdf.rect(0, 0, pdf.width, 80, { fill: BLUE });
  pdf.text(L, 40, 'Teso Skyway', { size: 22, bold: true, color: '#FFFFFF' });
  pdf.text(L, 60, 'Online travel agency  •  Dubai, United Arab Emirates', { size: 9, color: '#FFFFFF' });
  pdf.text(R, 40, v.kind === 'refund' ? 'REFUND RECEIPT' : 'PAYMENT RECEIPT', { size: 14, bold: true, color: '#FFFFFF', align: 'right' });
  pdf.text(R, 60, 'Tax invoice / receipt (test mode)', { size: 9, color: '#FFFFFF', align: 'right' });

  let y = 115;
  const kv = (k, val) => { pdf.text(L, y, k, { size: 10, color: GREY }); pdf.text(L + 120, y, String(val ?? '-'), { size: 10, bold: true }); y += 16; };
  kv('Receipt number', v.number);
  kv('Date (UTC)', new Date(v.createdAt).toISOString().replace('T', ' ').slice(0, 19));
  kv('Description', v.description || PURPOSE_LABEL[v.purpose] || '');
  if (v.tripRef) kv('Trip reference', v.tripRef);
  kv('Payment method', v.card ? `${(v.card.brand || 'card').toUpperCase()} •••• ${v.card.last4}` : 'Card');
  kv('Currency', v.currency);
  kv(v.kind === 'refund' ? 'Refund id' : 'Charge id', v.kind === 'refund' ? v.refundId : v.chargeId);

  // Lines table
  y += 12;
  pdf.rect(L, y - 12, R - L, 18, { fill: '#E8F0F8' });
  pdf.text(L + 6, y, 'Description', { size: 10, bold: true });
  pdf.text(L + 330, y, 'Type', { size: 10, bold: true });
  pdf.text(R - 6, y, `Amount (${v.currency})`, { size: 10, bold: true, align: 'right' });
  y += 10;
  pdf.line(L, y, R, y, { width: 0.8, color: BLUE });
  y += 16;
  const TYPE = { item: 'Booking', fee: 'Service fee', vat: `VAT ${Math.round(vatRate * 100)}%`, discount: 'Discount' };
  for (const l of v.lines) {
    if (y > pdf.height - 160) { pdf.addPage(); y = 60; }
    pdf.text(L + 6, y, fitText(pdf, l.description || TYPE[l.kind] || l.kind, 310, 10, false), { size: 10 });
    pdf.text(L + 330, y, TYPE[l.kind] || l.kind, { size: 10, color: GREY });
    pdf.text(R - 6, y, money(l.amountMinor, v.currency), { size: 10, align: 'right' });
    y += 8;
    pdf.line(L, y, R, y, { width: 0.3, color: '#CCCCCC' });
    y += 14;
  }

  // Totals
  y += 6;
  const tot = (k, val, bold = false) => { pdf.text(R - 200, y, k, { size: 10, bold, color: bold ? '#000000' : GREY }); pdf.text(R - 6, y, money(val, v.currency), { size: 10, bold, align: 'right' }); y += 16; };
  tot('Bookings', v.totals.itemsMinor);
  tot('Agency service fee', v.totals.feesMinor);
  tot(`UAE VAT ${Math.round(vatRate * 100)}% on service fee`, v.totals.vatMinor);
  if (v.totals.discountMinor) tot('Discount', -v.totals.discountMinor);
  pdf.line(R - 205, y - 8, R, y - 8, { width: 1, color: ORANGE });
  y += 4;
  tot(v.kind === 'refund' ? 'Total refunded' : 'Total paid', v.amountMinor, true);
  if (v.currency !== 'AED') { pdf.text(R - 6, y, `Equivalent AED ${(v.amountAedMinor / 100).toFixed(2)}`, { size: 9, color: GREY, align: 'right' }); y += 16; }

  pdf.text(L, pdf.height - 60, 'Teso Skyway  •  Agency service fees are subject to 5% UAE VAT. Bookings are supplied by the named carriers and operators.', { size: 8, color: GREY });
  pdf.text(L, pdf.height - 46, 'Card details are tokenized by TestPay; the full card number is never stored by Teso Skyway.', { size: 8, color: GREY });
  return pdf.toBuffer();
}
