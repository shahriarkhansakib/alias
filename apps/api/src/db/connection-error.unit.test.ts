import { describe, expect, it } from 'vitest';
import {
  DATABASE_UNAVAILABLE_MESSAGES,
  databaseErrorCode,
  describeDatabaseError,
  findDatabaseUnavailableError,
  isDatabaseUnavailableError,
} from './connection-error.js';

const URL_LOCAL = 'postgresql://alias:secret-password@localhost:5432/alias';

/** The shape pg-pool produces when every address of a host refuses the connection. */
function refused(port = 5432): AggregateError {
  const inner = ['::1', '127.0.0.1'].map((address) =>
    Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), {
      code: 'ECONNREFUSED',
      address,
      port,
    }),
  );
  return Object.assign(new AggregateError(inner, ''), { code: 'ECONNREFUSED' });
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('describeDatabaseError', () => {
  describe('happy paths', () => {
    it('explains a refused connection with host, port, the addresses tried and a hint', () => {
      expect(describeDatabaseError(refused(), URL_LOCAL)).toBe(
        'Cannot reach Postgres at localhost:5432 (tried [::1]:5432, 127.0.0.1:5432): ' +
          'connection refused (ECONNREFUSED). Is Postgres running? Start it with: ' +
          'docker compose up -d --wait',
      );
    });

    it('unwraps a Drizzle query error whose cause is the connection error', () => {
      const wrapped = new Error('Failed query: CREATE SCHEMA IF NOT EXISTS "drizzle"', {
        cause: refused(),
      });
      expect(describeDatabaseError(wrapped, URL_LOCAL)).toMatch(
        /^Cannot reach Postgres at localhost:5432 .*ECONNREFUSED/,
      );
    });

    it('explains a wrong password', () => {
      expect(
        describeDatabaseError(pgError('28P01', 'password authentication failed'), URL_LOCAL),
      ).toBe(
        'Postgres at localhost:5432 rejected the user name or password (28P01). ' +
          'Check the credentials in DATABASE_URL against docker-compose.yml.',
      );
    });

    it('explains a missing database', () => {
      expect(
        describeDatabaseError(pgError('3D000', 'database "x" does not exist'), URL_LOCAL),
      ).toBe(
        'Database "alias" does not exist on localhost:5432 (3D000). ' +
          'Check the database name in DATABASE_URL against POSTGRES_DB in docker-compose.yml.',
      );
    });
  });

  describe('edge cases', () => {
    it('never prints the password from DATABASE_URL', () => {
      for (const error of [refused(), pgError('28P01', 'x'), pgError('3D000', 'x')]) {
        expect(describeDatabaseError(error, URL_LOCAL)).not.toContain('secret-password');
      }
    });

    it('uses the default port 5432 when DATABASE_URL has none', () => {
      expect(describeDatabaseError(refused(), 'postgresql://alias@db.local/alias')).toContain(
        'at db.local:5432',
      );
    });

    it('falls back to the addresses tried when DATABASE_URL is missing or invalid', () => {
      for (const url of [undefined, 'not a url']) {
        expect(describeDatabaseError(refused(6543), url)).toContain('at [::1]:6543');
      }
    });

    it('omits the "tried" note when the only address tried is the configured one', () => {
      const single = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
        address: '127.0.0.1',
        port: 5432,
      });
      expect(
        describeDatabaseError(single, 'postgresql://alias@127.0.0.1:5432/alias'),
      ).not.toContain('tried');
    });

    it('leaves the local-development hint out with { hint: false }', () => {
      for (const error of [refused(), pgError('ETIMEDOUT', 'timeout')]) {
        const text = describeDatabaseError(error, URL_LOCAL, { hint: false });
        expect(text).toMatch(/\((ECONNREFUSED|ETIMEDOUT)\)\.$/);
        expect(text).not.toContain('docker compose');
      }
    });

    it('survives a cause cycle', () => {
      const a: Error & { cause?: unknown } = new Error('outer');
      a.cause = a;
      expect(describeDatabaseError(a, URL_LOCAL)).toBe('outer');
    });
  });

  describe('error cases', () => {
    it('explains an unknown host', () => {
      const error = pgError('ENOTFOUND', 'getaddrinfo ENOTFOUND db.invalid');
      expect(describeDatabaseError(error, 'postgresql://a@db.invalid:5432/a')).toBe(
        'Cannot resolve the Postgres host in DATABASE_URL (db.invalid:5432, ENOTFOUND). ' +
          'Check the host name in DATABASE_URL.',
      );
    });

    it('explains a timeout', () => {
      expect(describeDatabaseError(pgError('ETIMEDOUT', 'timeout'), URL_LOCAL)).toContain(
        'Connection to Postgres at localhost:5432 failed (ETIMEDOUT). Is Postgres running?',
      );
    });

    it('keeps the message and code of other database errors', () => {
      expect(describeDatabaseError(pgError('42P01', 'relation "x" does not exist'))).toBe(
        'relation "x" does not exist (42P01)',
      );
    });

    it('keeps the message of non-database errors such as a failed bootstrap', () => {
      expect(describeDatabaseError(new Error('No registered user found for email a@b.c'))).toBe(
        'No registered user found for email a@b.c',
      );
    });

    it('describes values that are not errors', () => {
      expect(describeDatabaseError('plain string failure')).toBe('plain string failure');
      expect(describeDatabaseError(new AggregateError([], ''))).toBe('AggregateError');
    });
  });
});

