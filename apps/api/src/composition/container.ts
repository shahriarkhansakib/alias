import { createDrizzleAuditLog } from '../db/audit-log-repository.js';
import { createDatabase, type DatabaseOptions } from '../db/client.js';
import { type AuthnInfrastructure, createAuthnInfrastructure } from '../modules/authn/index.js';
import { type AuthzInfrastructure, createAuthzInfrastructure } from '../modules/authz/index.js';
import {
  createPlatformAdminUseCases,
  type PlatformAdminUseCases,
} from '../modules/platform-admin/index.js';
import type { AuditLogPort } from '../shared/audit.js';
import {
  createNodemailerMailer,
  DEVELOPMENT_SMTP_TIMEOUTS,
} from '../shared/email/nodemailer-mailer.js';
import type { AppEnvConfig } from '../shared/env.js';
import { createLogger, type Logger } from '../shared/logger.js';
import type { MailerPort } from '../shared/ports.js';

/** What tests may replace. Everything else comes from the env. */
export interface ContainerOverrides {
  /** Replaces the nodemailer adapter, e.g. with a capturing mailer in tests. */
  mailer?: MailerPort;
  /** Replaces the Drizzle audit log, e.g. with one that fails after writing in tests. */
  auditLog?: AuditLogPort;
  /** Better Auth rate limiting. Default: `env.authRateLimitEnabled`. */
  rateLimitEnabled?: boolean;
  /** Platform 2FA policy when no settings row exists. Default: on, except in development. */
  defaultRequirePlatformMfa?: boolean;
  /** Shorter database bounds or a smaller pool, for the timeout tests. Default: production values. */
  database?: Pick<
    DatabaseOptions,
    'statementTimeoutMs' | 'queryTimeoutMs' | 'connectionTimeoutMs' | 'max'
  >;
}

type Database = ReturnType<typeof createDatabase>;

export interface AppContainer {
  env: AppEnvConfig;
  logger: Logger;
  /**
   * No raw Drizzle client: modules reach the database only through their own repositories and
   * `unitOfWork`. Tests that need raw SQL open their own handle (`src/test/database.ts`).
   */
  database: Pick<Database, 'unitOfWork' | 'ping'>;
  mailer: MailerPort;
  /** The shared, transaction-aware audit log. Any module may be given it, `authn` included. */
  auditLog: AuditLogPort;
  authn: AuthnInfrastructure;
  authz: AuthzInfrastructure;
  platformAdmin: PlatformAdminUseCases;
  /** Ends the database pool. Safe to call more than once. */
  close(): Promise<void>;
}

/**
 * The composition root: the only place that constructs repositories, use cases and adapters.
 * Nothing here connects on construction; the pool opens connections on first use.
 */
export function createContainer(
  env: AppEnvConfig,
  overrides: ContainerOverrides = {},
): AppContainer {
  // A silent logger prints nothing, so it skips the pino-pretty worker thread. The worker is
  // unref'd and never keeps the process alive; skipping it only saves a thread.
  const logger = createLogger(env.logLevel, {
    pretty: env.nodeEnv === 'development' && env.logLevel !== 'silent',
  });
  const database = createDatabase(env.databaseUrl, { ...overrides.database, logger });

  const mailer =
    overrides.mailer ??
    createNodemailerMailer({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: env.smtpSecure,
      from: env.emailFrom,
      user: env.smtpUser,
      pass: env.smtpPass,
      timeouts: env.nodeEnv === 'development' ? DEVELOPMENT_SMTP_TIMEOUTS : undefined,
    });

  const auditLog = overrides.auditLog ?? createDrizzleAuditLog(database.db);

  const authn = createAuthnInfrastructure({
    db: database.db,
    secret: env.betterAuthSecret,
    baseUrl: env.betterAuthUrl,
    webOrigin: env.webOrigin,
    trustedOrigins: env.trustedOrigins,
    nodeEnv: env.nodeEnv,
    mailer,
    logger,
    googleClientId: env.googleClientId,
    googleClientSecret: env.googleClientSecret,
    rateLimitEnabled: overrides.rateLimitEnabled ?? env.authRateLimitEnabled,
    auditLog,
    proxySecret: env.apiProxySecret,
  });

  const authz = createAuthzInfrastructure(database.db, {
    defaultRequirePlatformMfa: overrides.defaultRequirePlatformMfa ?? env.nodeEnv !== 'development',
  });

  const platformAdmin = createPlatformAdminUseCases({
    unitOfWork: database.unitOfWork,
    authorizationRepository: authz.authorizationRepository,
    authUserLookup: authn.userLookup,
    auditLog,
    isPlatformMfaRequired: authz.authorizationEngine.isPlatformMfaRequired,
  });

  let closing: Promise<void> | undefined;

  return {
    env,
    logger,
    database: { unitOfWork: database.unitOfWork, ping: database.ping },
    mailer,
    auditLog,
    authn,
    authz,
    platformAdmin,
    close() {
      closing ??= database.close();
      return closing;
    },
  };
}
