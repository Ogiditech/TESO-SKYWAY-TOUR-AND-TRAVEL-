// OWNED BY AGENT 3 (Flights) — idempotent seed: airports, airlines, routes, ~120 days of scheduled flights.
// Flight ids are deterministic per (airline, number, date), so re-seeding only adds missing days.
import { AIRPORTS, AIRLINES, ROUTES, CODESHARES, DEPARTURE_SLOTS, supplierNameFor } from './data.js';
import { layoutSeats } from './seats.js';
import { invalidateRefCaches, now } from './common.js';

const DAY = 86_400_000;

/** Insert airports, airlines and routes if missing (safe to call any time). */
export function ensureReferenceData(ctx) {
  const { db } = ctx;
  if (db.get('SELECT COUNT(*) AS n FROM flt_airlines').n >= AIRLINES.length
      && db.get('SELECT COUNT(*) AS n FROM flt_airports').n >= AIRPORTS.length) return;
  ctx.tx(() => {
    for (const a of AIRPORTS) {
      db.run('INSERT OR IGNORE INTO flt_airports (code, name, city, country, tz_offset_min, lat, lon) VALUES (?, ?, ?, ?, ?, ?, ?)',
        a.code, a.name, a.city, a.country, a.tz, a.lat, a.lon);
    }
    for (const a of AIRLINES) {
      db.run('INSERT OR IGNORE INTO flt_airlines (code, name, hub, supplier, ticket_prefix, price_factor) VALUES (?, ?, ?, ?, ?, ?)',
        a.code, a.name, a.hub, supplierNameFor(a.code), a.ticketPrefix, a.priceFactor);
    }
    for (const [from, to, dur, aed] of ROUTES) {
      for (const [o, d] of [[from, to], [to, from]]) {
        db.run('INSERT OR IGNORE INTO flt_routes (id, origin, dest, duration_min, base_fare_minor) VALUES (?, ?, ?, ?, ?)',
          `${o}-${d}`, o, d, dur + (o === from ? 0 : 15), aed * 100);
      }
    }
  });
  invalidateRefCaches(ctx);
}

/** Small deterministic PRNG so the schedule and prices are stable between seeds. */
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 100000) / 100000;
}

function ymd(ms) { return new Date(ms).toISOString().slice(0, 10).replace(/-/g, ''); }

/**
 * Build the schedule template: one entry per (airline, direction, daily slot) with a stable flight number.
 */
function scheduleTemplate() {
  const airlineByCode = new Map(AIRLINES.map((a) => [a.code, a]));
  const counters = new Map(AIRLINES.map((a) => [a.code, 0]));
  const tz = new Map(AIRPORTS.map((a) => [a.code, a.tz]));
  const out = [];
  ROUTES.forEach(([from, to, dur, aed, freq], ri) => {
    for (const [code, perDay] of Object.entries(freq)) {
      const al = airlineByCode.get(code);
      for (const [o, d, back] of [[from, to, false], [to, from, true]]) {
        for (let k = 0; k < perDay; k++) {
          const n = counters.get(code) + 1;
          counters.set(code, n);
          const slot = DEPARTURE_SLOTS[(ri * 3 + k * 4 + (back ? 5 : 0) + code.charCodeAt(0)) % DEPARTURE_SLOTS.length];
          const minute = [0, 15, 30, 45, 10, 40][(ri + k + (back ? 2 : 0)) % 6];
          const durationMin = dur + (back ? 15 : 0);
          const long = durationMin >= 360;
          const wide = al.fleet.filter((t) => t === 'B789' || t === 'A359');
          const narrow = al.fleet.filter((t) => t === 'A320' || t === 'B738');
          const pool = long ? (wide.length ? wide : narrow) : (narrow.length ? narrow : wide);
          const aircraft = pool[(ri + k) % pool.length];
          out.push({
            airline: code, flightNo: `${code}${String(n * 2 - (back ? 0 : 1)).padStart(3, '0')}`, origin: o, dest: d,
            localHour: slot, localMinute: minute, tz: tz.get(o), durationMin, aircraft, baseAed: aed * al.priceFactor,
          });
        }
      }
    }
  });
  return out;
}

const codeshareMap = new Map(CODESHARES.map(([op, o, d, mkt]) => [`${op}|${o}|${d}`, mkt]));

/**
 * Seed the schedule for `days` days from today (UTC day of ctx.now()). Idempotent.
 * @param {any} ctx
 * @param {{size?:string|number, days?:number}} [opts] size 'small' → 21 days; default 120 days
 */
export function seed(ctx, { size, days } = {}) {
  ensureReferenceData(ctx);
  const { db } = ctx;
  const nDays = Number(days) || Number(process.env.FLIGHTS_SEED_DAYS) || (size === 'small' || size === 'tiny' ? 21 : 120);
  const t0 = Math.floor(now(ctx) / DAY) * DAY;
  const tpl = scheduleTemplate();
  const created = now(ctx);
  let inserted = 0;
  ctx.tx(() => {
    for (let day = 0; day < nDays; day++) {
      const dayStart = t0 + day * DAY;
      const dow = new Date(dayStart).getUTCDay();
      const dayFactor = dow === 4 || dow === 5 ? 1.12 : dow === 6 || dow === 0 ? 1.06 : 1;
      const leadFactor = day < 3 ? 1.3 : day < 10 ? 1.15 : day < 30 ? 1.05 : 0.95;
      for (const s of tpl) {
        const id = `${s.flightNo}-${ymd(dayStart)}`;
        const departAt = dayStart + (s.localHour * 60 + s.localMinute - s.tz) * 60_000;
        const arriveAt = departAt + s.durationMin * 60_000;
        const timeFactor = s.localHour < 6 ? 0.9 : s.localHour >= 7 && s.localHour <= 10 ? 1.08 : 1;
        const noise = 0.88 + hash(id) * 0.3;
        const fareAed = Math.max(150, Math.round((s.baseAed * dayFactor * leadFactor * timeFactor * noise) / 10) * 10);
        const capacity = layoutSeats(s.aircraft).length;
        const r = db.run(`INSERT OR IGNORE INTO flt_flights (id, flight_no, airline, origin, dest, depart_at, arrive_at, duration_min, stops, via, aircraft,
                            capacity, base_fare_minor, status, scenario, created_at, updated_at)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, 'scheduled', 0, ?, ?)`,
          id, s.flightNo, s.airline, s.origin, s.dest, departAt, arriveAt, s.durationMin, s.aircraft, capacity, fareAed * 100, created, created);
        if (r.changes === 1) {
          inserted++;
          const mkt = codeshareMap.get(`${s.airline}|${s.origin}|${s.dest}`);
          if (mkt) {
            db.run('INSERT OR IGNORE INTO flt_codeshares (flight_id, airline, flight_no) VALUES (?, ?, ?)',
              id, mkt, `${mkt}${4000 + Number(s.flightNo.slice(2))}`);
          }
        }
      }
    }
  });
  ctx.logger?.info?.('flights seeded', { days: nDays, inserted });
  return { inserted, days: nDays };
}
