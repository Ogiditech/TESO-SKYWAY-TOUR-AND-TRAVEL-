// OWNED BY AGENT 1 — error type shared by every module. Never put PII in message/details.

export class AppError extends Error {
  /**
   * @param {string} code machine code, e.g. 'SOLD_OUT'
   * @param {string} message human message (no PII)
   * @param {number} [status] HTTP status
   * @param {object} [details] safe extra data
   */
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export class SupplierError extends AppError {
  constructor(supplier, op, message = 'Supplier unavailable', { transient = true, code = 'SUPPLIER_ERROR' } = {}) {
    super(code, `${supplier}: ${message}`, 502, { supplier, op });
    this.name = 'SupplierError';
    this.supplier = supplier;
    this.op = op;
    this.transient = transient;
  }
}

export const Codes = Object.freeze({
  VALIDATION: 'VALIDATION',
  NOT_FOUND: 'NOT_FOUND',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  SOLD_OUT: 'SOLD_OUT',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  BASKET_LOCKED: 'BASKET_LOCKED',
  BASKET_EMPTY: 'BASKET_EMPTY',
  IDEMPOTENCY_MISMATCH: 'IDEMPOTENCY_MISMATCH',
  IDEMPOTENCY_KEY_REQUIRED: 'IDEMPOTENCY_KEY_REQUIRED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PAYMENTS_UNAVAILABLE: 'PAYMENTS_UNAVAILABLE',
  SUPPLIER_ERROR: 'SUPPLIER_ERROR',
  SUPPLIER_TIMEOUT: 'SUPPLIER_TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  CONFLICT: 'CONFLICT',
  PRODUCT_UNKNOWN: 'PRODUCT_UNKNOWN',
});

export const notFound = (what = 'Resource') => new AppError(Codes.NOT_FOUND, `${what} not found`, 404);
export const forbidden = () => new AppError(Codes.FORBIDDEN, 'Not allowed', 403);
export const validation = (message, details) => new AppError(Codes.VALIDATION, message, 400, details);
