// OWNED BY AGENT 1 — `npm run demo`: fresh seeded server for the live demo, prints demo accounts and URLs.
import { createApp } from '../src/app.js';

const { app, ctx, close } = await createApp({ seed: process.env.DEMO_RESEED === '1' ? true : undefined });
const port = ctx.config.port;
const server = app.listen(port, async () => {
  const accounts = typeof ctx.security.demoAccounts === 'function' ? await ctx.security.demoAccounts(ctx) : [];
  process.stdout.write(`\nTeso Skyway demo running\n  Traveller app : http://localhost:${port}/\n  Operations    : http://localhost:${port}/ops/\n  Rules report  : http://localhost:${port}/report/\n`);
  if (accounts?.length) process.stdout.write(`  Demo accounts : ${accounts.map((a) => `${a.role}=${a.email || a.username}`).join(', ')}\n`);
  process.stdout.write('  Load test     : npm run loadtest (in another terminal)\n\n');
});
const stop = async () => { server.close(); await close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
