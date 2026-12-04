import type { TransactionContext } from './unit-of-work.js';

export interface AuditLogEntry {
  actorUserId: string | null;
  actorType: 'admin' | 'user' | 'system';
  action: string;
  outcome: 'success' | 'rejected' | 'noop';
  targetType: string;
  targetId: string | null;
  requestId: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditLogPort {
  append(entry: AuditLogEntry, tx?: TransactionContext): Promise<void>;
}

export class AuditRejectedError extends Error {
  readonly auditEntry: AuditLogEntry;
  readonly domainError: Error;

  constructor(auditEntry: AuditLogEntry, domainError: Error) {
    super(domainError.message);
    this.name = 'AuditRejectedError';
    this.auditEntry = auditEntry;
    this.domainError = domainError;
  }
}

export async function runWithRejectionAudit<T>(
  auditLog: AuditLogPort,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AuditRejectedError) {
      await auditLog.append(error.auditEntry);
      throw error.domainError;
    }
    throw error;
  }
}
