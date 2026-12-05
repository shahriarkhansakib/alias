/**
 * Shared pieces of the local-services scripts: pnpm db:reset (rebuild.ts) and pnpm dev:services
 * (up.ts). Pure helpers take their side effects as arguments so both scripts stay unit-testable;
 * the real implementations (runCommand, waitForPostgres, withDatabase) live at the bottom.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createDatabase } from './client.js';
import { describeDatabaseError } from './connection-error.js';
import type { CommandResult, HostPort } from './port-preflight.js';

/** A failure the user can act on; printed as one ✗ line without a stack trace. */
export class LocalServicesError extends Error {}

export const LOCAL_DATABASE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

export function lastLine(result: CommandResult): string {
  return lines(`${result.stderr}\n${result.stdout}`).at(-1) ?? `exit code ${result.code}`;
}

/** "0.0.0.0:5432" or "[::]:5432" from `docker compose port` -> "localhost:5432". */
export function localAddress(portOutput: string): string | null {
  const port = lines(portOutput)[0]?.match(/:(\d+)$/)?.[1];
  return port ? `localhost:${port}` : null;
}

export function urlPort(url: string | undefined, fallback: number): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return Number(parsed.port || fallback);
  } catch {
    return null;
  }
}

type Run = (command: string, args: string[]) => Promise<CommandResult>;

/**
 * Checks that Docker is installed and running; resolves to the server version.
 * `notRunningHint` is the whole message for a stopped Docker (it names the command to re-run).
 */
export async function checkDocker(
  run: Run,
  notRunningHint: string,
  makeError: (message: string) => Error,
): Promise<string> {
  const info = await run('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (info.code === null) {
    throw makeError('Docker is not installed or not on PATH. Install Docker Desktop first.');
  }
  if (info.code !== 0) throw makeError(notRunningHint);
  return lines(info.stdout)[0] ?? 'unknown';
}

export interface MappedAddresses {
  postgres: string;
  smtp: string;
  web: string;
}

/**
 * What Docker really maps for each service, falling back to the configured host ports
 * (`hostPorts` from readHostPorts()).
 */
export async function mappedAddresses(run: Run, hostPorts: HostPort[]): Promise<MappedAddresses> {
  const configured = (envKey: HostPort['envKey']) =>
    hostPorts.find((p) => p.envKey === envKey)?.port ?? '?';
  const portOf = async (service: string, port: number) =>
    localAddress((await run('docker', ['compose', 'port', service, String(port)])).stdout);
  return {
    postgres: (await portOf('postgres', 5432)) ?? `localhost:${configured('POSTGRES_PORT')}`,
    smtp: (await portOf('mailpit', 1025)) ?? `localhost:${configured('MAILPIT_SMTP_PORT')}`,
    web: (await portOf('mailpit', 8025)) ?? `localhost:${configured('MAILPIT_HTTP_PORT')}`,
  };
}

/** One ⚠ line for each app variable whose port differs from what Docker maps. */
export function portMismatches(
  addresses: MappedAddresses,
  app: { databaseUrl: string; smtpPort: number; mailpitApiUrl: string | undefined },
): string[] {
  const pairs = [
    [addresses.postgres, urlPort(app.databaseUrl, 5432), 'DATABASE_URL'],
    [addresses.smtp, app.smtpPort, 'SMTP_PORT'],
    [addresses.web, urlPort(app.mailpitApiUrl, 8025), 'MAILPIT_API_URL'],
  ] as const;
  const warnings: string[] = [];
  for (const [address, configured, variable] of pairs) {
    const actual = Number(address.split(':')[1]);
    if (configured !== null && actual !== configured) {
      warnings.push(
        `  ⚠ ${variable} uses port ${configured}, but Docker maps it to ${actual}. Update .env.`,
      );
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------
// Real dependencies
// ---------------------------------------------------------------------------------------------

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

/** Runs a command from the repository root. Never throws; failures are in the result. */
export function runCommand(command: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => resolve({ code: null, stdout, stderr: error.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export async function waitForPostgres(
  databaseUrl: string,
  makeError: (message: string) => Error,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const database = createDatabase(databaseUrl, { queryTimeouts: 'none' });
    try {
      await database.ping();
      return;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw makeError(
          `Postgres did not accept connections within ${timeoutMs / 1000} s. ${describeDatabaseError(error, databaseUrl)}`,
        );
      }
    } finally {
      await database.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export async function withDatabase(
  databaseUrl: string,
  fn: (db: ReturnType<typeof createDatabase>['db']) => Promise<void>,
): Promise<void> {
  // No query bound: migrations and seeds may run long.
  const database = createDatabase(databaseUrl, { queryTimeouts: 'none' });
  try {
    await fn(database.db);
  } finally {
    await database.close();
  }
}
