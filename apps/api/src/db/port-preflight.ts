/**
 * Host-port preflight for pnpm db:reset and pnpm dev:services. Runs before anything is deleted or
 * started, so a port taken by another project (for example another Mailpit on 12025) stops the
 * command with nothing changed, instead of failing at `docker compose up` (for db:reset, after
 * the volume is already gone).
 *
 * A port is fine when it is free, or when a container of this Compose project publishes it
 * (`docker compose down` frees it; `up` keeps it). Anything else is a conflict, reported with the container or
 * a command to find the process, and how to fix it. A port the operating system refuses to open
 * (on Windows, one inside an excluded port range) is reported as reserved: nothing can be
 * stopped to free it, so the fix is another port.
 */
import net from 'node:net';

export interface CommandResult {
  /** Exit code; null when the program could not be started (e.g. not installed). */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** A host port Alias publishes from docker-compose.yml. */
export interface HostPort {
  port: number;
  /** Human name, e.g. "Mailpit SMTP". */
  service: string;
  /** The .env key that sets this port for Docker, e.g. MAILPIT_SMTP_PORT. */
  envKey: string;
  /** The .env key the app uses to reach it, which must follow the port. */
  followKey: string;
}

export interface PreflightDeps {
  run(command: string, args: string[]): Promise<CommandResult>;
  /** Whether the TCP port is free, held by something, or refused by the operating system. */
  probePort(port: number): Promise<PortStatus>;
  platform: NodeJS.Platform;
}

export type PortStatus = 'free' | 'in-use' | 'reserved';

export type PreflightResult =
  | { ok: true; lines: string[] }
  | { ok: false; problems: string[]; dockerDown: boolean };

const HOST_PORTS = [
  { envKey: 'POSTGRES_PORT', fallback: 5433, service: 'Postgres', followKey: 'DATABASE_URL' },
  { envKey: 'MAILPIT_SMTP_PORT', fallback: 12025, service: 'Mailpit SMTP', followKey: 'SMTP_PORT' },
  {
    envKey: 'MAILPIT_HTTP_PORT',
    fallback: 18025,
    service: 'Mailpit web',
    followKey: 'MAILPIT_API_URL',
  },
] as const;

export type PortEnv = Partial<Record<(typeof HOST_PORTS)[number]['envKey'], string>>;

/**
 * The host ports docker-compose.yml publishes, read the same way Compose does: the variable if
 * set and non-empty, otherwise the default in docker-compose.yml. Throws on an invalid value.
 */
export function readHostPorts(env: PortEnv): HostPort[] {
  return HOST_PORTS.map(({ envKey, fallback, service, followKey }) => {
    const raw = env[envKey]?.trim();
    const port = raw ? Number(raw) : fallback;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${envKey} must be a port number from 1 to 65535 (got "${raw}")`);
    }
    return { port, service, envKey, followKey };
  });
}

interface RunningContainer {
  name: string;
  project: string;
  hostPorts: Set<number>;
}

/** Host ports in a `docker ps` Ports column: "0.0.0.0:12025->1025/tcp, [::]:12025->1025/tcp". */
export function publishedHostPorts(ports: string): Set<number> {
  const result = new Set<number>();
  for (const match of ports.matchAll(/:(\d+)(?:-(\d+))?->/g)) {
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    for (let port = first; port <= last; port += 1) result.add(port);
  }
  return result;
}

const PS_FORMAT = '{{.Names}}\t{{.Ports}}\t{{.Label "com.docker.compose.project"}}';

function parseContainers(stdout: string): RunningContainer[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const [name = '', ports = '', project = ''] = line.split('\t');
      return { name: name.trim(), project: project.trim(), hostPorts: publishedHostPorts(ports) };
    });
}

function findProcessCommand(port: number, platform: NodeJS.Platform): string {
  return platform === 'win32'
    ? `netstat -ano | findstr :${port}`
    : `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
}

function changePortHint(hostPort: HostPort): string {
  return `Or set ${hostPort.envKey} in .env to a free port, and change ${hostPort.followKey} to match.`;
}

/**
 * Checks every host port; never deletes or stops anything. `ownHolderNote` ends the line for a
 * port this project's own container already holds (db:reset frees it; dev:services reuses it).
 */
export async function checkHostPorts(
  ports: HostPort[],
  project: string,
  deps: PreflightDeps,
  ownHolderNote = 'this project; the reset frees it',
): Promise<PreflightResult> {
  const ps = await deps.run('docker', ['ps', '--format', PS_FORMAT]);
  if (ps.code !== 0) {
    return {
      ok: false,
      dockerDown: true,
      problems: ['Docker is not running, so the ports cannot be checked.'],
    };
  }
  const containers = parseContainers(ps.stdout);

  const lines: string[] = [];
  const problems: string[] = [];
  for (const hostPort of ports) {
    const { port, service } = hostPort;
    const label = `Port ${port} (${service}, ${hostPort.envKey})`;
    const holder = containers.find((c) => c.hostPorts.has(port));
    if (holder && holder.project === project) {
      lines.push(`✓ ${label} is held by ${holder.name} (${ownHolderNote})`);
    } else if (holder) {
      const owner = holder.project ? `Compose project "${holder.project}"` : 'not Compose';
      problems.push(
        [
          `${label} is used by another container: ${holder.name} (${owner}).`,
          `    → Stop it: docker stop ${holder.name}`,
          `    → ${changePortHint(hostPort)}`,
        ].join('\n'),
      );
    } else {
      const status = await deps.probePort(port);
      if (status === 'reserved') {
        const check =
          deps.platform === 'win32'
            ? 'netsh interface ipv4 show excludedportrange protocol=tcp'
            : `whether this user may open port ${port}`;
        problems.push(
          [
            `${label} is reserved by the operating system, so Docker cannot publish it.`,
            `    → Check: ${check}`,
            `    → Set ${hostPort.envKey} in .env to a port outside the reserved ranges, and change ${hostPort.followKey} to match.`,
          ].join('\n'),
        );
      } else if (status === 'in-use') {
        problems.push(
          [
            `${label} is used by another program (not a Docker container).`,
            `    → Find it: ${findProcessCommand(port, deps.platform)}`,
            `    → ${changePortHint(hostPort)}`,
          ].join('\n'),
        );
      } else {
        lines.push(`✓ ${label} is free`);
      }
    }
  }
  return problems.length ? { ok: false, dockerDown: false, problems } : { ok: true, lines };
}

/**
 * 'in-use' if a TCP connection to localhost succeeds (IPv4 or IPv6) or binding 0.0.0.0:port
 * (where Docker publishes) fails with EADDRINUSE; 'reserved' if the bind fails with EACCES
 * (a Windows excluded port range, often Hyper-V / WinNAT, or a privileged port); else 'free'.
 */
export async function probePort(port: number, timeoutMs = 1000): Promise<PortStatus> {
  const connects = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ host, port });
      const finish = (value: boolean) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  const bind = () =>
    new Promise<PortStatus>((resolve) => {
      const server = net.createServer();
      server.once('error', (error: NodeJS.ErrnoException) =>
        resolve(error.code === 'EACCES' ? 'reserved' : 'in-use'),
      );
      server.listen({ host: '0.0.0.0', port, exclusive: true }, () =>
        server.close(() => resolve('free')),
      );
    });
  const [ipv4, ipv6, bound] = await Promise.all([connects('127.0.0.1'), connects('::1'), bind()]);
  return ipv4 || ipv6 ? 'in-use' : bound;
}
