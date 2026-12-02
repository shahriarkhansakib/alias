import net from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  type CommandResult,
  checkHostPorts,
  type PreflightDeps,
  probePort,
  publishedHostPorts,
  readHostPorts,
} from './port-preflight.js';

const DOCKER_PS =
  'docker ps --format {{.Names}}\t{{.Ports}}\t{{.Label "com.docker.compose.project"}}';
const PORTS = readHostPorts({});
const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });

/** `docker ps` answers with these lines; `portsInUse` are taken by something on the machine. */
function fakeDeps(
  options: {
    ps?: CommandResult;
    portsInUse?: number[];
    reserved?: number[];
    platform?: NodeJS.Platform;
  } = {},
) {
  const calls: string[] = [];
  const deps: PreflightDeps = {
    async run(command, args) {
      const key = [command, ...args].join(' ');
      calls.push(key);
      if (key !== DOCKER_PS) throw new Error(`unexpected command: ${key}`);
      return options.ps ?? ok('');
    },
    async probePort(port) {
      if (options.reserved?.includes(port)) return 'reserved';
      return options.portsInUse?.includes(port) ? 'in-use' : 'free';
    },
    platform: options.platform ?? 'linux',
  };
  return { deps, calls };
}

const row = (name: string, ports: string, project = '') => `${name}\t${ports}\t${project}`;

