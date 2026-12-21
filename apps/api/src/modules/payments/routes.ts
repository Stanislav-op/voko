import { formatUsd, parseUsd } from '@app/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Db } from '../../db/client.ts';
import { accounts, payments } from '../../db/schema.ts';
import { HttpError, parseWith } from '../../http/errors.ts';
import { requireSession, sessionOf } from '../../http/session.ts';
import { clockWarning } from '../../http/webhooks.ts';
import { AccountNotFoundError } from '../balance/balance.ts';
import {
  WebhookClockError,
  WebhookSignatureError,
  type PaymentProvider,
} from '../../providers/payments/types.ts';
import { applyPaymentEvent, startTopup } from './service.ts';

const TopupBody = z.object({
  provider: z.string().max(20),
  coin: z.enum(['monero', 'bitcoin', 'other']).optional(),
  amountUsd: z.string().max(20),
});

export function registerPaymentRoutes(
  app: FastifyInstance,
  deps: { db: Db; config: Config; providers: readonly PaymentProvider[] },
): void {
  const { db, config, providers } = deps;
  const guard = requireSession(db);

  const amountOf = (input: string): number => {
    let micros: number;
    try {
      micros = parseUsd(input.trim().replace(/^\$/, ''));
    } catch {
      throw new HttpError(400, 'invalid_amount', 'Enter an amount in dollars, like 20.');
    }
    if (micros % 10_000 !== 0) throw new HttpError(400, 'invalid_amount', 'Enter an amount in whole cents.');
    if (micros < config.TOPUP_MIN_USD || micros > config.TOPUP_MAX_USD) {
      throw new HttpError(
        400,
        'invalid_amount',
        `Top up between ${formatUsd(config.TOPUP_MIN_USD)} and ${formatUsd(config.TOPUP_MAX_USD)}.`,
      );
    }
    return micros;
  };

  // Only logged-in attempts count, per account. There is deliberately no per-address limit here:
  // two buckets filled at the same moment would tie an address to an account in memory.
  const accountAttempts = app.createRateLimit({
    max: config.RATE_LIMIT_TOPUPS_PER_HOUR,
    timeWindow: '1 hour',
    keyGenerator: (request) => `account:${sessionOf(request).accountId}`,
  });
  const perAccount = async (request: FastifyRequest): Promise<void> => {
    const result = await accountAttempts(request);
    // `isAllowed` means "on the allow list"; over the limit is `isExceeded`.
    if (!result.isAllowed && result.isExceeded) {
      const minutes = Math.max(1, Math.ceil(result.ttlInSeconds / 60));
      throw new HttpError(429, 'rate_limited', `Too many attempts. Try again in ${minutes} minutes.`);
    }
  };
  app.post(
    '/api/topups',
    {
      preHandler: [guard, perAccount],
    },
    async (request, reply) => {
      const body = parseWith(TopupBody, request.body);
      const provider = providers.find((p) => p.id === body.provider);
      const coinOffered =
        body.coin === undefined ||
        (provider?.id === 'btcpay' &&
          (body.coin === 'bitcoin' ||
            (body.coin === 'monero' && config.BTCPAY_MONERO) ||
            (body.coin === 'other' && config.BTCPAY_ALTCOINS)));
      if (!provider || !coinOffered)
        throw new HttpError(400, 'method_unavailable', 'That payment method isn’t available.');
      const amountMicros = amountOf(body.amountUsd);
      const accountId = sessionOf(request).accountId;
      const [account] = await db
        .select({ status: accounts.status })
        .from(accounts)
        .where(eq(accounts.id, accountId));
      if (account?.status === 'banned') {
        throw new HttpError(403, 'account_banned', 'This account can’t add credit.');
      }
      // The origin check has passed, so a present Origin is one of ours.
      const origin = request.headers.origin;
      const returnTo =
        origin && config.PUBLIC_ORIGINS.includes(origin) ? origin : (config.PUBLIC_ORIGINS[0] ?? '');
      let result;
      try {
        result = await startTopup(db, provider, {
          accountId,
          amountMicros,
          origin: returnTo,
          coin: body.coin,
        });
      } catch (err) {
        // Deleted meanwhile (from another device): logged out, like any request without an account.
        if (err instanceof AccountNotFoundError)
          throw new HttpError(401, 'not_logged_in', 'Log in with your passphrase to continue.');
        request.log.error({ err, provider: provider.id }, 'could not start a top-up');
        throw new HttpError(
          502,
          'provider_error',
          'The payment provider didn’t answer. Please try again shortly.',
        );
      }
      return reply.code(201).send(result);
    },
  );

  app.get('/api/topups/:id', { preHandler: guard }, async (request) => {
    const { id } = parseWith(z.object({ id: z.uuid() }), request.params);
    const [payment] = await db
      .select({
        id: payments.id,
        provider: payments.provider,
        amountMicros: payments.amountMicros,
        status: payments.status,
        createdAt: payments.createdAt,
        settledAt: payments.settledAt,
      })
      .from(payments)
      .where(and(eq(payments.id, id), eq(payments.accountId, sessionOf(request).accountId)));
    if (!payment) throw new HttpError(404, 'not_found', 'No such top-up.');
    return payment;
  });

  // Webhooks: no cookies, no origin check, no rate limit. The signature over the exact raw
  // body is their only authentication, so the body is kept as bytes.
  void app.register((hooks, _options, done) => {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 128 * 1024 }, (_request, body, done) => {
      done(null, body);
    });
    for (const provider of providers) {
      if (provider.id === 'fake') continue;
      const warnClock = clockWarning(provider.id);
      hooks.post(`/api/webhooks/${provider.id}`, async (request, reply) => {
        const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        let events;
        try {
          events = await provider.parseWebhook(raw, request.headers);
        } catch (err) {
          if (err instanceof WebhookClockError) warnClock(request.log, err.offsetSecs);
          if (err instanceof WebhookSignatureError) {
            throw new HttpError(400, 'bad_signature', 'The webhook signature is not valid.');
          }
          throw err;
        }
        for (const event of events) {
          const outcome = await applyPaymentEvent(db, provider, event);
          const fields = { provider: provider.id, event: event.type, outcome };
          if (outcome === 'mismatch')
            request.log.warn(fields, 'payment does not match its checkout; not credited');
          else if (outcome === 'orphaned')
            request.log.warn(
              fields,
              'a top-up was paid after it was deleted; counted as unclaimed, see the provider',
            );
          else request.log.debug(fields, 'payment webhook');
        }
        return reply.code(200).send({ received: true });
      });
    }
    done();
  });
}
