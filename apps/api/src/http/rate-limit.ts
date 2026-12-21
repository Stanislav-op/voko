import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';
import { createHmac, randomBytes } from 'node:crypto';

/** Caddy's onion site sets this header (and the clearnet site strips it). */
export const ONION_HEADER = 'x-onion-request';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Rate-limit buckets keyed by HMAC(random key, client IP). The key lives only in memory and is
 * replaced every hour on a timer, so buckets left in memory can't be tied back to IP addresses
 * once their hour is over. An IPv6 client gets a whole /64, so IPv6 addresses count by their /64.
 * All onion traffic arrives from the Tor daemon, so it shares one bucket with its own, higher limit.
 */
export function createBucketKeys(rotateMs = HOUR_MS) {
  let key = randomBytes(32);
  setInterval(() => {
    key = randomBytes(32);
  }, rotateMs).unref();
  const bucketFor = (ip: string): string =>
    createHmac('sha256', key).update(normalizeIP(ip, 64)).digest('base64url').slice(0, 22);
  return {
    bucketFor,
    keyGenerator: (request: FastifyRequest): string =>
      request.headers[ONION_HEADER] === '1' ? 'onion' : bucketFor(request.ip),
    isOnion: (key: string): boolean => key === 'onion',
  };
}
