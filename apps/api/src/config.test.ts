import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.ts';

const base = {
  PUBLIC_ORIGINS: 'https://example.org',
  DATABASE_URL: 'postgres://u@localhost/db',
  SERVER_PEPPER: Buffer.alloc(32, 1).toString('base64'),
};

describe('loadConfig', () => {
  it('applies defaults and normalizes origins', () => {
    const config = loadConfig({ ...base, PUBLIC_ORIGINS: 'https://example.org/, http://abcdefg.onion' });
    expect(config.PUBLIC_ORIGINS).toEqual(['https://example.org', 'http://abcdefg.onion']);
    expect(config.API_PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
  });

  it('treats an empty setting as unset', () => {
    const config = loadConfig({ ...base, TELNYX_API_KEY: '', TELEPHONY_PROVIDER: '' });
    expect(config.TELNYX_API_KEY).toBeUndefined();
    expect(config.TELEPHONY_PROVIDER).toBe('none');
  });

  it('parses every form of TRUST_PROXY', () => {
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(loadConfig({ ...base, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    const twoHops = loadConfig({ ...base, TRUST_PROXY: '2' }).TRUST_PROXY;
    const oneHop = loadConfig(base).TRUST_PROXY;
    if (typeof twoHops !== 'function' || typeof oneHop !== 'function') throw new Error('expected functions');
    expect([0, 1, 2].map((hop) => twoHops('10.0.0.1', hop))).toEqual([true, true, false]);
    expect([0, 1].map((hop) => oneHop('10.0.0.1', hop))).toEqual([true, false]);
    expect(loadConfig({ ...base, TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).TRUST_PROXY).toEqual([
      '10.0.0.0/8',
      '127.0.0.1',
    ]);
    // Values that would trust nobody, so every visitor would share one rate-limit bucket.
    for (const value of ['0', '1.5', '10.0.0.0/8, 1', 'caddy', '10.0.0.1/8/2']) {
      expect(() => loadConfig({ ...base, TRUST_PROXY: value }), value).toThrow(/TRUST_PROXY/);
    }
    expect(typeof loadConfig({ ...base, TRUST_PROXY: ' 1 ' }).TRUST_PROXY).toBe('function');
  });

  it('refuses plain http origins in production, except onion addresses', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    expect(() => loadConfig({ ...prod, PUBLIC_ORIGINS: 'http://example.org' })).toThrow(/https/);
    expect(
      loadConfig({ ...prod, PUBLIC_ORIGINS: 'https://example.org,http://abc.onion' }).PUBLIC_ORIGINS,
    ).toHaveLength(2);
  });

  it('reports every problem in one error', () => {
    try {
      loadConfig({
        ...base,
        PUBLIC_ORIGINS: 'ftp://example.org',
        API_PORT: '99999',
        LOG_LEVEL: 'loud',
        MARKUP: '0.9',
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const message = (err as Error).message;
      expect(message).toContain('PUBLIC_ORIGINS');
      expect(message).toContain('API_PORT');
      expect(message).toContain('LOG_LEVEL');
      expect(message).toContain('MARKUP');
    }
  });

  it('requires PUBLIC_ORIGINS and DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(
      /PUBLIC_ORIGINS[\s\S]*DATABASE_URL|DATABASE_URL[\s\S]*PUBLIC_ORIGINS/,
    );
  });

  it('requires a pepper of at least 32 bytes', () => {
    expect(() => loadConfig({ ...base, SERVER_PEPPER: Buffer.alloc(16).toString('base64') })).toThrow(
      /SERVER_PEPPER/,
    );
    expect(() => loadConfig({ ...base, SERVER_PEPPER: 'not base64 at all!' })).toThrow(/SERVER_PEPPER/);
    expect(loadConfig(base).SERVER_PEPPER).toEqual(Buffer.alloc(32, 1));
  });

  it('requires the keys of every enabled payment method, and refuses fake payments in production', () => {
    expect(() => loadConfig({ ...base, STRIPE_ENABLED: 'true' })).toThrow(
      /STRIPE_SECRET_KEY[\s\S]*STRIPE_WEBHOOK_SECRET/,
    );
    expect(() =>
      loadConfig({ ...base, BTCPAY_ENABLED: 'true', BTCPAY_URL: 'https://pay.example.org' }),
    ).toThrow(/BTCPAY_STORE_ID/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', FAKE_PAYMENTS: 'true' })).toThrow(
      /FAKE_PAYMENTS/,
    );
    const stripe = { STRIPE_ENABLED: 'true', STRIPE_WEBHOOK_SECRET: 'whsec_x' };
    for (const key of ['sk_test_123', 'rk_test_123']) {
      expect(() =>
        loadConfig({ ...base, ...stripe, NODE_ENV: 'production', STRIPE_SECRET_KEY: key }),
      ).toThrow(/test-mode[\s\S]*STRIPE_SECRET_KEY/);
      expect(loadConfig({ ...base, ...stripe, STRIPE_SECRET_KEY: key }).STRIPE_SECRET_KEY).toBe(key);
    }
    expect(
      loadConfig({ ...base, ...stripe, NODE_ENV: 'production', STRIPE_SECRET_KEY: 'rk_live_123' })
        .STRIPE_SECRET_KEY,
    ).toBe('rk_live_123');
    const config = loadConfig({ ...base, TOPUP_PRESETS_USD: '10, 25.50' });
    expect(config.TOPUP_PRESETS_USD).toEqual([10_000_000, 25_500_000]);
    expect(config.BTCPAY_ENABLED).toBe(false);
  });

  it('parses money and markup settings exactly', () => {
    const config = loadConfig({ ...base, MARKUP: '1.35', MIN_PRICE_PER_MIN_USD: '0.025' });
    expect(config.MARKUP).toBe(13_500);
    expect(config.MIN_PRICE_PER_MIN_USD).toBe(25_000);
    expect(config.CARRIER_FIXED_COST_PER_MIN_USD).toBe(6_000);
    expect(config.PRICE_STEP_USD).toBe(10_000);
    expect(config.BILLING_MIN_SECS).toBe(60);
    expect(config.BILLING_INCREMENT_SECS).toBe(60);
    expect(config.BLOCKED_PREFIXES_FILE).toMatch(/config\/blocked-prefixes\.txt$/);
  });
});
