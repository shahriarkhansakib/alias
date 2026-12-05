import { AsyncLocalStorage } from 'node:async_hooks';
import type { AuditLogPort } from '../../../shared/audit.js';
import type { Logger } from '../../../shared/logger.js';
import type { AuthnAuditAction, AuthnAuditEvent } from '../domain/audit-events.js';

/**
 * What one `/api/auth/*` request carries to Better Auth's hooks. Better Auth sees only the raw
 * `Request`, so the request id travels in an `AsyncLocalStorage`; its hooks run in the same
 * async context as the handler, the after-commit database hooks included.
 */
export interface AuthRequestState {
  requestId: string | null;
  /** Users created in this request: their first account is a sign-up, not a link. */
  createdUserIds: Set<string>;
  /** Set by `hooks.before` on the 2FA verify paths: the challenge's user and its lock state. */
  twoFactorAttempt?: { userId: string; wasLocked: boolean };
  /**
   * Set when Better Auth itself logs `account_not_linked` (its OAuth callback refused an implicit
   * link). The only trace of the refusal a client cannot plant: the redirect URL is theirs.
   */
  linkRefused?: boolean;
}

const authRequestStorage = new AsyncLocalStorage<AuthRequestState>();

export function runWithAuthRequestState<T>(requestId: string | null, fn: () => T): T {
  return authRequestStorage.run({ requestId, createdUserIds: new Set() }, fn);
}

/** The current request's state, or `undefined` outside a request (server-side `auth.api.*`). */
export function currentAuthRequestState(): AuthRequestState | undefined {
  return authRequestStorage.getStore();
}

/**
 * Log labels for hook bodies that run in `record` but write no audit row, so a failure there is
 * not logged as one of the audit actions. Never an `audit_logs.action` value.
 */
export const AUTHN_AUDIT_LOG_LABELS = {
  userCreated: 'authn.internal.user_created',
} as const;

/** What a failure is logged as: the audit action, or an internal label. */
export type AuthAuditLogLabel =
  | AuthnAuditAction
  | (typeof AUTHN_AUDIT_LOG_LABELS)[keyof typeof AUTHN_AUDIT_LOG_LABELS];

export interface AuthAuditRecorder {
  /**
   * Runs `build` and appends the event it returns (nothing when it returns `null`). Never
   * throws: anything that fails in `build` or in the write is logged once, without personal
   * data, so the auth flow it observes always answers as it would without auditing.
   */
  record(
    action: AuthAuditLogLabel,
    build: () => AuthnAuditEvent | null | Promise<AuthnAuditEvent | null>,
  ): Promise<void>;
}

export function createAuthAuditRecorder(deps: {
  auditLog: AuditLogPort;
  logger: Logger;
}): AuthAuditRecorder {
  return {
    async record(action, build) {
      try {
        const event = await build();
        if (!event) return;
        await deps.auditLog.append({
          action: event.action,
          actorType: event.actorType,
          actorUserId: event.actorUserId,
          targetType: 'user',
          targetId: event.targetId,
          outcome: event.outcome,
          requestId: currentAuthRequestState()?.requestId ?? null,
          ...(event.metadata ? { metadata: event.metadata } : {}),
        });
      } catch (error) {
        // Only the error's name and code: a database error's message can carry the query and
        // its parameters.
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : null;
        const errorName = error instanceof Error ? error.name : typeof error;
        deps.logger.error(
          { action, code, errorName, requestId: currentAuthRequestState()?.requestId ?? null },
          'Failed to record auth audit event',
        );
      }
    },
  };
}
