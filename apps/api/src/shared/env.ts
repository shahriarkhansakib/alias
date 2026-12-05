import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

function findRootEnvPath(startDir: string): string | null {
  let current = startDir;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, '.env');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  });

const booleanFlagSchema = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0', ''])])
  .optional()
  .transform((value) => {
    if (typeof value === 'boolean') {
      return value;
    }
    if (value === 'true' || value === '1') {
      return true;
    }
    if (value === 'false' || value === '0') {
      return false;
    }
    return undefined;
  });

/** The `scheme://host[:port]` origin of an http(s) URL, or null if it is not one. */
function toHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    API_HOST: z.string().min(1).default('0.0.0.0'),
    DATABASE_URL: z
      .string('Missing: set it to your Postgres connection URL')
      .min(1, 'Missing: set it to your Postgres connection URL'),
    BETTER_AUTH_SECRET: z
      .string('Missing: set it to a random string of at least 32 characters')
      .min(32, 'Too short: use a random string of at least 32 characters'),
    // No defaults here: production must set these three (see requireProductionOrigins); other
    // environments fall back to LOCAL_WEB_ORIGIN in toAppEnvConfig.
    BETTER_AUTH_URL: optionalNonEmptyString.pipe(z.url().optional()),
    WEB_ORIGIN: optionalNonEmptyString.pipe(z.url().optional()),
    TRUSTED_ORIGINS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) {
          return undefined;
        }
        const origins: string[] = [];
        let invalid = false;
        const entries = value
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        for (const entry of entries) {
          if (/[*?]/.test(entry)) {
            ctx.addIssue({
              code: 'custom',
              input: entry,
              message: `Invalid entry "${entry}": wildcards are not supported; list each origin, such as https://pr-12.app.example.com`,
            });
            invalid = true;
            continue;
          }
          const origin = toHttpOrigin(entry);
          if (origin === null) {
            ctx.addIssue({
              code: 'custom',
              input: entry,
              message: `Invalid entry "${entry}": use a comma-separated list of http(s) origins, such as https://app.example.com`,
            });
            invalid = true;
            continue;
          }
          if (!origins.includes(origin)) {
            origins.push(origin);
          }
        }
        // null: already reported, and parsing fails, so requireProductionOrigins adds nothing.
        return invalid ? null : origins;
      }),
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(12025),
    SMTP_SECURE: booleanFlagSchema.transform((value) => value ?? false),
    SMTP_USER: optionalNonEmptyString,
    SMTP_PASS: optionalNonEmptyString,
    EMAIL_FROM: z.string().min(1).default('Alias <no-reply@alias.local>'),
    GOOGLE_CLIENT_ID: optionalNonEmptyString,
    GOOGLE_CLIENT_SECRET: optionalNonEmptyString,
    AUTH_RATE_LIMIT_ENABLED: booleanFlagSchema,
    // Shared with the web app's proxy; proves a request's x-alias-client-ip comes from it.
    // Required in production (requireProductionProxySecret). Messages never include the value.
    API_PROXY_SECRET: optionalNonEmptyString.pipe(
      z.string().min(32, 'Too short: use a random string of at least 32 characters').optional(),
    ),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
  })
  // `when` runs this even when another variable failed, so the report lists every problem at once.
  .superRefine(requireProductionOrigins, { when: () => true })
  .superRefine(requireProductionProxySecret, { when: () => true });

/** Where the web app runs locally; the default for the three origin variables outside production. */
export const LOCAL_WEB_ORIGIN = 'http://localhost:3000';

/**
 * In production, `WEB_ORIGIN`, `BETTER_AUTH_URL` and `TRUSTED_ORIGINS` must be set explicitly and
 * use https: a localhost default there starts the API, then fails every sign-in and state-changing
 * request with 403, which is hard to diagnose on a first deploy.
 */
function requireProductionOrigins(
  data: {
    NODE_ENV?: unknown;
    BETTER_AUTH_URL?: unknown;
    WEB_ORIGIN?: unknown;
    TRUSTED_ORIGINS?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.NODE_ENV !== 'production') {
    return;
  }
  for (const key of ['WEB_ORIGIN', 'BETTER_AUTH_URL'] as const) {
    const value = data[key];
    if (value === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: 'Missing: required in production; set it to an https URL',
      });
    } else if (typeof value === 'string' && isHttpOnlyUrl(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `Not https: "${value}"; production requires an https URL`,
      });
    }
  }
  const trusted = data.TRUSTED_ORIGINS;
  if (trusted === null) {
    return; // An invalid entry was already reported.
  }
  if (trusted === undefined || (Array.isArray(trusted) && trusted.length === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['TRUSTED_ORIGINS'],
      message: 'Missing: required in production; list every deployed web origin (https)',
    });
  } else if (Array.isArray(trusted)) {
    for (const origin of trusted) {
      if (typeof origin === 'string' && isHttpOnlyUrl(origin)) {
        ctx.addIssue({
          code: 'custom',
          path: ['TRUSTED_ORIGINS'],
          message: `Not https: "${origin}"; production requires https origins`,
        });
      }
    }
  }
}

