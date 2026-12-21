// Self-hosted ALTCHA proof-of-work (no third-party service, no tracking). The signing keys are
// generated at start-up and never stored: after a restart old challenges simply fail and the
// browser solves a new one, so the in-memory replay guard never has a gap.
import { createChallenge, randomInt, verifySolution, type Challenge } from 'altcha-lib';
import { deriveKey } from 'altcha-lib/algorithms/pbkdf2';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const PayloadSchema = z.object({
  challenge: z.object({
    parameters: z.looseObject({ nonce: z.string().min(1), algorithm: z.string() }),
    signature: z.string().optional(),
  }),
  solution: z.object({
    counter: z.number().int().nonnegative(),
    derivedKey: z.string(),
    time: z.number().optional(),
  }),
});

export interface AltchaOptions {
  /** PBKDF2 iterations per attempt. */
  cost: number;
  /** The secret counter is picked from this range; the browser tries counters until it finds it. */
  counterRange?: [number, number];
  ttlSecs?: number;
  now?: () => number;
}

export interface Altcha {
  challenge(): Promise<Challenge>;
  /** True once per valid, unexpired solution; replays return false. */
  verify(encodedPayload: unknown): Promise<boolean>;
}

export function createAltcha(options: AltchaOptions): Altcha {
  const signatureSecret = randomBytes(32).toString('hex');
  const keySecret = randomBytes(32).toString('hex');
  const [minCounter, maxCounter] = options.counterRange ?? [500, 2500];
  const ttlMs = (options.ttlSecs ?? 600) * 1000;
  const now = options.now ?? Date.now;
  const used = new Map<string, number>(); // nonce → expiry (ms)

  const forgetExpired = (): void => {
    const t = now();
    // Insertion order is expiry order: stop at the first one still valid.
    for (const [nonce, expiresAt] of used) {
      if (expiresAt > t) break;
      used.delete(nonce);
    }
  };

  return {
    challenge: () =>
      createChallenge({
        algorithm: 'PBKDF2/SHA-256',
        cost: options.cost,
        counter: randomInt(minCounter, maxCounter),
        deriveKey,
        hmacSignatureSecret: signatureSecret,
        hmacKeySignatureSecret: keySecret,
        expiresAt: new Date(now() + ttlMs),
      }),

    async verify(encodedPayload) {
      if (typeof encodedPayload !== 'string' || encodedPayload.length > 8192) return false;
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(encodedPayload, 'base64').toString('utf8'));
      } catch {
        return false;
      }
      const parsed = PayloadSchema.safeParse(decoded);
      if (!parsed.success) return false;
      const payload = parsed.data;
      const result = await verifySolution({
        challenge: payload.challenge as unknown as Challenge,
        solution: payload.solution,
        deriveKey,
        hmacSignatureSecret: signatureSecret,
        hmacKeySignatureSecret: keySecret,
      });
      if (!result.verified) return false;
      // Record the nonce only after verification, so junk can't fill the map.
      forgetExpired();
      const nonce = payload.challenge.parameters.nonce;
      if (used.has(nonce)) return false;
      used.set(nonce, now() + ttlMs);
      return true;
    },
  };
}
