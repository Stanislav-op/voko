import { parseDecimal, parseUsd } from '@app/shared';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const repoFile = (path: string): string => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

const usd = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value, ctx) => {
      try {
        return parseUsd(value);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be a USD amount like 0.02' });
        return z.NEVER;
      }
    })
    .pipe(z.number().int().min(0));

const seconds = (fallback: number) => z.coerce.number().int().min(1).max(3600).default(fallback);

const list = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

export type TrustProxy = boolean | string[] | ((address: string, hop: number) => boolean);

// Fastify's trustProxy: a hop count, true/false, or a list of trusted proxy addresses/CIDRs.
// A hop count N trusts the N proxies nearest to us (with the bundled Caddy that is 1). Anything
// else is refused: a value that trusts nobody puts every visitor behind the proxy in one
// rate-limit bucket, so one person could lock everyone out.
const PROXY_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);
const proxyAddress = (item: string): boolean => {
  const [address = '', bits, ...rest] = item.split('/');
  return (
    PROXY_RANGES.has(item) ||
    (rest.length === 0 && isIP(address) !== 0 && (bits === undefined || /^\d{1,3}$/.test(bits)))
  );
};
const trustProxy = z
  .string()
  .optional()
  .transform((raw = '1', ctx): TrustProxy => {
    const value = raw.trim();
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (/^\d+$/.test(value) && Number(value) >= 1) {
      const hops = Number(value);
      return (_address, hop) => hop < hops;
    }
    const items = list(value);
    if (items.length && items.every(proxyAddress)) return items;
    ctx.addIssue({
      code: 'custom',
      message: 'must be a hop count of 1 or more, true, false, or proxy addresses or CIDRs',
    });
    return z.NEVER;
  });

const origins = z
  .string({ error: 'is required (comma-separated origins this instance is served from)' })
  .transform(list)
  .pipe(z.array(z.url({ protocol: /^https?$/, error: 'must be an http(s) origin' })).min(1))
  .transform((urls) => urls.map((url) => new URL(url).origin));

const baseSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: trustProxy,
  PUBLIC_ORIGINS: origins,
  DATABASE_URL: z
    .string({ error: 'is required (postgres://user:password@host:5432/database)' })
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),

  // Accounts and sessions
  SERVER_PEPPER: z
    .string({ error: 'is required: at least 32 random bytes, base64-encoded (openssl rand -base64 32)' })
    .transform((value, ctx) => {
      const bytes = Buffer.from(value, 'base64');
      if (!/^[A-Za-z0-9+/]+=*$/.test(value) || bytes.length < 32) {
        ctx.addIssue({
          code: 'custom',
          message: 'must be at least 32 random bytes, base64-encoded (openssl rand -base64 32)',
        });
        return z.NEVER;
      }
      return bytes;
    }),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  // Bot defence: ALTCHA proof-of-work and in-memory rate limits per hashed IP bucket
  ALTCHA_COST: z.coerce.number().int().min(1).max(1_000_000).default(1000),
  RATE_LIMIT_SIGNUP_PER_HOUR: z.coerce.number().int().min(1).default(5),
  RATE_LIMIT_LOGIN_PER_15MIN: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_TOPUPS_PER_HOUR: z.coerce.number().int().min(1).default(20),

  // Call limits. Nothing about past calls is kept, so there are no hourly or daily counts.
  MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).max(10).default(1),
  RATE_LIMIT_CALLS_PER_MIN: z.coerce.number().int().min(1).default(10),

  // Daily spending caps for card-funded accounts (cards can be charged back; crypto has no cap)
  CAP_CARD_USD: usd('15'),
  CAP_CARD_NEW_USD: usd('5'),
  CARD_RISK_DAYS: z.coerce.number().int().min(0).max(365).default(120),
  NEW_ACCOUNT_DAYS: z.coerce.number().int().min(0).max(365).default(7),

  // Payments
  TOPUP_MIN_USD: usd('10'),
  TOPUP_MAX_USD: usd('200'),
  TOPUP_PRESETS_USD: z
    .string()
    .default('10,20,50,100')
    .transform((value, ctx) => {
      try {
        return list(value).map((v) => parseUsd(v));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be comma-separated USD amounts like 10,20,50' });
        return z.NEVER;
      }
    }),
  BTCPAY_ENABLED: z.stringbool().default(false),
  BTCPAY_URL: z.url({ protocol: /^https?$/ }).optional(),
  BTCPAY_STORE_ID: z.string().min(1).optional(),
  BTCPAY_API_KEY: z.string().min(1).optional(),
  BTCPAY_WEBHOOK_SECRET: z.string().min(1).optional(),
  BTCPAY_ONION_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** The store takes Monero: the top-up page recommends it. */
  BTCPAY_MONERO: z.stringbool().default(false),
  BTCPAY_LIGHTNING: z.stringbool().default(false),
  /** The store takes other coins through the Trocador plugin: the top-up page warns about the swap. */
  BTCPAY_ALTCOINS: z.stringbool().default(false),
  STRIPE_ENABLED: z.stringbool().default(false),
  STRIPE_SECRET_KEY: z.string().min(1).optional(),
  STRIPE_WEBHOOK_SECRET: z.string().min(1).optional(),
  STRIPE_PAYMENT_METHODS: z.string().default('card').transform(list),
  /** Development and tests only: a payment provider that settles instantly. */
  FAKE_PAYMENTS: z.stringbool().default(false),

  // Rates and billing
  MARKUP: z
    .string()
    .default('1.5')
    .transform((value, ctx) => {
      try {
        return parseDecimal(value, 4);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be a number like 1.5' });
        return z.NEVER;
      }
    })
    .pipe(z.number().int().min(10_000, 'must be at least 1 (selling below cost loses money)')),
  MIN_PRICE_PER_MIN_USD: usd('0.02'),
  PRICE_STEP_USD: usd('0.01'),
  CARRIER_FIXED_COST_PER_MIN_USD: usd('0.006'),
  // Destinations the carrier charges more than this for (per minute, per-call fees included) are
  // refused: a deck mistake or a fraud target, rarely a call worth selling.
  MAX_COST_PER_MIN_USD: usd('1.00'),
  BILLING_MIN_SECS: seconds(60),
  BILLING_INCREMENT_SECS: seconds(60),
  BLOCKED_PREFIXES_FILE: z.string().default(repoFile('config/blocked-prefixes.txt')),

  // Telephony. Without a provider the site works, but calls are switched off.
  TELEPHONY_PROVIDER: z.enum(['none', 'telnyx']).default('none'),
  TELNYX_API_KEY: z.string().min(1).optional(),
  TELNYX_PUBLIC_KEY: z.string().min(1).optional(),
  TELNYX_CREDENTIAL_CONNECTION_ID: z.string().min(1).optional(),
  TELNYX_CALL_CONTROL_APP_ID: z.string().min(1).optional(),
  TELNYX_CREDENTIAL_TTL_SECS: z.coerce.number().int().min(60).max(3600).default(300),
  CALLER_ID_MODE: z.enum(['number', 'withheld']).default('number'),
  CALLBACK_MESSAGE: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .default(
      'You have reached a number used only for outgoing calls. It does not take calls, and we cannot connect you to the person who called you. Goodbye.',
    ),
  CALLBACKS_PER_MIN: z.coerce.number().int().min(1).default(10),
  RING_TIMEOUT_SECS: z.coerce.number().int().min(5).max(120).default(45),
  MAX_CALL_DURATION_SECS: z.coerce.number().int().min(60).max(14400).default(14400),
  // Shown on the Terms and Privacy pages; unset fields appear as highlighted placeholders.
  OPERATOR_NAME: z.string().trim().min(1).optional(),
  OPERATOR_CONTACT: z.string().trim().min(1).optional(),
  OPERATOR_JURISDICTION: z.string().trim().min(1).optional(),
  OPERATOR_HOSTING: z.string().trim().min(1).optional(),
  OPERATOR_REFUNDS: z.string().trim().min(1).optional(),
  OPERATOR_LIABILITY_PERIOD: z.string().trim().min(1).optional(),
  LEGAL_UPDATED: z.string().trim().min(1).optional(),
  BACKUP_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).optional(),
  // Where users can get the source code of the version you run (the AGPL requires offering it).
  SOURCE_URL: z.url({ protocol: /^https?$/ }).optional(),
  // Public lists of VPN and data-centre addresses, downloaded daily, to warn logged-in visitors
  // who don't seem to use a VPN. Empty turns the warning off.
  VPN_LISTS: z
    .string()
    .default(
      [
        'https://raw.githubusercontent.com/X4BNet/lists_vpn/main/output/datacenter/ipv4.txt',
        'https://raw.githubusercontent.com/X4BNet/lists_vpn/main/output/datacenter/ipv6.txt',
        'https://api.mullvad.net/www/relays/all/',
      ].join(','),
    )
    .transform(list)
    .pipe(z.array(z.url({ protocol: /^https$/, error: 'must be https URLs' }))),
  EMERGENCY_NUMBERS_FILE: z.string().default(repoFile('config/emergency-numbers.txt')),
});

