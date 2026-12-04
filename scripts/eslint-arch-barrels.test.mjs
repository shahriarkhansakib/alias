// Checks the rule in packages/config/eslint-arch.mjs that code in apps/api/src outside modules/
// (composition root, app.ts, server.ts, scripts, tests) imports a module only through its
// index.ts barrel. Lints source text at virtual paths with the repository's ESLint config.
// Uses Vitest globals (see scripts/vitest.config.mjs).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: ROOT });

/** Rule ids reported for `code` linted as if it lived at `relativePath`. */
async function restrictedImports(relativePath, code) {
  const [result] = await eslint.lintText(code, { filePath: path.join(ROOT, relativePath) });
  return result.messages
    .filter((message) => message.ruleId === 'no-restricted-imports')
    .map((message) => message.message);
}

describe('eslint-arch barrel-only imports outside modules/', () => {
  describe('happy paths', () => {
    it('allows the composition root to import a module barrel', async () => {
      const messages = await restrictedImports(
        'apps/api/src/composition/container.ts',
        "import { createAuthzInfrastructure } from '../modules/authz/index.js';\n",
      );
      expect(messages).toEqual([]);
    });
  });

  describe('edge cases', () => {
    it('lets the Drizzle schema aggregator import module schema files', async () => {
      const messages = await restrictedImports(
        'apps/api/src/db/schema.ts',
        "export { user } from '../modules/authn/infrastructure/schema.js';\n",
      );
      expect(messages).toEqual([]);
    });

    it('leaves imports inside a module to the per-layer rules', async () => {
      const messages = await restrictedImports(
        'apps/api/src/modules/authz/index.ts',
        "import { createDrizzleAuthorizationRepository } from './infrastructure/authorization-repository.js';\n",
      );
      expect(messages).toEqual([]);
    });
  });

  describe('error cases', () => {
    it.each([
      [
        'apps/api/src/scripts/bootstrap-admin.ts',
        '../modules/authn/infrastructure/user-lookup-repository.js',
      ],
      [
        'apps/api/src/composition/container.ts',
        '../modules/authz/application/authorization-engine.js',
      ],
      ['apps/api/src/app.ts', './modules/platform-admin/http/routes.js'],
      ['apps/api/src/test/example.integration.test.ts', '../modules/authz/domain/policies.js'],
    ])('rejects %s importing %s', async (file, specifier) => {
      const messages = await restrictedImports(
        file,
        `import * as internals from '${specifier}';\n`,
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatch(/only through its index\.ts barrel/);
    });
  });
});
