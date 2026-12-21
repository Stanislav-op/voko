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
    calls: CallService;
    payments: readonly PaymentProvider[];
    vpn: VpnCheck;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  lists: NumberLists;
  /** Tests inject one with a fake clock. */
  altcha?: Altcha;
  /** Tests pass a capturing stream. */
  logStream?: Writable;
  /** Tests pass stand-ins. */
  payments?: PaymentProvider[];
  /** null: calls off. */
  telephony?: TelephonyProvider | null;
  vpn?: VpnCheck;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, db, logStream } = deps;
  const app = Fastify({
    logger: loggerOptions(config.LOG_LEVEL, logStream),
    trustProxy: config.TRUST_PROXY,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    // Only failures: a line per request would be a visit history.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    // A client that sends its request a byte at a time can't hold a connection open for long.
    requestTimeout: 30_000,
    // Longer than Caddy's idle upstream timeout (2 min), so it never reuses a closed connection.
    keepAliveTimeout: 125_000,
    // Malformed URLs answer like any error, without echoing the URL.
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
    // No counters: visitors sharing a bucket (all onion visitors) would see each other's attempts.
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
  // Read once at start.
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
