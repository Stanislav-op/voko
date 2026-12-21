// Money is bigint micro-USD, times are timestamptz. No IPs, emails, names, passphrases or history:
// calls live in memory, payments are deleted soon after they're credited.
import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  customType,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

const micros = (name: string) => bigint(name, { mode: 'number' });
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** HMAC-SHA256(SERVER_PEPPER, normalized passphrase), the only account identifier. */
    lookup: bytea('lookup').notNull(),
    balanceMicros: micros('balance_micros').notNull().default(0),
    status: text('status', { enum: ['active', 'flagged', 'banned'] })
      .notNull()
      .default('active'),
    statusReason: text('status_reason'),
    /** Dates only (midnight UTC): an exact time could be matched to a payment. */
    firstTopupAt: timestamptz('first_topup_at'),
    lastCardTopupAt: timestamptz('last_card_topup_at'),
    createdAt: timestamptz('created_at')
      .notNull()
      .default(sql`date_trunc('day', now(), 'UTC')`),
  },
  (t) => [
    uniqueIndex('accounts_lookup_unique').on(t.lookup),
    check('accounts_balance_non_negative', sql`${t.balanceMicros} >= 0`),
    check('accounts_status_valid', sql`${t.status} in ('active', 'flagged', 'banned')`),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    /** SHA-256 of the session token; the token itself only exists in the cookie. */
    tokenHash: bytea('token_hash').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    /** Midnight UTC: the date only, never the time. */
    expiresAt: timestamptz('expires_at').notNull(),
  },
  (t) => [index('sessions_account_idx').on(t.accountId), index('sessions_expires_idx').on(t.expiresAt)],
);

export const rates = pgTable(
  'rates',
  {
    /** Digits after the "+", e.g. "44" or "447". */
    prefix: varchar('prefix', { length: 15 }).notNull(),
    /** Country of the caller-ID number this price is for; '' for any. */
    origin: varchar('origin', { length: 2 }).notNull().default(''),
    description: text('description').notNull(),
    /** Only for grouping the rates page. */
    country: varchar('country', { length: 2 }),
    costMicrosPerMin: micros('cost_micros_per_min').notNull(),
    /** From the deck, when it has them. */
    minSecs: integer('min_secs'),
    incrementSecs: integer('increment_secs'),
    importedAt: timestamptz('imported_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.prefix, t.origin] }),
    index('rates_country_idx').on(t.country),
    check('rates_prefix_digits', sql`${t.prefix} ~ '^[0-9]{1,15}$'`),
    check('rates_origin_country', sql`${t.origin} ~ '^([A-Z]{2})?$'`),
    check('rates_cost_non_negative', sql`${t.costMicrosPerMin} >= 0`),
    check(
      'rates_increments_positive',
      sql`coalesce(${t.minSecs}, 1) > 0 and coalesce(${t.incrementSecs}, 1) > 0`,
    ),
  ],
);

/** Deleted an hour after crediting, after 2 days if never paid (3 weeks while Stripe confirms). */
export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id, { onDelete: 'cascade' }),
    provider: text('provider', { enum: ['btcpay', 'stripe', 'fake'] }).notNull(),
    externalId: text('external_id').notNull(),
    amountMicros: micros('amount_micros').notNull(),
    status: text('status', { enum: ['pending', 'settled', 'expired', 'failed'] })
      .notNull()
      .default('pending'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    settledAt: timestamptz('settled_at'),
  },
  (t) => [
    uniqueIndex('payments_provider_external_unique').on(t.provider, t.externalId),
    index('payments_account_idx').on(t.accountId),
    check('payments_amount_positive', sql`${t.amountMicros} > 0`),
  ],
);

/** Anonymous daily totals for tax records. No account ids. Never purged. */
export const revenueDaily = pgTable(
  'revenue_daily',
  {
    day: date('day', { mode: 'string' }).notNull(),
    provider: text('provider').notNull(),
    kind: text('kind').notNull(),
    amountMicros: micros('amount_micros').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.provider, t.kind] })],
);

export const appMeta = pgTable('app_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const webhookEvents = pgTable(
  'webhook_events',
  {
    provider: text('provider').notNull(),
    eventId: text('event_id').notNull(),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.eventId] }),
    index('webhook_events_received_idx').on(t.receivedAt),
  ],
);
