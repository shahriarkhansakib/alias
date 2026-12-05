import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Unit tests only (pure server-side helpers such as `lib/proxy-headers.ts`). Browser flows are
// Playwright's, in `e2e/`.
export default defineConfig({
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, 'src') },
  },
  test: {
    name: 'unit',
    environment: 'node',
    include: ['src/**/*.unit.test.ts'],
  },
});
