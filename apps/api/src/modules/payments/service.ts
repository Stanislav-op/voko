// Top-ups: open a checkout with a provider, then add to the balance what its webhooks report.
// Every step is idempotent, because providers retry deliveries and don't guarantee their order.
// Providers only ever see our random payment id, and a payment row is deleted soon after it's
// credited, so nothing ties a card or a crypto payment to an account for long.
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.ts';
import { accounts, payments, webhookEvents } from '../../db/schema.ts';
import type { Coin, PaymentEvent, PaymentProvider } from '../../providers/payments/types.ts';
import { AccountNotFoundError, addRevenue, changeBalance, lockAccount } from '../balance/balance.ts';

export interface TopupRequest {
  accountId: string;
  amountMicros: number;
  /** One of PUBLIC_ORIGINS: the visitor comes back to the site they paid from. */
  origin: string;
  coin?: Coin | undefined;
}

export async function startTopup(
  db: Db,
  provider: PaymentProvider,
  request: TopupRequest,
): Promise<{ id: string; url: string }> {
  const id = randomUUID();
  // The account can be deleted while the provider answers: its row is then refused below.
  const checkout = await provider.createCheckout({
    paymentId: id,
    amountMicros: request.amountMicros,
    returnUrl: `${request.origin}/topup/return?payment=${id}`,
    cancelUrl: `${request.origin}/topup`,
    description: 'Call credit',
    viaOnion: new URL(request.origin).hostname.endsWith('.onion'),
    coin: request.coin,
  });
  try {
    await db.insert(payments).values({
      id,
      accountId: request.accountId,
      provider: provider.id,
      externalId: checkout.externalId,
      amountMicros: request.amountMicros,
    });
  } catch (err) {
    if (errorCode(err) === FOREIGN_KEY_VIOLATION) throw new AccountNotFoundError('No such account');
    throw err;
  }
  // The development provider has no checkout page, so its top-ups settle at once.
  if (provider.id === 'fake') {
    await applyPaymentEvent(db, provider, {
      type: 'settled',
      externalId: checkout.externalId,
      amountMicros: request.amountMicros,
      ours: true,
    });
  }
  return { id, url: checkout.url };
}

const FOREIGN_KEY_VIOLATION = '23503';

/** The SQLSTATE of a database error, also when Drizzle wraps it. */
function errorCode(err: unknown): unknown {
  for (let e = err; e instanceof Error; e = e.cause) {
    if ('code' in e) return e.code;
  }
  return undefined;
}

/**
 * What applying an event did; webhook handlers log it. "orphaned": one of our top-ups was paid
 * after its row was deleted, so nobody can be credited automatically; the money goes into the
 * daily totals as unclaimed.
 */
export type Outcome = 'credited' | 'recorded' | 'updated' | 'duplicate' | 'ignored' | 'mismatch' | 'orphaned';

type Settled = Extract<PaymentEvent, { type: 'settled' }>;
type Refund = Extract<PaymentEvent, { type: 'refunded' | 'disputed' }>;

export async function applyPaymentEvent(
  db: Db,
  provider: PaymentProvider,
  event: PaymentEvent,
): Promise<Outcome> {
  switch (event.type) {
    case 'settled':
      return settle(db, provider, event);
    case 'expired':
    case 'failed': {
      // Kept until the retention job deletes it, in case a late payment still settles it.
      const updated = await db
        .update(payments)
        .set({ status: event.type })
        .where(
          and(
            eq(payments.provider, provider.id),
            eq(payments.externalId, event.externalId),
            eq(payments.status, 'pending'),
          ),
        )
        .returning({ id: payments.id });
      return updated.length ? 'updated' : 'ignored';
    }
    case 'refunded':
    case 'disputed':
      return recordRefund(db, provider, event);
  }
}

