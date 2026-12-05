import { randomUUID } from 'node:crypto';
import { ApiErrorEnvelopeSchema } from '@alias/contracts';
import { and, eq, inArray } from 'drizzle-orm';
import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../app.js';
import { type AppContainer, createContainer } from '../composition/container.js';
import { resetLocalDatabase } from '../db/reset-schema.js';
import { auditLogs, user } from '../db/schema.js';
import { loadEnv } from '../shared/env.js';
import { isUuidV7 } from '../shared/id.js';
import type { MailerPort } from '../shared/ports.js';
import { openTestDatabase, type TestDatabase } from './database.js';

const WEB_ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Str0ng-Passw0rd!';
const RESET_REQUESTED = 'authn.password_reset.requested';

type LogLine = Record<string, unknown>;

/**
 * #24: the request id is always the server's. A caller's own `x-request-id` is only logged as
 * `clientRequestId`; it never reaches the response, the error envelope or `audit_logs`.
 */
describe('request ids: server-generated, client id only in the log line', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    BETTER_AUTH_URL: WEB_ORIGIN,
    WEB_ORIGIN,
    TRUSTED_ORIGINS: WEB_ORIGIN,
    AUTH_RATE_LIMIT_ENABLED: 'false',
    LOG_LEVEL: 'silent',
  });
  const mailer: MailerPort = { async sendEmail() {} };

  const rawLogs: string[] = [];
  let container: AppContainer;
  let database: TestDatabase;
  let app: ReturnType<typeof createApiApp>['app'];

  beforeAll(async () => {
    await resetLocalDatabase(env.databaseUrl);
    container = createContainer(env, { mailer });
    database = openTestDatabase(env);
    // The request line is logged by app.ts through this logger; keep it in memory. A bare pino on
    // purpose, without the app's REDACT_PATHS: the request line holds no personal data, and the
    // error cases check the raw line itself.
    const logger = pino({ level: 'info' }, { write: (line: string) => rawLogs.push(line) });
    app = createApiApp({ ...container, logger }).app;
  });

  afterAll(async () => {
    await container?.close();
    await database?.close();
  });

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: WEB_ORIGIN, ...headers },
      body: JSON.stringify(body),
    });
  }

  /** A new user, so each test reads only its own audit rows. */
  async function newUser(): Promise<{ email: string; id: string }> {
    const email = `request-id-${randomUUID()}@example.com`;
    const res = await post('/api/auth/sign-up/email', {
      name: 'Test User',
      email,
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    const [row] = await database.db.select({ id: user.id }).from(user).where(eq(user.email, email));
    if (!row) throw new Error('Expected the new user');
    return { email, id: row.id };
  }

  /** Requests a password reset (one `authn.password_reset.requested` row) and returns the response. */
  async function requestReset(email: string, headers: Record<string, string> = {}) {
    const res = await post(
      '/api/auth/request-password-reset',
      { email, redirectTo: '/login' },
      headers,
    );
    expect(res.status).toBe(200);
    return res;
  }

  async function resetRows(userId: string) {
    return database.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, RESET_REQUESTED), eq(auditLogs.targetId, userId)));
  }

  /** The one "HTTP request completed" line for the request with this server id. */
  function requestLine(requestId: string): { line: LogLine; raw: string } {
    const matches = rawLogs.filter((raw) => {
      const line = JSON.parse(raw) as LogLine;
      return line.msg === 'HTTP request completed' && line.requestId === requestId;
    });
    expect(matches).toHaveLength(1);
    const raw = matches[0] as string;
    return { line: JSON.parse(raw) as LogLine, raw };
  }

  function serverId(res: Response): string {
    const id = res.headers.get('x-request-id');
    if (!id) throw new Error('Expected an x-request-id response header');
    expect(isUuidV7(id)).toBe(true);
    return id;
  }

  describe('happy paths', () => {
    it('without an incoming id, uses one generated id for the header, the audit row and the log line', async () => {
      const { email, id } = await newUser();

      const res = await requestReset(email);
      const requestId = serverId(res);

      const rows = await resetRows(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.requestId).toBe(requestId);
      const { line } = requestLine(requestId);
      expect(line).not.toHaveProperty('clientRequestId');
    });

    it('puts the same generated id in the error envelope and the header', async () => {
      const res = await app.request('/api/v1/does-not-exist');

      expect(res.status).toBe(404);
      const body = ApiErrorEnvelopeSchema.parse(await res.json());
      expect(body.error.requestId).toBe(serverId(res));
    });
  });

  describe('edge cases', () => {
    it('keeps a valid incoming id as clientRequestId in the log line, never in the audit row', async () => {
      const { email, id } = await newUser();

      const res = await requestReset(email, { 'x-request-id': 'attacker-chosen-id' });
      const requestId = serverId(res);

      expect(requestId).not.toBe('attacker-chosen-id');
      const rows = await resetRows(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.requestId).toBe(requestId);
      const { line } = requestLine(requestId);
      expect(line.clientRequestId).toBe('attacker-chosen-id');
      const reused = await database.db
        .select({ id: auditLogs.id })
        .from(auditLogs)
        .where(eq(auditLogs.requestId, 'attacker-chosen-id'));
      expect(reused).toHaveLength(0);
    });

    it('keeps the valid incoming id out of the error envelope too', async () => {
      const res = await app.request('/api/v1/does-not-exist', {
        headers: { 'x-request-id': 'attacker-chosen-id' },
      });

      const body = ApiErrorEnvelopeSchema.parse(await res.json());
      expect(body.error.requestId).toBe(serverId(res));
      expect(body.error.requestId).not.toBe('attacker-chosen-id');
    });

    it('gives two requests with the same incoming id different request ids in their audit rows', async () => {
      const first = await newUser();
      const second = await newUser();
      const shared = { 'x-request-id': 'shared-client-id-0001' };

      const firstId = serverId(await requestReset(first.email, shared));
      const secondId = serverId(await requestReset(second.email, shared));

      expect(firstId).not.toBe(secondId);
      const rows = await database.db
        .select({ requestId: auditLogs.requestId })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, RESET_REQUESTED),
            inArray(auditLogs.targetId, [first.id, second.id]),
          ),
        );
      expect(rows.map((row) => row.requestId).sort()).toEqual([firstId, secondId].sort());
    });
  });

  describe('error cases', () => {
    it.each([
      ['over-long (65 characters)', 'a'.repeat(65)],
      ['too short (7 characters)', 'abcdefg'],
      ['with characters outside [A-Za-z0-9_-]', 'bad id!<script>'],
    ])('ignores a %s incoming id and never logs it raw', async (_label, incoming) => {
      const res = await app.request('/api/v1/does-not-exist', {
        headers: { 'x-request-id': incoming },
      });

      const requestId = serverId(res);
      const { line, raw } = requestLine(requestId);
      expect(line).not.toHaveProperty('clientRequestId');
      expect(raw).not.toContain(incoming);
    });
  });
});
