import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { betterAuth } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { twoFactor } from 'better-auth/plugins';
import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { AuditLogPort } from '../../../shared/audit.js';
import { generateId } from '../../../shared/id.js';
import type { Logger } from '../../../shared/logger.js';
import type { EmailMessage, MailerPort } from '../../../shared/ports.js';
import { AUTHN_AUDIT_ACTIONS } from '../domain/audit-events.js';
import {
  AUTHN_AUDIT_LOG_LABELS,
  createAuthAuditRecorder,
  currentAuthRequestState,
} from './auth-audit.js';
import { CLIENT_IP_HEADER } from './client-ip.js';
import { authnSchema, twoFactor as twoFactorTable } from './schema.js';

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
  /** The shared audit log; security events are appended after Better Auth commits. */
  auditLog: AuditLogPort;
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

/** The 2FA account lockout (`twoFactor({ accountLockout })`). Listed in the authn `AGENTS.md`. */
export const TWO_FACTOR_LOCKOUT = {
  enabled: true,
  maxFailedAttempts: 10,
  durationSeconds: 900,
} as const;

/** Better Auth 1.7.26's sign-in challenge cookie (`plugins/two-factor/constant.mjs`). */
const TWO_FACTOR_COOKIE_NAME = 'two_factor';

/** The endpoints that verify a 2FA code; on a sign-in challenge each failure counts to the lock. */
const TWO_FACTOR_VERIFY_PATHS: ReadonlySet<string> = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/verify-otp',
]);

/** The endpoints that set `twoFactorEnabled: true` (enrollment), in Better Auth 1.7.26. */
const TWO_FACTOR_ENABLE_PATHS: ReadonlySet<string> = new Set([
  '/two-factor/enable',
  '/two-factor/verify-totp',
  '/two-factor/verify-otp',
]);

const NON_LINK_PROVIDER = 'credential';

/**
 * The message Better Auth 1.7.26 logs, at `error`, when its OAuth callback refuses an implicit
 * link (`api/routes/callback.mjs`: `logger.error(result.error.split(" ").join("_"))`, where
 * `oauth2/link-account.mjs` returns `"account not linked"`). Pinned by the refused-link test.
 */
const LINK_REFUSED_LOG_MESSAGE = 'account_not_linked';

