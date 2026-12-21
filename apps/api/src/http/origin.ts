import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request forgery defence on top of SameSite=Strict cookies: every state-changing
 * request must come from one of our own origins. With "Referrer-Policy: no-referrer" browsers
 * may send "Origin: null" on same-origin requests, so Sec-Fetch-Site is accepted as proof too.
 * Webhooks are exempt; their signatures authenticate them.
 */
export function registerOriginCheck(app: FastifyInstance, origins: readonly string[]): void {
  const allowed = new Set(origins);
  app.addHook('onRequest', (request, _reply, done) => {
    const origin = request.headers.origin;
    const sameOrigin =
      (origin !== undefined && origin !== 'null' && allowed.has(origin)) ||
      ((origin === undefined || origin === 'null') && request.headers['sec-fetch-site'] === 'same-origin');
    if (SAFE_METHODS.has(request.method) || request.url.startsWith('/api/webhooks/') || sameOrigin) {
      done();
      return;
    }
    done(new HttpError(403, 'bad_origin', 'This request did not come from this site.'));
  });
}
