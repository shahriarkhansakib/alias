import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../app.js';
import { type AppContainer, createContainer } from '../composition/container.js';
import { resetLocalDatabase } from '../db/reset-schema.js';
import { account, session, twoFactor, user, verification } from '../db/schema.js';
import { loadEnv } from '../shared/env.js';
import type { EmailMessage, MailerPort } from '../shared/ports.js';
import { openTestDatabase, type TestDatabase } from './database.js';
import { extractSecretFromTotpUri, generateTotpCode } from './totp.js';

const WEB_ORIGIN = 'http://localhost:3000';
const UNTRUSTED_URL = 'https://evil.example/steal';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_CLIENT_ID = 'test-google-client-id';
const PASSWORD = 'CorrectHorse123!';

type ApiApp = ReturnType<typeof createApiApp>['app'];

/** `name=value` pairs from a response's Set-Cookie headers, merged over an existing Cookie header. */
function mergeCookies(existing: string, response: Response): string {
  const jar = new Map<string, string>();
  for (const pair of existing.split(';')) {
    const [name, ...rest] = pair.trim().split('=');
    if (name) jar.set(name, rest.join('='));
  }
  for (const header of response.headers.getSetCookie()) {
    const [name, ...rest] = (header.split(';')[0] ?? '').trim().split('=');
    if (!name) continue;
    const value = rest.join('=');
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

function linkIn(email: EmailMessage): URL {
  const match = email.text.match(/https?:\/\/\S+/);
  if (!match) throw new Error(`No link in email: ${email.text}`);
  return new URL(match[0]);
}

/** A JWT with the given claims. Google's callback only decodes the ID token, so no signature. */
function unsignedJwt(claims: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.signature`;
}

describe('authn: Better Auth flows against PostgreSQL', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    BETTER_AUTH_URL: WEB_ORIGIN,
    WEB_ORIGIN,
    TRUSTED_ORIGINS: WEB_ORIGIN,
    AUTH_RATE_LIMIT_ENABLED: 'false',
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
    LOG_LEVEL: 'silent',
  });

  const sentEmails: EmailMessage[] = [];
  const mailer: MailerPort = {
    async sendEmail(message) {
      sentEmails.push(message);
    },
  };

  let container: AppContainer;
  let rateLimitedContainer: AppContainer;
  let database: TestDatabase;
  let app: ApiApp;
  let rateLimitedApp: ApiApp;

  beforeAll(async () => {
    await resetLocalDatabase(env.databaseUrl);
    container = createContainer(env, { mailer });
    // A second container with rate limits on, so only the 429 tests ever see a limit.
    rateLimitedContainer = createContainer(env, { mailer, rateLimitEnabled: true });
    database = openTestDatabase(env);
    app = createApiApp(container).app;
    rateLimitedApp = createApiApp(rateLimitedContainer).app;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterAll(async () => {
    // Optional chaining: if beforeAll failed, its error stays the one reported.
    await rateLimitedContainer?.close();
    await container?.close();
    await database?.close();
  });

  async function post(
    path: string,
    body: unknown,
    options: { cookie?: string; target?: ApiApp } = {},
  ): Promise<Response> {
    return (options.target ?? app).request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: WEB_ORIGIN,
        ...(options.cookie ? { cookie: options.cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  function lastEmailTo(email: string, since: number): EmailMessage {
    const message = sentEmails
      .slice(since)
      .reverse()
      .find((m) => m.to === email);
    if (!message) throw new Error(`Expected an email to ${email}`);
    return message;
  }

  /** Signs up and returns the verification link from the email. */
  async function signUp(email: string): Promise<URL> {
    const since = sentEmails.length;
    const res = await post('/api/auth/sign-up/email', {
      name: 'Test User',
      email,
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    return linkIn(lastEmailTo(email, since));
  }

  async function verify(link: URL): Promise<Response> {
    return app.request(`${link.pathname}${link.search}`, { headers: { origin: WEB_ORIGIN } });
  }

  async function signUpVerified(email: string): Promise<void> {
    expect((await verify(await signUp(email))).status).toBeLessThan(400);
  }

  async function signIn(email: string, password = PASSWORD): Promise<Response> {
    return post('/api/auth/sign-in/email', { email, password });
  }

  async function sessionCookie(email: string): Promise<string> {
    const res = await signIn(email);
    expect(res.status).toBe(200);
    return mergeCookies('', res);
  }

  async function me(cookie: string): Promise<number> {
    return (await app.request('/api/v1/me', { headers: { cookie } })).status;
  }

  /** Requests a password reset and returns the token from the email. */
  async function requestResetToken(email: string): Promise<string> {
    const since = sentEmails.length;
    const res = await post('/api/auth/request-password-reset', { email, redirectTo: '/login' });
    expect(res.status).toBe(200);
    const token = linkIn(lastEmailTo(email, since)).pathname.split('/').pop();
    if (!token) throw new Error('Expected a reset token');
    return token;
  }

  async function userId(email: string): Promise<string> {
    const [row] = await database.db.select().from(user).where(eq(user.email, email));
    if (!row) throw new Error(`Expected a user row for ${email}`);
    return row.id;
  }

  async function providersOf(email: string): Promise<string[]> {
    const rows = await database.db
      .select()
      .from(account)
      .where(eq(account.userId, await userId(email)));
    return rows.map((row) => row.providerId).sort();
  }

  /** Starts Google sign-in; returns the authorization URL and the state cookies. */
  async function startGoogleSignIn(callbackURL = '/dashboard') {
    const res = await post('/api/auth/sign-in/social', {
      provider: 'google',
      callbackURL,
      errorCallbackURL: '/login',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; redirect: boolean };
    return { authorizationUrl: new URL(body.url), cookie: mergeCookies('', res) };
  }

  /**
   * Completes Google sign-in for `email`. Only Google's token endpoint is stubbed; the state,
   * cookies and callback are Better Auth's own. Local requests go to the fetch saved before
   * spying; any other host throws, so no test reaches a real third party.
   */
  async function completeGoogleSignIn(
    email: string,
    sub: string,
    { emailVerified = true } = {},
  ): Promise<Response> {
    const { authorizationUrl, cookie } = await startGoogleSignIn();
    const realFetch = globalThis.fetch;
    let tokenRequests = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== GOOGLE_TOKEN_ENDPOINT) {
        const { hostname } = new URL(url);
        if (hostname === 'localhost' || hostname === '127.0.0.1') return realFetch(input, init);
        throw new Error(`Unexpected network request in a test: ${url}`);
      }
      tokenRequests += 1;
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        access_token: `google-access-${sub}`,
        refresh_token: `google-refresh-${sub}`,
        id_token: unsignedJwt({
          iss: 'https://accounts.google.com',
          aud: GOOGLE_CLIENT_ID,
          sub,
          email,
          email_verified: emailVerified,
          name: 'Google User',
          iat: now,
          exp: now + 3600,
          nonce: authorizationUrl.searchParams.get('nonce') ?? undefined,
        }),
        expires_in: 3599,
        token_type: 'Bearer',
        scope: 'openid email profile',
      });
    });
    const state = authorizationUrl.searchParams.get('state') ?? '';
    const callback = await app.request(`/api/auth/callback/google?code=test-code&state=${state}`, {
      headers: { cookie },
    });
    // The callback reached Google's (stubbed) token endpoint, so a refusal is Better Auth's
    // linking decision, not a state or token-exchange failure.
    expect(tokenRequests).toBe(1);
    return callback;
  }

  /** Enables TOTP 2FA for a verified user; returns the TOTP secret. */
  async function enableTwoFactor(email: string): Promise<string> {
    let cookie = await sessionCookie(email);
    const enable = await post('/api/auth/two-factor/enable', { password: PASSWORD }, { cookie });
    expect(enable.status).toBe(200);
    cookie = mergeCookies(cookie, enable);
    const secret = extractSecretFromTotpUri(((await enable.json()) as { totpURI: string }).totpURI);
    const confirm = await post(
      '/api/auth/two-factor/verify-totp',
      { code: generateTotpCode(secret) },
      { cookie },
    );
    expect(confirm.status).toBe(200);
    return secret;
  }

  /** Signs in a 2FA user; returns the cookie for the pending two-factor challenge. */
  async function twoFactorChallenge(email: string): Promise<string> {
    const res = await signIn(email);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    return mergeCookies('', res);
  }

  describe('happy paths', () => {
    it('resets the password, revokes every old session and signs in with the new password', async () => {
      const email = 'reset-happy@example.com';
      await signUpVerified(email);
      const first = await sessionCookie(email);
      const second = await sessionCookie(email);
      expect(await me(first)).toBe(200);

      const token = await requestResetToken(email);
      const reset = await post('/api/auth/reset-password', {
        newPassword: 'NewPassword456!',
        token,
      });
      expect(reset.status).toBe(200);

      expect(await me(first)).toBe(401);
      expect(await me(second)).toBe(401);
      const sessions = await database.db
        .select()
        .from(session)
        .where(eq(session.userId, await userId(email)));
      expect(sessions).toHaveLength(0);
      expect((await signIn(email)).status).toBe(401);
      expect((await signIn(email, 'NewPassword456!')).status).toBe(200);
    });

    it('resends verification, verifies with the new link and signs the user in', async () => {
      const email = 'resend-happy@example.com';
      await signUp(email);
      expect((await signIn(email)).status).toBe(403);

      const since = sentEmails.length;
      const resend = await post('/api/auth/send-verification-email', { email });
      expect(resend.status).toBe(200);
      const verified = await verify(linkIn(lastEmailTo(email, since)));
      expect(verified.status).toBeLessThan(400);

      const cookie = mergeCookies('', verified);
      expect(cookie).toContain('session_token=');
      expect(await me(cookie)).toBe(200);
    });

    it('starts Google sign-in with a Google URL that returns to our callback', async () => {
      const { authorizationUrl, cookie } = await startGoogleSignIn();
      expect(authorizationUrl.origin).toBe('https://accounts.google.com');
      expect(authorizationUrl.searchParams.get('client_id')).toBe(GOOGLE_CLIENT_ID);
      expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
        `${WEB_ORIGIN}/api/auth/callback/google`,
      );
      expect(authorizationUrl.searchParams.get('state')).toBeTruthy();
      expect(cookie).not.toBe('');
    });
  });

  describe('edge cases', () => {
    it('accepts a reset token only once', async () => {
      const email = 'reset-once@example.com';
      await signUpVerified(email);
      const token = await requestResetToken(email);
      expect(
        (await post('/api/auth/reset-password', { newPassword: 'First1234!', token })).status,
      ).toBe(200);
      const again = await post('/api/auth/reset-password', { newPassword: 'Second1234!', token });
      expect(again.status).toBe(400);
      expect((await signIn(email, 'First1234!')).status).toBe(200);
    });

    it('answers a resend for an unknown or already-verified email like any other', async () => {
      const verifiedEmail = 'resend-verified@example.com';
      await signUpVerified(verifiedEmail);
      const pendingEmail = 'resend-pending@example.com';
      await signUp(pendingEmail);

      const since = sentEmails.length;
      const responses = await Promise.all(
        ['nobody@example.com', verifiedEmail, pendingEmail].map(async (email) => {
          const res = await post('/api/auth/send-verification-email', { email });
          return { status: res.status, body: await res.json() };
        }),
      );
      expect(responses[0]).toEqual({ status: 200, body: { status: true } });
      expect(responses[1]).toEqual(responses[0]);
      expect(responses[2]).toEqual(responses[0]);
      // Only the account that still needs it gets an email.
      expect(sentEmails.slice(since).map((m) => m.to)).toEqual([pendingEmail]);
    });

    it('links Google to a verified local account with the same email, storing tokens encrypted', async () => {
      const email = 'link-verified@example.com';
      await signUpVerified(email);

      const callback = await completeGoogleSignIn(email, 'google-sub-verified');
      expect(callback.status).toBe(302);
      const location = callback.headers.get('location') ?? '';
      expect(location).not.toContain('error=');
      expect(new URL(location, WEB_ORIGIN).pathname).toBe('/dashboard');
      expect(await me(mergeCookies('', callback))).toBe(200);

      expect(await providersOf(email)).toEqual(['credential', 'google']);
      const [google] = await database.db
        .select()
        .from(account)
        .where(and(eq(account.userId, await userId(email)), eq(account.providerId, 'google')));
      expect(google?.accountId).toBe('google-sub-verified');
      expect(google?.accessToken).toBeTruthy();
      expect(google?.accessToken).not.toContain('google-access-google-sub-verified');
      expect(google?.refreshToken).not.toContain('google-refresh-google-sub-verified');
    });
  });

  describe('error cases', () => {
    it('rejects an invalid or expired reset token', async () => {
      const email = 'reset-invalid@example.com';
      await signUpVerified(email);
      const invalid = await post('/api/auth/reset-password', {
        newPassword: 'Whatever123!',
        token: 'not-a-real-token',
      });
      expect(invalid.status).toBe(400);

      const token = await requestResetToken(email);
      await database.db
        .update(verification)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(verification.identifier, `reset-password:${token}`));
      const expired = await post('/api/auth/reset-password', {
        newPassword: 'Whatever123!',
        token,
      });
      expect(expired.status).toBe(400);
      expect((await signIn(email)).status).toBe(200);
    });

    it('rejects an invalid or expired verification token', async () => {
      const invalid = await app.request('/api/auth/verify-email?token=not-a-jwt');
      expect(invalid.status).toBe(401);

      const email = 'verify-expired@example.com';
      const link = await signUp(email);
      // The verification token is a signed JWT that expires after an hour, not a database row,
      // so move the clock past its expiry instead of editing a row.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000 });
      const expired = await verify(link);
      vi.useRealTimers();
      // The emailed link carries a callbackURL, so the error comes back as a redirect.
      expect(expired.status).toBe(302);
      expect(expired.headers.get('location')).toContain('error=TOKEN_EXPIRED');
      expect(mergeCookies('', expired)).not.toContain('session_token=');
      expect((await signIn(email)).status).toBe(403);
    });

    it('rejects an untrusted callbackURL or redirectTo', async () => {
      const social = await post('/api/auth/sign-in/social', {
        provider: 'google',
        callbackURL: UNTRUSTED_URL,
      });
      expect(social.status).toBe(403);

      const reset = await post('/api/auth/request-password-reset', {
        email: 'nobody@example.com',
        redirectTo: UNTRUSTED_URL,
      });
      expect(reset.status).toBe(403);
    });

    it('sends a Google callback without state to the web login page', async () => {
      const res = await app.request('/api/auth/callback/google?code=some-code');

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(`${WEB_ORIGIN}/login?error=state_not_found`);
    });

    it("redirects Better Auth's error page to the web login page instead of rendering it", async () => {
      const injected = 'Your account is suspended, call +1 555 0100';
      const res = await app.request(
        `/api/auth/error?error=whatever&error_description=${encodeURIComponent(injected)}`,
      );

      expect(res.status).toBe(302);
      const location = new URL(res.headers.get('location') ?? '');
      expect(location.origin + location.pathname).toBe(`${WEB_ORIGIN}/login`);
      expect(location.searchParams.get('error')).toBe('whatever');
      expect(await res.text()).toBe('');
    });

    it('does not link a Google account whose email Google has not verified', async () => {
      const email = 'link-google-unverified@example.com';
      await signUpVerified(email);

      const callback = await completeGoogleSignIn(email, 'google-sub-not-verified', {
        emailVerified: false,
      });
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toContain('error=account_not_linked');
      expect(callback.headers.getSetCookie().join(';')).not.toContain('session_token=');
      expect(await providersOf(email)).toEqual(['credential']);
    });

    it('does not link Google to an unverified local account with the same email', async () => {
      const email = 'link-unverified@example.com';
      await signUp(email);

      const callback = await completeGoogleSignIn(email, 'google-sub-unverified');
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toContain('error=account_not_linked');
      expect(callback.headers.getSetCookie().join(';')).not.toContain('session_token=');
      expect(await providersOf(email)).toEqual(['credential']);
    });

    it('refuses to unlink the last sign-in method', async () => {
      const email = 'unlink-last@example.com';
      await signUpVerified(email);
      const cookie = await sessionCookie(email);

      const [credential] = await database.db
        .select()
        .from(account)
        .where(eq(account.userId, await userId(email)));
      const res = await post('/api/auth/unlink-account', { accountId: credential?.id }, { cookie });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('FAILED_TO_UNLINK_LAST_ACCOUNT');
      expect(await providersOf(email)).toEqual(['credential']);
    });

    // Every request here comes from the same client IP: with no forwarded IP, Better Auth falls
    // back to 127.0.0.1 when its own process.env.NODE_ENV (vitest sets "test") is development or
    // test, so each path is a single bucket.
    describe('per-endpoint rate limits (429)', () => {
      async function expectLimit(max: number, send: (attempt: number) => Promise<Response>) {
        for (let attempt = 0; attempt < max; attempt += 1) {
          expect((await send(attempt)).status).not.toBe(429);
        }
        expect((await send(max)).status).toBe(429);
      }

      it('limits sign-in to 10 per minute', async () => {
        await expectLimit(10, () =>
          post(
            '/api/auth/sign-in/email',
            { email: 'nobody@example.com', password: 'Wrong1234!' },
            { target: rateLimitedApp },
          ),
        );
      });

      it('limits sign-up to 5 per minute', async () => {
        await expectLimit(5, (attempt) =>
          post(
            '/api/auth/sign-up/email',
            { name: 'Limited', email: `limited-${attempt}@example.com`, password: PASSWORD },
            { target: rateLimitedApp },
          ),
        );
      });

      it('limits request-password-reset to 3 per minute', async () => {
        await expectLimit(3, () =>
          post(
            '/api/auth/request-password-reset',
            { email: 'nobody@example.com' },
            { target: rateLimitedApp },
          ),
        );
      });

      it('limits reset-password to 5 per minute', async () => {
        await expectLimit(5, () =>
          post(
            '/api/auth/reset-password',
            { newPassword: 'Whatever123!', token: 'bad' },
            { target: rateLimitedApp },
          ),
        );
      });

      it('limits send-verification-email to 3 per minute', async () => {
        await expectLimit(3, () =>
          post(
            '/api/auth/send-verification-email',
            { email: 'nobody@example.com' },
            { target: rateLimitedApp },
          ),
        );
      });

      it('limits two-factor endpoints to 10 per minute', async () => {
        await expectLimit(10, () =>
          post('/api/auth/two-factor/verify-totp', { code: '000000' }, { target: rateLimitedApp }),
        );
      });
    });

    it('locks two-factor after 10 bad codes, even for the correct code', async () => {
      const email = 'totp-lockout@example.com';
      await signUpVerified(email);
      const secret = await enableTwoFactor(email);
      const badCode = generateTotpCode(secret) === '000000' ? '111111' : '000000';

      // Each sign-in challenge allows 5 codes, so 10 failures take two challenges.
      for (let challenge = 0; challenge < 2; challenge += 1) {
        const cookie = await twoFactorChallenge(email);
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const res = await post('/api/auth/two-factor/verify-totp', { code: badCode }, { cookie });
          expect(res.status).toBe(401);
        }
      }

      const [row] = await database.db
        .select()
        .from(twoFactor)
        .where(eq(twoFactor.userId, await userId(email)));
      expect(row?.lockedUntil?.getTime()).toBeGreaterThan(Date.now());

      const cookie = await twoFactorChallenge(email);
      const locked = await post(
        '/api/auth/two-factor/verify-totp',
        { code: generateTotpCode(secret) },
        { cookie },
      );
      expect(locked.status).toBe(429);
      expect(((await locked.json()) as { code: string }).code).toBe('ACCOUNT_TEMPORARILY_LOCKED');
      expect(mergeCookies('', locked)).not.toContain('session_token=');
    });
  });
});