/**
 * In production, `API_PROXY_SECRET` must be set: without it the API cannot tell the web proxy from
 * a direct caller, so it never learns the visitor's IP and rate limits share Vercel's buckets.
 */
function requireProductionProxySecret(
  data: { NODE_ENV?: unknown; API_PROXY_SECRET?: unknown },
  ctx: z.RefinementCtx,
): void {
  if (data.NODE_ENV === 'production' && data.API_PROXY_SECRET === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['API_PROXY_SECRET'],
      message:
        'Missing: required in production; set the same random string (at least 32 characters) on the API and the web app',
    });
  }
}

/**
 * True for a parseable URL that is not https. An unparseable value is false: Zod has already
 * reported it as invalid, so it is not reported twice.
 */
function isHttpOnlyUrl(value: string): boolean {
  try {
    return new URL(value).protocol !== 'https:';
  } catch {
    return false;
  }
}

export interface AppEnvConfig {
  nodeEnv: 'development' | 'test' | 'production';
  apiPort: number;
  apiHost: string;
  databaseUrl: string;
  betterAuthSecret: string;
  betterAuthUrl: string;
  webOrigin: string;
  /**
   * Normalised `scheme://host[:port]` origins, without duplicates; never empty. Always includes
   * `webOrigin`.
   */
  trustedOrigins: string[];
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPass?: string;
  emailFrom: string;
  googleClientId?: string;
  googleClientSecret?: string;
  authRateLimitEnabled: boolean;
  /** `API_PROXY_SECRET`: the web proxy's shared secret. Always set in production. */
  apiProxySecret?: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
}

export const ENV_HINT =
  'Copy .env.example to .env in the repository root and fill in the values, or set the variables in your shell.';

/**
 * Turns a failed env validation into a short, readable report: one line per missing or invalid
 * variable (Zod's `prettifyError`), followed by a hint. No stack trace.
 */
export function formatEnvError(error: z.ZodError): string {
  const count = error.issues.length;
  return [
    `Invalid environment configuration (${count} ${count === 1 ? 'problem' : 'problems'}):`,
    '',
    z.prettifyError(error),
    '',
    ENV_HINT,
  ].join('\n');
}

export type ParseEnvResult = { ok: true; config: AppEnvConfig } | { ok: false; message: string };

/** Validates a set of environment variables without reading files or exiting. */
export function parseEnv(source: Record<string, string | undefined>): ParseEnvResult {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    return { ok: false, message: formatEnvError(result.error) };
  }
  return { ok: true, config: toAppEnvConfig(result.data) };
}

/**
 * Loads the root `.env` (without overriding variables already set), validates the environment
 * and returns the config. On invalid configuration it prints the report to stderr and exits
 * with code 1.
 */
export function loadEnv(overrides?: Partial<NodeJS.ProcessEnv>): AppEnvConfig {
  const rootEnvPath = findRootEnvPath(import.meta.dirname);
  if (rootEnvPath) {
    dotenv.config({ path: rootEnvPath, override: false, quiet: true });
  }

  const result = parseEnv({
    ...process.env,
    ...overrides,
  });
  if (!result.ok) {
    process.stderr.write(`${result.message}\n`);
    process.exit(1);
  }
  return result.config;
}

function toAppEnvConfig(parsed: z.output<typeof EnvSchema>): AppEnvConfig {
  // Production cannot reach the fallbacks: requireProductionOrigins rejects missing values.
  const webOrigin = new URL(parsed.WEB_ORIGIN ?? LOCAL_WEB_ORIGIN).origin;
  // The web app's own origin is trusted by definition.
  const trustedOrigins = [...(parsed.TRUSTED_ORIGINS ?? [LOCAL_WEB_ORIGIN])];
  if (!trustedOrigins.includes(webOrigin)) {
    trustedOrigins.push(webOrigin);
  }

  return {
    nodeEnv: parsed.NODE_ENV,
    apiPort: parsed.API_PORT,
    apiHost: parsed.API_HOST,
    databaseUrl: parsed.DATABASE_URL,
    betterAuthSecret: parsed.BETTER_AUTH_SECRET,
    betterAuthUrl: parsed.BETTER_AUTH_URL ?? LOCAL_WEB_ORIGIN,
    webOrigin,
    trustedOrigins,
    smtpHost: parsed.SMTP_HOST,
    smtpPort: parsed.SMTP_PORT,
    smtpSecure: parsed.SMTP_SECURE,
    smtpUser: parsed.SMTP_USER,
    smtpPass: parsed.SMTP_PASS,
    emailFrom: parsed.EMAIL_FROM,
    googleClientId: parsed.GOOGLE_CLIENT_ID,
    googleClientSecret: parsed.GOOGLE_CLIENT_SECRET,
    authRateLimitEnabled: parsed.AUTH_RATE_LIMIT_ENABLED ?? parsed.NODE_ENV === 'production',
    apiProxySecret: parsed.API_PROXY_SECRET,
    logLevel: parsed.LOG_LEVEL,
  };
}
