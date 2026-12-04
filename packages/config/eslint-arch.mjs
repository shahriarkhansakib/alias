import tseslint from 'typescript-eslint';

/**
 * Every module under apps/api/src/modules/. Add a new module here so the boundary rules below
 * cover it. `authn` is the foundation: it may import no other module.
 */
export const MODULES = ['authn', 'authz', 'platform-admin'];

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Regex alternation group matching any of the given module names, e.g. `(?:authn|authz)`. */
const anyOf = (names) => `(?:${names.map(escapeRegex).join('|')})`;

const MODULE_NAMES = anyOf(MODULES);
const NON_AUTHN_MODULES = MODULES.filter((name) => name !== 'authn');

const crossModuleInternalPatterns = [
  {
    regex: `^(?:\\.\\./){2,}${MODULE_NAMES}/(?:domain|application|infrastructure|http)(?:/|$)`,
    message: 'Cross-module imports must go through the target module index.ts barrel.',
  },
];

const authnForbiddenCrossModulePatterns = [
  {
    regex: `(?:^|/)${anyOf(NON_AUTHN_MODULES)}(?:/|$)`,
    message: `modules/authn must never import ${NON_AUTHN_MODULES.map((name) => `modules/${name}`).join(' or ')}.`,
  },
];

/** Libraries no pure code may import: HTTP, ORM, DB driver, auth SDK, mail transport, logger. */
const SERVER_LIBRARIES_REGEX =
  '^(?:hono|@hono|@scalar|drizzle-orm|pg|better-auth|@better-auth|nodemailer|pino)(?:/|$)';
const SHARED_ADAPTERS_REGEX = '(?:^|/)shared/(?:http|email)(?:/|$)';
const DB_REGEX = '(?:^|/)db(?:/|$)';

const domainForbiddenPatterns = [
  {
    regex: SERVER_LIBRARIES_REGEX,
    message:
      'Domain layer must remain pure and cannot import HTTP, ORM, DB drivers, auth SDKs, or transport.',
  },
  {
    regex: '^(?:\\.\\./)+(?:application|infrastructure|http)(?:/|$)',
    message: 'Domain layer cannot import application, infrastructure, or http layers.',
  },
  {
    regex: SHARED_ADAPTERS_REGEX,
    message: 'Domain layer cannot import shared HTTP or email adapters.',
  },
  {
    regex: DB_REGEX,
    message: 'Domain layer cannot import database infrastructure.',
  },
  ...crossModuleInternalPatterns,
];

const applicationForbiddenPatterns = [
  {
    regex: SERVER_LIBRARIES_REGEX,
    message: 'Application layer cannot import HTTP, ORM, DB drivers, auth SDKs, or transport.',
  },
  {
    regex: '^(?:\\.\\./)+(?:infrastructure|http)(?:/|$)',
    message: 'Application layer cannot import infrastructure or http layers.',
  },
  {
    regex: SHARED_ADAPTERS_REGEX,
    message: 'Application layer cannot import shared HTTP or email adapters.',
  },
  {
    regex: DB_REGEX,
    message: 'Application layer cannot import database infrastructure.',
  },
  ...crossModuleInternalPatterns,
];

/**
 * shared/audit.ts and shared/unit-of-work.ts are imported by every application layer, so they
 * must be at least as pure: the same bans, plus no module at all.
 */
const sharedKernelForbiddenPatterns = [
  {
    regex: SERVER_LIBRARIES_REGEX,
    message: 'The shared kernel cannot import HTTP, ORM, DB drivers, auth SDKs, or transport.',
  },
  {
    // The kernel lives in shared/, so the adapters are also reachable as ./http and ./email.
    regex: '(?:(?:^|/)shared/|^\\./)(?:http|email)(?:/|$)',
    message: 'The shared kernel cannot import shared HTTP or email adapters.',
  },
  {
    regex: DB_REGEX,
    message: 'The shared kernel cannot import database infrastructure.',
  },
  {
    regex: '(?:^|/)modules(?:/|$)',
    message: 'The shared kernel cannot import any module.',
  },
];

/**
 * Code in apps/api/src outside modules/ (composition root, app.ts, server.ts, scripts, tests)
 * reaches a module only through its index.ts barrel.
 */
const outsideModulesForbiddenPatterns = [
  {
    regex: `(?:^|/)modules/${MODULE_NAMES}/(?:domain|application|infrastructure|http)(?:/|$)`,
    message:
      'Code outside src/modules/ must import a module only through its index.ts barrel (modules/<name>/index.js).',
  },
];

/**
 * Shared tables owned by no module, defined in src/db/. Listed by name, not by glob, so that
 * scripts such as db/reset-schema.ts stay under the barrel-only rule. Add new table files here.
 */
export const DB_TABLE_FILES = ['apps/api/src/db/audit-log-schema.ts'];

/**
 * DB_TABLE_FILES may import a module's infrastructure/schema.ts for foreign keys, and nothing
 * else from a module.
 */
