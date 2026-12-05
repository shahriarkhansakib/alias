import { and, eq, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../app.js';
import { type AppContainer, createContainer } from '../composition/container.js';
import { resetLocalDatabase } from '../db/reset-schema.js';
import { account, auditLogs, session, twoFactor, user, verification } from '../db/schema.js';
import { AUTHN_AUDIT_ACTIONS } from '../modules/authn/index.js';
import type { AuditLogPort } from '../shared/audit.js';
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

  /** An audit log whose every write fails, to prove auditing never breaks an auth flow. */
  const failingAuditLog: AuditLogPort = {
    async append() {
      throw Object.assign(new Error('audit store unavailable'), { code: 'TEST_AUDIT_DOWN' });
    },
  };

  let container: AppContainer;
  let rateLimitedContainer: AppContainer;
  let failingAuditContainer: AppContainer;
  let database: TestDatabase;
  let app: ApiApp;
  let rateLimitedApp: ApiApp;
  let failingAuditApp: ApiApp;

  beforeAll(async () => {
    await resetLocalDatabase(env.databaseUrl);
    container = createContainer(env, { mailer });
    // A second container with rate limits on, so only the 429 tests ever see a limit.
    rateLimitedContainer = createContainer(env, { mailer, rateLimitEnabled: true });
    failingAuditContainer = createContainer(env, { mailer, auditLog: failingAuditLog });
    database = openTestDatabase(env);
    app = createApiApp(container).app;
    rateLimitedApp = createApiApp(rateLimitedContainer).app;
    failingAuditApp = createApiApp(failingAuditContainer).app;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterAll(async () => {
    // Optional chaining: if beforeAll failed, its error stays the one reported.
    await failingAuditContainer?.close();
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

  /** Requests a password reset and returns the token from the email, and the request id. */
  async function requestReset(
    email: string,
    target: ApiApp = app,
  ): Promise<{ token: string; requestId: string | null }> {
    const since = sentEmails.length;
    const res = await post(
      '/api/auth/request-password-reset',
      { email, redirectTo: '/login' },
      { target },
    );
    expect(res.status).toBe(200);
    const token = linkIn(lastEmailTo(email, since)).pathname.split('/').pop();
    if (!token) throw new Error('Expected a reset token');
    return { token, requestId: res.headers.get('x-request-id') };
  }

  async function requestResetToken(email: string): Promise<string> {
    return (await requestReset(email)).token;
  }

  /** The audit rows for `action`, optionally only those about one target user. */
  async function auditRows(action: string, targetId?: string | null) {
    const rows = await database.db.select().from(auditLogs).where(eq(auditLogs.action, action));
    return targetId === undefined ? rows : rows.filter((row) => row.targetId === targetId);
  }

  /** Asserts exactly one row for `action` about `targetId`, and returns it. */
  async function onlyAuditRow(action: string, targetId: string) {
    const rows = await auditRows(action, targetId);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    if (!row) throw new Error(`Expected an audit row for ${action}`);
    expect(row.targetType).toBe('user');
    return row;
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
  async function startGoogleSignIn(callbackURL = '/dashboard', errorCallbackURL = '/login') {
    const res = await post('/api/auth/sign-in/social', {
      provider: 'google',
      callbackURL,
      errorCallbackURL,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; redirect: boolean };
    return { authorizationUrl: new URL(body.url), cookie: mergeCookies('', res) };
  }

  /** Starts linking Google to the signed-in user; returns the authorization URL and cookies. */
  async function startGoogleLink(sessionCookieHeader: string, callbackURL: string) {
    const res = await post(
      '/api/auth/link-social',
      { provider: 'google', callbackURL },
      { cookie: sessionCookieHeader },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; redirect: boolean };
    return { authorizationUrl: new URL(body.url), cookie: mergeCookies(sessionCookieHeader, res) };
  }

  /**
   * Runs Google's callback for a started sign-in or link. Only Google's token endpoint is
   * stubbed (or made to fail with `tokenFails`); the state, cookies and callback are Better
   * Auth's own. Local requests go to the fetch saved before spying; any other host throws, so no
   * test reaches a real third party.
   */
  async function googleCallback(
    { authorizationUrl, cookie }: { authorizationUrl: URL; cookie: string },
    email: string,
    sub: string,
    { emailVerified = true, tokenFails = false } = {},
  ): Promise<Response> {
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
      if (tokenFails) return Response.json({ error: 'invalid_grant' }, { status: 400 });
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
    // linking decision, not a state failure.
    expect(tokenRequests).toBe(1);
    return callback;
  }

  /** Completes Google sign-in for `email`. */
  async function completeGoogleSignIn(
    email: string,
    sub: string,
    {
      emailVerified = true,
      callbackURL = '/dashboard',
      errorCallbackURL = '/login',
    }: { emailVerified?: boolean; callbackURL?: string; errorCallbackURL?: string } = {},
  ): Promise<Response> {
    const started = await startGoogleSignIn(callbackURL, errorCallbackURL);
    return googleCallback(started, email, sub, { emailVerified });
  }

  /** Enables TOTP 2FA for a verified user; returns the TOTP secret. */
  async function enableTwoFactor(email: string): Promise<string> {
    return (await enableTwoFactorSession(email)).secret;
  }

  /** Enables TOTP 2FA; returns the secret, the confirming response and the new session cookie. */
  async function enableTwoFactorSession(
    email: string,
  ): Promise<{ secret: string; cookie: string; confirm: Response }> {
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
    return { secret, cookie: mergeCookies(cookie, confirm), confirm };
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

    it('audits a password reset request and its completion with the request id', async () => {
      const email = 'audit-reset@example.com';
      await signUpVerified(email);
      const id = await userId(email);

      const { token, requestId } = await requestReset(email);
      const requested = await onlyAuditRow(AUTHN_AUDIT_ACTIONS.passwordResetRequested, id);
      expect(requested).toMatchObject({
        actorType: 'user',
        actorUserId: null,
        outcome: 'success',
        requestId,
        metadata: null,
      });
      expect(requestId).toBeTruthy();

      const reset = await post('/api/auth/reset-password', { newPassword: 'Audited123!', token });
      expect(reset.status).toBe(200);
      const completed = await onlyAuditRow(AUTHN_AUDIT_ACTIONS.passwordResetCompleted, id);
      expect(completed).toMatchObject({
        actorType: 'user',
        actorUserId: id,
        outcome: 'success',
        requestId: reset.headers.get('x-request-id'),
      });
    });

    it('audits an email verification', async () => {
      const email = 'audit-verify@example.com';
      const verified = await verify(await signUp(email));
      expect(verified.status).toBeLessThan(400);

      const row = await onlyAuditRow(AUTHN_AUDIT_ACTIONS.emailVerified, await userId(email));
      expect(row).toMatchObject({
        actorType: 'user',
        actorUserId: await userId(email),
        outcome: 'success',
        requestId: verified.headers.get('x-request-id'),
      });
    });

    it('audits enabling and disabling 2FA', async () => {
      const email = 'audit-2fa@example.com';
      await signUpVerified(email);
      const id = await userId(email);

      const { cookie, confirm } = await enableTwoFactorSession(email);
      expect(await onlyAuditRow(AUTHN_AUDIT_ACTIONS.twoFactorEnabled, id)).toMatchObject({
        actorType: 'user',
        actorUserId: id,
        outcome: 'success',
        requestId: confirm.headers.get('x-request-id'),
      });

      const disable = await post(
        '/api/auth/two-factor/disable',
        { password: PASSWORD },
        { cookie },
      );
      expect(disable.status).toBe(200);
      expect(await onlyAuditRow(AUTHN_AUDIT_ACTIONS.twoFactorDisabled, id)).toMatchObject({
        actorType: 'user',
        actorUserId: id,
        outcome: 'success',
        requestId: disable.headers.get('x-request-id'),
      });
    });

    it('audits linking and unlinking Google, with the provider only', async () => {
      const email = 'audit-link@example.com';
      await signUpVerified(email);
      const id = await userId(email);

      const callback = await completeGoogleSignIn(email, 'google-sub-audit-link');
      expect(callback.headers.get('location')).not.toContain('error=');
      expect(await onlyAuditRow(AUTHN_AUDIT_ACTIONS.oauthLinked, id)).toMatchObject({
        actorType: 'user',
        actorUserId: id,
        outcome: 'success',
        requestId: callback.headers.get('x-request-id'),
        metadata: { provider: 'google' },
      });

      vi.restoreAllMocks();
      const cookie = await sessionCookie(email);
      const [google] = await database.db
        .select()
        .from(account)
        .where(and(eq(account.userId, id), eq(account.providerId, 'google')));
      const unlink = await post('/api/auth/unlink-account', { accountId: google?.id }, { cookie });
      expect(unlink.status).toBe(200);
      expect(await providersOf(email)).toEqual(['credential']);
      expect(await onlyAuditRow(AUTHN_AUDIT_ACTIONS.oauthUnlinked, id)).toMatchObject({
        actorType: 'user',
        actorUserId: id,
        outcome: 'success',
        requestId: unlink.headers.get('x-request-id'),
        metadata: { provider: 'google' },
      });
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

    it('writes no reset row for an unknown email and answers exactly as for a known one', async () => {
      const known = 'audit-reset-known@example.com';
      await signUpVerified(known);
      const before = (await auditRows(AUTHN_AUDIT_ACTIONS.passwordResetRequested)).length;

      const unknown = await post('/api/auth/request-password-reset', {
        email: 'audit-nobody@example.com',
        redirectTo: '/login',
      });
      expect(unknown.status).toBe(200);
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.passwordResetRequested)).toHaveLength(before);

      const knownRes = await post('/api/auth/request-password-reset', {
        email: known,
        redirectTo: '/login',
      });
      expect(await knownRes.json()).toEqual(await unknown.json());
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.passwordResetRequested)).toHaveLength(before + 1);
    });

    it('writes one verified row when the same verification link is used twice', async () => {
      const email = 'audit-verify-twice@example.com';
      const link = await signUp(email);
      expect((await verify(link)).status).toBeLessThan(400);
      expect((await verify(link)).status).toBeLessThan(400);

      expect(await auditRows(AUTHN_AUDIT_ACTIONS.emailVerified, await userId(email))).toHaveLength(
        1,
      );
    });

    it('writes no linked row for a Google sign-up of a new user', async () => {
      const email = 'audit-google-signup@example.com';
      const callback = await completeGoogleSignIn(email, 'google-sub-audit-signup');
      expect(callback.headers.get('location')).not.toContain('error=');

      expect(await providersOf(email)).toEqual(['google']);
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, await userId(email))).toHaveLength(0);
    });

    it('writes no enabled row when a 2FA user signs in with a correct code', async () => {
      const email = 'audit-2fa-signin@example.com';
      await signUpVerified(email);
      const secret = await enableTwoFactor(email);
      const id = await userId(email);

      const cookie = await twoFactorChallenge(email);
      const res = await post(
        '/api/auth/two-factor/verify-totp',
        { code: generateTotpCode(secret) },
        { cookie },
      );
      expect(res.status).toBe(200);
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.twoFactorEnabled, id)).toHaveLength(1);
    });

    it('audits disabling 2FA that is already off as a noop', async () => {
      const email = 'audit-2fa-noop@example.com';
      await signUpVerified(email);
      const cookie = await sessionCookie(email);

      const disable = await post(
        '/api/auth/two-factor/disable',
        { password: PASSWORD },
        { cookie },
      );
      expect(disable.status).toBe(200);
      expect(
        await onlyAuditRow(AUTHN_AUDIT_ACTIONS.twoFactorDisabled, await userId(email)),
      ).toMatchObject({ outcome: 'noop', actorUserId: await userId(email) });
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

      const before = await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null);

      const callback = await completeGoogleSignIn(email, 'google-sub-unverified');
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toContain('error=account_not_linked');
      expect(callback.headers.getSetCookie().join(';')).not.toContain('session_token=');
      expect(await providersOf(email)).toEqual(['credential']);

      const rejected = (await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).filter(
        (row) => row.requestId === callback.headers.get('x-request-id'),
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({
        actorType: 'user',
        actorUserId: null,
        targetType: 'user',
        outcome: 'rejected',
        metadata: { provider: 'google', reason: 'account_not_linked' },
      });
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).toHaveLength(
        before.length + 1,
      );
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

      const id = await userId(email);
      expect(await onlyAuditRow(AUTHN_AUDIT_ACTIONS.oauthUnlinked, id)).toMatchObject({
        actorType: 'user',
        actorUserId: id,
        outcome: 'rejected',
        requestId: res.headers.get('x-request-id'),
        metadata: { provider: 'credential', reason: 'FAILED_TO_UNLINK_LAST_ACCOUNT' },
      });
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

      // Sequential attempts: exactly one row, and the locked attempt above adds none.
      const id = await userId(email);
      expect(await onlyAuditRow(AUTHN_AUDIT_ACTIONS.twoFactorLockedOut, id)).toMatchObject({
        actorType: 'system',
        actorUserId: null,
        outcome: 'success',
        metadata: { maxFailedAttempts: 10, durationSeconds: 900 },
      });
    });

    it('audits a lockout reached by concurrent bad codes at least once', async () => {
      const email = 'totp-lockout-concurrent@example.com';
      await signUpVerified(email);
      const secret = await enableTwoFactor(email);
      const badCode = generateTotpCode(secret) === '000000' ? '111111' : '000000';

      // One challenge per attempt, so the per-challenge limit of 5 plays no part.
      const cookies: string[] = [];
      for (let attempt = 0; attempt < 10; attempt += 1) {
        cookies.push(await twoFactorChallenge(email));
      }
      const results = await Promise.all(
        cookies.map((cookie) =>
          post('/api/auth/two-factor/verify-totp', { code: badCode }, { cookie }),
        ),
      );
      for (const res of results) expect([401, 429]).toContain(res.status);

      const id = await userId(email);
      const [row] = await database.db.select().from(twoFactor).where(eq(twoFactor.userId, id));
      expect(row?.lockedUntil?.getTime()).toBeGreaterThan(Date.now());
      expect(
        (await auditRows(AUTHN_AUDIT_ACTIONS.twoFactorLockedOut, id)).length,
      ).toBeGreaterThanOrEqual(1);
    });

    it('keeps each flow working and logs once when the audit log cannot be written', async () => {
      const logged = vi.spyOn(failingAuditContainer.logger, 'error');
      const email = 'audit-failing@example.com';
      await signUpVerified(email);

      // databaseHooks: the reset request.
      const { token } = await requestReset(email, failingAuditApp);
      // emailAndPassword.onPasswordReset: the reset completion.
      const reset = await post(
        '/api/auth/reset-password',
        { newPassword: 'StillWorks123!', token },
        { target: failingAuditApp },
      );
      expect(reset.status).toBe(200);
      // hooks.after: the refused unlink.
      const signedIn = await post(
        '/api/auth/sign-in/email',
        { email, password: 'StillWorks123!' },
        { target: failingAuditApp },
      );
      expect(signedIn.status).toBe(200);
      const [credential] = await database.db
        .select()
        .from(account)
        .where(eq(account.userId, await userId(email)));
      const unlink = await post(
        '/api/auth/unlink-account',
        { accountId: credential?.id },
        { cookie: mergeCookies('', signedIn), target: failingAuditApp },
      );
      expect(unlink.status).toBe(400);

      const actions = logged.mock.calls.map(([fields]) => (fields as { action?: string }).action);
      expect(actions).toEqual([
        AUTHN_AUDIT_ACTIONS.passwordResetRequested,
        AUTHN_AUDIT_ACTIONS.passwordResetCompleted,
        AUTHN_AUDIT_ACTIONS.oauthUnlinked,
      ]);
      for (const [fields] of logged.mock.calls) {
        expect(fields).toMatchObject({ code: 'TEST_AUDIT_DOWN' });
        expect(JSON.stringify(fields)).not.toContain('@');
      }
    });

    it('writes no rejected-link row for an error a client puts in the callback itself', async () => {
      const before = (await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).length;

      // POST: Better Auth redirects back to the GET callback with every parameter as is.
      const posted = await app.request('/api/auth/callback/google', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'error=account_not_linked&state=forged',
      });
      expect(posted.status).toBe(302);
      expect(posted.headers.get('location')).toContain('error=account_not_linked');

      // GET with a real state from the client's own sign-in start: Better Auth echoes `error`.
      const { authorizationUrl, cookie } = await startGoogleSignIn();
      const state = authorizationUrl.searchParams.get('state') ?? '';
      const echoed = await app.request(
        `/api/auth/callback/google?error=account_not_linked&state=${state}`,
        { headers: { cookie } },
      );
      expect(echoed.status).toBe(302);
      expect(echoed.headers.get('location')).toContain('error=account_not_linked');

      // A provider that is not configured.
      const unknown = await app.request('/api/auth/callback/github?code=x&state=forged');
      expect(unknown.status).toBe(302);

      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).toHaveLength(before);
    });

    it('writes no rejected-link row for an error planted in errorCallbackURL', async () => {
      const before = (await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).length;

      // Better Auth appends its own `error` after the planted one; the token exchange fails.
      const started = await startGoogleSignIn('/dashboard', '/login?error=account_not_linked');
      const callback = await googleCallback(started, 'audit-forge-a@example.com', 'google-sub-a', {
        tokenFails: true,
      });
      expect(callback.status).toBe(302);
      const location = new URL(callback.headers.get('location') ?? '', WEB_ORIGIN);
      expect(location.searchParams.getAll('error')[0]).toBe('account_not_linked');
      expect(location.searchParams.getAll('error')).toHaveLength(2);

      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).toHaveLength(before);
    });

    it('writes no rejected-link row for an error planted in callbackURL on a Google sign-up', async () => {
      const before = (await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).length;
      const email = 'audit-forge-b@example.com';

      const callback = await completeGoogleSignIn(email, 'google-sub-forge-b', {
        callbackURL: '/dashboard?error=account_not_linked',
      });
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toContain('error=account_not_linked');
      expect(mergeCookies('', callback)).toContain('session_token=');
      expect(await providersOf(email)).toEqual(['google']);

      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).toHaveLength(before);
    });

    it('writes no rejected-link row when a linked user re-links Google with a planted error', async () => {
      const email = 'audit-forge-c@example.com';
      await signUpVerified(email);
      await completeGoogleSignIn(email, 'google-sub-forge-c');
      vi.restoreAllMocks();
      expect(await providersOf(email)).toEqual(['credential', 'google']);
      const before = (await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).length;

      const cookie = await sessionCookie(email);
      const started = await startGoogleLink(cookie, '/login?error=account_not_linked');
      const callback = await googleCallback(started, email, 'google-sub-forge-c');
      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toContain('error=account_not_linked');
      expect(await providersOf(email)).toEqual(['credential', 'google']);

      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, null)).toHaveLength(before);
    });

    it('never puts an email in the metadata of an authn audit row', async () => {
      // Its own rows first, so the check does not depend on earlier tests.
      const email = 'audit-no-email@example.com';
      await signUpVerified(email);
      await requestReset(email);
      await completeGoogleSignIn(email, 'google-sub-audit-no-email');
      vi.restoreAllMocks();
      const id = await userId(email);
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.passwordResetRequested, id)).toHaveLength(1);
      expect(await auditRows(AUTHN_AUDIT_ACTIONS.oauthLinked, id)).toHaveLength(1);

      const rows = await database.db
        .select()
        .from(auditLogs)
        .where(like(auditLogs.action, 'authn.%'));
      for (const row of rows) {
        const serialized = JSON.stringify(row.metadata ?? {});
        expect(serialized).not.toContain('@');
        expect(serialized).not.toContain(email);
      }
    });
  });
});
