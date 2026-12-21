import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../db/client.ts';
import { HttpError, parseWith } from '../../http/errors.ts';
import { requireSession, sessionOf } from '../../http/session.ts';
import { clockWarning } from '../../http/webhooks.ts';
import {
  WebhookClockError,
  WebhookSignatureError,
  type TelephonyProvider,
} from '../../providers/telephony/types.ts';
import type { CallService } from './service.ts';

const Country = z
  .string()
  .regex(/^[A-Z]{2}$/)
  .optional();
const Dial = z.object({ to: z.string().trim().min(1).max(40), country: Country, from: Country });
const Start = Dial.extend({ prepareId: z.uuid().optional() });
const Params = z.object({ id: z.uuid() });

export function registerCallRoutes(
  app: FastifyInstance,
  deps: { db: Db; service: CallService; telephony: TelephonyProvider | null },
): void {
  const { db, service, telephony } = deps;
  const guard = { preHandler: requireSession(db) };
  const account = (request: Parameters<typeof sessionOf>[0]): string => sessionOf(request).accountId;

  app.post('/api/calls/quote', guard, async (request) =>
    service.quote(account(request), parseWith(Dial, request.body)),
  );

  app.post('/api/calls/prepare', guard, async (request, reply) =>
    reply.code(201).send(await service.prepare(account(request))),
  );

  app.post('/api/calls', guard, async (request, reply) =>
    reply.code(201).send(await service.start(account(request), parseWith(Start, request.body))),
  );

  app.post('/api/calls/:id/ready', guard, async (request, reply) => {
    await service.ready(account(request), parseWith(Params, request.params).id);
    return reply.code(204).send();
  });

  app.post('/api/calls/:id/hangup', guard, async (request, reply) => {
    await service.hangup(account(request), parseWith(Params, request.params).id);
    return reply.code(204).send();
  });

  app.get('/api/calls/:id', guard, (request) =>
    Promise.resolve(service.status(account(request), parseWith(Params, request.params).id)),
  );

  if (!telephony) return;
  const warnClock = clockWarning('telnyx');
  // The carrier's webhooks: the signature over the exact raw body is their only authentication.
  void app.register((hooks, _options, done) => {
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_request, body, next) => {
      next(null, body);
    });
    hooks.post('/api/webhooks/telnyx', async (request, reply) => {
      const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      let events;
      try {
        events = telephony.parseWebhook(raw, request.headers);
      } catch (err) {
        if (err instanceof WebhookClockError) warnClock(request.log, err.offsetSecs);
        if (err instanceof WebhookSignatureError) {
          throw new HttpError(400, 'bad_signature', 'The webhook signature is not valid.');
        }
        throw err;
      }
      for (const event of events) {
        // Each event once; the ids are remembered in memory only.
        if (!(await service.handle(event))) continue;
        request.log.debug(
          { event: event.type, leg: event.leg ?? (event.callback ? 'callback' : null) },
          'call event',
        );
      }
      return reply.code(200).send({ received: true });
    });
    done();
  });
}
