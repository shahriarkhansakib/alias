/**
 * The security events `authn` writes to the shared audit log. The table in the module's
 * `AGENTS.md` says who the actor is, what the outcome means and which hook writes each one.
 */
export const AUTHN_AUDIT_ACTIONS = {
  passwordResetRequested: 'authn.password_reset.requested',
  passwordResetCompleted: 'authn.password_reset.completed',
  emailVerified: 'authn.email.verified',
  oauthLinked: 'authn.oauth.linked',
  oauthUnlinked: 'authn.oauth.unlinked',
  twoFactorEnabled: 'authn.2fa.enabled',
  twoFactorDisabled: 'authn.2fa.disabled',
  twoFactorLockedOut: 'authn.2fa.locked_out',
} as const;

export type AuthnAuditAction = (typeof AUTHN_AUDIT_ACTIONS)[keyof typeof AUTHN_AUDIT_ACTIONS];

/**
 * One event, before the recorder adds `targetType: 'user'` and the request id. Metadata holds
 * only ids, provider names and fixed reason codes: never an email, token, password or code.
 */
export interface AuthnAuditEvent {
  action: AuthnAuditAction;
  actorType: 'user' | 'system';
  actorUserId: string | null;
  targetId: string | null;
  outcome: 'success' | 'rejected' | 'noop';
  metadata?: Record<string, string | number>;
}
