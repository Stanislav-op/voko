import { deriveKey } from 'altcha-lib/algorithms/pbkdf2';
import { solveChallenge, type Challenge } from 'altcha-lib';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { Writable } from 'node:stream';
import { buildApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { Db } from '../src/db/client.ts';
import type { Altcha } from '../src/modules/auth/altcha.ts';
import { createVpnCheck, type VpnCheck } from '../src/modules/vpn/vpn.ts';
import type { PaymentProvider } from '../src/providers/payments/types.ts';
import type { TelephonyProvider } from '../src/providers/telephony/types.ts';
import { loadNumberLists } from '../src/modules/rates/lists.ts';
import { testConfig } from './config.ts';

export const ORIGIN = 'https://example.org';

export async function buildTestApp(
  db: Db,
  options: {
    config?: Record<string, string>;
    altcha?: Altcha;
    logStream?: Writable;
    /** Payment providers; none unless given. */
    payments?: PaymentProvider[];
    /** The carrier; calls are off unless given. */
    telephony?: TelephonyProvider;
    /** VPN lists; none loaded unless given. */
    vpn?: VpnCheck;
    /** Extra routes to register before the app boots. */
    routes?: (app: FastifyInstance) => void;
  } = {},
): Promise<{ app: FastifyInstance; config: Config }> {
  const config = testConfig({ ALTCHA_COST: '1', ...options.config });
  const app = await buildApp({
    config,
    db,
    lists: loadNumberLists(config),
    ...(options.altcha ? { altcha: options.altcha } : {}),
    ...(options.logStream ? { logStream: options.logStream } : {}),
    payments: options.payments ?? [],
    telephony: options.telephony ?? null,
    vpn: options.vpn ?? createVpnCheck([]),
  });
  options.routes?.(app);
  await app.ready();
  return { app, config };
}

/** Fetches a challenge and solves it like the browser widget would, returning the payload. */
export async function solveAltcha(app: FastifyInstance): Promise<string> {
  const response = await app.inject({ method: 'GET', url: '/api/altcha/challenge' });
  const challenge = response.json<Challenge>();
  const solution = await solveChallenge({ challenge, deriveKey });
  if (!solution) throw new Error('could not solve the challenge');
  return Buffer.from(
    JSON.stringify({
      challenge: { parameters: challenge.parameters, signature: challenge.signature },
      solution,
    }),
  ).toString('base64');
}

/** The session cookie from a response, as a request Cookie header value. */
export function sessionCookie(response: LightMyRequestResponse): string {
  const cookie = response.cookies.find((c) => c.name === '__Host-sid');
  if (!cookie?.value) throw new Error('no session cookie');
  return `__Host-sid=${cookie.value}`;
}
