// OWNED BY AGENT 4 (Hotels) — pure helpers: dates, nightly pricing, cancellation rules, distance, markup.
import { validation } from '../../core/errors.js';
import { BOARD_BY_CODE, RATE_PLANS, CITY_BY_CODE } from './data.js';

export const DAY_MS = 86_400_000;
export const MAX_NIGHTS = 30;
export const INVENTORY_HORIZON_DAYS = 120;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------- dates ('YYYY-MM-DD', calendar dates, UTC math)
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' → epoch ms of 00:00 UTC that day (or NaN). */
export function dateToUtc(d) {
  if (typeof d !== 'string' || !ISO_DATE.test(d)) return NaN;
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d ? t : NaN;
}
export const utcToDate = (ms) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d, n) => utcToDate(dateToUtc(d) + n * DAY_MS);
export const todayUtc = (nowMs) => utcToDate(nowMs);

/** Nights of a stay: ['2027-03-14', '2027-03-15', ...] for [checkIn, checkOut). */
export function nightsOf(checkIn, checkOut) {
  const out = [];
  for (let t = dateToUtc(checkIn), end = dateToUtc(checkOut); t < end; t += DAY_MS) out.push(utcToDate(t));
  return out;
}

/** Local wall-clock time in a hotel → epoch ms. */
export function localToEpoch(date, hour, tzOffsetMin) {
  return dateToUtc(date) + hour * 3_600_000 - tzOffsetMin * 60_000;
}
export const checkInAt = (date, tz) => localToEpoch(date, 15, tz);   // check-in from 15:00 local
export const checkOutAt = (date, tz) => localToEpoch(date, 12, tz);  // check-out by 12:00 local

/** "14 Mar 2027" */
export function fmtDate(d) {
  const [y, m, day] = d.split('-').map(Number);
  return `${day} ${MONTHS[m - 1]} ${y}`;
}

// ---------------------------------------------------------------- query validation
/**
 * Validate stay parameters shared by search, details and holds.
 * @returns {{checkIn:string, checkOut:string, nights:string[], rooms:number, guests:number}}
 */
export function parseStay({ checkIn, checkOut, rooms = 1, guests = 2 }, nowMs, { horizonDays = INVENTORY_HORIZON_DAYS } = {}) {
  const ci = dateToUtc(checkIn);
  const co = dateToUtc(checkOut);
  if (!Number.isFinite(ci) || !Number.isFinite(co)) throw validation('checkIn and checkOut must be dates (YYYY-MM-DD)');
  if (co <= ci) throw validation('checkOut must be after checkIn');
  const today = dateToUtc(todayUtc(nowMs));
  if (ci < today - DAY_MS) throw validation('checkIn is in the past'); // allow "yesterday" UTC for time zones ahead of UTC
  const n = Math.round((co - ci) / DAY_MS);
  if (n > MAX_NIGHTS) throw validation(`A stay can be at most ${MAX_NIGHTS} nights`);
  if (co > today + (horizonDays + 1) * DAY_MS) throw validation(`Hotels can be booked up to ${horizonDays} days ahead`);
  const r = Number(rooms);
  const g = Number(guests);
  if (!Number.isInteger(r) || r < 1 || r > 8) throw validation('rooms must be 1–8');
  if (!Number.isInteger(g) || g < 1 || g > 32) throw validation('guests must be 1–32');
  if (g < r) throw validation('Each room needs at least one guest');
  return { checkIn, checkOut, nights: nightsOf(checkIn, checkOut), rooms: r, guests: g };
}

// ---------------------------------------------------------------- pricing (AED minor, before agency markup)
/** Nightly rate for one room on one night: weekend (Fri/Sat) +15 %, city peak month +20 %. Whole AED. */
export function nightlyRateMinor(baseRateMinor, night, cityCode) {
  const d = new Date(dateToUtc(night));
  let f = 1;
  const dow = d.getUTCDay();
  if (dow === 5 || dow === 6) f *= 1.15;
  const city = CITY_BY_CODE[cityCode];
  if (city?.peakMonths?.includes(d.getUTCMonth() + 1)) f *= 1.2;
  return Math.round((baseRateMinor * f) / 100) * 100;
}

