import { describe, expect, it } from 'vitest';
import {
  type AuditLogEntry,
  type AuditLogPort,
  AuditRejectedError,
  runWithRejectionAudit,
} from './audit.js';
import { ConflictError } from './errors.js';
import type { TransactionContext } from './unit-of-work.js';

const rejectedEntry: AuditLogEntry = {
  actorUserId: null,
  actorType: 'system',
  action: 'example.rejected',
  outcome: 'rejected',
  targetType: 'user',
  targetId: null,
  requestId: 'req-1',
  metadata: { reason: 'EXAMPLE' },
};

function recordingAuditLog() {
  const calls: Array<{ entry: AuditLogEntry; tx: TransactionContext | undefined }> = [];
  const auditLog: AuditLogPort = {
    async append(entry, tx) {
      calls.push({ entry, tx });
    },
  };
  return { auditLog, calls };
}

describe('runWithRejectionAudit', () => {
  describe('happy paths', () => {
    it('returns the result and appends nothing when the work succeeds', async () => {
      const { auditLog, calls } = recordingAuditLog();

      await expect(runWithRejectionAudit(auditLog, async () => 'done')).resolves.toBe('done');
      expect(calls).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it('rethrows any other error unchanged and appends nothing', async () => {
      const { auditLog, calls } = recordingAuditLog();
      const failure = new Error('database went away');

      await expect(
        runWithRejectionAudit(auditLog, async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(calls).toEqual([]);
    });
  });

  describe('error cases', () => {
    it('appends the rejection outside any transaction and rethrows the domain error', async () => {
      const { auditLog, calls } = recordingAuditLog();
      const domainError = new ConflictError('Already exists', 'SUPER_ADMIN_ALREADY_EXISTS');

      await expect(
        runWithRejectionAudit(auditLog, async () => {
          throw new AuditRejectedError(rejectedEntry, domainError);
        }),
      ).rejects.toBe(domainError);
      expect(calls).toEqual([{ entry: rejectedEntry, tx: undefined }]);
    });

    it('lets an audit write failure surface instead of the domain error', async () => {
      const writeFailure = new Error('audit insert failed');
      const auditLog: AuditLogPort = {
        async append() {
          throw writeFailure;
        },
      };

      await expect(
        runWithRejectionAudit(auditLog, async () => {
          throw new AuditRejectedError(rejectedEntry, new ConflictError('Already exists'));
        }),
      ).rejects.toBe(writeFailure);
    });
  });
});
