import { describe, expect, it } from 'vitest';
import type { CommandResult } from './port-preflight.js';
import {
  type DevServicesDeps,
  DevServicesError,
  type DevServicesOptions,
  startLocalServices,
} from './up.js';

const OPTIONS: DevServicesOptions = {
  databaseUrl: 'postgresql://alias:secret@localhost:5433/alias',
  smtpPort: 12025,
  mailpitApiUrl: 'http://127.0.0.1:18025',
  portEnv: {},
};

const DOCKER_PS =
  'docker ps --format {{.Names}}\t{{.Ports}}\t{{.Label "com.docker.compose.project"}}';
const DOCKER_INFO = 'docker info --format {{.ServerVersion}}';
const COMPOSE_UP = 'docker compose up -d --wait';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const failed = (stderr: string, code: number | null = 1): CommandResult => ({
  code,
  stdout: '',
  stderr,
});

/** Default answers for every docker command the script runs. */
function dockerResponses(): Record<string, CommandResult> {
  return {
    [DOCKER_INFO]: ok('29.0.1\n'),
    'docker compose config --format json': ok(JSON.stringify({ name: 'alias' })),
    [DOCKER_PS]: ok(''),
    [COMPOSE_UP]: ok(),
    'docker compose port postgres 5432': ok('0.0.0.0:5433\n'),
    'docker compose port mailpit 1025': ok('0.0.0.0:12025\n'),
    'docker compose port mailpit 8025': ok('0.0.0.0:18025\n'),
  };
}

/** Fake dependencies that record every call, in order, in `calls`. */
function fakeDeps(
  overrides: {
    responses?: Record<string, CommandResult>;
    portsInUse?: number[];
    portsReserved?: number[];
    platform?: NodeJS.Platform;
  } = {},
) {
  const calls: string[] = [];
  const output: string[] = [];
  const responses = { ...dockerResponses(), ...overrides.responses };
  const deps: DevServicesDeps = {
    async run(command, args) {
      const key = [command, ...args].join(' ');
      calls.push(key);
      const response = responses[key];
      if (!response) throw new Error(`unexpected command: ${key}`);
      return response;
    },
    async probePort(port) {
      if (overrides.portsReserved?.includes(port)) return 'reserved';
      return overrides.portsInUse?.includes(port) ? 'in-use' : 'free';
    },
    platform: overrides.platform ?? 'linux',
    async waitForPostgres() {
      calls.push('waitForPostgres');
    },
    async applyMigrations() {
      calls.push('applyMigrations');
    },
    async seedMandatoryData(_url, onSeeded) {
      calls.push('seedMandatoryData');
      onSeeded('system roles and permissions');
    },
    print: (line) => output.push(line),
  };
  return { deps, calls, output };
}

/** Steps that change something; none of them may run after a failed check. */
const STARTING = [COMPOSE_UP, 'waitForPostgres', 'applyMigrations', 'seedMandatoryData'];

