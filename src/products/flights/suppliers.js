// OWNED BY AGENT 3 (Flights) — one MockSupplier subclass instance per mock airline.
// Latency, random failures, fault injection and stats come from the core base class (ARCHITECTURE §8).
import { createHash } from 'node:crypto';
import { MockSupplier } from '../../core/supplierBase.js';
import { AIRLINES, supplierNameFor } from './data.js';
import { seatsLeftMany } from './common.js';

export class AirlineSupplier extends MockSupplier {
  /** @param {{code:string, name:string}} airline */
  constructor(airline) {
    super({ name: supplierNameFor(airline.code), product: 'flights', label: airline.name });
    this.airline = airline;
    /** holdRef -> { status, supplierRef? } (the airline's own reservation system) */
    this.records = new Map();
    this.boundCtx = null;
  }

  /** Bind the context the airline reads its inventory from (registry sets this.ctx too). */
  attach(ctx) { this.boundCtx = ctx; if (!this.ctx) this.ctx = ctx; return this; }
  get _ctx() { return this.boundCtx || this.ctx; }

  /**
   * query = { legs:[{from,to,fromMs,toMs}], cabin, passengers, at }
   * Returns flights this airline SELLS (operated or codeshare-marketed) per leg with live seat counts.
   */
  async _search(query) {
    const ctx = this._ctx;
    if (!ctx) return [];
    const code = this.airline.code;
    const out = [];
    query.legs.forEach((leg, legIndex) => {
      const rows = ctx.db.all(
        `SELECT f.*, c.flight_no AS mkt_flight_no FROM flt_flights f
           LEFT JOIN flt_codeshares c ON c.flight_id = f.id AND c.airline = ?
         WHERE f.origin = ? AND f.dest = ? AND f.depart_at >= ? AND f.depart_at < ? AND f.depart_at > ?
           AND f.status = 'scheduled' AND (f.airline = ? OR c.airline IS NOT NULL)
         ORDER BY f.depart_at`,
        code, leg.from, leg.to, leg.fromMs, leg.toMs, query.at ?? Date.now(), code);
      const left = seatsLeftMany(ctx, rows, query.at);
      for (const f of rows) {
        const seatsLeft = left.get(f.id) || {};
        if ((seatsLeft[query.cabin] ?? 0) < (query.passengers || 1)) continue;
        out.push({
          legIndex, flightId: f.id, supplier: this.name,
          marketingAirline: code, marketingFlightNo: f.airline === code ? f.flight_no : f.mkt_flight_no,
          codeshare: f.airline !== code, seatsLeft,
          flight: f,
        });
      }
    });
    return out;
  }

  async _hold(item) {
    const prev = this.records.get(item.holdRef);
    if (prev) return { supplierHoldRef: prev.supplierHoldRef };
    const supplierHoldRef = `${this.airline.code}H-${shortHash(item.holdRef)}`;
    this.records.set(item.holdRef, { status: 'held', supplierHoldRef });
    return { supplierHoldRef };
  }

  /** Idempotent per holdRef: the same reference always maps to the same supplier record locator. */
  async _confirm(holdRef) {
    const rec = this.records.get(holdRef) || { supplierHoldRef: null };
    rec.status = 'confirmed';
    rec.supplierRef ||= `${this.airline.code}-${shortHash(holdRef).toUpperCase()}`;
    this.records.set(holdRef, rec);
    return { supplierRef: rec.supplierRef };
  }

  async _cancel(ref) {
    for (const [k, v] of this.records) if (k === ref || v.supplierRef === ref) v.status = 'cancelled';
    return { cancelled: true };
  }
}

function shortHash(s) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, 10);
}

/** Supplier instances (module singletons; registered by the core registry from plugin.suppliers). */
export const airlineSuppliers = AIRLINES.map((a) => new AirlineSupplier(a));

export function supplierForAirline(ctx, code) {
  const name = supplierNameFor(code);
  return ctx.suppliers?.get?.(name) || airlineSuppliers.find((s) => s.name === name);
}

/** Suppliers used for flight search (registry instances if registered, else ours). */
export function allAirlineSuppliers(ctx) {
  const reg = ctx.suppliers?.byProduct?.('flights');
  return reg && reg.length ? reg : airlineSuppliers;
}
