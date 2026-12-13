// OWNED BY AGENT 5 (Cars) — one MockSupplier subclass per fictional rental company.
// Delays / random failures / fault injection come from the base class (ARCHITECTURE.md §8).
// Stock lives in car_inventory; the supplier "API" answers searches from it and issues deterministic
// references, so hold/confirm/cancel are naturally idempotent per holdRef.
import { createHash } from 'node:crypto';
import { MockSupplier } from '../../core/supplierBase.js';
import { offersForCompany } from './quote.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function code(seed, len) {
  const h = createHash('sha256').update(seed).digest();
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[h[i] % ALPHABET.length];
  return s;
}

class CarRentalSupplier extends MockSupplier {
  constructor({ name, label, companyId, prefix }) {
    super({ name, product: 'cars', label });
    this.companyId = companyId;
    this.prefix = prefix;
    this.cancelled = new Set();
  }
  /** query = { ctx, pickUpBranchIds, dropOff, pickUpAt, dropOffAt, driverAge } */
  async _search(query) {
    const ctx = query.ctx || this.ctx;
    return offersForCompany(ctx, this.companyId, query);
  }
  async _hold(item) { return { supplierHoldRef: `${this.prefix}H-${code(`hold:${item.holdRef}`, 10)}` }; }
  /** Same holdRef → same confirmation number, however many times it is called. */
  async _confirm(holdRef) { return { supplierRef: this.confirmationFor(holdRef) }; }
  async _cancel(ref) { this.cancelled.add(ref); return { cancelled: true }; }
  confirmationFor(holdRef) { return `${this.prefix}${code(`confirm:${holdRef}`, 8)}`; }
}

export class DesertRoseSupplier extends CarRentalSupplier {
  constructor() { super({ name: 'cars.desertrose', label: 'Desert Rose Car Rental', companyId: 'drs', prefix: 'DRS' }); }
}
export class FalconDriveSupplier extends CarRentalSupplier {
  constructor() { super({ name: 'cars.falcondrive', label: 'Falcon Drive', companyId: 'fld', prefix: 'FLD' }); }
}
export class OasisWheelsSupplier extends CarRentalSupplier {
  constructor() { super({ name: 'cars.oasiswheels', label: 'Oasis Wheels', companyId: 'osw', prefix: 'OSW' }); }
}
export class MeridianSupplier extends CarRentalSupplier {
  constructor() { super({ name: 'cars.meridian', label: 'Meridian Auto Hire', companyId: 'mah', prefix: 'MAH' }); }
}

export const suppliers = [new DesertRoseSupplier(), new FalconDriveSupplier(), new OasisWheelsSupplier(), new MeridianSupplier()];
export const supplierByCompany = new Map(suppliers.map((s) => [s.companyId, s]));
export const supplierByName = new Map(suppliers.map((s) => [s.name, s]));

/** Prefer the instance registered in ctx (tests may inject), fall back to ours. */
export function supplierFor(ctx, companyId) {
  const own = supplierByCompany.get(companyId);
  if (!own) return null;
  return ctx?.suppliers?.get?.(own.name) || own;
}