/** Board supplement per guest per night (AED minor) — scales with star rating. */
export function boardSupplementMinor(board, stars) {
  const bb = (20 + stars * 12) * 100;
  switch (board) {
    case 'RO': return 0;
    case 'BB': return bb;
    case 'HB': return Math.round((bb * 2.4) / 100) * 100;
    case 'AI': return bb * 5;
    default: throw validation(`Unknown board ${board}`);
  }
}

/**
 * Net (supplier) price of a stay. Rooms × Σ nightly rate + guests × nights × board supplement; non-refundable −12 %.
 * @returns {{netMinor:number, perNight:{night:string, rateMinor:number}[]}}
 */
export function stayNetPrice({ baseRateMinor, cityCode, stars, nights, rooms, guests, board, ratePlan }) {
  const perNight = nights.map((night) => ({ night, rateMinor: nightlyRateMinor(baseRateMinor, night, cityCode) }));
  const roomTotal = perNight.reduce((a, n) => a + n.rateMinor, 0) * rooms;
  const boardTotal = boardSupplementMinor(board, stars) * guests * nights.length;
  let net = roomTotal + boardTotal;
  if (ratePlan === 'nonref') net = Math.round((net * (1 - RATE_PLANS.nonref.discount)) / 100) * 100;
  return { netMinor: net, perNight };
}

/** Agency markup via ops pricing hook (§5.4). Tolerates either calling convention and an absent ops module. */
export function markupMinor(ctx, baseMinor, meta) {
  const fn = ctx?.pricing?.markupMinor ?? ctx?.ops?.pricing?.markupMinor;
  if (typeof fn !== 'function') return 0;
  try {
    const args = { product: 'hotels', baseMinor, meta };
    const v = ctx.pricing?.markupMinor === fn && fn.length < 2 ? fn(args) : fn(ctx, args);
    return Number.isFinite(v) ? Math.round(v) : 0;
  } catch (e) {
    ctx.logger?.warn?.('hotels: markup hook failed', { error: e.message });
    return 0;
  }
}

/** Price shown to the traveller (AED minor, incl. markup). Never negative. */
export function sellPrice(ctx, netMinor, meta) {
  return Math.max(0, netMinor + markupMinor(ctx, netMinor, meta));
}

// ---------------------------------------------------------------- cancellation rules
/**
 * Free-cancellation deadline for a flexible rate: end of day (hotel local) `freeCancelDays` before check-in.
 * @returns {{date:string, untilMs:number}}
 */
export function freeCancelDeadline(checkIn, freeCancelDays, tzOffsetMin) {
  const date = addDays(checkIn, -freeCancelDays);
  return { date, untilMs: localToEpoch(addDays(date, 1), 0, tzOffsetMin) - 1 };
}

/** Rate plans still sellable now (flex disappears once its deadline has passed). */
export function availablePlans(checkIn, hotel, nowMs) {
  const dl = freeCancelDeadline(checkIn, hotel.free_cancel_days, hotel.tz_offset_min);
  return dl.untilMs > nowMs ? ['flex', 'nonref'] : ['nonref'];
}

export function cancellationInfo(ratePlan, checkIn, hotel) {
  if (ratePlan === 'flex') {
    const dl = freeCancelDeadline(checkIn, hotel.free_cancel_days, hotel.tz_offset_min);
    return { freeCancellation: true, freeCancelUntil: dl.untilMs, freeCancelDate: dl.date, text: `Free cancellation until ${fmtDate(dl.date)}`,
      textAr: `إلغاء مجاني حتى ${fmtDate(dl.date)}` };
  }
  return { freeCancellation: false, freeCancelUntil: null, freeCancelDate: null, text: 'Non-refundable', textAr: 'غير قابل للاسترداد' };
}

export const boardLabel = (code) => BOARD_BY_CODE[code]?.label ?? code;
export const boardRank = (code) => BOARD_BY_CODE[code]?.rank ?? -1;

// ---------------------------------------------------------------- geo
/** Great-circle distance in km (haversine), 2 decimals. */
export function distanceKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 100) / 100;
}

export const safeJson = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
