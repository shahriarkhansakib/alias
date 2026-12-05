import { describe, expect, it } from 'vitest';
import { redactSensitivePath, requestLogFields } from './request-log.js';

const TOKEN = 'Xr7qT2mZpL9vB4nK8sW1yC6d';

function fields(path: string) {
  return requestLogFields({
    requestId: 'req-12345678',
    method: 'GET',
    path,
    status: 302,
    durationMs: 4,
  });
}

describe('request log path redaction', () => {
  describe('happy paths', () => {
    it('leaves an ordinary path unchanged', () => {
      expect(redactSensitivePath('/api/v1/me')).toBe('/api/v1/me');
      expect(redactSensitivePath('/api/auth/sign-in/email')).toBe('/api/auth/sign-in/email');
    });

    it('keeps every other request field as given', () => {
      expect(fields('/health')).toEqual({
        requestId: 'req-12345678',
        method: 'GET',
        path: '/health',
        status: 302,
        durationMs: 4,
      });
    });

    it('keeps a clientRequestId when one is given', () => {
      const logged = requestLogFields({
        requestId: 'req-12345678',
        clientRequestId: 'client-id-0001',
        method: 'GET',
        path: '/health',
        status: 200,
        durationMs: 1,
      });

      expect(logged.clientRequestId).toBe('client-id-0001');
    });
  });

  describe('edge cases', () => {
    it('leaves out the clientRequestId key when none was sent', () => {
      expect(fields('/health')).not.toHaveProperty('clientRequestId');
      const logged = requestLogFields({
        requestId: 'req-12345678',
        clientRequestId: null,
        method: 'GET',
        path: '/health',
        status: 200,
        durationMs: 1,
      });
      expect(logged).not.toHaveProperty('clientRequestId');
    });

    it('leaves the reset-password body route unchanged (no token in the path)', () => {
      expect(redactSensitivePath('/api/auth/reset-password')).toBe('/api/auth/reset-password');
    });

    it('leaves the reset-password route with only a trailing slash unchanged', () => {
      expect(redactSensitivePath('/api/auth/reset-password/')).toBe('/api/auth/reset-password/');
    });

    it('does not touch a similar path outside /api/auth', () => {
      expect(redactSensitivePath(`/reset-password/${TOKEN}`)).toBe(`/reset-password/${TOKEN}`);
    });
  });

  describe('error cases', () => {
    it('redacts the token of a reset-password link', () => {
      expect(redactSensitivePath(`/api/auth/reset-password/${TOKEN}`)).toBe(
        '/api/auth/reset-password/[redacted]',
      );
    });

    it('keeps the token out of the whole logged object', () => {
      const logged = fields(`/api/auth/reset-password/${TOKEN}`);

      expect(logged.path).toBe('/api/auth/reset-password/[redacted]');
      expect(JSON.stringify(logged)).not.toContain(TOKEN);
    });
  });
});
