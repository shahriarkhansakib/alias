import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { AuditLogPort } from '../../shared/audit.js';
import type { Logger } from '../../shared/logger.js';
import type { MailerPort } from '../../shared/ports.js';
import type { AuthUserLookupPort, SessionResolverPort } from './domain/ports.js';
import { runWithAuthRequestState } from './infrastructure/auth-audit.js';
import { createBetterAuth } from './infrastructure/better-auth.js';
import { createBetterAuthSessionResolver } from './infrastructure/session-resolver.js';
import { createDrizzleAuthUserLookup } from './infrastructure/user-lookup-repository.js';

export { AUTHN_AUDIT_ACTIONS, type AuthnAuditAction } from './domain/audit-events.js';
export type {
  AuthUserLookupPort,
  SessionResolveOptions,
  SessionResolverPort,
} from './domain/ports.js';
export type { AuthenticatedIdentity, AuthUserRecord } from './domain/types.js';
export { createCsrfOriginMiddleware } from './http/csrf-middleware.js';
export { createRequireAuthMiddleware } from './http/middleware.js';
export { createAuthRouter } from './http/routes.js';

export interface AuthnInfrastructure {
  sessionResolver: SessionResolverPort;
  userLookup: AuthUserLookupPort;
  /** Better Auth's handler. `requestId` reaches the audit rows the request writes. */
  handleAuthRequest: (request: Request, context: AuthRequestContext) => Promise<Response>;
}

export interface AuthRequestContext {
  requestId: string | null;
}

export function createAuthnInfrastructure(config: {
  db: NodePgDatabase<Record<string, unknown>>;
  secret: string;
  baseUrl: string;
  webOrigin: string;
  trustedOrigins: string[];
  nodeEnv: 'development' | 'test' | 'production';
  mailer: MailerPort;
  logger: Logger;
  googleClientId?: string;
  googleClientSecret?: string;
  rateLimitEnabled: boolean;
  auditLog: AuditLogPort;
}): AuthnInfrastructure {
  const auth = createBetterAuth(config);
  const sessionResolver = createBetterAuthSessionResolver(auth);
  const userLookup = createDrizzleAuthUserLookup(config.db);

  return {
    sessionResolver,
    userLookup,
    handleAuthRequest: (request, context) =>
      runWithAuthRequestState(context.requestId, () => auth.handler(request)),
  };
}
