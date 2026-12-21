import { and, eq, lt, ne, or, sql } from 'drizzle-orm';
import type { Executor } from '../db/client.ts';
import { payments, webhookEvents } from '../db/schema.ts';
import { purgeExpiredSessions } from '../modules/auth/sessions.ts';

const WEBHOOK_EVENT_DAYS = 7;
/**
 * Bank payments can take days, and Stripe retries webhooks for 3 days.
 * https://docs.stripe.com/payments/checkout/fulfill-orders#delayed-notification
 */
const STRIPE_PENDING_DAYS = 21;

/** Deletes expired sessions, finished payments and week-old webhook ids. Daily totals stay. */
export async function runRetention(
  executor: Executor,
): Promise<{ sessions: number; payments: number; webhookEvents: number }> {
  // Payments before sessions, the order account deletion cascades in, so they can't deadlock.
  const oldPayments = await executor
    .delete(payments)
    .where(
      or(
        and(eq(payments.status, 'settled'), lt(payments.settledAt, sql`now() - interval '1 hour'`)),
        and(
          lt(payments.createdAt, sql`now() - interval '2 days'`),
          or(ne(payments.provider, 'stripe'), ne(payments.status, 'pending')),
        ),
        lt(payments.createdAt, sql`now() - make_interval(days => ${STRIPE_PENDING_DAYS})`),
      ),
    )
    .returning({ id: payments.id });
  const sessions = await purgeExpiredSessions(executor);
  const oldEvents = await executor
    .delete(webhookEvents)
    .where(lt(webhookEvents.receivedAt, sql`now() - make_interval(days => ${WEBHOOK_EVENT_DAYS})`))
    .returning({ id: webhookEvents.eventId });
  return { sessions, payments: oldPayments.length, webhookEvents: oldEvents.length };
}