describe('startLocalServices (pnpm dev:services)', () => {
  describe('happy paths', () => {
    it('checks Docker and ports, starts the containers, then migrates and seeds, in order', async () => {
      const { deps, calls } = fakeDeps();
      await expect(startLocalServices(OPTIONS, deps)).resolves.toBe('ready');
      expect(calls).toEqual([
        DOCKER_INFO,
        'docker compose config --format json',
        DOCKER_PS,
        COMPOSE_UP,
        'waitForPostgres',
        'applyMigrations',
        'seedMandatoryData',
        'docker compose port postgres 5432',
        'docker compose port mailpit 1025',
        'docker compose port mailpit 8025',
      ]);
    });

    it('prints one ✓ line per step and the addresses to use', async () => {
      const { deps, output } = fakeDeps();
      await startLocalServices(OPTIONS, deps);
      expect(output).toEqual([
        '✓ Docker is running (server 29.0.1)',
        '✓ Port 5433 (Postgres, POSTGRES_PORT) is free',
        '✓ Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is free',
        '✓ Port 18025 (Mailpit web, MAILPIT_HTTP_PORT) is free',
        '✓ Postgres and Mailpit are up',
        '✓ Migrations applied',
        '✓ Seeded system roles and permissions',
        '✓ Local services ready',
        '  Postgres       localhost:5433',
        '  Mailpit SMTP   localhost:12025',
        '  Mailpit inbox  http://localhost:18025',
        '  Drizzle Studio https://local.drizzle.studio (starts with pnpm dev)',
      ]);
    });

    it('passes when the ports are already held by this project, so a second pnpm dev works', async () => {
      const running =
        'alias-postgres-1\t0.0.0.0:5433->5432/tcp\talias\n' +
        'alias-mailpit-1\t0.0.0.0:12025->1025/tcp, 0.0.0.0:18025->8025/tcp\talias\n';
      const { deps, calls, output } = fakeDeps({ responses: { [DOCKER_PS]: ok(running) } });
      await expect(startLocalServices(OPTIONS, deps)).resolves.toBe('ready');
      expect(calls).toContain(COMPOSE_UP);
      expect(output).toContain(
        '✓ Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is held by alias-mailpit-1 (this project, already running)',
      );
    });
  });

  describe('edge cases', () => {
    it('skips Docker and migrations when DATABASE_URL is not on this machine', async () => {
      const { deps, calls, output } = fakeDeps();
      const remote = { ...OPTIONS, databaseUrl: 'postgresql://alias:secret@db.example.com/alias' };
      await expect(startLocalServices(remote, deps)).resolves.toBe('skipped');
      expect(calls).toEqual([]);
      expect(output).toEqual([
        '↷ DATABASE_URL points at db.example.com, not this machine: skipping Docker and migrations.',
      ]);
    });

    it('accepts 127.0.0.1 and ::1 as local', async () => {
      for (const host of ['127.0.0.1:5433', '[::1]:5433']) {
        const { deps } = fakeDeps();
        const local = { ...OPTIONS, databaseUrl: `postgresql://alias:secret@${host}/alias` };
        await expect(startLocalServices(local, deps)).resolves.toBe('ready');
      }
    });

    it('checks the ports set in .env instead of the defaults', async () => {
      const { deps, output } = fakeDeps({
        responses: { 'docker compose port mailpit 1025': ok('0.0.0.0:12525\n') },
      });
      const custom = { ...OPTIONS, smtpPort: 12525, portEnv: { MAILPIT_SMTP_PORT: '12525' } };
      await startLocalServices(custom, deps);
      expect(output).toContain('✓ Port 12525 (Mailpit SMTP, MAILPIT_SMTP_PORT) is free');
      expect(output).toContain('  Mailpit SMTP   localhost:12525');
    });

    it('warns, without failing, when .env points the app at a port Docker does not map', async () => {
      const { deps, output } = fakeDeps({
        responses: { 'docker compose port mailpit 1025': ok('0.0.0.0:12525\n') },
      });
      await expect(startLocalServices(OPTIONS, deps)).resolves.toBe('ready');
      expect(output.at(-1)).toBe(
        '  ⚠ SMTP_PORT uses port 12025, but Docker maps it to 12525. Update .env.',
      );
    });
  });

  describe('error cases', () => {
    it('stops with an install hint when Docker is not installed', async () => {
      const { deps, calls } = fakeDeps({
        responses: { [DOCKER_INFO]: failed('spawn docker ENOENT', null) },
      });
      await expect(startLocalServices(OPTIONS, deps)).rejects.toThrow(
        'Docker is not installed or not on PATH. Install Docker Desktop first.',
      );
      expect(calls).toEqual([DOCKER_INFO]);
    });

    it('stops with a start hint when Docker is not running', async () => {
      const { deps, calls } = fakeDeps({
        responses: { [DOCKER_INFO]: failed('Cannot connect to the Docker daemon') },
      });
      const run = startLocalServices(OPTIONS, deps);
      await expect(run).rejects.toThrow(DevServicesError);
      await expect(run).rejects.toThrow(
        'Start Docker Desktop (or the Docker service) and run pnpm dev again.',
      );
      expect(calls).toEqual([DOCKER_INFO]);
    });

    it('stops before starting anything when another project holds a port', async () => {
      const other = 'starter_mailpit\t0.0.0.0:12025->1025/tcp\tstarter\n';
      const { deps, calls } = fakeDeps({ responses: { [DOCKER_PS]: ok(other) } });
      const run = startLocalServices(OPTIONS, deps);
      await expect(run).rejects.toThrow('a port Alias needs is taken. Nothing was started.');
      await expect(run).rejects.toThrow('docker stop starter_mailpit');
      for (const step of STARTING) expect(calls).not.toContain(step);
    });

    it('stops with the excluded-range check when Windows reserves a port', async () => {
      const { deps, calls } = fakeDeps({ portsReserved: [12025], platform: 'win32' });
      const run = startLocalServices(OPTIONS, deps);
      await expect(run).rejects.toThrow('is reserved by the operating system');
      await expect(run).rejects.toThrow('netsh interface ipv4 show excludedportrange protocol=tcp');
      for (const step of STARTING) expect(calls).not.toContain(step);
    });

    it('stops when a port is used by a program that is not a container', async () => {
      const { deps, calls } = fakeDeps({ portsInUse: [5433] });
      await expect(startLocalServices(OPTIONS, deps)).rejects.toThrow(
        'Port 5433 (Postgres, POSTGRES_PORT) is used by another program',
      );
      for (const step of STARTING) expect(calls).not.toContain(step);
    });

    it('stops before migrating when docker compose up fails', async () => {
      const { deps, calls } = fakeDeps({
        responses: { [COMPOSE_UP]: failed('Error response from daemon: ports are not available') },
      });
      await expect(startLocalServices(OPTIONS, deps)).rejects.toThrow(
        'docker compose up -d --wait failed: Error response from daemon: ports are not available',
      );
      expect(calls).not.toContain('applyMigrations');
    });

    it('rejects an invalid port in .env before calling Docker', async () => {
      const { deps, calls } = fakeDeps();
      const bad = { ...OPTIONS, portEnv: { POSTGRES_PORT: 'abc' } };
      await expect(startLocalServices(bad, deps)).rejects.toThrow(
        'POSTGRES_PORT must be a port number from 1 to 65535 (got "abc"). Fix it in .env.',
      );
      expect(calls).toEqual([]);
    });

    it('rejects a DATABASE_URL that is not a URL', async () => {
      const { deps, calls } = fakeDeps();
      await expect(
        startLocalServices({ ...OPTIONS, databaseUrl: 'not a url' }, deps),
      ).rejects.toThrow('DATABASE_URL is not a valid URL');
      expect(calls).toEqual([]);
    });

    it('stops at once when DATABASE_URL is not on the published Postgres port', async () => {
      const { deps, calls } = fakeDeps();
      const stale = { ...OPTIONS, databaseUrl: 'postgresql://alias:secret@localhost:5432/alias' };
      await expect(startLocalServices(stale, deps)).rejects.toThrow(
        'DATABASE_URL uses port 5432, but Docker publishes Postgres on 5433 (POSTGRES_PORT). Change the port in DATABASE_URL in .env to match.',
      );
      expect(calls).toEqual([]);
    });

    it('treats a DATABASE_URL without a port as 5432', async () => {
      const { deps } = fakeDeps();
      const noPort = { ...OPTIONS, databaseUrl: 'postgresql://alias:secret@localhost/alias' };
      await expect(startLocalServices(noPort, deps)).rejects.toThrow('DATABASE_URL uses port 5432');
    });
  });
});
