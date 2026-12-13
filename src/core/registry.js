// OWNED BY AGENT 1 — module discovery. Products are auto-loaded from src/products/*/index.js; payments, security
// and ops from src/<module>/index.js. Absent or broken modules are tolerated (fallbacks are used instead).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED_PRODUCT_FNS = ['holdItem', 'extendHold', 'releaseHold', 'confirmItem', 'cancelItem', 'handleDisruption', 'listAffected'];

async function importDefault(file, logger) {
  if (!fs.existsSync(file)) return { mod: null, status: 'absent' };
  try {
    const m = await import(pathToFileURL(file).href);
    return { mod: m.default ?? null, ns: m, status: m.default ? 'loaded' : 'no-default-export' };
  } catch (e) {
    logger.error('module failed to load', { file: path.relative(SRC, file), error: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') });
    return { mod: null, status: 'error', error: e.message };
  }
}

/** Validate a product plugin; returns list of problems (empty = ok). */
export function validateProduct(p) {
  const problems = [];
  if (!p || typeof p !== 'object') return ['default export is not an object'];
  if (!p.name || !/^[a-z][a-z0-9-]*$/.test(p.name)) problems.push('name must be lowercase [a-z0-9-]');
  for (const fn of REQUIRED_PRODUCT_FNS) if (typeof p[fn] !== 'function') problems.push(`missing ${fn}()`);
  if (p.migrations && !Array.isArray(p.migrations)) problems.push('migrations must be an array');
  return problems;
}

/**
 * Load every module. `overrides` (tests) replace discovery: { products?: Plugin[], payments?, security?, ops? }.
 * @returns {Promise<{products:any[], payments:any, security:any, ops:any, status:Record<string,string>}>}
 */
export async function loadModules({ logger, overrides = {} }) {
  const status = {};
  const products = [];

  if (overrides.products) {
    for (const p of overrides.products) products.push(p);
  } else {
    const dir = path.join(SRC, 'products');
    const names = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort() : [];
    for (const n of names) {
      const { mod, status: s } = await importDefault(path.join(dir, n, 'index.js'), logger);
      status[`products/${n}`] = s;
      if (mod) products.push(mod);
    }
  }
  const okProducts = [];
  for (const p of products) {
    const problems = validateProduct(p);
    if (problems.length) {
      logger.error('product plugin rejected', { product: p?.name, problems });
      status[`product:${p?.name}`] = `rejected: ${problems.join('; ')}`;
      continue;
    }
    if (okProducts.some((x) => x.name === p.name)) { logger.error('duplicate product name', { product: p.name }); continue; }
    okProducts.push(p);
    status[`product:${p.name}`] = 'ok';
  }

  const single = async (name) => {
    if (name in overrides) { status[name] = overrides[name] ? 'override' : 'absent'; return overrides[name] || null; }
    const { mod, status: s } = await importDefault(path.join(SRC, name, 'index.js'), logger);
    status[name] = s;
    return mod;
  };
  const security = await single('security');
  const payments = await single('payments');
  const ops = await single('ops');
  return { products: okProducts, security, payments, ops, status };
}
