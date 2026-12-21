import { and, eq, lt, ne, or, sql } from 'drizzle-orm';
import type { Executor } from '../db/client.ts';
import { payments, webhookEvents } from '../db/schema.ts';
import { purgeExpiredSessions } from '../modules/auth/sessions.ts';

const WEBHOOK_EVENT_DAYS = 7;
/**
 * A Stripe payment neither paid nor expired yet: a bank payment can take days to succeed, and
 * Stripe retries webhooks for 3 days. An abandoned checkout expires within a day.
 * https://docs.stripe.com/payments/checkout/fulfill-orders#delayed-notification
 */
const STRIPE_PENDING_DAYS = 21;

/**
 * Deletes what we no longer need: expired sessions, payments an hour after they were credited (or
 * two days after they started, if never paid; three weeks while Stripe is still confirming one)
 * and webhook dedupe ids after a week. Calls are deleted minutes after they end, by the call
 * sweeper. The daily revenue totals are kept.
 */
export async function runRetention(
  executor: Executor,
): Promise<{ sessions: number; payments: number; webhookEvents: number }> {
  // Payments before sessions: the order deleting an account cascades in, so the two can't deadlock.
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