export function createBetterAuth(config: BetterAuthConfig) {
  const isProduction = config.nodeEnv === 'production';
  const audit = createAuthAuditRecorder({ auditLog: config.auditLog, logger: config.logger });
  /** Google sign-in, on only when both client variables are set. */
  const google =
    config.googleClientId && config.googleClientSecret
      ? { clientId: config.googleClientId, clientSecret: config.googleClientSecret }
      : undefined;
  /** The social providers that are configured: the only ones a callback can really refuse. */
  const socialProviderIds: ReadonlySet<string> = new Set(google ? ['google'] : []);

  /** Whether the user's 2FA is locked right now (`two_factor.locked_until` in the future). */
  async function isTwoFactorLocked(userId: string): Promise<boolean> {
    const [row] = await config.db
      .select({ lockedUntil: twoFactorTable.lockedUntil })
      .from(twoFactorTable)
      .where(eq(twoFactorTable.userId, userId))
      .limit(1);
    return row?.lockedUntil != null && row.lockedUntil.getTime() > Date.now();
  }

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
      // Only the header `createClientIpGuard` rewrites on every request, holding exactly one IP
      // or nothing. Never `x-forwarded-for`, which a caller can choose.
      ipAddress: {
        ipAddressHeaders: [CLIENT_IP_HEADER],
      },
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
      // Runs after the token is consumed and the password changed (`api/routes/password.mjs`).
      async onPasswordReset({ user }) {
        await audit.record(AUTHN_AUDIT_ACTIONS.passwordResetCompleted, () => ({
          action: AUTHN_AUDIT_ACTIONS.passwordResetCompleted,
          actorType: 'user',
          actorUserId: user.id,
          targetId: user.id,
          outcome: 'success',
        }));
      },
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
      // Not called for an already verified user (a repeated link), so one row per verification.
      async afterEmailVerification(user) {
        await audit.record(AUTHN_AUDIT_ACTIONS.emailVerified, () => ({
          action: AUTHN_AUDIT_ACTIONS.emailVerified,
          actorType: 'user',
          actorUserId: user.id,
          targetId: user.id,
          outcome: 'success',
        }));
      },
      async sendVerificationEmail({ user, url }) {
        await deliver('verification', user.id, {
          to: user.email,
          subject: 'Verify your Alias email address',
          text: `Verify your Alias email address by visiting: ${url}`,
          html: `<p>Welcome to Alias, ${user.name}.</p><p>Verify your email address by clicking <a href="${url}">Verify email</a>.</p>`,
        });
      },
    },
    socialProviders: google ? { google } : undefined,
    // Errors Better Auth cannot send to the caller's `errorCallbackURL` (a Google callback with
    // no or a bad `state`, account-linking failures) and its own `/api/auth/error` page redirect
    // to the web login page, which maps `?error=` to fixed text. Without this, development renders
    // Better Auth's error page, which shows `error_description` taken from the URL, and production
    // redirects to `/?error=…`, where nothing reads it.
    onAPIError: {
      errorURL: `${config.webOrigin}/login`,
    },
    // Better Auth's own log lines go to our pino logger. A custom `log` replaces its console
    // output, so every line is forwarded at the same level, with the message only: its extra
    // arguments can carry user data. It also gives the one trusted signal that an implicit
    // OAuth link was refused (see `LINK_REFUSED_LOG_MESSAGE`).
    logger: {
      log(level, message) {
        if (level === 'error' && message === LINK_REFUSED_LOG_MESSAGE) {
          const state = currentAuthRequestState();
          if (state) state.linkRefused = true;
        }
        config.logger[level]({ source: 'better-auth' }, message);
      },
    },
    // Audit hooks. Better Auth runs every database `after` hook after its own transaction commits
    // (`queueAfterTransactionHook`), so all audit rows are written after commit, never in it.
    // Every hook body runs inside `audit.record`, which never throws: a failure here must not
    // turn a saved change into an error response.
    databaseHooks: {
      user: {
        create: {
          async after(user) {
            // A user's first account in the same request is a sign-up, not a link. Not an audit
            // row, but it runs in `record` too, so nothing here can throw into Better Auth.
            await audit.record(AUTHN_AUDIT_LOG_LABELS.userCreated, () => {
              if (user?.id) currentAuthRequestState()?.createdUserIds.add(user.id);
              return null;
            });
          },
        },
        update: {
          // Also called by `updateManyWithHooks` with a count or `null` instead of a user row,
          // so every check runs inside `record` and starts by checking the shape.
          async after(user, context) {
            const path = context?.path;
            const isEnable = path !== undefined && TWO_FACTOR_ENABLE_PATHS.has(path);
            const isDisable = path === '/two-factor/disable';
            if (!isEnable && !isDisable) return;
            const action = isEnable
              ? AUTHN_AUDIT_ACTIONS.twoFactorEnabled
              : AUTHN_AUDIT_ACTIONS.twoFactorDisabled;
            await audit.record(action, () => {
              if (typeof user !== 'object' || user === null || typeof user.id !== 'string') {
                return null;
              }
              if (isEnable) {
                if (user.twoFactorEnabled !== true) return null;
                return {
                  action,
                  actorType: 'user',
                  actorUserId: user.id,
                  targetId: user.id,
                  outcome: 'success',
                };
              }
              if (user.twoFactorEnabled !== false) return null;
              // The session user was read from the database before the update (no cookie
              // cache), so it holds the previous value.
              const wasEnabled = context?.context.session?.user.twoFactorEnabled;
              return {
                action,
                actorType: 'user',
                actorUserId: user.id,
                targetId: user.id,
                outcome: wasEnabled === false ? 'noop' : 'success',
              };
            });
          },
        },
      },
      account: {
        create: {
          async after(account) {
            await audit.record(AUTHN_AUDIT_ACTIONS.oauthLinked, () => {
              if (account.providerId === NON_LINK_PROVIDER) return null;
              if (currentAuthRequestState()?.createdUserIds.has(account.userId)) return null;
              return {
                action: AUTHN_AUDIT_ACTIONS.oauthLinked,
                actorType: 'user',
                actorUserId: account.userId,
                targetId: account.userId,
                outcome: 'success',
                metadata: { provider: account.providerId },
              };
            });
          },
        },
        delete: {
          async after(account) {
            await audit.record(AUTHN_AUDIT_ACTIONS.oauthUnlinked, () => {
              if (account.providerId === NON_LINK_PROVIDER) return null;
              return {
                action: AUTHN_AUDIT_ACTIONS.oauthUnlinked,
                actorType: 'user',
                actorUserId: account.userId,
                targetId: account.userId,
                outcome: 'success',
                metadata: { provider: account.providerId },
              };
            });
          },
        },
      },
      verification: {
        create: {
          async after(verification) {
            // A reset request stores `reset-password:<token>` with the user id as the value
            // (`api/routes/password.mjs`). An unknown email stores nothing, so writes no row.
            // The identifier holds the token: never copy it into the entry.
            await audit.record(AUTHN_AUDIT_ACTIONS.passwordResetRequested, () => {
              if (!verification.identifier.startsWith('reset-password:')) return null;
              return {
                action: AUTHN_AUDIT_ACTIONS.passwordResetRequested,
                actorType: 'user',
                actorUserId: null,
                targetId: verification.value,
                outcome: 'success',
              };
            });
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (!TWO_FACTOR_VERIFY_PATHS.has(ctx.path)) return;
        // Remember whether the challenge's user was already locked, so `after` writes a lockout
        // row only for the request that locked it.
        await audit.record(AUTHN_AUDIT_ACTIONS.twoFactorLockedOut, async () => {
          const state = currentAuthRequestState();
          if (!state) return null;
          const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE_NAME);
          const signed = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
          if (!signed) return null;
          const challenge = await ctx.context.internalAdapter.findVerificationValue(signed);
          if (!challenge) return null;
          state.twoFactorAttempt = {
            userId: challenge.value,
            wasLocked: await isTwoFactorLocked(challenge.value),
          };
          return null;
        });
      }),
      after: createAuthMiddleware(async (ctx) => {
        const returned = ctx.context.returned;
        if (TWO_FACTOR_VERIFY_PATHS.has(ctx.path)) {
          await audit.record(AUTHN_AUDIT_ACTIONS.twoFactorLockedOut, async () => {
            const attempt = currentAuthRequestState()?.twoFactorAttempt;
            if (!attempt || attempt.wasLocked || !isAPIError(returned)) return null;
            if (returned.body?.code === 'ACCOUNT_TEMPORARILY_LOCKED') return null;
            if (!(await isTwoFactorLocked(attempt.userId))) return null;
            return {
              action: AUTHN_AUDIT_ACTIONS.twoFactorLockedOut,
              actorType: 'system',
              actorUserId: null,
              targetId: attempt.userId,
              outcome: 'success',
              metadata: {
                maxFailedAttempts: TWO_FACTOR_LOCKOUT.maxFailedAttempts,
                durationSeconds: TWO_FACTOR_LOCKOUT.durationSeconds,
              },
            };
          });
        } else if (ctx.path === '/callback/:id') {
          await audit.record(AUTHN_AUDIT_ACTIONS.oauthLinked, () => {
            // Only when Better Auth itself logged the refusal in this request. Never read the
            // redirect: the client chooses its callback and error URLs, and Better Auth appends
            // its own `error` after any the client planted there.
            if (currentAuthRequestState()?.linkRefused !== true) return null;
            const provider = ctx.params?.id;
            // The refused user is not known here; finding them would mean reading the profile.
            return {
              action: AUTHN_AUDIT_ACTIONS.oauthLinked,
              actorType: 'user',
              actorUserId: null,
              targetId: null,
              outcome: 'rejected',
              metadata: {
                provider:
                  typeof provider === 'string' && socialProviderIds.has(provider)
                    ? provider
                    : 'unknown',
                reason: LINK_REFUSED_LOG_MESSAGE,
              },
            };
          });
        } else if (ctx.path === '/unlink-account') {
          await audit.record(AUTHN_AUDIT_ACTIONS.oauthUnlinked, async () => {
            if (!isAPIError(returned)) return null;
            if (returned.body?.code !== 'FAILED_TO_UNLINK_LAST_ACCOUNT') return null;
            const userId = ctx.context.session?.user.id ?? null;
            // The body names the account row (`accountId`), not the provider; take the
            // provider from the user's own account with that id.
            const accountId = (ctx.body as { accountId?: unknown } | undefined)?.accountId;
            const accounts = userId ? await ctx.context.internalAdapter.findAccounts(userId) : [];
            const provider = accounts.find((row) => row.id === accountId)?.providerId;
            return {
              action: AUTHN_AUDIT_ACTIONS.oauthUnlinked,
              actorType: 'user',
              actorUserId: userId,
              targetId: userId,
              outcome: 'rejected',
              metadata: {
                provider: provider ?? 'unknown',
                reason: 'FAILED_TO_UNLINK_LAST_ACCOUNT',
              },
            };
          });
        }
      }),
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
        accountLockout: TWO_FACTOR_LOCKOUT,
      }),
    ],
  });
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuth>;
