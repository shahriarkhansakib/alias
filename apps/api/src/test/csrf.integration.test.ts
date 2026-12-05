import { ApiErrorEnvelopeSchema } from '@alias/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../app.js';
import { type AppContainer, createContainer } from '../composition/container.js';
import { loadEnv } from '../shared/env.js';
import { isUuidV7 } from '../shared/id.js';
import type { MailerPort } from '../shared/ports.js';

const TRUSTED_ORIGIN = 'http://localhost:3000';
/** A session cookie Better Auth will not accept, so `requireAuth` answers 401 after CSRF. */
const FAKE_SESSION_COOKIE = 'better-auth.session_token=not-a-real-session';
const STATE_CHANGING_PATH = '/api/v1/platform/admins';

/**
 * The CSRF middleware as mounted by `createApiApp`, end to end: the policy itself is covered in
 * `modules/authn/http/csrf-middleware.unit.test.ts`. These requests change nothing, so the
 * database is not reset.
 */
describe('CSRF protection on /api/v1/* through createApiApp', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    BETTER_AUTH_URL: TRUSTED_ORIGIN,
    WEB_ORIGIN: TRUSTED_ORIGIN,
    TRUSTED_ORIGINS: TRUSTED_ORIGIN,
    AUTH_RATE_LIMIT_ENABLED: 'false',
    LOG_LEVEL: 'silent',
  });

  const noopMailer: MailerPort = {
    async sendEmail() {},
  };

  let container: AppContainer;
  let api: ReturnType<typeof createApiApp>;

  beforeAll(() => {
    container = createContainer(env, { mailer: noopMailer });
    api = createApiApp(container);
  });

  afterAll(async () => {
    await container.close();
  });

  function postAdmins(headers: Record<string, string>) {
    return api.app.request(STATE_CHANGING_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ email: 'someone@example.com' }),
    });
  }

  async function expectPastCsrf(response: Response) {
    expect(response.status).toBe(401);
    const body = ApiErrorEnvelopeSchema.parse(await response.json());
    expect(body.error.code).toBe('UNAUTHORIZED');
  }

  async function expectCsrfRejection(response: Response) {
    expect(response.status).toBe(403);
    const body = ApiErrorEnvelopeSchema.parse(await response.json());
    expect(body.error.code).toBe('CSRF_ORIGIN_INVALID');
    const requestIdHeader = response.headers.get('x-request-id');
    expect(requestIdHeader).toBeTruthy();
    expect(body.error.requestId).toBe(requestIdHeader);
  }

  describe('happy paths', () => {
    it('lets a POST with a cookie and a trusted Origin reach requireAuth', async () => {
      const response = await postAdmins({
        origin: TRUSTED_ORIGIN,
        'sec-fetch-site': 'same-origin',
        cookie: FAKE_SESSION_COOKIE,
      });
      await expectPastCsrf(response);
    });
  });

  describe('edge cases', () => {
    it('lets a POST with no cookie and no Origin or Referer (server-to-server) reach requireAuth', async () => {
      const response = await postAdmins({});
      await expectPastCsrf(response);
    });
  });

  describe('error cases', () => {
    it('rejects a POST with a cookie and neither Origin nor Referer, in the shared envelope', async () => {
      const response = await postAdmins({ cookie: FAKE_SESSION_COOKIE });
      await expectCsrfRejection(response);
    });

    it('rejects a POST with Sec-Fetch-Site: cross-site, even with a trusted Origin', async () => {
      const response = await postAdmins({
        origin: TRUSTED_ORIGIN,
        'sec-fetch-site': 'cross-site',
        cookie: FAKE_SESSION_COOKIE,
      });
      await expectCsrfRejection(response);
    });

    it("carries the server's requestId in the rejection, not the one the client sent", async () => {
      const response = await postAdmins({
        cookie: FAKE_SESSION_COOKIE,
        'x-request-id': 'csrf-test-request-0001',
      });
      await expectCsrfRejection(response);
      const requestId = response.headers.get('x-request-id');
      expect(requestId && isUuidV7(requestId)).toBe(true);
    });
  });
});
