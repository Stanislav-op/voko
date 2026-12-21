// The balance is the only money record for an account. Each change locks the account row, and a
// balance can't go below zero (the database refuses it too).
import { assertMicros } from '@app/shared';
import { eq, sql } from 'drizzle-orm';
import type { Executor, Tx } from '../../db/client.ts';
import { accounts, revenueDaily } from '../../db/schema.ts';

export class InsufficientBalanceError extends Error {
  override name = 'InsufficientBalanceError';
}

export class AccountNotFoundError extends Error {
  override name = 'AccountNotFoundError';
}

export interface Revenue {
  provider: string;
  kind: string;
  amountMicros: number;
}

export interface LockedAccount {
  balanceMicros: number;
  status: 'active' | 'flagged' | 'banned';
}

export async function lockAccount(tx: Tx, accountId: string): Promise<LockedAccount> {
  const [row] = await tx
    .select({ balanceMicros: accounts.balanceMicros, status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .for('update');
  if (!row) throw new AccountNotFoundError('No such account');
  return row;
}

export async function addRevenue(executor: Executor, revenue: Revenue): Promise<void> {
  await executor
    .insert(revenueDaily)
    .values({
      day: sql`(now() at time zone 'utc')::date`,
      provider: revenue.provider,
      kind: revenue.kind,
      amountMicros: assertMicros(revenue.amountMicros),
      count: 1,
    })
    .onConflictDoUpdate({
      target: [revenueDaily.day, revenueDaily.provider, revenueDaily.kind],
      set: {
        amountMicros: sql`${revenueDaily.amountMicros} + excluded.amount_micros`,
        count: sql`${revenueDaily.count} + 1`,
      },
    });
}

/** Negative takes away. Callers make sure each change happens once. */
export async function changeBalance(
  tx: Tx,
  input: { accountId: string; amountMicros: number; revenue?: Revenue[] },
): Promise<number> {
  assertMicros(input.amountMicros);
  if (input.amountMicros === 0) throw new RangeError('A balance change needs a non-zero amount');
  const { balanceMicros } = await lockAccount(tx, input.accountId);
  const next = assertMicros(balanceMicros + input.amountMicros);
  if (next < 0) throw new InsufficientBalanceError('Not enough credit');
  await tx.update(accounts).set({ balanceMicros: next }).where(eq(accounts.id, input.accountId));
  for (const revenue of input.revenue ?? []) await addRevenue(tx, revenue);
  return next;
}
