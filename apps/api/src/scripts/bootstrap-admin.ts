import { createContainer } from '../composition/container.js';
import { describeDatabaseError } from '../db/connection-error.js';
import { loadEnv } from '../shared/env.js';

function parseEmailArgument(argv: string[]): string {
  const args = argv.filter((arg) => arg !== '--');
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--email') {
      const value = args[index + 1];
      if (value && !value.startsWith('--')) {
        return value;
      }
    } else if (token?.startsWith('--email=')) {
      return token.slice('--email='.length);
    }
  }
  throw new Error('Usage: pnpm bootstrap:admin -- --email <verified-user-email>');
}

async function main() {
  const email = parseEmailArgument(process.argv.slice(2));
  const env = loadEnv();
  const container = createContainer(env);

  try {
    const result = await container.platformAdmin.bootstrapSuperAdmin(email);
    console.log(JSON.stringify(result));
  } finally {
    await container.close();
  }
}

main().catch((error) => {
  console.error(
    `Super admin bootstrap failed: ${describeDatabaseError(error, process.env.DATABASE_URL)}`,
  );
  process.exit(1);
});
