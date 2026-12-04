import { serve } from '@hono/node-server';
import { createApiApp } from './app.js';
import { createContainer } from './composition/container.js';
import { describeDatabaseError } from './db/connection-error.js';
import { loadEnv } from './shared/env.js';

const env = loadEnv();
const container = createContainer(env);
const { logger } = container;
// Fail loudly but keep serving: the pool reconnects on demand once Postgres is up.
container.database.ping().catch((error: unknown) => {
  logger.error(
    `${describeDatabaseError(error, env.databaseUrl)} The API keeps running and connects once Postgres is up.`,
  );
});

const { app } = createApiApp(container);

const server = serve(
  {
    fetch: app.fetch,
    port: env.apiPort,
    hostname: env.apiHost,
  },
  (info) => {
    logger.info({ host: env.apiHost, port: info.port }, 'Alias API server listening');
  },
);

async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down Alias API server');
  server.close(async () => {
    await container.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
