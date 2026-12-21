import { normalizeIP } from '@fastify/rate-limit';
import type { FastifyRequest } from 'fastify';
import { createHmac, randomBytes } from 'node:crypto';

/** Caddy's onion site sets this header (and the clearnet site strips it). */
export const ONION_HEADER = 'x-onion-request';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Buckets keyed by HMAC(hourly in-memory key, IP), so old buckets can't be tied back to addresses.
 * IPv6 counts by /64. All onion traffic shares one bucket with a higher limit.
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
