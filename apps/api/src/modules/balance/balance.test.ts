import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { accounts, revenueDaily } from '../../db/schema.ts';
import { deleteAccountData } from '../account/accounts.ts';
import { changeBalance, InsufficientBalanceError } from './balance.ts';

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase();
});

afterAll(async () => {
  await t.drop();
});

async function newAccount(balanceMicros = 0): Promise<string> {
  const [row] = await t.db
    .insert(accounts)
    .values({ lookup: randomBytes(32), balanceMicros })
    .returning({ id: accounts.id });
  if (!row) throw new Error('insert failed');
  return row.id;
}

const balanceOf = async (id: string): Promise<number> => {
  const [row] = await t.db.select({ b: accounts.balanceMicros }).from(accounts).where(eq(accounts.id, id));
  return row?.b ?? Number.NaN;
};

describe('changeBalance', () => {
  it('adds and takes away', async () => {
    const id = await newAccount();
    expect(
      await t.db.transaction((tx) => changeBalance(tx, { accountId: id, amountMicros: 10_000_000 })),
    ).toBe(10_000_000);
    await t.db.transaction((tx) => changeBalance(tx, { accountId: id, amountMicros: -1_250_000 }));
    expect(await balanceOf(id)).toBe(8_750_000);
  });

  it('refuses to go below zero and leaves the balance unchanged', async () => {
    const id = await newAccount(1_000_000);
    await expect(
      t.db.transaction((tx) => changeBalance(tx, { accountId: id, amountMicros: -1_000_001 })),
    ).rejects.toBeInstanceOf(InsufficientBalanceError);
    expect(await balanceOf(id)).toBe(1_000_000);
  });

  it('refuses a balance past what a number holds exactly, and changes nothing', async () => {
    const id = await newAccount(Number.MAX_SAFE_INTEGER - 1);
    const revenue = { provider: 'test-max', kind: 'admin_adjust', amountMicros: 2 };
    await expect(
      t.db.transaction((tx) => changeBalance(tx, { accountId: id, amountMicros: 2, revenue: [revenue] })),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await balanceOf(id)).toBe(Number.MAX_SAFE_INTEGER - 1);
    expect(await t.db.select().from(revenueDaily).where(eq(revenueDaily.provider, 'test-max'))).toEqual([]);
  });

  it('never double-spends under concurrent debits', async () => {
    const id = await newAccount(10_000_000);
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () =>
        t.db.transaction((tx) => changeBalance(tx, { accountId: id, amountMicros: -300_000 })),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof InsufficientBalanceError,
    );
    expect(ok).toHaveLength(33);
    expect(refused).toHaveLength(17);
    expect(await balanceOf(id)).toBe(100_000);
  });

  it('is backed by a database constraint as well', async () => {
    const id = await newAccount();
    await expect(
      t.db.update(accounts).set({ balanceMicros: -1 }).where(eq(accounts.id, id)),
    ).rejects.toThrow();
  });
});

describe('what is kept', () => {
  it('has no table of past amounts, only the balance', async () => {
    const tables = await t.db.execute<{ name: string }>(
      sql`select table_name as name from information_schema.tables where table_schema = current_schema()`,
    );
    expect(tables.rows.map((r) => r.name)).not.toContain('ledger_entries');
  });

  it('keeps only the day of account dates', async () => {
    const id = await newAccount();
    const [row] = await t.db
      .select({ created: accounts.createdAt })
      .from(accounts)
      .where(eq(accounts.id, id));
    expect(row?.created.toISOString()).toMatch(/T00:00:00\.000Z$/);
  });

  it('lets account deletion remove everything and records forfeited credit anonymously', async () => {
    const id = await newAccount(3_000_000);
    expect(await deleteAccountData(t.db, id)).toBe(true);
    expect(await t.db.select().from(accounts).where(eq(accounts.id, id))).toHaveLength(0);
    const [forfeited] = await t.db.select().from(revenueDaily).where(eq(revenueDaily.kind, 'forfeited'));
    expect(forfeited?.amountMicros).toBeGreaterThanOrEqual(3_000_000);
    expect(await deleteAccountData(t.db, id)).toBe(false);
  });
});

describe('daily totals', () => {
  it('accumulate amounts and counts per day, provider and kind', async () => {
    const id = await newAccount();
    for (const n of [1, 2, 3]) {
      await t.db.transaction((tx) =>
        changeBalance(tx, {
          accountId: id,
          amountMicros: n * 1_000_000,
          revenue: [{ provider: 'fake', kind: 'topup', amountMicros: n * 1_000_000 }],
        }),
      );
    }
    const [row] = await t.db.select().from(revenueDaily).where(eq(revenueDaily.provider, 'fake'));
    expect(row).toMatchObject({ kind: 'topup', amountMicros: 6_000_000, count: 3 });
  });
});
