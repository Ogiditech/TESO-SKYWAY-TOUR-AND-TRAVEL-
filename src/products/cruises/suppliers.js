// OWNED BY AGENT 6 (CRUISES) — mock cruise-line suppliers (one MockSupplier subclass instance per line).
// Each line answers searches for its own sailings from the shared crz_ tables (its "reservation system"),
// and issues deterministic hold / booking references so hold() and confirm() are idempotent per holdRef.
import { createHash } from 'node:crypto';
import { MockSupplier } from '../../core/supplierBase.js';
import { LINES } from './data.js';
import * as repo from './repo.js';

const digits = (s, n) => {
  const h = createHash('sha256').update(String(s)).digest();
  let out = '';
  for (let i = 0; out.length < n; i++) out += String(h[i % h.length] % 10);
  return out;
};

export class CruiseLineSupplier extends MockSupplier {
  constructor(lineDef) {
    super({ name: lineDef.supplier, product: 'cruises', label: lineDef.name });
    this.line = lineDef;
    /** supplier-side reservation book: supplierHoldRef -> { status } (memory only; refs are deterministic) */
    this.book = new Map();
    this.dbRef = null;
  }

  get db() { return this.ctx?.db || this.dbRef; }
  nowMs() { return typeof this.ctx?.now === 'function' ? this.ctx.now() : Date.now(); }

  /**
   * Search this line's sailings.
   * query: { destination?, month? (YYYY-MM), minNights?, maxNights?, port?, guests?, fromAt?, toAt? }
   * Returns normalized offers with NET fares (markup is applied by the plugin).
   */
  async _search(query = {}) {
    const db = this.db;
    if (!db) return [];
    const now = this.nowMs();
    const where = ['s.line_id = ?', "s.status = 'scheduled'", 's.depart_at > ?'];
    const params = [this.line.id, now + 86_400_000];
    if (query.destination) { where.push('s.destination = ?'); params.push(query.destination); }
    if (query.port) { where.push('s.departure_port = ?'); params.push(query.port); }
    if (query.minNights) { where.push('s.nights >= ?'); params.push(query.minNights); }
    if (query.maxNights) { where.push('s.nights <= ?'); params.push(query.maxNights); }
    if (query.month) {
      const [y, m] = query.month.split('-').map(Number);
      where.push('s.depart_at >= ? AND s.depart_at < ?'); params.push(Date.UTC(y, m - 1, 1), Date.UTC(y, m, 1));
    }
    if (query.includeScenario !== true) where.push('sh.scenario = 0');
    const rows = db.all(`SELECT s.*, sh.name AS ship_name FROM crz_sailings s JOIN crz_ships sh ON sh.id = s.ship_id
      WHERE ${where.join(' AND ')} ORDER BY s.depart_at LIMIT 1000`, ...params);
    if (!rows.length) return [];
    const guests = query.guests || 2;
    const avail = repo.availability(db, rows.map((r) => r.id), { guests, now });
    const fares = new Map();
    for (let i = 0; i < rows.length; i += 400) {
      const chunk = rows.slice(i, i + 400).map((r) => r.id);
      for (const f of db.all(`SELECT * FROM crz_sailing_prices WHERE sailing_id IN (${chunk.map(() => '?').join(',')})`, ...chunk)) {
        if (!fares.has(f.sailing_id)) fares.set(f.sailing_id, {});
        fares.get(f.sailing_id)[f.category] = f.fare_minor;
      }
    }
    return rows.map((s) => {
      const a = avail.get(s.id) || new Map();
      const it = repo.itinerary(s);
      return {
        sailingId: s.id, supplier: this.name, lineId: this.line.id, lineCode: this.line.code, lineName: this.line.name,
        shipId: s.ship_id, shipName: s.ship_name, routeCode: s.route_code, routeName: s.route_name,
        destination: s.destination, departurePort: s.departure_port, departAt: s.depart_at, returnAt: s.return_at, nights: s.nights,
        portTaxMinor: s.port_tax_minor, gratuityMinor: this.line.gratuity_minor ?? this.line.gratuityAed * 100,
        ports: it.filter((d) => d.portCode).map((d) => d.port),
        categories: Object.entries(fares.get(s.id) || {}).map(([category, fareMinor]) => ({
          category, fareMinor, minFactor: a.get(category)?.minFactor ?? null, available: a.get(category)?.free ?? 0,
        })),
      };
    });
  }

  async _hold(item) {
    const ref = `${this.line.code}H${digits(item.holdRef, 9)}`;
    if (!this.book.has(ref)) this.book.set(ref, { status: 'held', sailingId: item.sailingId, cabin: item.cabinNumber });
    return { supplierHoldRef: ref };
  }

  async _confirm(holdRef) {
    // Booking number derived from the hold ref → the same holdRef always confirms to the same booking (idempotent).
    const supplierRef = `${this.line.code}${digits(`confirm:${holdRef}`, 8)}`;
    const b = this.book.get(holdRef) || {};
    this.book.set(holdRef, { ...b, status: 'confirmed', supplierRef });
    return { supplierRef };
  }

  async _cancel(ref) {
    const b = this.book.get(ref);
    if (b) b.status = 'cancelled';
    return { cancelled: true };
  }
}

/** One supplier instance per line (module singletons: registered once in ctx.suppliers). */
export const suppliers = LINES.map((l) => new CruiseLineSupplier(l));
export const supplierByLineId = (lineId) => suppliers.find((s) => s.line.id === lineId) || null;
export const supplierByName = (name) => suppliers.find((s) => s.name === name) || null;
