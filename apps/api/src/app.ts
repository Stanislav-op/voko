import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController, type FastifyInstance, type FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import type { Config } from './config.ts';
import type { Db } from './db/client.ts';
import { HttpError, registerErrorHandler } from './http/errors.ts';
import { registerOriginCheck } from './http/origin.ts';
import { loggerOptions } from './logger.ts';
import { registerAccountRoutes } from './modules/account/routes.ts';
import { createAltcha, type Altcha } from './modules/auth/altcha.ts';
import { registerAuthRoutes } from './modules/auth/routes.ts';
import { registerCallRoutes } from './modules/calls/routes.ts';
import { createCallService, type CallService } from './modules/calls/service.ts';
import { registerPaymentRoutes } from './modules/payments/routes.ts';
import type { NumberLists } from './modules/rates/lists.ts';
import { registerPublicRoutes } from './modules/rates/routes.ts';
import { paymentProviders } from './providers/payments/index.ts';
import type { PaymentProvider } from './providers/payments/types.ts';
import { createVpnCheck, registerVpnRoutes, type VpnCheck } from './modules/vpn/vpn.ts';
import { telephonyProvider } from './providers/telephony/index.ts';
import type { TelephonyProvider } from './providers/telephony/types.ts';

declare module 'fastify' {
  interface FastifyInstance {
    /** The calls service, for the background jobs. */
    calls: CallService;
    /** The enabled payment providers, for the background jobs. */
    payments: readonly PaymentProvider[];
    /** The VPN lists, refreshed by the background jobs. */
    vpn: VpnCheck;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  lists: NumberLists;
  /** Tests inject one with a fake clock. */
  altcha?: Altcha;
  /** Where logs go; tests pass a capturing stream. Defaults to stdout. */
  logStream?: Writable;
  /** Defaults to the providers enabled in the config; tests pass stand-ins. */
  payments?: PaymentProvider[];
  /** Defaults to the carrier in the config (null: calls off); tests pass a stand-in. */
  telephony?: TelephonyProvider | null;
  /** Defaults to the lists in the config; tests pass their own. */
  vpn?: VpnCheck;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, logStream } = deps;
  const app = Fastify({
    logger: loggerOptions(config.LOG_LEVEL, logStream),
    trustProxy: config.TRUST_PROXY,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // A line per request would be a history of visits (the call screen polls once a second).
    // Only failures are logged.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    // A client that sends its request a byte at a time can't hold a connection open for long.
    requestTimeout: 30_000,
    // Longer than Caddy keeps an idle upstream connection (2 minutes), so Caddy never reuses a
    // connection the API has just closed.
    keepAliveTimeout: 125_000,
    // A malformed URL or an over-long parameter: answer like every other error, without echoing
    // the URL back.
    frameworkErrors: (_error, _request, reply: FastifyReply) => {
      void reply
        .code(400)
        .header('cache-control', 'no-store')
        .send({ error: { code: 'bad_request', message: 'Bad request' } });
    },
  });

  // Only JSON bodies: a plain-text body can't sneak past the origin check as a "simple" request.
  app.removeContentTypeParser('text/plain');
  registerErrorHandler(app);

  // Fastify's default 404 handler logs the full URL; this one doesn't.
  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
  });

  // API responses are personal or short-lived: nothing is cached unless a route says otherwise.
  app.addHook('onSend', async (_request, reply) => {
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
  });

  app.decorateRequest('session', null);
  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    // No counters in responses: visitors who share a bucket (all onion visitors do) would see
    // each other's attempts.
    addHeadersOnExceeding: {
      'x-ratelimit-limit': false,
      'x-ratelimit-remaining': false,
      'x-ratelimit-reset': false,
    },
    addHeaders: {
      'x-ratelimit-limit': false,
      'x-ratelimit-remaining': false,
      'x-ratelimit-reset': false,
      'retry-after': true,
    },
    errorResponseBuilder: (_request, context) =>
      new HttpError(429, 'rate_limited', `Too many attempts. Try again in ${context.after}.`),
  });
  registerOriginCheck(app, config.PUBLIC_ORIGINS);

  app.get('/api/health', () => ({ status: 'ok' }));
  const providers = deps.payments ?? paymentProviders(config);
  const telephony = deps.telephony === undefined ? telephonyProvider(config) : deps.telephony;
  // Calls go out from the numbers assigned to our calls at the carrier, read once at start.
  const callerNumbers = telephony ? await telephony.callerNumbers() : [];
  const calls = createCallService({ db, config, lists: deps.lists, telephony, callerNumbers, log: app.log });
  app.decorate('calls', calls);
  app.decorate('payments', providers);
  const vpn = deps.vpn ?? createVpnCheck(config.VPN_LISTS);
  app.decorate('vpn', vpn);
  registerAuthRoutes(app, {
    db,
    config,
    altcha: deps.altcha ?? createAltcha({ cost: config.ALTCHA_COST }),
    calls,
  });
  registerAccountRoutes(app, { db, config, calls });
  registerPublicRoutes(app, {
    db,
    config,
    lists: deps.lists,
    providers,
    callsEnabled: calls.enabled,
    callerCountries: calls.callerCountries,
  });
  registerPaymentRoutes(app, { db, config, providers });
  registerCallRoutes(app, { db, service: calls, telephony });
  registerVpnRoutes(app, { db, vpn });

  return app;
}
