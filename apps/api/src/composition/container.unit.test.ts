import { HealthUnavailableResponseSchema } from '@alias/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../app.js';
import * as authnBarrel from '../modules/authn/index.js';
import * as authzBarrel from '../modules/authz/index.js';
import type { AuditLogPort } from '../shared/audit.js';
import { type AppEnvConfig, parseEnv } from '../shared/env.js';
import { isUuidV7 } from '../shared/id.js';
import type { MailerPort } from '../shared/ports.js';
import { type AppContainer, createContainer } from './container.js';

// Wrap the module factories in spies that still call the real code, so the tests can see what
// the container passes in without replacing anything.
vi.mock('../modules/authn/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modules/authn/index.js')>();
  return { ...actual, createAuthnInfrastructure: vi.fn(actual.createAuthnInfrastructure) };
});
vi.mock('../modules/authz/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modules/authz/index.js')>();
  return { ...actual, createAuthzInfrastructure: vi.fn(actual.createAuthzInfrastructure) };
});

/** Nothing listens on port 1, so every query fails with ECONNREFUSED. */
const UNREACHABLE_DATABASE_URL = 'postgresql://alias:alias@127.0.0.1:1/alias';

function testEnv(overrides: Record<string, string> = {}): AppEnvConfig {
  const result = parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: UNREACHABLE_DATABASE_URL,
    BETTER_AUTH_SECRET: 'a-test-secret-that-is-at-least-32-characters-long',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
  if (!result.ok) throw new Error(result.message);
  return result.config;
}

const noopMailer: MailerPort = {
  async sendEmail() {},
};

const containers: AppContainer[] = [];
function build(...args: Parameters<typeof createContainer>): AppContainer {
  const container = createContainer(...args);
  containers.push(container);
  return container;
}

afterEach(async () => {
  await Promise.all(containers.splice(0).map((container) => container.close()));
  vi.mocked(authnBarrel.createAuthnInfrastructure).mockClear();
  vi.mocked(authzBarrel.createAuthzInfrastructure).mockClear();
});

describe('createContainer', () => {
  describe('happy paths', () => {
    it('builds every part of the container from a valid env', () => {
      const env = testEnv();
      const container = build(env);

      expect(container.env).toBe(env);
      expect(container.logger.level).toBe('silent');
      expect(container.database).not.toHaveProperty('db');
      expect(typeof container.database.ping).toBe('function');
      expect(typeof container.database.unitOfWork.runInTransaction).toBe('function');
      expect(typeof container.mailer.sendEmail).toBe('function');
      expect(typeof container.auditLog.append).toBe('function');
      expect(typeof container.authn.handleAuthRequest).toBe('function');
      expect(container.authz.authorizationEngine).toBeDefined();
      expect(Object.keys(container.platformAdmin).sort()).toEqual([
        'bootstrapSuperAdmin',
        'getPlatformStatus',
        'listPlatformAdmins',
        'provisionPlatformAdmin',
        'updatePlatformSecuritySettings',
      ]);
    });

    it('takes rate limiting and the platform 2FA default from the env', () => {
      build(testEnv({ AUTH_RATE_LIMIT_ENABLED: 'true' }));

      expect(authnBarrel.createAuthnInfrastructure).toHaveBeenCalledWith(
        expect.objectContaining({ rateLimitEnabled: true }),
      );
      expect(authzBarrel.createAuthzInfrastructure).toHaveBeenCalledWith(expect.anything(), {
        defaultRequirePlatformMfa: true,
      });
    });
  });

  describe('edge cases', () => {
    it('gives the override mailer to authn, which sends the auth emails', () => {
      const container = build(testEnv(), { mailer: noopMailer });

      expect(container.mailer).toBe(noopMailer);
      expect(authnBarrel.createAuthnInfrastructure).toHaveBeenCalledWith(
        expect.objectContaining({ mailer: noopMailer }),
      );
    });

    it('exposes the override audit log as the one the use cases get', () => {
      const auditLog: AuditLogPort = { async append() {} };
      const container = build(testEnv(), { auditLog });

      expect(container.auditLog).toBe(auditLog);
    });

    it('lets the rateLimitEnabled override win over the env', () => {
      build(testEnv({ AUTH_RATE_LIMIT_ENABLED: 'true' }), { rateLimitEnabled: false });

      expect(authnBarrel.createAuthnInfrastructure).toHaveBeenCalledWith(
        expect.objectContaining({ rateLimitEnabled: false }),
      );
    });

    it('turns the platform 2FA default off in development unless overridden', () => {
      build(testEnv({ NODE_ENV: 'development' }));
      build(testEnv({ NODE_ENV: 'development' }), { defaultRequirePlatformMfa: true });

      expect(vi.mocked(authzBarrel.createAuthzInfrastructure).mock.calls.map((c) => c[1])).toEqual([
        { defaultRequirePlatformMfa: false },
        { defaultRequirePlatformMfa: true },
      ]);
    });

    it('ends the pool on close() and is safe to call twice', async () => {
      const container = createContainer(testEnv());

      await container.close();
      await expect(container.close()).resolves.toBeUndefined();
      await expect(container.database.ping()).rejects.toThrow();
    });
  });

  describe('error cases', () => {
    it('still builds with an unreachable DATABASE_URL, because the pool is lazy', () => {
      expect(() => build(testEnv())).not.toThrow();
    });

    it('answers GET /health with 503 and the unavailable body when the database is unreachable', async () => {
      const { app } = createApiApp(build(testEnv()));

      const res = await app.request('/health', {
        headers: { 'x-request-id': 'health-check-req-1' },
      });

      expect(res.status).toBe(503);
      // The server's own id, never the caller's (#24).
      const requestId = res.headers.get('x-request-id');
      expect(requestId && isUuidV7(requestId)).toBe(true);
      const body = HealthUnavailableResponseSchema.parse(await res.json());
      expect(body).toMatchObject({
        status: 'unavailable',
        service: 'alias-api',
        database: 'disconnected',
      });
    });
  });
});
