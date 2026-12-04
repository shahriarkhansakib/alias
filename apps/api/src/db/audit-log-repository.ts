import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { AuditLogEntry, AuditLogPort } from '../shared/audit.js';
import { generateId } from '../shared/id.js';
import type { TransactionContext } from '../shared/unit-of-work.js';
import { auditLogs } from './audit-log-schema.js';
import { resolveExecutor } from './executor.js';

export function createDrizzleAuditLog(db: NodePgDatabase<Record<string, unknown>>): AuditLogPort {
  return {
    async append(entry: AuditLogEntry, tx?: TransactionContext): Promise<void> {
      const executor = resolveExecutor(db, tx);
      await executor.insert(auditLogs).values({
        id: generateId(),
        actorUserId: entry.actorUserId,
        actorType: entry.actorType,
        action: entry.action,
        outcome: entry.outcome,
        targetType: entry.targetType,
        targetId: entry.targetId,
        requestId: entry.requestId,
        metadata: entry.metadata ?? null,
        createdAt: new Date(),
      });
    },
  };
}
