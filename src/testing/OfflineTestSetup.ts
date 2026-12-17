import { beforeEach, vi } from 'vitest';
import { resetRateLimitStateForTests } from '../exchange/rate-limit';

// The REST ban window is process-global (shared by every Binance client, as on a real
// host). A test that simulates a 418/429 would otherwise leak its ban into whatever test
// runs next in the same file, making results depend on test order.
beforeEach(() => resetRateLimitStateForTests());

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
