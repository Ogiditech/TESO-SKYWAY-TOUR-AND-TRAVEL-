// OWNED BY AGENT 4 (Hotels) — mock hotel chains. Each chain is a MockSupplier (random latency, 5 % failures, fault
// injection come from the base class). Stock lives in our htl_* tables, which play the role of the chain's
// extranet; the supplier answers availability searches and issues hold / confirmation numbers.
import { createHash } from 'node:crypto';
import { MockSupplier } from '../../core/supplierBase.js';
import { CHAINS } from './data.js';
import { priceHotels } from './store.js';
import { parseStay } from './util.js';

const CONF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Deterministic code from a string → idempotent confirmation numbers (same holdRef ⇒ same number, even after restart). */
function code(input, len) {
  const h = createHash('sha256').update(input).digest();
  let s = '';
  for (let i = 0; i < len; i++) s += CONF_ALPHABET[h[i] % CONF_ALPHABET.length];
  return s;
}

export class HotelChainSupplier extends MockSupplier {
  constructor(chain) {
    super({ name: chain.supplier, product: 'hotels', label: chain.label });
    this.chain = chain;
    this.cancelled = new Set();
  }

  /**
   * @param {{city?:string, hotelIds?:string[], checkIn:string, checkOut:string, rooms:number, guests:number}} q
   * @returns {Promise<{hotelId:string, supplier:string, rooms:{roomTypeId:string, remaining:number, fits:boolean, options:object[]}[]}[]>}
   */
  async _search(q) {
    const ctx = this.ctx;
    if (!ctx) return [];
    const nowMs = ctx.now();
    const stay = parseStay(q, nowMs);
    const { db } = ctx;
    let hotels;
    if (q.hotelIds?.length) {
      hotels = db.all(`SELECT * FROM htl_hotels WHERE supplier = ? AND active = 1 AND id IN (${q.hotelIds.map(() => '?').join(',')})`, this.name, ...q.hotelIds);
    } else {
      hotels = db.all('SELECT * FROM htl_hotels WHERE supplier = ? AND active = 1 AND city = ?', this.name, q.city);
    }
    return priceHotels(db, hotels, stay, nowMs).map((p) => ({
      hotelId: p.hotelId,
      supplier: this.name,
      rooms: p.rooms.map((r) => ({ roomTypeId: r.rt.id, remaining: r.remaining, fits: r.fits, options: r.options })),
    }));
  }

  async _hold(item) {
    return { supplierHoldRef: `${this.chain.confPrefix}-H-${code(`hold:${item.holdRef}`, 8)}` };
  }

  /** Idempotent per supplierHoldRef: the confirmation number is derived from it. */
  async _confirm(supplierHoldRef) {
    return { supplierRef: `${this.chain.confPrefix}-${code(`conf:${supplierHoldRef}`, 8)}` };
  }

  async _cancel(ref) {
    this.cancelled.add(ref);
    return { cancelled: true };
  }
}

/** One instance per chain (module-level so registry and plugin share them). */
export const suppliers = CHAINS.map((c) => new HotelChainSupplier(c));
export const supplierByName = (name) => suppliers.find((s) => s.name === name) || null;
