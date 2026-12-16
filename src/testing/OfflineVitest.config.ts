import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Serial offline CI can run SQLite/fsync-heavy fixtures on shared CI workers.
    testTimeout: 30_000,
    setupFiles: ['./src/testing/OfflineTestSetup.ts'],
    maxWorkers: 1,
    fileParallelism: false,
    env: {
      DOTENV_CONFIG_PATH: '/dev/null',
      PHANTOM_MICRO_BURST_PROSPECTIVE_VALIDATION: 'false',
      PHANTOM_MICRO_BURST_MARKET_ARCHIVE: 'false',
    },
  },
});
