// OWNED BY AGENT 3 (Flights) — seat layouts and seat allocation (party kept together, adjacent where possible).
import { AIRCRAFT } from './data.js';

const layoutCache = new Map();

/**
 * Full seat list of an aircraft type, in boarding order (row, then column).
 * @returns {{seat:string,row:number,letter:string,cabin:string,type:'standard'|'extra_legroom'|'exit_row',block:number,col:number,window:boolean,aisle:boolean}[]}
 */
export function layoutSeats(aircraft) {
  if (layoutCache.has(aircraft)) return layoutCache.get(aircraft);
  const def = AIRCRAFT[aircraft];
  if (!def) throw new Error(`Unknown aircraft ${aircraft}`);
  const seats = [];
  for (const c of def.cabins) {
    for (let row = c.fromRow; row <= c.toRow; row++) {
      let col = 0;
      c.groups.forEach((g, block) => {
        [...g].forEach((letter, i) => {
          const type = c.exitRows.includes(row) ? 'exit_row' : c.extraLegroomRows.includes(row) ? 'extra_legroom' : 'standard';
          seats.push({
            seat: `${row}${letter}`, row, letter, cabin: c.cabin, type, block, col: col++,
            window: (block === 0 && i === 0) || (block === c.groups.length - 1 && i === g.length - 1),
            aisle: (block > 0 && i === 0) || (block < c.groups.length - 1 && i === g.length - 1),
          });
        });
        col++; // aisle gap: seats across an aisle are not "adjacent"
      });
    }
  }
  layoutCache.set(aircraft, seats);
  return seats;
}

/**
 * Sellable seats of a flight: the first `capacity` seats of the layout (scenario flights may sell fewer seats
 * than the aircraft has). Cached per (aircraft, capacity).
 */
export function sellableSeats(aircraft, capacity) {
  const key = `${aircraft}:${capacity}`;
  if (layoutCache.has(key)) return layoutCache.get(key);
  const all = layoutSeats(aircraft);
  const list = capacity >= all.length ? all : all.slice(0, Math.max(0, capacity));
  const map = new Map(list.map((s) => [s.seat, s]));
  const out = { list, map, byCabin: countByCabin(list) };
  layoutCache.set(key, out);
  return out;
}

function countByCabin(list) {
  const o = {};
  for (const s of list) o[s.cabin] = (o[s.cabin] || 0) + 1;
  return o;
}

const typePenalty = { standard: 0, extra_legroom: 1, exit_row: 2 };

/**
 * Choose `n` seats from `free` (seat objects of one cabin), keeping the party together.
 * Strategy: (1) n adjacent seats in one row block, (2) n adjacent seats in one row across blocks,
 * (3) the tightest window of consecutive rows, (4) any seats front to back.
 * Standard seats are preferred over extra-legroom / exit-row seats (those are paid upgrades for chosen seats).
 * @param {object[]} free
 * @param {number} n
 * @returns {object[]|null}
 */
export function pickSeats(free, n) {
  if (free.length < n) return null;
  if (n <= 0) return [];
  const byRow = new Map();
  for (const s of free) {
    if (!byRow.has(s.row)) byRow.set(s.row, []);
    byRow.get(s.row).push(s);
  }
  const rows = [...byRow.keys()].sort((a, b) => a - b);
  for (const r of rows) byRow.get(r).sort((a, b) => a.col - b.col);

  // (1)/(2) contiguous run in a row (cols consecutive = same block; cols with gap 2 = across an aisle)
  let best = null;
  for (const allowAisle of [false, true]) {
    for (const r of rows) {
      const seats = byRow.get(r);
      for (let i = 0; i + n <= seats.length; i++) {
        const run = seats.slice(i, i + n);
        let ok = true;
        for (let k = 1; k < run.length; k++) {
          const gap = run[k].col - run[k - 1].col;
          if (gap !== 1 && !(allowAisle && gap === 2)) { ok = false; break; }
        }
        if (!ok) continue;
        const score = run.reduce((a, s) => a + typePenalty[s.type], 0) * 1000 + r;
        if (!best || score < best.score) best = { run, score };
      }
    }
    if (best) return best.run;
  }

  // (3) tightest window of consecutive rows with enough seats
  let win = null;
  for (let i = 0; i < rows.length; i++) {
    let count = 0;
    for (let j = i; j < rows.length; j++) {
      count += byRow.get(rows[j]).length;
      if (count >= n) {
        const span = rows[j] - rows[i];
        if (!win || span < win.span) win = { i, j, span };
        break;
      }
    }
  }
  if (win) {
    const pool = [];
    for (let k = win.i; k <= win.j; k++) pool.push(...byRow.get(rows[k]));
    pool.sort((a, b) => typePenalty[a.type] - typePenalty[b.type] || a.row - b.row || a.col - b.col);
    return pool.slice(0, n).sort((a, b) => a.row - b.row || a.col - b.col);
  }
  return free.slice(0, n);
}

/** Are the seats all in one row and contiguous within a block? (used in messages / tests) */
export function seatsAdjacent(seatObjs) {
  if (seatObjs.length <= 1) return true;
  const s = [...seatObjs].sort((a, b) => a.row - b.row || a.col - b.col);
  return s.every((x, i) => i === 0 || (x.row === s[0].row && x.col - s[i - 1].col <= 2));
}
