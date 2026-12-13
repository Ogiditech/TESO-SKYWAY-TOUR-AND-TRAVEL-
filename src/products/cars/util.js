// OWNED BY AGENT 5 (Cars) — small helpers: time parsing, rental days, offer ids.
import { validation } from '../../core/errors.js';

export const DAY_MS = 86_400_000;
export const MAX_RENTAL_DAYS = 30;
/** Pick-up at an airport is timed to the flight's arrival + this buffer. */
export const ARRIVAL_BUFFER_MS = 45 * 60_000;

/**
 * Parse a time value into epoch ms. Accepts epoch ms (number or numeric string) or ISO 8601.
 * ISO strings without a zone ("2026-12-20T10:00") are read as UTC so results never depend on the server's zone.
 * @returns {number|null}
 */
export function parseTime(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  const s = String(v).trim();
  if (/^\d{10,14}$/.test(s)) return Number(s);
  let iso = s;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += 'T10:00:00Z';
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(iso)) iso = iso.replace(' ', 'T') + 'Z';
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Combine `date` + optional `time` ("2026-12-20" + "14:30") or a single datetime value. */
export function parseDateTime(dt, date, time) {
  if (dt != null && dt !== '') return parseTime(dt);
  if (!date) return null;
  return parseTime(`${date}T${time && /^\d{1,2}:\d{2}$/.test(time) ? time.padStart(5, '0') : '10:00'}`);
}

/** UTC calendar day 'YYYY-MM-DD'. */
export function dayOf(ms) { return new Date(ms).toISOString().slice(0, 10); }

/**
 * Inventory days a rental occupies: every calendar day from the pick-up day to the drop-off day, inclusive.
 * (Conservative: a car returned on day D cannot be rented again from the same pool on day D.)
 */
export function rentalDays(pickUpAt, dropOffAt) {
  const out = [];
  let t = Date.parse(`${dayOf(pickUpAt)}T00:00:00Z`);
  const end = Date.parse(`${dayOf(dropOffAt)}T00:00:00Z`);
  while (t <= end) { out.push(dayOf(t)); t += DAY_MS; }
  return out;
}

/** Days charged: started 24-hour periods, with a 59-minute grace period, minimum 1. */
export function billableDays(pickUpAt, dropOffAt) {
  return Math.max(1, Math.ceil((dropOffAt - pickUpAt - 59 * 60_000) / DAY_MS));
}

export function validateTimes(pickUpAt, dropOffAt, now) {
  if (pickUpAt == null) throw validation('pickUpAt is required (ISO date-time or epoch ms)');
  if (dropOffAt == null) throw validation('dropOffAt is required (ISO date-time or epoch ms)');
  if (dropOffAt <= pickUpAt) throw validation('dropOffAt must be after pickUpAt');
  if (pickUpAt < now - 60 * 60_000) throw validation('pickUpAt is in the past');
  if (pickUpAt > now + 330 * DAY_MS) throw validation('pickUpAt is too far in the future');
  if (dropOffAt - pickUpAt > MAX_RENTAL_DAYS * DAY_MS) throw validation(`Rentals are limited to ${MAX_RENTAL_DAYS} days`);
}

/** Stateless offer id: everything needed to re-quote and hold. */
export function encodeOfferId(o) {
  const payload = [o.companyId, o.branchId, o.dropOffBranchId, o.group, o.pickUpAt, o.dropOffAt, o.driverAge];
  return 'car_' + Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeOfferId(id) {
  if (typeof id !== 'string' || !id.startsWith('car_') || id.length > 400) throw validation('Invalid offerId');
  try {
    const [companyId, branchId, dropOffBranchId, group, pickUpAt, dropOffAt, driverAge] = JSON.parse(Buffer.from(id.slice(4), 'base64url').toString('utf8'));
    return { companyId, branchId, dropOffBranchId, group, pickUpAt, dropOffAt, driverAge };
  } catch {
    throw validation('Invalid offerId');
  }
}

export const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
