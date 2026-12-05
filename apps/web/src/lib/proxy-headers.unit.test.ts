import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildUpstreamHeaders,
  CLIENT_IP_HEADER,
  clientIpFrom,
  PROXY_SECRET_HEADER,
  parseSingleIp,
} from './proxy-headers';

// Random per run: never a hard-coded secret, even in tests.
const SECRET = randomBytes(32).toString('hex');
const VISITOR = '203.0.113.10';

function build(
  incoming: Record<string, string>,
  options: { proxySecret?: string; production?: boolean } = {},
) {
  return buildUpstreamHeaders(new Headers(incoming), {
    proxySecret: options.proxySecret,
    production: options.production ?? false,
  });
}

function headersOf(result: ReturnType<typeof build>): Headers {
  if (!result.ok) throw new Error(`expected headers, got ${result.reason}`);
  return result.headers;
}

describe('buildUpstreamHeaders', () => {
  describe('happy paths', () => {
    it("sends the secret and Vercel's x-real-ip as x-alias-client-ip in production", () => {
      const result = build(
        { 'x-real-ip': VISITOR, cookie: 'a=b', origin: 'https://app.example' },
        { proxySecret: SECRET, production: true },
      );
      expect(result).toMatchObject({ ok: true, clientIpMissing: false });
      const headers = headersOf(result);
      expect(headers.get(PROXY_SECRET_HEADER)).toBe(SECRET);
      expect(headers.get(CLIENT_IP_HEADER)).toBe(VISITOR);
      expect(headers.get('cookie')).toBe('a=b');
      expect(headers.get('origin')).toBe('https://app.example');
    });

    it('falls back to a single-value x-forwarded-for', () => {
      expect(clientIpFrom(new Headers({ 'x-forwarded-for': VISITOR }))).toBe(VISITOR);
    });

    it('accepts an IPv6 visitor', () => {
      const ipv6 = '2001:db8::1';
      expect(
        headersOf(build({ 'x-real-ip': ipv6 }, { proxySecret: SECRET })).get(CLIENT_IP_HEADER),
      ).toBe(ipv6);
    });
  });

  describe('edge cases', () => {
    it('sends no x-alias-* headers in development without a secret', () => {
      const result = build({ 'x-real-ip': VISITOR });
      expect(result).toMatchObject({ ok: true, clientIpMissing: false });
      const headers = headersOf(result);
      expect(headers.get(PROXY_SECRET_HEADER)).toBeNull();
      expect(headers.get(CLIENT_IP_HEADER)).toBeNull();
    });

    it('no longer forwards x-forwarded-for', () => {
      const headers = headersOf(
        build(
          { 'x-forwarded-for': VISITOR, 'x-forwarded-host': 'app.example' },
          { proxySecret: SECRET },
        ),
      );
      expect(headers.get('x-forwarded-for')).toBeNull();
      expect(headers.get('x-forwarded-host')).toBe('app.example');
    });

    it('prefers x-real-ip over x-forwarded-for', () => {
      expect(
        clientIpFrom(new Headers({ 'x-real-ip': VISITOR, 'x-forwarded-for': '198.51.100.1' })),
      ).toBe(VISITOR);
    });

    it('trims the secret', () => {
      expect(headersOf(build({}, { proxySecret: ` ${SECRET} ` })).get(PROXY_SECRET_HEADER)).toBe(
        SECRET,
      );
    });

    it('forwards without x-alias-client-ip when Vercel gave no usable IP, and flags it', () => {
      const result = build(
        { 'x-forwarded-for': '203.0.113.1, 203.0.113.2' },
        { proxySecret: SECRET, production: true },
      );
      expect(result).toMatchObject({ ok: true, clientIpMissing: true });
      expect(headersOf(result).get(CLIENT_IP_HEADER)).toBeNull();
      expect(headersOf(result).get(PROXY_SECRET_HEADER)).toBe(SECRET);
    });
  });

  describe('error cases', () => {
    it.each([
      ['missing', undefined],
      ['empty', '   '],
      ['too short', 'short-secret'],
    ])('refuses in production when API_PROXY_SECRET is %s', (_label, proxySecret) => {
      expect(build({ 'x-real-ip': VISITOR }, { proxySecret, production: true })).toEqual({
        ok: false,
        reason: 'proxy-secret-missing',
      });
    });

    it('never passes on caller-sent x-alias-* headers', () => {
      const forged = { [CLIENT_IP_HEADER]: '192.0.2.66', [PROXY_SECRET_HEADER]: 'forged' };
      const withoutSecret = headersOf(build(forged));
      expect(withoutSecret.get(CLIENT_IP_HEADER)).toBeNull();
      expect(withoutSecret.get(PROXY_SECRET_HEADER)).toBeNull();

      const withSecret = headersOf(
        build({ ...forged, 'x-real-ip': VISITOR }, { proxySecret: SECRET }),
      );
      expect(withSecret.get(CLIENT_IP_HEADER)).toBe(VISITOR);
      expect(withSecret.get(PROXY_SECRET_HEADER)).toBe(SECRET);
    });

    it.each([
      ['a list', '203.0.113.1, 203.0.113.2'],
      ['an IPv6 zone id', 'fe80::1%eth0'],
      ['garbage', 'not-an-ip'],
      ['a port', '203.0.113.1:443'],
      ['an empty value', ''],
    ])('rejects %s as a client IP', (_label, value) => {
      expect(parseSingleIp(value)).toBeNull();
    });
  });
});
