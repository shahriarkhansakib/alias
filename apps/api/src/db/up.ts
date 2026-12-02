/**
 * pnpm dev:services (run first by pnpm dev): gets the local services ready, never deletes anything.
 *
 *   1. skips everything when DATABASE_URL does not point at this machine (dev against a remote
 *      database keeps working and is never migrated implicitly)
 *      and stops at once when DATABASE_URL's port is not the Postgres port Compose publishes
 *   2. checks that Docker is running
 *   3. preflight: every host port Alias publishes is free or already held by this project's own
 *      containers; otherwise it stops with nothing started (port-preflight.ts)
 *   4. docker compose up -d --wait (starts or keeps Postgres and Mailpit; idempotent)
 *   5. waits for Postgres, applies pending migrations and the mandatory seed data
 *   6. prints the addresses Docker actually uses, and warns when .env points elsewhere
 *
 * The steps take their side effects as dependencies, so unit tests can check the step order and
 * the failures without Docker.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from '../shared/env.js';
import { describeDatabaseError } from './connection-error.js';
import {
  checkDocker,
  LOCAL_DATABASE_HOSTS,
  LocalServicesError,
  lastLine,
  mappedAddresses,
  portMismatches,
  runCommand,
  urlPort,
  waitForPostgres,
  withDatabase,
} from './local-services.js';
import { seedMandatoryData } from './mandatory-seeds.js';
import { applyMigrations } from './migrate.js';
import {
  type CommandResult,
  checkHostPorts,
  type PortEnv,
  type PortStatus,
  probePort,
  readHostPorts,
} from './port-preflight.js';

export interface DevServicesDeps {
  /** Runs a command from the repository root. Never throws; failures are in the result. */
  run(command: string, args: string[]): Promise<CommandResult>;
  probePort(port: number): Promise<PortStatus>;
  platform: NodeJS.Platform;
  waitForPostgres(databaseUrl: string): Promise<void>;
  applyMigrations(databaseUrl: string): Promise<void>;
  seedMandatoryData(databaseUrl: string, onSeeded: (name: string) => void): Promise<void>;
  print(line: string): void;
}

export interface DevServicesOptions {
  databaseUrl: string;
  smtpPort: number;
  mailpitApiUrl: string | undefined;
  /** POSTGRES_PORT, MAILPIT_SMTP_PORT, MAILPIT_HTTP_PORT as set in .env or the shell. */
  portEnv: PortEnv;
}

/** A failure the user can act on; printed as one ✗ block without a stack trace. */
export class DevServicesError extends LocalServicesError {}

const DOCKER_HINT =
  'Docker is not running. Start Docker Desktop (or the Docker service) and run pnpm dev again.';

export async function startLocalServices(
  options: DevServicesOptions,
  deps: DevServicesDeps,
): Promise<'ready' | 'skipped'> {
  const { print } = deps;
  const fail = (message: string) => new DevServicesError(message);

  // 1. Only local databases
  let host: string;
  try {
    host = new URL(options.databaseUrl).hostname.toLowerCase();
  } catch {
    throw fail('DATABASE_URL is not a valid URL. Fix it in .env. Nothing was started.');
  }
  if (!LOCAL_DATABASE_HOSTS.has(host)) {
    print(`↷ DATABASE_URL points at ${host}, not this machine: skipping Docker and migrations.`);
    return 'skipped';
  }
  let hostPorts: ReturnType<typeof readHostPorts>;
  try {
    hostPorts = readHostPorts(options.portEnv);
  } catch (error) {
    throw fail(`${(error as Error).message}. Fix it in .env. Nothing was started.`);
  }
  // The app must reach the Postgres that Compose publishes; otherwise migrations would only time out.
  const postgresPort = hostPorts.find((p) => p.envKey === 'POSTGRES_PORT')?.port;
  const databaseUrlPort = urlPort(options.databaseUrl, 5432);
  if (postgresPort !== undefined && databaseUrlPort !== postgresPort) {
    throw fail(
      `DATABASE_URL uses port ${databaseUrlPort}, but Docker publishes Postgres on ${postgresPort} (POSTGRES_PORT). ` +
        'Change the port in DATABASE_URL in .env to match. Nothing was started.',
    );
  }

  // 2. Docker
  const version = await checkDocker(deps.run, DOCKER_HINT, fail);
  print(`✓ Docker is running (server ${version})`);

  const config = await deps.run('docker', ['compose', 'config', '--format', 'json']);
  if (config.code !== 0) {
    throw fail(`Could not read docker-compose.yml: ${lastLine(config)}`);
  }
  const project = (JSON.parse(config.stdout) as { name?: string }).name ?? 'alias';

  // 3. Preflight
  const preflight = await checkHostPorts(hostPorts, project, deps, 'this project, already running');
  if (!preflight.ok) {
    if (preflight.dockerDown) throw fail(DOCKER_HINT);
    throw fail(
      [
        'Cannot start the local services: a port Alias needs is taken. Nothing was started.',
        ...preflight.problems.map((problem) => `  ${problem}`),
      ].join('\n'),
    );
  }
  for (const line of preflight.lines) print(line);

  // 4. Containers (never down; existing data stays)
  const up = await deps.run('docker', ['compose', 'up', '-d', '--wait']);
  if (up.code !== 0) throw fail(`docker compose up -d --wait failed: ${lastLine(up)}`);
  print('✓ Postgres and Mailpit are up');

  // 5. Database
  await deps.waitForPostgres(options.databaseUrl);
  await deps.applyMigrations(options.databaseUrl);
  print('✓ Migrations applied');
  await deps.seedMandatoryData(options.databaseUrl, (name) => print(`✓ Seeded ${name}`));

  // 6. Summary
  const addresses = await mappedAddresses(deps.run, hostPorts);
  print('✓ Local services ready');
  print(`  Postgres       ${addresses.postgres}`);
  print(`  Mailpit SMTP   ${addresses.smtp}`);
  print(`  Mailpit inbox  http://${addresses.web}`);
  print('  Drizzle Studio https://local.drizzle.studio (starts with pnpm dev)');
  for (const warning of portMismatches(addresses, options)) print(warning);
  return 'ready';
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

async function main() {
  const env = loadEnv();
  await startLocalServices(
    {
      databaseUrl: env.databaseUrl,
      smtpPort: env.smtpPort,
      mailpitApiUrl: process.env.MAILPIT_API_URL,
      // loadEnv() has loaded the root .env into process.env, as Compose reads it.
      portEnv: {
        POSTGRES_PORT: process.env.POSTGRES_PORT,
        MAILPIT_SMTP_PORT: process.env.MAILPIT_SMTP_PORT,
        MAILPIT_HTTP_PORT: process.env.MAILPIT_HTTP_PORT,
      },
    },
    {
      run: runCommand,
      probePort: (port) => probePort(port),
      platform: process.platform,
      waitForPostgres: (url) => waitForPostgres(url, (m) => new DevServicesError(m)),
      applyMigrations: (url) => withDatabase(url, applyMigrations),
      seedMandatoryData: (url, onSeeded) =>
        withDatabase(url, (db) => seedMandatoryData(db, onSeeded)),
      print: (line) => console.log(line),
    },
  );
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryPoint) {
  main().catch((error: unknown) => {
    const message =
      error instanceof LocalServicesError
        ? error.message
        : describeDatabaseError(error, process.env.DATABASE_URL);
    console.error(`✗ ${message}`);
    process.exit(1);
  });
}
