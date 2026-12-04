import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { betterAuth } from 'better-auth';
import { twoFactor } from 'better-auth/plugins';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { generateId } from '../../../shared/id.js';
import type { Logger } from '../../../shared/logger.js';
import type { EmailMessage, MailerPort } from '../../../shared/ports.js';
import { authnSchema } from './schema.js';

export interface BetterAuthConfig {
  db: NodePgDatabase<Record<string, unknown>>;
  secret: string;
  baseUrl: string;
  /** The web app's origin; Better Auth's error redirects go to its `/login` page. */
  webOrigin: string;
  trustedOrigins: string[];
  nodeEnv: 'development' | 'test' | 'production';
  mailer: MailerPort;
  logger: Logger;
  googleClientId?: string;
  googleClientSecret?: string;
  rateLimitEnabled: boolean;
}

/**
 * Per-endpoint rate limits (paths under `/api/auth`). Each one replaces Better Auth's built-in
 * rule for that path. Other paths keep Better Auth's built-in rules (`/change-password*` and
 * `/change-email*` 3 per 10 s, `/forget-password*` 3 per 60 s), else the global 100 per 60 s.
 * Listed in the authn `AGENTS.md`; keep the two in step.
 */
export const AUTH_RATE_LIMIT_RULES = {
  '/sign-in/*': { window: 60, max: 10 },
  '/sign-up/*': { window: 60, max: 5 },
  '/request-password-reset': { window: 60, max: 3 },
  '/reset-password': { window: 60, max: 5 },
  '/send-verification-email': { window: 60, max: 3 },
  '/two-factor/*': { window: 60, max: 10 },
} as const satisfies Record<string, { window: number; max: number }>;

export function createBetterAuth(config: BetterAuthConfig) {
  const isProduction = config.nodeEnv === 'production';

  /**
   * Sends an auth email. On failure logs exactly one line (user id, error code and message, no
   * stack and no address) and resolves, so Better Auth does not log the same failure again.
   */
  async function deliver(kind: string, userId: string, message: EmailMessage): Promise<void> {
    try {
      await config.mailer.sendEmail(message);
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : null;
      const reason = error instanceof Error && error.message ? error.message : String(error);
      config.logger.error({ userId, code }, `Failed to send ${kind} email: ${reason}`);
    }
  }

  return betterAuth({
    appName: 'Alias',
    baseURL: config.baseUrl,
    basePath: '/api/auth',
    secret: config.secret,
    trustedOrigins: config.trustedOrigins,
    database: drizzleAdapter(config.db, {
      provider: 'pg',
      schema: authnSchema,
    }),
    advanced: {
      database: {
        generateId: () => generateId(),
      },
      // Run Better Auth's background work (verification and reset emails, cleanup) without
      // awaiting it, so sign-up does not wait for SMTP. `deliver` never rejects, and Better Auth
      // attaches its own catch before calling this handler.
      backgroundTasks: {
        handler: (promise) => {
          void promise;
        },
      },
      // Both are Better Auth's defaults; set explicitly so a change of default cannot turn them off.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      useSecureCookies: isProduction,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        path: '/',
      },
    },
    session: {
      cookieCache: {
        enabled: false,
      },
    },
    account: {
      // Access and refresh tokens are encrypted at rest (key derived from the secret). Better
      // Auth 1.7.26 stores the ID token as is, despite its own option docs.
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        // No trustedProviders, deliberately: a trusted provider skips its own email_verified
        // check, so a Google account with an unverified copy of a victim's address would link
        // to the victim's account. Google sends email_verified, so trusting it adds nothing.
        allowDifferentEmails: false,
        // Deprecated in 1.7.26: the next minor removes the option and makes the gate permanent.
        requireLocalEmailVerified: true,
        // The last sign-in method can never be unlinked.
        allowUnlinkingAll: false,
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, url }) {
        await deliver('password reset', user.id, {
          to: user.email,
          subject: 'Reset your Alias password',
          text: `Reset your Alias password by visiting: ${url}`,
          html: `<p>Reset your Alias password by clicking <a href="${url}">this link</a>.</p><p>If you did not request this, you can safely ignore this email.</p>`,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      async sendVerificationEmail({ user, url }) {
        await deliver('verification', user.id, {
          to: user.email,
          subject: 'Verify your Alias email address',
          text: `Verify your Alias email address by visiting: ${url}`,
          html: `<p>Welcome to Alias, ${user.name}.</p><p>Verify your email address by clicking <a href="${url}">Verify email</a>.</p>`,
        });
      },
    },
    socialProviders:
      config.googleClientId && config.googleClientSecret
        ? {
            google: {
              clientId: config.googleClientId,
              clientSecret: config.googleClientSecret,
            },
          }
        : undefined,
    // Errors Better Auth cannot send to the caller's `errorCallbackURL` (a Google callback with
    // no or a bad `state`, account-linking failures) and its own `/api/auth/error` page redirect
    // to the web login page, which maps `?error=` to fixed text. Without this, development renders
    // Better Auth's error page, which shows `error_description` taken from the URL, and production
    // redirects to `/?error=…`, where nothing reads it.
    onAPIError: {
      errorURL: `${config.webOrigin}/login`,
    },
    rateLimit: {
      enabled: config.rateLimitEnabled,
      storage: 'database',
      modelName: 'rateLimit',
      window: 60,
      max: 100,
      customRules: AUTH_RATE_LIMIT_RULES,
    },
    plugins: [
      twoFactor({
        issuer: 'Alias',
        accountLockout: {
          enabled: true,
          maxFailedAttempts: 10,
          durationSeconds: 900,
        },
      }),
    ],
  });
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuth>;
