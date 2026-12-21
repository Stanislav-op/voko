import { sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/client.ts';
import type { CallService } from '../modules/calls/service.ts';
import { checkPendingPayments } from '../modules/payments/service.ts';
import type { VpnCheck } from '../modules/vpn/vpn.ts';
import type { PaymentProvider } from '../providers/payments/types.ts';
import { runRetention } from './retention.ts';

/** Advisory lock id, so two processes never run the retention job at once. */
const RETENTION_LOCK = 4_120_701;
const DAY_MS = 24 * 60 * 60_000;

/** Starts the background jobs. Returns a function that stops them. */
export function startJobs(
  db: Db,
  log: FastifyBaseLogger,
  calls: CallService,
  payments: readonly PaymentProvider[],
  vpn?: { check: VpnCheck; lists: number },
): () => void {
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const every = (job: string, periodMs: number, firstMs: number, work: () => Promise<unknown>): void => {
    let running = false;
    const run = (): void => {
      if (running) return;
      running = true;
      work()
        .then(
          (result) => {
            // Debug only: even counts, with the time of the line, would date recent top-ups.
            if (result) log.debug({ job, result }, 'job finished');
          },
          (err: unknown) => log.error({ err, job }, 'job failed'),
        )
        .finally(() => {
          running = false;
        });
    };
    const first = setTimeout(run, firstMs);
    const repeat = setInterval(run, periodMs);
    first.unref();
    repeat.unref();
    timers.push(first, repeat);
  };

  // Every 5 minutes, so a row is gone within minutes of its time (an hour after a credit, say).
  every('retention', 5 * 60_000, 5_000, () =>
    db.transaction(async (tx) => {
      const result = await tx.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(${RETENTION_LOCK}) as locked`,
      );
      return result.rows[0]?.locked ? runRetention(tx) : null;
    }),
  );
  if (payments.some((provider) => provider.checkPayment)) {
    every('pending payments', 10 * 60_000, 60_000, () => checkPendingPayments(db, payments, log));
  }
  if (calls.enabled) {
    // Both are safe to run in two processes at once: every step is idempotent.
    every('call sweeper', 15_000, 15_000, () => calls.sweep());
    every('credential cleanup', 5 * 60_000, 30_000, () => calls.cleanupCredentials());
    // The same checks as at startup, once a day, so out-of-date rates don't go unnoticed.
    every('rates check', DAY_MS, DAY_MS, async () => {
      for (const problem of await calls.ratesProblems()) log[problem.level](problem.message);
      return null;
    });
  }
  if (vpn?.lists) {
    every('vpn lists', DAY_MS, 5_000, async () => {
      const { ranges, failed } = await vpn.check.refresh();
      if (failed) log.warn(`${failed} of ${vpn.lists} VPN lists couldn't be downloaded`);
      return { ranges };
    });
  }
  return () => {
    for (const timer of timers) clearTimeout(timer);
  };
}
