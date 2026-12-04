import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../../shared/errors.js';
import type { AppEnv } from '../../../shared/http/types.js';
import { createCsrfOriginMiddleware } from './csrf-middleware.js';

const TRUSTED_ORIGIN = 'http://localhost:3000';
const SESSION_COOKIE = 'better-auth.session_token=abc';
const STATE_CHANGING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

function createCsrfTestApp() {
  const app = new Hono<AppEnv>();

  app.onError((error, c) => {
    if (error instanceof AppError) {
      return c.json(
        { error: { code: error.code, message: error.message } },
        error.statusCode as 400 | 401 | 403 | 404 | 409 | 429 | 500,
      );
    }
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected error' } }, 500);
  });

  app.use('/api/v1/*', createCsrfOriginMiddleware([TRUSTED_ORIGIN]));
  app.all('/api/v1/resource', (c) => c.json({ ok: true }, 200));

  return app;
}

function send(method: string, headers: Record<string, string> = {}) {
  return createCsrfTestApp().request('/api/v1/resource', { method, headers });
}

async function expectCsrfRejection(response: Response, message: string) {
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: { code: 'CSRF_ORIGIN_INVALID', message } });
}

describe('createCsrfOriginMiddleware', () => {
  describe('happy paths', () => {
    it.each(STATE_CHANGING_METHODS)('lets %s with a trusted Origin through', async (method) => {
      const response = await send(method, { origin: TRUSTED_ORIGIN, cookie: SESSION_COOKIE });
      expect(response.status).toBe(200);
    });

    it('lets a trusted Referer through when there is no Origin', async () => {
      const response = await send('POST', {
        referer: `${TRUSTED_ORIGIN}/admin/settings?tab=security#mfa`,
        cookie: SESSION_COOKIE,
      });
      expect(response.status).toBe(200);
    });

    it.each(['GET', 'HEAD', 'OPTIONS'])(
      'lets %s with a cookie and no Origin or Referer through',
      async (method) => {
        const response = await send(method, { cookie: SESSION_COOKIE });
        expect(response.status).toBe(200);
      },
    );
  });

  describe('edge cases', () => {
    it('lets a safe method through even when the request is cross-site', async () => {
      const response = await send('GET', {
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        cookie: SESSION_COOKIE,
      });
      expect(response.status).toBe(200);
    });

    it('lets a request with no cookie and no Origin or Referer through (server-to-server)', async () => {
      const response = await send('POST');
      expect(response.status).toBe(200);
    });

    it('treats an empty Cookie header as no cookie', async () => {
      const response = await send('POST', { cookie: '  ' });
      expect(response.status).toBe(200);
    });

    it.each(['same-origin', 'same-site', 'none', 'SAME-ORIGIN', ' same-site '])(
      'lets Sec-Fetch-Site "%s" with a trusted Origin through',
      async (secFetchSite) => {
        const response = await send('POST', {
          origin: TRUSTED_ORIGIN,
          'sec-fetch-site': secFetchSite,
          cookie: SESSION_COOKIE,
        });
        expect(response.status).toBe(200);
      },
    );

    it('treats an unknown Sec-Fetch-Site value like a missing one', async () => {
      const trusted = await send('POST', {
        origin: TRUSTED_ORIGIN,
        'sec-fetch-site': 'something-else',
        cookie: SESSION_COOKIE,
      });
      expect(trusted.status).toBe(200);

      const untrusted = await send('POST', {
        origin: 'https://evil.example',
        'sec-fetch-site': 'something-else',
        cookie: SESSION_COOKIE,
      });
      await expectCsrfRejection(untrusted, 'Untrusted request origin');
    });

    it.each([
      `${TRUSTED_ORIGIN}/`,
      `${TRUSTED_ORIGIN}/some/path`,
      'HTTP://LOCALHOST:3000',
      ` ${TRUSTED_ORIGIN} `,
    ])('normalises the Origin "%s" to the trusted origin', async (origin) => {
      const response = await send('POST', { origin, cookie: SESSION_COOKIE });
      expect(response.status).toBe(200);
    });

    it('checks Origin first, so a trusted Origin wins over an untrusted Referer', async () => {
      const response = await send('POST', {
        origin: TRUSTED_ORIGIN,
        referer: 'https://evil.example/page',
        cookie: SESSION_COOKIE,
      });
      expect(response.status).toBe(200);
    });
  });

  describe('error cases', () => {
    it.each(STATE_CHANGING_METHODS)(
      'rejects %s with Sec-Fetch-Site: cross-site, even with a trusted Origin',
      async (method) => {
        const response = await send(method, {
          origin: TRUSTED_ORIGIN,
          'sec-fetch-site': 'cross-site',
          cookie: SESSION_COOKIE,
        });
        await expectCsrfRejection(response, 'Cross-site state-changing requests are not allowed');
      },
    );

    it('rejects Sec-Fetch-Site: cross-site without a cookie', async () => {
      const response = await send('POST', { 'sec-fetch-site': 'Cross-Site' });
      await expectCsrfRejection(response, 'Cross-site state-changing requests are not allowed');
    });

    it.each([
      ['untrusted', 'https://evil.example'],
      ['malformed', 'not a url'],
      ['null', 'null'],
      ['empty', ''],
      ['scheme-only', 'http://'],
    ])('rejects an %s Origin', async (_label, origin) => {
      const response = await send('POST', { origin, cookie: SESSION_COOKIE });
      await expectCsrfRejection(response, 'Untrusted request origin');
    });

    it('rejects an Origin that differs only by port', async () => {
      const response = await send('POST', {
        origin: 'http://localhost:3001',
        cookie: SESSION_COOKIE,
      });
      await expectCsrfRejection(response, 'Untrusted request origin');
    });

    it('rejects an untrusted Origin even without a cookie', async () => {
      const response = await send('POST', { origin: 'https://evil.example' });
      await expectCsrfRejection(response, 'Untrusted request origin');
    });

    it.each([
      ['untrusted', 'https://evil.example/page'],
      ['malformed', '/relative/path'],
    ])('rejects an %s Referer when there is no Origin', async (_label, referer) => {
      const response = await send('POST', { referer, cookie: SESSION_COOKIE });
      await expectCsrfRejection(response, 'Untrusted request referer');
    });

    it.each(STATE_CHANGING_METHODS)(
      'rejects %s with a cookie and neither Origin nor Referer',
      async (method) => {
        const response = await send(method, { cookie: SESSION_COOKIE });
        await expectCsrfRejection(
          response,
          'Missing Origin or Referer header for cookie-authenticated request',
        );
      },
    );
  });
});