/** Credits a paid checkout once. The amount must match what we asked the provider for. */
async function settle(db: Db, provider: PaymentProvider, event: Settled): Promise<Outcome> {
  const ours = and(eq(payments.provider, provider.id), eq(payments.externalId, event.externalId));
  // Remembered for a week (webhook dedupe ids), longer than the row of a credited top-up.
  const paid = { provider: provider.id, eventId: `settled:${event.externalId}` };
  return db.transaction(async (tx) => {
    // Not ours (another app on the same store or Stripe account), or ours but its row is gone (the
    // account was deleted, or it was paid after the retention job removed it). The provider has
    // our money all the same: count it once in the daily totals, with nothing that says whose.
    const gone = async (): Promise<Outcome> => {
      if (!event.ours) return 'ignored';
      const fresh = await tx
        .insert(webhookEvents)
        .values(paid)
        .onConflictDoNothing()
        .returning({ id: webhookEvents.eventId });
      // Credited (or counted) before its row was deleted.
      if (!fresh.length) return 'duplicate';
      await addRevenue(tx, { provider: provider.id, kind: 'unclaimed', amountMicros: event.amountMicros });
      return 'orphaned';
    };
    const [found] = await tx.select({ accountId: payments.accountId }).from(payments).where(ours);
    if (!found) return gone();
    // The account row first, then the payment: the order account deletion uses.
    // The account (and with it the row) can be deleted meanwhile.
    try {
      await lockAccount(tx, found.accountId);
    } catch (err) {
      if (err instanceof AccountNotFoundError) return gone();
      throw err;
    }
    const [payment] = await tx.select().from(payments).where(ours).for('update');
    if (!payment) return gone();
    if (payment.status === 'settled') return 'duplicate';
    if (payment.amountMicros !== event.amountMicros) return 'mismatch';
    await changeBalance(tx, {
      accountId: payment.accountId,
      amountMicros: payment.amountMicros,
      revenue: [{ provider: provider.id, kind: 'topup', amountMicros: payment.amountMicros }],
    });
    await tx
      .update(payments)
      .set({ status: 'settled', settledAt: sql`now()` })
      .where(eq(payments.id, payment.id));
    await tx.insert(webhookEvents).values(paid).onConflictDoNothing();
    // Days only: an exact time could be matched to the payment at the provider.
    const today = sql`date_trunc('day', now(), 'UTC')`;
    await tx
      .update(accounts)
      .set({
        firstTopupAt: sql`coalesce(${accounts.firstTopupAt}, ${today})`,
        ...(provider.kind === 'card' ? { lastCardTopupAt: today } : {}),
      })
      .where(eq(accounts.id, payment.accountId));
    return 'credited';
  });
}

/** How long a top-up stays pending before we ask the provider about it: BTCPay's own retries are over. */
const CHECK_AFTER = sql`now() - interval '15 minutes'`;

/**
 * Asks the provider about top-ups that aren't credited yet, so a webhook missed while this server
 * was down (BTCPay retries for about an hour) doesn't lose a payment. Expired and invalid ones are
 * asked about too, until the retention job deletes them: the store's operator can still mark one
 * settled, or a late payment can settle it. Returns how many it credited.
 */
export async function checkPendingPayments(
  db: Db,
  providers: readonly PaymentProvider[],
  log: { warn: (fields: object, message: string) => void },
): Promise<number> {
  let credited = 0;
  for (const provider of providers) {
    if (!provider.checkPayment) continue;
    const open = await db
      .select({ externalId: payments.externalId })
      .from(payments)
      .where(
        and(
          eq(payments.provider, provider.id),
          inArray(payments.status, ['pending', 'expired', 'failed']),
          lt(payments.createdAt, CHECK_AFTER),
        ),
      )
      .orderBy(asc(payments.createdAt), asc(payments.id));
    for (const { externalId } of open) {
      // One top-up the provider can't answer about must not hold up the others.
      try {
        for (const event of await provider.checkPayment(externalId)) {
          const outcome = await applyPaymentEvent(db, provider, event);
          if (outcome === 'credited') credited += 1;
          if (outcome === 'mismatch' || outcome === 'orphaned')
            log.warn(
              { provider: provider.id, outcome },
              'a pending top-up could not be credited; see the provider',
            );
        }
      } catch (err) {
        log.warn(
          { provider: provider.id, err },
          'could not check a top-up with the provider; trying again later',
        );
      }
    }
  }
  return credited;
}

/**
 * A refund or dispute goes into the daily totals, once. We keep nothing that says whose payment
 * it was, so the credit can't be taken back automatically; the operator can debit an account by
 * hand when the person asks for a refund and gives their account reference.
 */
async function recordRefund(db: Db, provider: PaymentProvider, event: Refund): Promise<Outcome> {
  if (event.amountMicros <= 0) return 'ignored';
  return db.transaction(async (tx) => {
    const fresh = await tx
      .insert(webhookEvents)
      .values({ provider: provider.id, eventId: event.reference })
      .onConflictDoNothing()
      .returning({ id: webhookEvents.eventId });
    if (!fresh.length) return 'duplicate';
    await addRevenue(tx, {
      provider: provider.id,
      kind: event.type === 'disputed' ? 'chargeback' : 'refund',
      amountMicros: -event.amountMicros,
    });
    return 'recorded';
  });
}
