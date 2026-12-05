import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../shared/logger.js';
import {
  CLIENT_IP_HEADER,
  CLIENT_IP_WARN_INTERVAL_MS,
  createClientIpGuard,
  PROXY_SECRET_HEADER,
  parseSingleIp,
  REAL_IP_HEADER,
  resolveClientIp,
  withResolvedClientIp,
} from './client-ip.js';

// Random per run: never a hard-coded secret, even in tests.
const SECRET = randomBytes(32).toString('hex');
const CLIENT = '203.0.113.10';
const RAILWAY_EDGE = '198.51.100.7';

function headers(values: Record<string, string>): Headers {
  return new Headers(values);
}

function fakeLogger() {
  const logger = { debug: vi.fn(), warn: vi.fn() };
  return { logger, asLogger: logger as unknown as Logger };
}

function authRequest(values: Record<string, string>, body?: string): Request {
  return new Request('http://api.test/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...values },
    body,
  });
}

/** Every string a logger mock was called with, so a test can check nothing sensitive leaked. */
function loggedText(mock: ReturnType<typeof vi.fn>): string {
  return JSON.stringify(mock.mock.calls);
}

describe('client IP resolution', () => {
  describe('happy paths', () => {
    it('uses x-alias-client-ip when the proxy secret matches', () => {
      expect(
        resolveClientIp(
          headers({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: CLIENT }),
          SECRET,
        ),
      ).toEqual({ ip: CLIENT, source: 'proxy', secret: 'valid' });
    });

    it('accepts an IPv6 client IP from the proxy', () => {
      const ipv6 = '2001:db8:85a3::8a2e:370:7334';
      expect(
        resolveClientIp(
          headers({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: ipv6 }),
          SECRET,
        ),
      ).toEqual({ ip: ipv6, source: 'proxy', secret: 'valid' });
    });

    it("uses Railway's x-real-ip for a direct caller that sends no secret", () => {
      expect(resolveClientIp(headers({ [REAL_IP_HEADER]: RAILWAY_EDGE }), SECRET)).toEqual({
        ip: RAILWAY_EDGE,
        source: 'real-ip',
        secret: 'absent',
      });
    });

    it('hands Better Auth exactly one IP header and never the secret', () => {
      const prepared = withResolvedClientIp(
        authRequest({
          [PROXY_SECRET_HEADER]: SECRET,
          [CLIENT_IP_HEADER]: '192.0.2.99',
          [REAL_IP_HEADER]: RAILWAY_EDGE,
          'x-forwarded-for': '192.0.2.1, 192.0.2.2',
          cookie: 'a=b',
        }),
        CLIENT,
      );
      expect(prepared.headers.get(CLIENT_IP_HEADER)).toBe(CLIENT);
      expect(prepared.headers.get(PROXY_SECRET_HEADER)).toBeNull();
      expect(prepared.headers.get(REAL_IP_HEADER)).toBeNull();
      expect(prepared.headers.get('x-forwarded-for')).toBeNull();
      expect(prepared.headers.get('cookie')).toBe('a=b');
    });

    it('keeps the method, URL and body of the request', async () => {
      const prepared = withResolvedClientIp(authRequest({}, '{"email":"a@example.com"}'), CLIENT);
      expect(prepared.method).toBe('POST');
      expect(prepared.url).toBe('http://api.test/api/auth/sign-in/email');
      expect(await prepared.text()).toBe('{"email":"a@example.com"}');
    });

    it('logs the source and IP at debug, never at info or above', () => {
      const { logger, asLogger } = fakeLogger();
      const prepare = createClientIpGuard({ proxySecret: SECRET, logger: asLogger });
      prepare(authRequest({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: CLIENT }), 'req-1');
      expect(logger.debug).toHaveBeenCalledWith(
        { requestId: 'req-1', source: 'proxy', clientIp: CLIENT },
        'Auth request client IP resolved',
      );
      expect(logger.warn).not.toHaveBeenCalled();
      expect(loggedText(logger.debug)).not.toContain(SECRET);
    });
  });

  describe('edge cases', () => {
    it('ignores x-alias-client-ip when no secret is configured (development and test)', () => {
      expect(resolveClientIp(headers({ [CLIENT_IP_HEADER]: CLIENT }), undefined)).toEqual({
        ip: null,
        source: 'none',
        secret: 'absent',
      });
    });

    it('resolves no IP without any IP header, so Better Auth keeps its local fallback', () => {
      const prepared = withResolvedClientIp(authRequest({}), null);
      expect(prepared.headers.get(CLIENT_IP_HEADER)).toBeNull();
      expect(resolveClientIp(headers({}), SECRET)).toEqual({
        ip: null,
        source: 'none',
        secret: 'absent',
      });
    });

    it('trims whitespace around a single IP', () => {
      expect(parseSingleIp(`  ${CLIENT}  `)).toBe(CLIENT);
    });

    it('accepts an IPv4-mapped IPv6 address', () => {
      expect(parseSingleIp('::ffff:192.0.2.1')).toBe('::ffff:192.0.2.1');
    });

    it('warns at most once per interval, then again after it', () => {
      const { logger, asLogger } = fakeLogger();
      let now = 1_000_000;
      const prepare = createClientIpGuard({
        proxySecret: SECRET,
        logger: asLogger,
        now: () => now,
      });
      const forged = () =>
        authRequest({ [PROXY_SECRET_HEADER]: 'wrong', [CLIENT_IP_HEADER]: CLIENT });

      for (let i = 0; i < 20; i += 1) prepare(forged(), null);
      expect(logger.warn).toHaveBeenCalledTimes(1);

      now += CLIENT_IP_WARN_INTERVAL_MS - 1;
      prepare(forged(), null);
      expect(logger.warn).toHaveBeenCalledTimes(1);

      now += 1;
      prepare(forged(), null);
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    it('throttles the mismatch and the missing-IP warnings separately', () => {
      const { logger, asLogger } = fakeLogger();
      const prepare = createClientIpGuard({ proxySecret: SECRET, logger: asLogger, now: () => 0 });
      prepare(authRequest({ [PROXY_SECRET_HEADER]: 'wrong' }), null);
      prepare(authRequest({ [PROXY_SECRET_HEADER]: SECRET }), null);
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });
  });

  describe('error cases', () => {
    it.each([
      ['a wrong secret', 'not-the-secret'],
      ['a secret of the same length', `${SECRET.slice(0, -1)}X`],
      ['an empty secret', ''],
    ])('ignores a forged x-alias-client-ip with %s and uses x-real-ip', (_label, sent) => {
      expect(
        resolveClientIp(
          headers({
            [PROXY_SECRET_HEADER]: sent,
            [CLIENT_IP_HEADER]: CLIENT,
            [REAL_IP_HEADER]: RAILWAY_EDGE,
          }),
          SECRET,
        ),
      ).toEqual({ ip: RAILWAY_EDGE, source: 'real-ip', secret: 'mismatch' });
    });

    it('ignores a forged x-alias-client-ip with no secret header', () => {
      expect(
        resolveClientIp(
          headers({ [CLIENT_IP_HEADER]: CLIENT, [REAL_IP_HEADER]: RAILWAY_EDGE }),
          SECRET,
        ).ip,
      ).toBe(RAILWAY_EDGE);
    });

    it('treats any secret header as a mismatch when no secret is configured', () => {
      expect(
        resolveClientIp(
          headers({ [PROXY_SECRET_HEADER]: SECRET, [CLIENT_IP_HEADER]: CLIENT }),
          undefined,
        ),
      ).toEqual({ ip: null, source: 'none', secret: 'mismatch' });
    });

    it.each([
      ['missing', undefined],
      ['garbage', 'not-an-ip'],
      ['a list', '203.0.113.1, 203.0.113.2'],
    ])(
      "never falls back to x-real-ip (Vercel's egress) with a valid secret and a %s client IP",
      (_label, clientIp) => {
        const resolution = resolveClientIp(
          headers({
            [PROXY_SECRET_HEADER]: SECRET,
            [REAL_IP_HEADER]: RAILWAY_EDGE,
            ...(clientIp === undefined ? {} : { [CLIENT_IP_HEADER]: clientIp }),
          }),
          SECRET,
        );
        expect(resolution).toEqual({ ip: null, source: 'none', secret: 'valid' });
        expect(resolution.ip).not.toBe(RAILWAY_EDGE);
      },
    );

    it.each([
      ['an IPv6 zone id', 'fe80::1%eth0'],
      ['a port', '203.0.113.1:443'],
      ['a CIDR range', '203.0.113.0/24'],
      ['an empty value', ''],
      ['a hostname', 'localhost'],
    ])('rejects %s', (_label, value) => {
      expect(parseSingleIp(value)).toBeNull();
    });

    it('warns on a secret mismatch without logging the secret, the sent value or an IP', () => {
      const { logger, asLogger } = fakeLogger();
      const prepare = createClientIpGuard({ proxySecret: SECRET, logger: asLogger });
      const sent = 'an-attacker-chosen-secret-value';
      prepare(
        authRequest({
          [PROXY_SECRET_HEADER]: sent,
          [CLIENT_IP_HEADER]: CLIENT,
          [REAL_IP_HEADER]: RAILWAY_EDGE,
        }),
        'req-2',
      );
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0]?.[0]).toEqual({ requestId: 'req-2' });
      expect(String(logger.warn.mock.calls[0]?.[1])).toContain('does not match API_PROXY_SECRET');
      const warned = loggedText(logger.warn);
      for (const value of [SECRET, sent, CLIENT, RAILWAY_EDGE]) {
        expect(warned).not.toContain(value);
      }
    });

    it('warns when a proxied request carries no usable client IP', () => {
      const { logger, asLogger } = fakeLogger();
      const prepare = createClientIpGuard({ proxySecret: SECRET, logger: asLogger });
      const prepared = prepare(
        authRequest({ [PROXY_SECRET_HEADER]: SECRET, [REAL_IP_HEADER]: RAILWAY_EDGE }),
        'req-3',
      );
      expect(prepared.headers.get(CLIENT_IP_HEADER)).toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(String(logger.warn.mock.calls[0]?.[1])).toContain('without a usable');
      expect(loggedText(logger.warn)).not.toContain(SECRET);
    });
  });
});
