/**
 * Turns database errors into one readable line for CLI scripts, startup logs and the `/health`
 * warn log.
 *
 * Connection failures from `pg` arrive as an AggregateError with an empty message (one inner
 * error per address tried, e.g. ::1 and 127.0.0.1), sometimes wrapped by Drizzle in `cause`.
 * This walks that chain and reports the code, the host:port and a hint. It never prints the
 * connection string, so credentials stay out of the output.
 */

const START_POSTGRES_HINT = 'Is Postgres running? Start it with: docker compose up -d --wait';

interface ErrorLike {
  message?: unknown;
  code?: unknown;
  address?: unknown;
  port?: unknown;
  cause?: unknown;
  errors?: unknown;
}

function asErrorLike(value: unknown): ErrorLike | null {
  return typeof value === 'object' && value !== null ? (value as ErrorLike) : null;
}

/** The error, its `cause` chain and the inner errors of any AggregateError, outermost first. */
function flatten(error: unknown, seen = new Set<unknown>()): ErrorLike[] {
  const current = asErrorLike(error);
  if (!current || seen.has(current)) return [];
  seen.add(current);
  const inner = Array.isArray(current.errors) ? current.errors : [];
  return [
    current,
    ...flatten(current.cause, seen),
    ...inner.flatMap((item: unknown) => flatten(item, seen)),
  ];
}

function formatAddress(address: string, port: unknown): string {
  const host = address.includes(':') ? `[${address}]` : address;
  return typeof port === 'number' || typeof port === 'string' ? `${host}:${port}` : host;
}

