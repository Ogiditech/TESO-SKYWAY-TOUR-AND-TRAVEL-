// OWNED BY AGENT 1 — `npm run seed`: run migrations and every module's seed() against data/skyway.db.
import { createApp } from '../src/app.js';

const { ctx, close } = await createApp({ config: { startWorkers: false }, seed: true, seedSize: process.argv[2] || 'demo' });
ctx.logger.info('seed complete', { products: [...ctx.products.keys()] });
await close();
