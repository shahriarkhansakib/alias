// Checks the rules in packages/config/eslint-arch.mjs for the shared kernel
// (apps/api/src/shared/audit.ts and shared/unit-of-work.ts) and for shared table files in
// apps/api/src/db/ (db/audit-log-schema.ts). Lints source text at virtual paths with the
// repository's ESLint config. Uses Vitest globals (see scripts/vitest.config.mjs).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: ROOT });

const SHARED_KERNEL = ['apps/api/src/shared/audit.ts', 'apps/api/src/shared/unit-of-work.ts'];

/** Messages of no-restricted-imports for `code` linted as if it lived at `relativePath`. */
async function restrictedImports(relativePath, code) {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, relativePath) });
  return result.messages
    .filter((message) => message.ruleId === 'no-restricted-imports')
    .map((message) => message.message);
}

describe('eslint-arch shared kernel and db table files', () => {
  describe('happy paths', () => {
    it('lets shared/audit.ts import the unit-of-work types', async () => {
      const messages = await restrictedImports(
        'apps/api/src/shared/audit.ts',
        "import type { TransactionContext } from './unit-of-work.js';\n",
      );
      expect(messages).toEqual([]);
    });

    it('lets the db audit adapter import the shared kernel and db files', async () => {
      const messages = await restrictedImports(
        'apps/api/src/db/audit-log-repository.ts',
        "import type { AuditLogPort } from '../shared/audit.js';\nimport { auditLogs } from './audit-log-schema.js';\n",
      );
      expect(messages).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it('lets db/audit-log-schema.ts import a module schema for its foreign key', async () => {
      const messages = await restrictedImports(
        'apps/api/src/db/audit-log-schema.ts',
        "import { user } from '../modules/authn/infrastructure/schema.js';\n",
      );
      expect(messages).toEqual([]);
    });

    it('lets the shared kernel import other pure shared files', async () => {
      const messages = await restrictedImports(
        'apps/api/src/shared/audit.ts',
        "import { ConflictError } from './errors.js';\n",
      );
      expect(messages).toEqual([]);
    });
  });

  describe('error cases', () => {
    const forbidden = [
      ['../modules/authz/index.js', /cannot import any module/],
      ['../modules/authn/infrastructure/schema.js', /cannot import any module/],
      ['../db/client.js', /cannot import database infrastructure/],
      ['./http/openapi.js', /cannot import shared HTTP or email adapters/],
      ['drizzle-orm', /cannot import HTTP, ORM/],
      ['pg', /cannot import HTTP, ORM/],
      ['hono', /cannot import HTTP, ORM/],
      ['better-auth', /cannot import HTTP, ORM/],
    ];
    const cases = SHARED_KERNEL.flatMap((file) =>
      forbidden.map(([specifier, message]) => [file, specifier, message]),
    );

    it.each(cases)('rejects %s importing %s', async (file, specifier, expected) => {
      const messages = await restrictedImports(
        file,
        `import * as forbidden from '${specifier}';\n`,
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(expected);
    });

    it.each([
      ['../modules/authn/infrastructure/user-lookup-repository.js', /may only import a module/],
      ['../modules/authn/domain/types.js', /may only import a module/],
      ['../modules/authn/index.js', /may only import a module/],
      ['./schema.js', /import cycle/],
      ['./client.js', /import cycle/],
    ])('rejects db/audit-log-schema.ts importing %s', async (specifier, expected) => {
      const messages = await restrictedImports(
        'apps/api/src/db/audit-log-schema.ts',
        `import * as forbidden from '${specifier}';\n`,
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(expected);
    });

    it('keeps other db files, such as db/reset-schema.ts, under the barrel-only rule', async () => {
      const allowed = await restrictedImports(
        'apps/api/src/db/reset-schema.ts',
        "import { createDatabase } from './client.js';\n",
      );
      const rejected = await restrictedImports(
        'apps/api/src/db/reset-schema.ts',
        "import { user } from '../modules/authn/infrastructure/schema.js';\n",
      );
      expect(allowed).toEqual([]);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatch(/only through its index\.ts barrel/);
    });
  });
});
