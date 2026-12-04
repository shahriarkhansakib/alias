import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AppContainer, createContainer } from '../composition/container.js';
import { createDrizzleAuditLog } from '../db/audit-log-repository.js';
import type { Executor } from '../db/executor.js';
import { resetLocalDatabase } from '../db/reset-schema.js';
import { auditLogs, platformRoleAssignments, user } from '../db/schema.js';
import type { AuditLogPort } from '../shared/audit.js';
import { loadEnv } from '../shared/env.js';
import { AppError } from '../shared/errors.js';
import { generateId } from '../shared/id.js';
import type { MailerPort } from '../shared/ports.js';
import { openTestDatabase, type TestDatabase } from './database.js';

const TRUSTED_ORIGIN = 'http://localhost:3000';

describe('transactions and the shared audit log against PostgreSQL', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    BETTER_AUTH_URL: TRUSTED_ORIGIN,
    WEB_ORIGIN: TRUSTED_ORIGIN,
    TRUSTED_ORIGINS: TRUSTED_ORIGIN,
    AUTH_RATE_LIMIT_ENABLED: 'false',
    LOG_LEVEL: 'silent',
  });

  const noopMailer: MailerPort = {
    async sendEmail() {},
  };

  let container: AppContainer;
  let database: TestDatabase;
  /** Containers built inside a test (with overrides); closed in afterAll. */
  const extraContainers: AppContainer[] = [];

  async function insertUser(options: { emailVerified: boolean }) {
    const id = generateId();
    const email = `audit-${id}@example.com`;
    await database.db.insert(user).values({
      id,
      name: 'Audit Test',
      email,
      emailVerified: options.emailVerified,
    });
    return { id, email };
  }

  async function auditRows(action: string) {
    return database.db.select().from(auditLogs).where(eq(auditLogs.action, action));
  }

  async function activeSuperAdmins() {
    return database.db
      .select()
      .from(platformRoleAssignments)
      .where(
        and(
          eq(platformRoleAssignments.roleKey, 'super_admin'),
          eq(platformRoleAssignments.status, 'active'),
        ),
      );
  }

  /** Waits until `expected` backends in this database are waiting for a lock. */
  async function waitForBlockedBackends(expected: number) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const result = await database.db.execute<{ waiting: number }>(
        sql`SELECT count(*)::int AS waiting FROM pg_locks
            WHERE NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      if ((result.rows[0]?.waiting ?? 0) >= expected) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${expected} blocked backends`);
  }

  beforeAll(async () => {
    await resetLocalDatabase(env.databaseUrl);
    container = createContainer(env, { mailer: noopMailer });
    database = openTestDatabase(env);
  });

  beforeEach(async () => {
    // Each test starts with no admins, so every test can bootstrap a super_admin.
    await database.db.delete(platformRoleAssignments);
    await database.db.delete(auditLogs);
  });

  afterAll(async () => {
    await Promise.all(extraContainers.map((extra) => extra.close()));
    await container.close();
    await database.close();
  });

  describe('happy paths', () => {
    it('bootstraps a super_admin and writes its success audit row in the same transaction', async () => {
      const target = await insertUser({ emailVerified: true });

      const result = await container.platformAdmin.bootstrapSuperAdmin(target.email);

      expect(result).toMatchObject({ outcome: 'created', userId: target.id });
      const [assignment] = await activeSuperAdmins();
      expect(assignment?.id).toBe(result.assignmentId);
      const rows = await auditRows('platform.super_admin.bootstrap.succeeded');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorUserId: target.id,
        actorType: 'system',
        outcome: 'success',
        targetType: 'platform_role_assignment',
        targetId: result.assignmentId,
        requestId: null,
        metadata: { email: target.email, roleKey: 'super_admin' },
      });
    });

    it('provisions a platform_admin and writes its success audit row in the same transaction', async () => {
      const actor = await insertUser({ emailVerified: true });
      await container.platformAdmin.bootstrapSuperAdmin(actor.email);
      const target = await insertUser({ emailVerified: true });

      const result = await container.platformAdmin.provisionPlatformAdmin({
        actorUserId: actor.id,
        actorRoleKey: 'super_admin',
        email: target.email,
        roleKey: 'platform_admin',
        requestId: 'req-provision-1',
      });

      expect(result).toMatchObject({ userId: target.id, roleKey: 'platform_admin' });
      const rows = await auditRows('platform.admin.provision.succeeded');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorUserId: actor.id,
        actorType: 'admin',
        outcome: 'success',
        targetType: 'platform_role_assignment',
        targetId: result.assignmentId,
        requestId: 'req-provision-1',
        metadata: { targetUserId: target.id, email: target.email, roleKey: 'platform_admin' },
      });
    });
  });

  describe('edge cases', () => {
    it('commits an append made without a transaction on its own', async () => {
      await container.auditLog.append({
        actorUserId: null,
        actorType: 'system',
        action: 'test.standalone_append',
        outcome: 'noop',
        targetType: 'test',
        targetId: null,
        requestId: null,
      });

      const rows = await auditRows('test.standalone_append');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.metadata).toBeNull();
    });

    it('serialises concurrent bootstraps under the advisory lock, so losers get a clean rejection', async () => {
      // The partial unique index on active super_admin alone would also leave one winner, but the
      // losers would fail with Postgres 23505 (a 500). Only the lock turns them into audited 409s.
      const users = await Promise.all(
        Array.from({ length: 5 }, () => insertUser({ emailVerified: true })),
      );

      // Force real overlap: hold an EXCLUSIVE lock on the table (reads pass, inserts wait) until
      // all five bootstraps are blocked. Without the advisory lock all five would have read "no
      // super_admin" by then; with it, one waits on the table and four wait on the lock.
      let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`LOCK TABLE ${platformRoleAssignments} IN EXCLUSIVE MODE`);
        pending = Promise.allSettled(
          users.map((candidate) => container.platformAdmin.bootstrapSuperAdmin(candidate.email)),
        );
        await waitForBlockedBackends(users.length);
      });
      const results = (await pending) as PromiseSettledResult<{ outcome: string }>[];

      const created = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ value: { outcome: 'created' } });
      expect(rejected).toHaveLength(4);
      for (const failure of rejected) {
        expect(failure.reason).toBeInstanceOf(AppError);
        expect(failure.reason).toMatchObject({
          code: 'SUPER_ADMIN_ALREADY_EXISTS',
          statusCode: 409,
        });
        expect(failure.reason).not.toMatchObject({ code: 'INTERNAL_ERROR' });
        expect(JSON.stringify(failure.reason)).not.toContain('23505');
      }

      expect(await activeSuperAdmins()).toHaveLength(1);
      expect(await auditRows('platform.super_admin.bootstrap.succeeded')).toHaveLength(1);
      const rejectedRows = await auditRows('platform.super_admin.bootstrap.rejected');
      expect(rejectedRows).toHaveLength(4);
      for (const row of rejectedRows) {
        expect(row.outcome).toBe('rejected');
        expect(row.metadata).toMatchObject({ reason: 'SUPER_ADMIN_ALREADY_EXISTS' });
      }
    });
  });

  describe('error cases', () => {
    it('rolls back both the change and its audit row when the use case fails after appending', async () => {
      const realAuditLog = createDrizzleAuditLog(database.db);
      let auditRowsVisibleInsideTx = 0;
      const failingAfterWrite: AuditLogPort = {
        async append(entry, tx) {
          await realAuditLog.append(entry, tx);
          if (!tx) return;
          const inside = await (tx as unknown as Executor)
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.action, entry.action));
          auditRowsVisibleInsideTx = inside.length;
          throw new Error('failure after the audit row was written');
        },
      };
      // Through the container, so the test also proves the one auditLog reaches the use cases.
      const failing = createContainer(env, { mailer: noopMailer, auditLog: failingAfterWrite });
      extraContainers.push(failing);
      const target = await insertUser({ emailVerified: true });

      await expect(failing.platformAdmin.bootstrapSuperAdmin(target.email)).rejects.toThrow(
        'failure after the audit row was written',
      );

      expect(auditRowsVisibleInsideTx).toBe(1);
      expect(await activeSuperAdmins()).toEqual([]);
      expect(await auditRows('platform.super_admin.bootstrap.succeeded')).toEqual([]);
    });

    it('still records a rejected audit row when bootstrap is refused', async () => {
      const unverified = await insertUser({ emailVerified: false });

      await expect(
        container.platformAdmin.bootstrapSuperAdmin(unverified.email),
      ).rejects.toMatchObject({ code: 'USER_NOT_VERIFIED', statusCode: 409 });

      expect(await activeSuperAdmins()).toEqual([]);
      const rows = await auditRows('platform.super_admin.bootstrap.rejected');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome: 'rejected',
        targetId: unverified.id,
        metadata: { email: unverified.email, reason: 'USER_NOT_VERIFIED' },
      });
    });
  });
});
