/**
 * pnpm db:reset: rebuilds the local development database from scratch.
 *
 *   1. refuses unless NODE_ENV is not production and DATABASE_URL points at this machine
 *   2. checks that Docker is running
 *   3. preflight: every host port Alias publishes (POSTGRES_PORT, MAILPIT_SMTP_PORT,
 *      MAILPIT_HTTP_PORT from .env, or the docker-compose.yml defaults) is free or held by this
 *      project's own containers; otherwise it stops with nothing deleted (port-preflight.ts)
 *   4. lists this compose project's containers and volumes and asks "Type yes to continue"
 *      (skipped with --yes; refused without a terminal)
 *   5. docker compose down -v, then docker compose up -d --wait (this project only)
 *   6. waits for Postgres, applies migrations and the mandatory seed data (never demo data)
 *   7. prints the Postgres and Mailpit addresses Docker actually uses
 *
 * The steps take their side effects (docker, prompt, database, output) as dependencies, so unit
 * tests can check the safety rules and the step order without Docker.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { loadEnv } from '../shared/env.js';
import { describeDatabaseError } from './connection-error.js';
import {
  checkDocker,
  LocalServicesError,
  lastLine,
  lines,
  mappedAddresses,
  portMismatches,
  REPO_ROOT,
  runCommand,
  waitForPostgres,
  withDatabase,
} from './local-services.js';
import { MANDATORY_SEEDS, seedMandatoryData } from './mandatory-seeds.js';
import { applyMigrations } from './migrate.js';
import {
  type CommandResult,
  checkHostPorts,
  type PortEnv,
  type PortStatus,
  probePort,
  readHostPorts,
} from './port-preflight.js';
import { assertSafeLocalReset } from './reset-schema.js';

export type { CommandResult } from './port-preflight.js';

export interface RebuildDeps {
  /** Runs a command from the repository root. Never throws; failures are in the result. */
  run(command: string, args: string[]): Promise<CommandResult>;
  /** Whether the TCP port is free, held by something, or refused by the operating system. */
  probePort(port: number): Promise<PortStatus>;
  platform: NodeJS.Platform;
  /** Asks the question; resolves to the answer, or null when there is no terminal to ask in. */
  ask(question: string): Promise<string | null>;
  waitForPostgres(databaseUrl: string): Promise<void>;
  applyMigrations(databaseUrl: string): Promise<void>;
  seedMandatoryData(databaseUrl: string, onSeeded: (name: string) => void): Promise<void>;
  /** True if the root package.json defines this script (used for the seed:demo hint). */
  hasRootScript(name: string): boolean;
  print(line: string): void;
}

export interface RebuildOptions {
  databaseUrl: string;
  nodeEnv: string | undefined;
  yes: boolean;
  smtpPort: number;
  mailpitApiUrl: string | undefined;
  /** POSTGRES_PORT, MAILPIT_SMTP_PORT, MAILPIT_HTTP_PORT as set in .env or the shell. */
  portEnv: PortEnv;
}

/** A failure the user can act on; printed as one ✗ line without a stack trace. */
export class RebuildError extends LocalServicesError {}

const DOCKER_HINT =
  'Docker is not running. Start Docker Desktop (or the Docker service) and run pnpm db:reset again.';

