import { eq } from 'drizzle-orm';
import type { Db, Executor } from '../../db/client.ts';
import { accounts } from '../../db/schema.ts';
import { AccountNotFoundError, addRevenue, lockAccount } from '../balance/balance.ts';

export type AccountStatus = 'active' | 'flagged' | 'banned';

/** The reason on an account the `debit` admin command holds while it takes credit back. */
export const DEBIT_HOLD = 'paused while credit is taken back';

export async function setAccountStatus(
  executor: Executor,
  accountId: string,
  status: AccountStatus,
  reason: string | null,
): Promise<boolean> {
  const updated = await executor
    .update(accounts)
    .set({ status, statusReason: status === 'active' ? null : reason })
    .where(eq(accounts.id, accountId))
    .returning({ id: accounts.id });
  return updated.length > 0;
}

/**
 * Deletes an account and everything attached to it, immediately and for good. Any credit left
 * is recorded in the daily totals as forfeited, without the account id.
 */
export async function deleteAccountData(db: Db, accountId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    let balance: number;
    try {
      ({ balanceMicros: balance } = await lockAccount(tx, accountId));
    } catch (err) {
      // Already gone; anything else (a lock timeout, a lost connection) must not report success.
      if (err instanceof AccountNotFoundError) return false;
      throw err;
    }
    if (balance > 0) await addRevenue(tx, { provider: 'accounts', kind: 'forfeited', amountMicros: balance });
    await tx.delete(accounts).where(eq(accounts.id, accountId));
    return true;
  });
}
