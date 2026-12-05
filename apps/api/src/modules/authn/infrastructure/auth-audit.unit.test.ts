import { describe, expect, it, vi } from 'vitest';
import type { AuditLogEntry, AuditLogPort } from '../../../shared/audit.js';
import type { Logger } from '../../../shared/logger.js';
import { AUTHN_AUDIT_ACTIONS, type AuthnAuditEvent } from '../domain/audit-events.js';
import {
  AUTHN_AUDIT_LOG_LABELS,
  createAuthAuditRecorder,
  currentAuthRequestState,
  runWithAuthRequestState,
} from './auth-audit.js';

const USER_ID = '01900000-0000-7000-8000-000000000001';

function capturingAuditLog() {
  const entries: AuditLogEntry[] = [];
  const auditLog: AuditLogPort = {
    async append(entry) {
      entries.push(entry);
    },
  };
  return { entries, auditLog };
}

function fakeLogger() {
  const error = vi.fn();
  return { logger: { error } as unknown as Logger, error };
}

const verified: AuthnAuditEvent = {
  action: AUTHN_AUDIT_ACTIONS.emailVerified,
  actorType: 'user',
  actorUserId: USER_ID,
  targetId: USER_ID,
  outcome: 'success',
};

describe('createAuthAuditRecorder', () => {
  describe('happy paths', () => {
    it('appends the event as a user-targeted entry with the request id, without a transaction', async () => {
      const { entries, auditLog } = capturingAuditLog();
      const append = vi.spyOn(auditLog, 'append');
      const recorder = createAuthAuditRecorder({ auditLog, logger: fakeLogger().logger });

      await runWithAuthRequestState('req-12345678', () =>
        recorder.record(verified.action, () => verified),
      );

      expect(entries).toEqual([
        {
          action: 'authn.email.verified',
          actorType: 'user',
          actorUserId: USER_ID,
          targetType: 'user',
          targetId: USER_ID,
          outcome: 'success',
          requestId: 'req-12345678',
        },
      ]);
      expect(append).toHaveBeenCalledWith(expect.any(Object));
      expect(append.mock.calls[0]).toHaveLength(1);
    });

    it('keeps metadata as given', async () => {
      const { entries, auditLog } = capturingAuditLog();
      const recorder = createAuthAuditRecorder({ auditLog, logger: fakeLogger().logger });

      await recorder.record(AUTHN_AUDIT_ACTIONS.oauthLinked, () => ({
        ...verified,
        action: AUTHN_AUDIT_ACTIONS.oauthLinked,
        metadata: { provider: 'google' },
      }));

      expect(entries[0]?.metadata).toEqual({ provider: 'google' });
    });
  });

  describe('edge cases', () => {
    it('writes nothing when the builder returns null', async () => {
      const { entries, auditLog } = capturingAuditLog();
      const recorder = createAuthAuditRecorder({ auditLog, logger: fakeLogger().logger });

      await recorder.record(verified.action, () => null);

      expect(entries).toEqual([]);
    });

    it('writes a null request id outside a request', async () => {
      const { entries, auditLog } = capturingAuditLog();
      const recorder = createAuthAuditRecorder({ auditLog, logger: fakeLogger().logger });

      expect(currentAuthRequestState()).toBeUndefined();
      await recorder.record(verified.action, () => verified);

      expect(entries[0]?.requestId).toBeNull();
    });

    it('gives each request its own state', async () => {
      const seen: (string | null | undefined)[] = [];
      await Promise.all(
        ['req-aaaaaaaa', 'req-bbbbbbbb'].map((id) =>
          runWithAuthRequestState(id, async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            seen.push(currentAuthRequestState()?.requestId);
          }),
        ),
      );
      expect(seen.sort()).toEqual(['req-aaaaaaaa', 'req-bbbbbbbb']);
    });
  });

  describe('error cases', () => {
    it('logs one line with the action, error name and code (not the message), and resolves, when the write fails', async () => {
      const auditLog: AuditLogPort = {
        async append() {
          throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
        },
      };
      const { logger, error } = fakeLogger();
      const recorder = createAuthAuditRecorder({ auditLog, logger });

      await expect(
        runWithAuthRequestState('req-12345678', () =>
          recorder.record(verified.action, () => verified),
        ),
      ).resolves.toBeUndefined();

      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith(
        {
          action: 'authn.email.verified',
          code: 'ECONNREFUSED',
          errorName: 'Error',
          requestId: 'req-12345678',
        },
        'Failed to record auth audit event',
      );
    });

    it('logs an internal label, not an audit action, for a hook that writes no row', async () => {
      const { entries, auditLog } = capturingAuditLog();
      const { logger, error } = fakeLogger();
      const recorder = createAuthAuditRecorder({ auditLog, logger });

      await recorder.record(AUTHN_AUDIT_LOG_LABELS.userCreated, () => {
        throw new TypeError('cannot read properties of undefined');
      });

      expect(entries).toEqual([]);
      expect(error.mock.calls[0]?.[0]).toMatchObject({ action: 'authn.internal.user_created' });
    });

    it('logs and resolves when the builder itself throws or rejects', async () => {
      const { entries, auditLog } = capturingAuditLog();
      const { logger, error } = fakeLogger();
      const recorder = createAuthAuditRecorder({ auditLog, logger });

      await recorder.record(verified.action, () => {
        throw new TypeError('cannot read properties of null');
      });
      await recorder.record(verified.action, async () => {
        throw new Error('two_factor lookup failed');
      });

      expect(entries).toEqual([]);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error.mock.calls[0]?.[0]).toEqual({
        action: 'authn.email.verified',
        code: null,
        errorName: 'TypeError',
        requestId: null,
      });
      expect(JSON.stringify(error.mock.calls)).not.toContain('two_factor lookup failed');
    });
  });
});