const dbTableForbiddenPatterns = [
  {
    // Allow-only: any module path except <module>/infrastructure/schema(.js|.ts), barrel included.
    regex: `(?:^|/)modules/${MODULE_NAMES}(?:$|/(?!infrastructure/schema(?:\\.js|\\.ts)?$))`,
    message:
      'src/db/ table files may only import a module infrastructure/schema.ts for SQL FK DDL.',
  },
  {
    // db/schema.ts re-exports the table files and db/client.ts imports db/schema.ts: a cycle.
    regex: '^\\./(?:client|schema)(?:\\.js|\\.ts)?$',
    message: 'src/db/ table files cannot import db/client.ts or db/schema.ts (import cycle).',
  },
];

const schemaForbiddenPatterns = [
  {
    regex: `^(?:\\.\\./){2,}${MODULE_NAMES}/(?:domain|application|http)(?:/|$)`,
    message:
      'Drizzle schema files may only import another module infrastructure/schema.ts for SQL FK DDL.',
  },
  {
    regex: `^(?:\\.\\./){2,}${MODULE_NAMES}/infrastructure/(?!schema(?:\\.js|\\.ts)?$)`,
    message: 'Drizzle schema files may only import schema.ts from another module infrastructure.',
  },
];

/**
 * Lean ESLint architectural boundary configuration.
 * Contains ONLY no-restricted-imports rules; all general linting/formatting is handled by Biome.
 */
export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      'apps/api/drizzle/**',
    ],
  },
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@alias/api',
              message: 'apps/web cannot import backend packages.',
            },
            {
              name: 'drizzle-orm',
              message: 'apps/web cannot import drizzle-orm.',
            },
            {
              name: 'pg',
              message: 'apps/web cannot import pg.',
            },
            {
              name: 'better-auth',
              message:
                'apps/web cannot import server better-auth; use better-auth/react or better-auth/client/plugins.',
            },
            {
              name: 'hono',
              message: 'apps/web cannot import hono.',
            },
            {
              name: 'nodemailer',
              message: 'apps/web cannot import nodemailer.',
            },
            {
              name: 'pino',
              message: 'apps/web cannot import pino.',
            },
          ],
          patterns: [
            {
              regex:
                '^(?:@alias/api/|drizzle-orm/|pg/|hono/|@hono/|@better-auth/|@scalar/|nodemailer/|pino/)',
              message: 'apps/web cannot import backend packages or server libraries.',
            },
            {
              regex: '^better-auth/(?!react$|client/plugins$)',
              message: 'apps/web may only import better-auth/react or better-auth/client/plugins.',
            },
            {
              regex: 'apps/api',
              message: 'apps/web cannot import files from apps/api.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/contracts/**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!zod(?:/|$)|\\.{1,2}/).+',
              message:
                'packages/contracts is pure Zod-only and cannot import frameworks, ORMs, or external libraries.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: [
      'apps/api/src/modules/**',
      // The Drizzle schema aggregator re-exports every module's tables for drizzle-kit.
      'apps/api/src/db/schema.ts',
      // Shared table files: their own rule below.
      ...DB_TABLE_FILES,
      // The shared kernel: its own, stricter rule below.
      'apps/api/src/shared/audit.ts',
      'apps/api/src/shared/unit-of-work.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', { patterns: outsideModulesForbiddenPatterns }],
    },
  },
  {
    files: DB_TABLE_FILES,
    rules: {
      'no-restricted-imports': ['error', { patterns: dbTableForbiddenPatterns }],
    },
  },
  {
    files: ['apps/api/src/shared/audit.ts', 'apps/api/src/shared/unit-of-work.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: sharedKernelForbiddenPatterns }],
    },
  },
  {
    files: ['apps/api/src/modules/*/domain/**/*.ts'],
    ignores: ['apps/api/src/modules/authn/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: domainForbiddenPatterns }],
    },
  },
  {
    files: ['apps/api/src/modules/*/application/**/*.ts'],
    ignores: ['apps/api/src/modules/authn/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: applicationForbiddenPatterns }],
    },
  },
  {
    files: ['apps/api/src/modules/*/{http,infrastructure}/**/*.ts'],
    ignores: ['apps/api/src/modules/*/infrastructure/schema.ts', 'apps/api/src/modules/authn/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: crossModuleInternalPatterns }],
    },
  },
  {
    files: ['apps/api/src/modules/*/infrastructure/schema.ts'],
    ignores: ['apps/api/src/modules/authn/**'],
    rules: {
      'no-restricted-imports': ['error', { patterns: schemaForbiddenPatterns }],
    },
  },
  {
    files: ['apps/api/src/modules/authn/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...domainForbiddenPatterns, ...authnForbiddenCrossModulePatterns] },
      ],
    },
  },
  {
    files: ['apps/api/src/modules/authn/application/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...applicationForbiddenPatterns, ...authnForbiddenCrossModulePatterns] },
      ],
    },
  },
  {
    files: ['apps/api/src/modules/authn/{http,infrastructure}/**/*.ts'],
    ignores: ['apps/api/src/modules/authn/infrastructure/schema.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...crossModuleInternalPatterns, ...authnForbiddenCrossModulePatterns] },
      ],
    },
  },
  {
    files: ['apps/api/src/modules/authn/infrastructure/schema.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...schemaForbiddenPatterns, ...authnForbiddenCrossModulePatterns] },
      ],
    },
  },
  {
    files: ['apps/api/src/modules/authn/index.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: authnForbiddenCrossModulePatterns }],
    },
  },
];
