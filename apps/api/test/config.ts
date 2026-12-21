import { loadConfig, type Config } from '../src/config.ts';

/** A valid configuration for tests, with optional overrides. */
export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGINS: 'https://example.org',
    DATABASE_URL: 'postgres://test@127.0.0.1:5432/unused',
    LOG_LEVEL: 'silent',
    SERVER_PEPPER: Buffer.alloc(32, 7).toString('base64'),
    // Exact prices, so tests can check the price math.
    PRICE_STEP_USD: '0',
    ...overrides,
  });
}