// Checks that need more than one setting at a time.
const schema = baseSchema.superRefine((c, ctx) => {
  const need = (enabled: boolean, keys: Array<keyof typeof c>, flag: string) => {
    if (!enabled) return;
    for (const key of keys) {
      if (c[key] === undefined)
        ctx.addIssue({ code: 'custom', path: [key], message: `is required when ${flag}=true` });
    }
  };
  need(
    c.BTCPAY_ENABLED,
    ['BTCPAY_URL', 'BTCPAY_STORE_ID', 'BTCPAY_API_KEY', 'BTCPAY_WEBHOOK_SECRET'],
    'BTCPAY_ENABLED',
  );
  need(c.STRIPE_ENABLED, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'], 'STRIPE_ENABLED');
  if (c.TELEPHONY_PROVIDER === 'telnyx') {
    for (const key of [
      'TELNYX_API_KEY',
      'TELNYX_PUBLIC_KEY',
      'TELNYX_CREDENTIAL_CONNECTION_ID',
      'TELNYX_CALL_CONTROL_APP_ID',
    ] as const) {
      if (c[key] === undefined)
        ctx.addIssue({ code: 'custom', path: [key], message: 'is required when TELEPHONY_PROVIDER=telnyx' });
    }
    if (c.TELNYX_PUBLIC_KEY !== undefined && Buffer.from(c.TELNYX_PUBLIC_KEY, 'base64').length !== 32)
      ctx.addIssue({
        code: 'custom',
        path: ['TELNYX_PUBLIC_KEY'],
        message: 'must be the base64 public key from the Telnyx portal (32 bytes)',
      });
  }
  if (c.NODE_ENV === 'production') {
    // Plain http only for an onion address: anywhere else it would send the 12 words in the clear.
    const plain = c.PUBLIC_ORIGINS.filter((origin) => /^http:/.test(origin) && !/\.onion$/.test(origin));
    if (plain.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_ORIGINS'],
        message: `must use https in production: ${plain.join(', ')}`,
      });
    }
  }
  if (c.FAKE_PAYMENTS && c.NODE_ENV === 'production') {
    ctx.addIssue({ code: 'custom', path: ['FAKE_PAYMENTS'], message: 'must not be enabled in production' });
  }
  // With a test key anyone could pay with Stripe's public test cards and get real credit.
  if (c.NODE_ENV === 'production' && /^(sk|rk)_test_/.test(c.STRIPE_SECRET_KEY ?? '')) {
    ctx.addIssue({
      code: 'custom',
      path: ['STRIPE_SECRET_KEY'],
      message: 'is a test-mode key; production needs a live key (sk_live_… or rk_live_…)',
    });
  }
  if (c.TOPUP_MIN_USD > c.TOPUP_MAX_USD) {
    ctx.addIssue({ code: 'custom', path: ['TOPUP_MIN_USD'], message: 'is larger than TOPUP_MAX_USD' });
  }
  if (c.TOPUP_MIN_USD < 500_000) {
    ctx.addIssue({
      code: 'custom',
      path: ['TOPUP_MIN_USD'],
      message: 'must be at least 0.50 (card networks refuse smaller charges)',
    });
  }
});

export type Config = z.infer<typeof schema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * Reads and validates the environment. A setting left empty (`NAME=`) counts as unset. Fails with
 * one message listing every problem.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = schema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, value]) => value !== '')),
  );
  if (!result.success) {
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