describe('databaseErrorCode', () => {
  describe('happy paths', () => {
    it('returns the code of a pg error', () => {
      expect(databaseErrorCode(pgError('28P01', 'password authentication failed'))).toBe('28P01');
    });
  });

  describe('edge cases', () => {
    it('finds the code inside an AggregateError wrapped in a cause', () => {
      expect(databaseErrorCode(new Error('wrapped', { cause: refused() }))).toBe('ECONNREFUSED');
    });
  });

  describe('error cases', () => {
    it('is undefined for errors and values without a code', () => {
      expect(databaseErrorCode(new Error('no code'))).toBeUndefined();
      expect(databaseErrorCode('plain string')).toBeUndefined();
      expect(databaseErrorCode(null)).toBeUndefined();
    });
  });
});

describe('isDatabaseUnavailableError', () => {
  /** Drizzle wraps a failed query in an error whose `cause` is the driver's error. */
  function drizzleWrapped(cause: unknown): Error {
    return new Error('Failed query: select 1\nparams: ', { cause });
  }

  describe('happy paths', () => {
    it.each(Object.entries(DATABASE_UNAVAILABLE_MESSAGES))(
      'matches the driver message %s',
      (_name, message) => {
        expect(isDatabaseUnavailableError(new Error(message))).toBe(true);
      },
    );

    it.each([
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
    ])('matches the code %s', (code) => {
      expect(isDatabaseUnavailableError(pgError(code, 'any message'))).toBe(true);
    });

    it('matches a refused connection (AggregateError per address)', () => {
      expect(isDatabaseUnavailableError(refused())).toBe(true);
    });
  });

  describe('edge cases', () => {
    it('matches an unavailable error wrapped by Drizzle', () => {
      const slotWait = new Error(DATABASE_UNAVAILABLE_MESSAGES.slotWaitTimeout);
      expect(isDatabaseUnavailableError(drizzleWrapped(slotWait))).toBe(true);
    });

    it("returns the driver's own error, never Drizzle's wrapper with the query parameters", () => {
      const wrapped = new Error('Failed query: select 1 where token = $1\nparams: secret-token', {
        cause: pgError('57014', 'canceling statement due to statement timeout'),
      });

      expect(findDatabaseUnavailableError(wrapped)).toEqual({
        code: '57014',
        message: 'canceling statement due to statement timeout',
      });
    });

    it("matches pg-pool's connect timeout through its cause as well", () => {
      const error = new Error('something else', {
        cause: new Error(DATABASE_UNAVAILABLE_MESSAGES.connectTimeoutCause),
      });
      expect(isDatabaseUnavailableError(error)).toBe(true);
    });

    it('matches the exact text only, not a message that merely contains it', () => {
      expect(isDatabaseUnavailableError(new Error('Query read timeout in my own code'))).toBe(
        false,
      );
    });

    it('survives a cause cycle', () => {
      const a = new Error('a') as Error & { cause?: unknown };
      const b = new Error('b', { cause: a });
      a.cause = b;
      expect(isDatabaseUnavailableError(a)).toBe(false);
    });
  });

  describe('error cases', () => {
    it('does not match a query error such as a unique violation', () => {
      expect(isDatabaseUnavailableError(drizzleWrapped(pgError('23505', 'duplicate key')))).toBe(
        false,
      );
    });

    it('does not match a plain error, null, undefined or a string', () => {
      expect(isDatabaseUnavailableError(new Error('boom'))).toBe(false);
      expect(isDatabaseUnavailableError(null)).toBe(false);
      expect(isDatabaseUnavailableError(undefined)).toBe(false);
      expect(isDatabaseUnavailableError('timeout exceeded when trying to connect')).toBe(false);
      expect(findDatabaseUnavailableError(new Error('boom'))).toBeUndefined();
    });
  });
});
