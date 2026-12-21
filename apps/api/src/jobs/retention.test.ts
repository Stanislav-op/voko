import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../test/db.ts';
import { accounts, payments, revenueDaily, sessions, webhookEvents } from '../db/schema.ts';
import { deleteAccountData } from '../modules/account/accounts.ts';
import { addRevenue } from '../modules/balance/balance.ts';
import { runRetention } from './retention.ts';

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);

let t: TestDatabase;
beforeAll(async () => {
  t = await createTestDatabase();
});
afterAll(async () => {
  await t.drop();
});

describe('retention job', () => {
  it('deletes credited and abandoned payments, expired sessions and old webhook ids, and keeps the daily totals', async () => {
    const [account] = await t.db
      .insert(accounts)
      .values({ lookup: randomBytes(32) })
      .returning();
    if (!account) throw new Error('no account');
    const payment = (
      externalId: string,
      createdHoursAgo: number,
      status: 'pending' | 'settled' | 'expired',
      settledHoursAgo?: number,
      provider: 'btcpay' | 'stripe' = 'btcpay',
    ) => ({
      accountId: account.id,
      provider,
      externalId,
      amountMicros: 10_000_000,
      status,
      createdAt: hoursAgo(createdHoursAgo),
      ...(settledHoursAgo === undefined ? {} : { settledAt: hoursAgo(settledHoursAgo) }),
    });
    await t.db.insert(payments).values([
      payment('credited', 3, 'settled', 2),
      payment('just-credited', 1, 'settled', 0.5),
      payment('abandoned', 49, 'pending'),
      payment('expired-late', 50, 'expired'),
      payment('waiting', 30, 'pending'),
      // A bank payment Stripe is still confirming, and one it never got back about.
      payment('bank-debit', 6 * 24, 'pending', undefined, 'stripe'),
      payment('stripe-expired', 50, 'expired', undefined, 'stripe'),
      payment('stripe-lost', 22 * 24, 'pending', undefined, 'stripe'),
    ]);
    await t.db.insert(sessions).values([
      { tokenHash: randomBytes(32), accountId: account.id, expiresAt: hoursAgo(24) },
      { tokenHash: randomBytes(32), accountId: account.id, expiresAt: hoursAgo(-24) },
    ]);
    await t.db.insert(webhookEvents).values([
      { provider: 'telnyx', eventId: 'old', receivedAt: hoursAgo(8 * 24) },
      { provider: 'telnyx', eventId: 'new', receivedAt: hoursAgo(6 * 24) },
    ]);
    await addRevenue(t.db, { provider: 'btcpay', kind: 'topup', amountMicros: 10_000_000 });
    await t.db.execute(sql`update revenue_daily set day = day - 4000`);

    expect(await runRetention(t.db)).toEqual({ sessions: 1, payments: 5, webhookEvents: 1 });
    expect((await t.db.select().from(payments)).map((p) => p.externalId).sort()).toEqual([
      'bank-debit',
      'just-credited',
      'waiting',
    ]);
    expect(await t.db.select().from(sessions).where(eq(sessions.accountId, account.id))).toHaveLength(1);
    expect((await t.db.select().from(webhookEvents)).map((e) => e.eventId)).toEqual(['new']);
    expect(await t.db.select().from(revenueDaily)).toHaveLength(1);

    expect(await runRetention(t.db)).toEqual({ sessions: 0, payments: 0, webhookEvents: 0 });
  });
});

describe('retention and account deletion', () => {
  /** Resolves once `n` connections to the test database wait on a lock, or after 3 s. */
  const lockWaiters = async (n: number): Promise<void> => {
    for (let i = 0; i < 300; i++) {
      const { rows } = await t.pool.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if ((rows[0]?.n ?? 0) >= n) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('lock rows in the same order, so running together never deadlocks', async () => {
    const insertAccount = async () => {
      const [row] = await t.db
        .insert(accounts)
        .values({ lookup: randomBytes(32) })
        .returning();
      if (!row) throw new Error('no account');
      return row.id;
    };
    const leaving = await insertAccount();
    const other = await insertAccount();
    const settled = { provider: 'btcpay' as const, amountMicros: 1_000_000, status: 'settled' as const };
    // The other account's payment first, so the retention job reaches it first.
    const [held] = await t.db
      .insert(payments)
      .values({ ...settled, accountId: other, externalId: 'order-other', settledAt: hoursAgo(2) })
      .returning();
    await t.db
      .insert(payments)
      .values({ ...settled, accountId: leaving, externalId: 'order-leaving', settledAt: hoursAgo(2) });
    await t.db
      .insert(sessions)
      .values({ tokenHash: randomBytes(32), accountId: leaving, expiresAt: hoursAgo(24) });

    // A short lock on one old payment, as a top-up being credited takes.
    const blocker = await t.pool.connect();
    try {
      await blocker.query('begin');
      await blocker.query('select 1 from payments where id = $1 for update', [held?.id]);
      const job = t.db.transaction((tx) => runRetention(tx));
      await lockWaiters(1);
      const deletion = deleteAccountData(t.db, leaving);
      // Before the fix the deletion waited on the job here, and the job then on the deletion.
      await Promise.race([deletion.catch(() => undefined), lockWaiters(2)]);
      await blocker.query('commit');
      const [jobResult, deleted] = await Promise.allSettled([job, deletion]);
      expect(jobResult.status).toBe('fulfilled');
      expect(deleted).toEqual({ status: 'fulfilled', value: true });
    } finally {
      blocker.release();
    }
    expect(await t.db.select().from(payments)).not.toContainEqual(
      expect.objectContaining({ accountId: leaving }),
    );
  });
});
