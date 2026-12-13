// OWNED BY AGENT 1 — process entry point: `npm start`.
import { createApp } from './app.js';

const { app, ctx, close } = await createApp();
const port = ctx.config.port;
const server = app.listen(port, () => {
  ctx.logger.info('Teso Skyway listening', { url: `http://localhost:${port}`, ops: `http://localhost:${port}/ops/`, report: `http://localhost:${port}/report/` });
});
server.keepAliveTimeout = 65_000;

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  ctx.logger.info('shutting down', { signal });
  ctx.events.closeAll();
  server.close();
  await close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => ctx.logger.error('unhandledRejection', { error: e?.message, stack: e?.stack }));
