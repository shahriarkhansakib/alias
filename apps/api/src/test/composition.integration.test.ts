import {
  HealthOkResponseSchema,
  HealthResponseSchema,
  HealthUnavailableResponseSchema,
} from '@alias/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../app.js';
import { type AppContainer, createContainer } from '../composition/container.js';
import { resetLocalDatabase } from '../db/reset-schema.js';
import { user } from '../db/schema.js';
import { loadEnv } from '../shared/env.js';
import { generateId, isUuidV7 } from '../shared/id.js';
import type { EmailMessage, MailerPort } from '../shared/ports.js';
import { openTestDatabase, type TestDatabase } from './database.js';

const TRUSTED_ORIGIN = 'http://localhost:3000';

describe('composition root against PostgreSQL', () => {
  const env = loadEnv({
    NODE_ENV: 'test',
    BETTER_AUTH_URL: TRUSTED_ORIGIN,
    WEB_ORIGIN: TRUSTED_ORIGIN,
    TRUSTED_ORIGINS: TRUSTED_ORIGIN,
    AUTH_RATE_LIMIT_ENABLED: 'false',
    LOG_LEVEL: 'silent',
  });

  const sentEmails: EmailMessage[] = [];
  const captureMailer: MailerPort = {
    async sendEmail(message) {
      sentEmails.push(message);
    },
  };

  let container: AppContainer;
  let database: TestDatabase;
  let api: ReturnType<typeof createApiApp>;

  beforeAll(async () => {
    await resetLocalDatabase(env.databaseUrl);
    container = createContainer(env, { mailer: captureMailer });
    database = openTestDatabase(env);
    api = createApiApp(container);
  });

  afterAll(async () => {
    await container.close();
    await database.close();
  });

  describe('happy paths', () => {
    it('answers GET /health with 200 and the connected body', async () => {
      const res = await api.app.request('/health');

      expect(res.status).toBe(200);
      const json = await res.json();
      HealthResponseSchema.parse(json);
      const body = HealthOkResponseSchema.parse(json);
      expect(body).toMatchObject({
        status: 'ok',
        service: 'alias-api',
        database: 'connected',
      });
      expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('sends the sign-up verification email through the override mailer', async () => {
      const email = `composition-${generateId()}@example.com`;

      const res = await api.app.request('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: TRUSTED_ORIGIN },
        body: JSON.stringify({
          name: 'Composition Root',
          email,
          password: 'CompositionRoot123!',
          callbackURL: '/dashboard',
        }),
      });

      expect(res.status).toBe(200);
      const verification = sentEmails.find((message) => message.to === email);
      expect(verification?.subject).toBe('Verify your Alias email address');
      const [created] = await database.db.select().from(user).where(eq(user.email, email));
      expect(created?.emailVerified).toBe(false);
    });
  });

  describe('error cases', () => {
    it('answers GET /health with 503 and the unavailable body once the container is closed', async () => {
      const closed = createContainer(env, { mailer: captureMailer });
      const { app } = createApiApp(closed);
      await closed.close();

      const res = await app.request('/health', {
        headers: { 'x-request-id': 'closed-pool-req-1' },
      });

      expect(res.status).toBe(503);
      // The server's own id, never the caller's (#24).
      const requestId = res.headers.get('x-request-id');
      expect(requestId && isUuidV7(requestId)).toBe(true);
      const json = (await res.json()) as Record<string, unknown>;
      expect(json).not.toHaveProperty('error');
      expect(HealthUnavailableResponseSchema.parse(json)).toMatchObject({
        status: 'unavailable',
        service: 'alias-api',
        database: 'disconnected',
      });
    });
  });
});