export async function rebuildLocalDatabase(
  options: RebuildOptions,
  deps: RebuildDeps,
): Promise<'rebuilt' | 'cancelled'> {
  const { print } = deps;
  const docker = async (args: string[], failure: string): Promise<string> => {
    const result = await deps.run('docker', args);
    if (result.code !== 0) throw new RebuildError(`${failure}: ${lastLine(result)}`);
    return result.stdout;
  };

  // 1. Safety
  try {
    assertSafeLocalReset(options.databaseUrl, options.nodeEnv, 'db:reset');
  } catch (error) {
    throw new RebuildError((error as Error).message);
  }
  let hostPorts: ReturnType<typeof readHostPorts>;
  try {
    hostPorts = readHostPorts(options.portEnv);
  } catch (error) {
    throw new RebuildError(`${(error as Error).message}. Fix it in .env. Nothing was deleted.`);
  }
  const target = new URL(options.databaseUrl);
  print(`✓ Target is a local database (${target.hostname}:${target.port || '5432'})`);

  // 2. Docker
  const version = await checkDocker(deps.run, DOCKER_HINT, (m) => new RebuildError(m));
  print(`✓ Docker is running (server ${version})`);

  const config = JSON.parse(
    await docker(['compose', 'config', '--format', 'json'], 'Could not read docker-compose.yml'),
  ) as { name?: string };
  const project = config.name ?? 'alias';

  // 3. Preflight: every host port must be free or held by this project, before deleting anything
  const preflight = await checkHostPorts(hostPorts, project, deps);
  if (!preflight.ok) {
    if (preflight.dockerDown) throw new RebuildError(DOCKER_HINT);
    throw new RebuildError(
      [
        'Cannot reset: a port Alias needs is taken. Nothing was deleted.',
        ...preflight.problems.map((problem) => `  ${problem}`),
      ].join('\n'),
    );
  }
  for (const line of preflight.lines) print(line);

  // 4. Show what will be deleted, then confirm
  const containers = lines(
    await docker(['compose', 'ps', '-a', '--format', '{{.Name}}'], 'Could not list containers'),
  );
  const volumes = lines(
    await docker(
      [
        'volume',
        'ls',
        '--filter',
        `label=com.docker.compose.project=${project}`,
        '--format',
        '{{.Name}}',
      ],
      'Could not list volumes',
    ),
  );
  print(`This deletes everything in the Docker Compose project "${project}":`);
  print(`  containers: ${containers.length ? containers.join(', ') : 'none'}`);
  print(`  volumes:    ${volumes.length ? volumes.join(', ') : 'none'} (all local database data)`);

  if (options.yes) {
    print('✓ Confirmed with --yes');
  } else {
    const answer = await deps.ask('Type yes to continue: ');
    if (answer === null) {
      throw new RebuildError(
        'Cannot ask for confirmation without a terminal. Re-run with --yes: pnpm db:reset --yes',
      );
    }
    if (answer.trim().toLowerCase() !== 'yes') {
      print('Cancelled. Nothing was changed.');
      return 'cancelled';
    }
    print('✓ Confirmed');
  }

  // 5. Recreate containers and volumes
  await docker(['compose', 'down', '-v', '--remove-orphans'], 'docker compose down -v failed');
  print('✓ Removed containers and volumes');
  await docker(['compose', 'up', '-d', '--wait'], 'docker compose up -d --wait failed');
  print('✓ Started Postgres and Mailpit');

  // 6. Database
  await deps.waitForPostgres(options.databaseUrl);
  print('✓ Postgres accepts connections');
  await deps.applyMigrations(options.databaseUrl);
  print('✓ Applied migrations');
  await deps.seedMandatoryData(options.databaseUrl, (name) => print(`✓ Seeded ${name}`));

  // 7. Summary: what Docker really maps, falling back to the configured host ports
  const addresses = await mappedAddresses(deps.run, hostPorts);
  const { postgres, smtp, web } = addresses;

  print('');
  print('✓ Done. Local database rebuilt.');
  print(`  Postgres      ${postgres}`);
  print(`  Mailpit SMTP  ${smtp}`);
  print(`  Mailpit web   http://${web}`);
  print(`  Seeded        mandatory data only (${MANDATORY_SEEDS.map((s) => s.name).join(', ')})`);
  if (deps.hasRootScript('seed:demo')) print('  Demo accounts run pnpm seed:demo');

  for (const warning of portMismatches(addresses, options)) print(warning);
  return 'rebuilt';
}

// ---------------------------------------------------------------------------------------------
// Real dependencies and entry point
// ---------------------------------------------------------------------------------------------

async function askInTerminal(question: string): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

function hasRootScript(name: string): boolean {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  return Boolean(pkg.scripts?.[name]);
}

async function main() {
  const env = loadEnv();
  const result = await rebuildLocalDatabase(
    {
      databaseUrl: env.databaseUrl,
      nodeEnv: process.env.NODE_ENV ?? env.nodeEnv,
      yes: process.argv.includes('--yes') || process.argv.includes('-y'),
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
      ask: askInTerminal,
      waitForPostgres: (url) => waitForPostgres(url, (m) => new RebuildError(m)),
      applyMigrations: (url) => withDatabase(url, applyMigrations),
      seedMandatoryData: (url, onSeeded) =>
        withDatabase(url, (db) => seedMandatoryData(db, onSeeded)),
      hasRootScript,
      print: (line) => console.log(line),
    },
  );
  process.exit(result === 'rebuilt' ? 0 : 1);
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
