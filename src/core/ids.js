// OWNED BY AGENT 1 — identifiers and booking references.
import { randomBytes, randomInt } from 'node:crypto';

/** @param {string} prefix e.g. 'bsk' @returns {string} */
export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(6).toString('hex')}`;
}

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1

/** 6-character booking reference (airline PNR style). @param {number} [len] */
export function bookingRef(len = 6) {
  let s = '';
  for (let i = 0; i < len; i++) s += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return s;
}

/** Numeric string of given length, e.g. e-ticket numbers. */
export function numericRef(len = 13) {
  let s = String(randomInt(1, 10));
  while (s.length < len) s += String(randomInt(10));
  return s;
}