/** Listens on a free port on 0.0.0.0 and resolves to it. */
async function listenOnFreePort(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen({ host: '0.0.0.0', port: 0 }, resolve));
  const { port } = server.address() as net.AddressInfo;
  return { port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe('host-port preflight (pnpm db:reset, pnpm dev:services)', () => {
  describe('happy paths', () => {
    it('uses the docker-compose.yml defaults when .env sets no ports', () => {
      expect(PORTS).toEqual([
        { port: 5433, service: 'Postgres', envKey: 'POSTGRES_PORT', followKey: 'DATABASE_URL' },
        {
          port: 12025,
          service: 'Mailpit SMTP',
          envKey: 'MAILPIT_SMTP_PORT',
          followKey: 'SMTP_PORT',
        },
        {
          port: 18025,
          service: 'Mailpit web',
          envKey: 'MAILPIT_HTTP_PORT',
          followKey: 'MAILPIT_API_URL',
        },
      ]);
    });

    it('passes when every port is free', async () => {
      const { deps, calls } = fakeDeps();
      await expect(checkHostPorts(PORTS, 'alias', deps)).resolves.toEqual({
        ok: true,
        lines: [
          '✓ Port 5433 (Postgres, POSTGRES_PORT) is free',
          '✓ Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is free',
          '✓ Port 18025 (Mailpit web, MAILPIT_HTTP_PORT) is free',
        ],
      });
      expect(calls).toEqual([DOCKER_PS]);
    });

    it('passes when the ports are held by its own containers', async () => {
      const { deps } = fakeDeps({
        ps: ok(
          [
            row('alias-postgres-1', '0.0.0.0:5433->5432/tcp, [::]:5433->5432/tcp', 'alias'),
            row(
              'alias-mailpit-1',
              '0.0.0.0:12025->1025/tcp, 0.0.0.0:18025->8025/tcp, 1110/tcp',
              'alias',
            ),
          ].join('\n'),
        ),
        portsInUse: [5433, 12025, 18025],
      });
      const result = await checkHostPorts(PORTS, 'alias', deps);
      expect(result).toEqual({
        ok: true,
        lines: [
          '✓ Port 5433 (Postgres, POSTGRES_PORT) is held by alias-postgres-1 (this project; the reset frees it)',
          '✓ Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is held by alias-mailpit-1 (this project; the reset frees it)',
          '✓ Port 18025 (Mailpit web, MAILPIT_HTTP_PORT) is held by alias-mailpit-1 (this project; the reset frees it)',
        ],
      });
    });

    it('ends the own-container line with the note the caller passes (pnpm dev:services)', async () => {
      const { deps } = fakeDeps({
        ps: ok(row('alias-postgres-1', '0.0.0.0:5433->5432/tcp', 'alias')),
        portsInUse: [5433],
      });
      const result = await checkHostPorts(PORTS, 'alias', deps, 'this project, already running');
      expect(result.ok && result.lines[0]).toBe(
        '✓ Port 5433 (Postgres, POSTGRES_PORT) is held by alias-postgres-1 (this project, already running)',
      );
    });

    it('probePort sees a listening server and a free port', async () => {
      const server = await listenOnFreePort();
      expect(await probePort(server.port)).toBe('in-use');
      await server.close();
      expect(await probePort(server.port)).toBe('free');
    });
  });

  describe('edge cases', () => {
    it('reads ports from .env, trimming spaces, and ignores empty values', () => {
      const ports = readHostPorts({
        POSTGRES_PORT: ' 6543 ',
        MAILPIT_SMTP_PORT: '',
        MAILPIT_HTTP_PORT: '9025',
      });
      expect(ports.map((p) => p.port)).toEqual([6543, 12025, 9025]);
    });

    it('parses IPv6-only, multiple and ranged mappings, and skips unpublished ports', () => {
      expect([...publishedHostPorts('[::]:12025->1025/tcp')]).toEqual([12025]);
      expect([...publishedHostPorts('0.0.0.0:1025->1025/tcp, 0.0.0.0:8025->8025/tcp')]).toEqual([
        1025, 8025,
      ]);
      expect([...publishedHostPorts('0.0.0.0:7000-7002->7000-7002/tcp')]).toEqual([
        7000, 7001, 7002,
      ]);
      expect([...publishedHostPorts('5432/tcp')]).toEqual([]);
      expect([...publishedHostPorts('')]).toEqual([]);
    });

    it('matches its own containers by the effective project name, not "alias"', async () => {
      const { deps } = fakeDeps({
        ps: ok(row('alias-test-postgres-1', '0.0.0.0:5433->5432/tcp', 'alias-test')),
        portsInUse: [5433],
      });
      const own = await checkHostPorts(PORTS, 'alias-test', deps);
      expect(own.ok).toBe(true);
      const other = await checkHostPorts(PORTS, 'alias', deps);
      expect(other.ok).toBe(false);
    });

    it('reports every conflict at once', async () => {
      const { deps } = fakeDeps({
        ps: ok(row('starter_mailpit', '0.0.0.0:12025->1025/tcp, 0.0.0.0:18025->8025/tcp')),
        portsInUse: [5433, 12025, 18025],
      });
      const result = await checkHostPorts(PORTS, 'alias', deps);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems).toHaveLength(3);
      expect(result.problems[0]).toMatch(/^Port 5433 .* another program/);
      expect(result.problems[1]).toMatch(/^Port 12025 .* starter_mailpit \(not Compose\)/);
      expect(result.problems[2]).toMatch(/^Port 18025 .* starter_mailpit \(not Compose\)/);
    });
  });

  describe('error cases', () => {
    it('names the port, the other container, its project and the fix', async () => {
      const { deps } = fakeDeps({
        ps: ok(row('starter_mailpit', '0.0.0.0:12025->1025/tcp', 'starter')),
        portsInUse: [12025],
      });
      await expect(checkHostPorts(PORTS, 'alias', deps)).resolves.toEqual({
        ok: false,
        dockerDown: false,
        problems: [
          [
            'Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is used by another container: starter_mailpit (Compose project "starter").',
            '    → Stop it: docker stop starter_mailpit',
            '    → Or set MAILPIT_SMTP_PORT in .env to a free port, and change SMTP_PORT to match.',
          ].join('\n'),
        ],
      });
    });

    it('names a non-Docker program and how to find it on each platform', async () => {
      for (const [platform, find] of [
        ['linux', 'lsof -nP -iTCP:5433 -sTCP:LISTEN'],
        ['darwin', 'lsof -nP -iTCP:5433 -sTCP:LISTEN'],
        ['win32', 'netstat -ano | findstr :5433'],
      ] as const) {
        const { deps } = fakeDeps({ portsInUse: [5433], platform });
        const result = await checkHostPorts(PORTS, 'alias', deps);
        expect(result).toEqual({
          ok: false,
          dockerDown: false,
          problems: [
            [
              'Port 5433 (Postgres, POSTGRES_PORT) is used by another program (not a Docker container).',
              `    → Find it: ${find}`,
              '    → Or set POSTGRES_PORT in .env to a free port, and change DATABASE_URL to match.',
            ].join('\n'),
          ],
        });
      }
    });

    it('reports a port the operating system reserves (Windows excluded port range)', async () => {
      const { deps } = fakeDeps({ reserved: [12025], platform: 'win32' });
      await expect(checkHostPorts(PORTS, 'alias', deps)).resolves.toEqual({
        ok: false,
        dockerDown: false,
        problems: [
          [
            'Port 12025 (Mailpit SMTP, MAILPIT_SMTP_PORT) is reserved by the operating system, so Docker cannot publish it.',
            '    → Check: netsh interface ipv4 show excludedportrange protocol=tcp',
            '    → Set MAILPIT_SMTP_PORT in .env to a port outside the reserved ranges, and change SMTP_PORT to match.',
          ].join('\n'),
        ],
      });
    });

    it('reports Docker not running instead of guessing about the ports', async () => {
      const { deps } = fakeDeps({
        ps: { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' },
        portsInUse: [5433],
      });
      await expect(checkHostPorts(PORTS, 'alias', deps)).resolves.toEqual({
        ok: false,
        dockerDown: true,
        problems: ['Docker is not running, so the ports cannot be checked.'],
      });
    });

    it('rejects a port that is not a number from 1 to 65535', () => {
      for (const value of ['abc', '0', '65536', '54.3', '-1']) {
        expect(() => readHostPorts({ MAILPIT_HTTP_PORT: value })).toThrow(
          `MAILPIT_HTTP_PORT must be a port number from 1 to 65535 (got "${value}")`,
        );
      }
    });
  });
});
