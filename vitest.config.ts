import { existsSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

// Durable-journal tests fsync a lot; on Linux run their temp dirs on tmpfs so a slow
// disk cannot stretch a single test past vitest's 60 s worker RPC timeout.
const tmpfs = process.platform === 'linux' && existsSync('/dev/shm') ? '/dev/shm' : undefined;

// One offline configuration for local runs and CI: dotenv is mocked and Binance
// credentials are removed before any test module loads (src/testing/OfflineTestSetup.ts).
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'research/**/*.test.ts'],
    exclude: [
      ...configDefaults.exclude,
      'dist/**',
      'data/**',
      'logs/**',
      '.claude/**',
      'research/data/cache/**',
    ],
    env: tmpfs ? { TMPDIR: tmpfs } : {},
    setupFiles: ['./src/testing/OfflineTestSetup.ts'],
    // SQLite/fsync-heavy fixtures can be slow on shared CI runners.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Never retry: a retried pass hides a flaky test. Hunt flakes locally with
    // `npm run test:stress` (parallel, shuffled repeats) and fix the cause.
    retry: 0,
    // Child processes instead of worker threads: native modules (better-sqlite3) and
    // long synchronous fixtures starve thread workers' RPC ("Timeout calling onTaskUpdate").
    pool: 'forks',
    maxWorkers: 4,
  },
});
