import { vi } from 'vitest';

// Both direct dotenv.config({ override: true }) and side-effect imports are isolated.
vi.mock('dotenv', () => ({
  config: () => ({ parsed: {} }),
  configDotenv: () => ({ parsed: {} }),
  parse: () => ({}),
  default: {
    config: () => ({ parsed: {} }),
    configDotenv: () => ({ parsed: {} }),
    parse: () => ({}),
  },
}));
vi.mock('dotenv/config', () => ({}));

delete process.env.BINANCE_API_KEY;
delete process.env.BINANCE_API_SECRET;
