// OWNED BY AGENT 1 — shared configuration, env-driven. See ARCHITECTURE.md §16.
import path from 'node:path';

function num(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function json(name, def) {
  const v = process.env[name];
  if (!v) return def;
  try { return { ...def, ...JSON.parse(v) }; } catch { return def; }
}

/**
 * Build a config object. `overrides` (used by tests) win over env.
 * @param {Partial<import('./contracts.js').Config>} [overrides]
 * @returns {import('./contracts.js').Config}
 */
export function loadConfig(overrides = {}) {
  const dataDir = overrides.dataDir ?? process.env.SKYWAY_DATA_DIR ?? path.resolve('data');
  const cfg = {
    port: num('PORT', 3000),
    env: process.env.NODE_ENV || 'development',
    dataDir,
    dbPath: process.env.SKYWAY_DB || path.join(dataDir, 'skyway.db'),
    holdMinutes: num('HOLD_MINUTES', 15),
    checkoutLockMs: num('CHECKOUT_LOCK_MS', 5 * 60_000),
    holdSweepMs: num('HOLD_SWEEP_MS', 5_000),
    confirmRetries: num('CONFIRM_RETRIES', 2),
    supplier: {
      delayMinMs: num('SUPPLIER_DELAY_MIN_MS', 0),
      delayMaxMs: num('SUPPLIER_DELAY_MAX_MS', 3_000),
      failureRate: num('SUPPLIER_FAILURE_RATE', 0.05),
      timeoutMs: num('SUPPLIER_TIMEOUT_MS', 8_000),
    },
    search: {
      deadlineMs: num('SEARCH_DEADLINE_MS', 2_500),
      ttlMs: num('SEARCH_TTL_MS', 60_000),
      staleMs: num('SEARCH_STALE_MS', 5 * 60_000),
    },
    jobs: {
      pollMs: num('JOB_POLL_MS', 200),
      concurrency: num('JOB_CONCURRENCY', 8),
      baseBackoffMs: num('JOB_BACKOFF_MS', 500),
    },
    fx: json('FX_RATES', { AED: 1, USD: 3.6725, EUR: 4.02, GBP: 4.68 }),
    serviceFees: json('SERVICE_FEES', { flights: 3500, hotels: 2500, cars: 1500, cruises: 7500, default: 2500 }),
    // Consultancy (agency) fee as a percentage of the supplier rate; serviceFees above is the minimum per item.
    consultancyPct: json('CONSULTANCY_PCT', { flights: 5, hotels: 5, cars: 5, cruises: 5 }),
    vatRate: num('VAT_RATE', 0.05),
    seedOnStart: process.env.SEED_ON_START !== '0',
    testHooks: process.env.SKYWAY_TEST_HOOKS === '1',
    demoMode: process.env.SKYWAY_DEMO === '1',
    loadtest: process.env.SKYWAY_LOADTEST === '1',
    logLevel: process.env.LOG_LEVEL || 'info',
    logToFile: process.env.LOG_TO_FILE !== '0',
    startWorkers: true,
  };
  return deepMerge(cfg, overrides);
}

function deepMerge(base, over) {
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      base[k] = deepMerge({ ...base[k] }, v);
    } else if (v !== undefined) {
      base[k] = v;
    }
  }
  return base;
}