function targetFromUrl(databaseUrl: string | undefined): { host: string; database: string } | null {
  if (!databaseUrl) return null;
  try {
    const url = new URL(databaseUrl);
    return {
      host: `${url.hostname}:${url.port || '5432'}`,
      database: decodeURIComponent(url.pathname.replace(/^\//, '')),
    };
  } catch {
    return null;
  }
}

export interface DescribeDatabaseErrorOptions {
  /**
   * Add the local-development hint ("Start it with: docker compose up -d --wait") to connection
   * failures. Default true, for CLI scripts. Server logs pass false: the hint misleads there.
   */
  hint?: boolean;
}

/** The first error code in the error's cause / AggregateError chain, e.g. `ECONNREFUSED`. */
export function databaseErrorCode(error: unknown): string | undefined {
  const coded = flatten(error).find((e) => typeof e.code === 'string' && e.code.length > 0);
  return typeof coded?.code === 'string' ? coded.code : undefined;
}

export function describeDatabaseError(
  error: unknown,
  databaseUrl?: string,
  options: DescribeDatabaseErrorOptions = {},
): string {
  const chain = flatten(error);
  const code = databaseErrorCode(error);
  const hint = options.hint === false ? '' : ` ${START_POSTGRES_HINT}`;

  const tried = [
    ...new Set(
      chain
        .filter((e) => typeof e.address === 'string')
        .map((e) => formatAddress(e.address as string, e.port)),
    ),
  ];
  const configured = targetFromUrl(databaseUrl);
  const target = configured?.host ?? tried[0] ?? 'the configured host';
  const triedNote =
    configured && tried.length > 0 && !(tried.length === 1 && tried[0] === configured.host)
      ? ` (tried ${tried.join(', ')})`
      : '';

  switch (code) {
    case 'ECONNREFUSED':
      return `Cannot reach Postgres at ${target}${triedNote}: connection refused (ECONNREFUSED).${hint}`;
    case 'ETIMEDOUT':
    case 'ECONNRESET':
      return `Connection to Postgres at ${target}${triedNote} failed (${code}).${hint}`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `Cannot resolve the Postgres host in DATABASE_URL (${target}, ${code}). Check the host name in DATABASE_URL.`;
    case '28P01':
    case '28000':
      return `Postgres at ${target} rejected the user name or password (${code}). Check the credentials in DATABASE_URL against docker-compose.yml.`;
    case '3D000':
      return `Database "${configured?.database ?? '?'}" does not exist on ${target} (3D000). Check the database name in DATABASE_URL against POSTGRES_DB in docker-compose.yml.`;
    default: {
      const message = chain
        .map((e) => (typeof e.message === 'string' ? e.message.trim() : ''))
        .find((m) => m.length > 0);
      const text = message ?? (String(error) || 'Unknown error');
      return code ? `${text} (${code})` : text;
    }
  }
}

/**
 * Error messages from `pg` and `pg-pool` that mean "the database is temporarily unavailable".
 * They carry no `code`, so they are matched by exact text; `connection-error.unit.test.ts` and
 * `database-timeouts.integration.test.ts` pin them against the installed driver.
 */
export const DATABASE_UNAVAILABLE_MESSAGES = {
  /** `pg-pool`: waited `connectionTimeoutMillis` for a free pool slot. */
  slotWaitTimeout: 'timeout exceeded when trying to connect',
  /** `pg-pool`: a new connection was not up within `connectionTimeoutMillis`. */
  connectTimeout: 'Connection terminated due to connection timeout',
  /** `pg`: the cause of `connectTimeout`. */
  connectTimeoutCause: 'timeout expired',
  /** `pg`: `query_timeout` fired (the server stopped answering). */
  queryReadTimeout: 'Query read timeout',
  /** `pg`: the socket closed under an open connection. */
  terminatedUnexpectedly: 'Connection terminated unexpectedly',
  /** `pg`: a query queued on a client whose socket was closed (e.g. Drizzle's `rollback`). */
  terminated: 'Connection terminated',
  /** `pg`: a query on a client after its socket failed. */
  notQueryableAfterError: 'Client has encountered a connection error and is not queryable',
  /** `pg`: a query on a client that is ending. */
  notQueryableClosed: 'Client was closed and is not queryable',
} as const;

const UNAVAILABLE_MESSAGE_SET: ReadonlySet<string> = new Set(
  Object.values(DATABASE_UNAVAILABLE_MESSAGES),
);

/**
 * Codes that mean the same. Socket and DNS failures: these are not specific to the database, so an
 * outbound call to another service (SMTP, a future LLM or publishing API) whose error reached
 * `onError` would also answer 503; none does today (the mailer runs inside Better Auth).
 * Postgres: `53300` too_many_connections; class `08` connection exceptions; `57014`
 * query_canceled (statement_timeout; also a manual cancel); `57P01` admin_shutdown,
 * `57P02` crash_shutdown, `57P03` cannot_connect_now.
 */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  '53300',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '57014',
  '57P01',
  '57P02',
  '57P03',
]);

/** The error the database reported, without any wrapper around it. */
export interface DatabaseUnavailableCause {
  code?: string;
  message: string;
}

/**
 * The innermost error in the cause / AggregateError chain that says the database is temporarily
 * unavailable: a connect or pool-slot timeout, a query bound, or a lost connection. `undefined`
 * when there is none. Only the driver's own error is returned, never a wrapper such as Drizzle's
 * `Failed query: … params: …`, which carries query parameters (session tokens, emails).
 */
export function findDatabaseUnavailableError(error: unknown): DatabaseUnavailableCause | undefined {
  const matched = flatten(error)
    .reverse()
    .find(
      (e) =>
        (typeof e.code === 'string' && UNAVAILABLE_CODES.has(e.code)) ||
        (typeof e.message === 'string' && UNAVAILABLE_MESSAGE_SET.has(e.message)),
    );
  if (!matched) return undefined;
  return {
    ...(typeof matched.code === 'string' ? { code: matched.code } : {}),
    message: typeof matched.message === 'string' ? matched.message : '',
  };
}

/** `onError` answers these with 503 `SERVICE_UNAVAILABLE` instead of 500. */
export function isDatabaseUnavailableError(error: unknown): boolean {
  return findDatabaseUnavailableError(error) !== undefined;
}
