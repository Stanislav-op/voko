import { normalizePhrase, phraseProblem } from '@app/shared/passphrase';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Db } from '../../db/client.ts';
import { accounts } from '../../db/schema.ts';
import { HttpError, parseWith } from '../../http/errors.ts';
import { createBucketKeys } from '../../http/rate-limit.ts';
import { clearSessionCookie, requireSession, sessionOf, setSessionCookie } from '../../http/session.ts';
import type { CallService } from '../calls/service.ts';
import type { Altcha } from './altcha.ts';
import { phraseLookup } from './lookup.ts';
import { createSession, deleteAccountSessions, deleteSession } from './sessions.ts';

const Credentials = z.object({
  phrase: z.string().max(400),
  altcha: z.string().max(8192),
});

export interface AuthDeps {
  db: Db;
  config: Config;
  altcha: Altcha;
  calls: CallService;
}

function checkedPhrase(raw: string): string {
  const phrase = normalizePhrase(raw);
  const problem = phraseProblem(phrase);
  if (problem?.kind === 'word_count') {
    throw new HttpError(400, 'invalid_phrase', `Your passphrase has 12 words; this has ${problem.count}.`);
  }
  if (problem)
    throw new HttpError(400, 'invalid_phrase', 'That passphrase isn’t valid. Check each word for typos.');
  return phrase;
}

export function registerAuthRoutes(app: FastifyInstance, { db, config, altcha, calls }: AuthDeps): void {
  const buckets = createBucketKeys();
  // Counted only once the proof of work has been checked (preValidation runs first), so requests
  // without a solved challenge can't use up an allowance. Onion visitors all arrive from the Tor
  // daemon and would share one bucket, which one of them could use up for everyone, so they aren't
  // counted: Tor's proof-of-work defence handles floods, and every attempt needs a solved challenge.
  const onion = (_request: unknown, key: string): boolean => buckets.isOnion(key);
  const limit = (max: number, timeWindow: string) => ({
    rateLimit: {
      hook: 'preHandler' as const,
      max,
      timeWindow,
      keyGenerator: buckets.keyGenerator,
      allowList: onion,
    },
  });

  const proofOfWork = async (request: FastifyRequest): Promise<void> => {
    const { altcha: payload } = parseWith(Credentials, request.body);
    if (!(await altcha.verify(payload))) {
      throw new HttpError(400, 'altcha_failed', 'The anti-bot check failed or expired. Please try again.');
    }
  };

  // A challenge costs the server one key derivation of ALTCHA_COST rounds (under a millisecond).
  app.get(
    '/api/altcha/challenge',
    {
      config: {
        rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: buckets.keyGenerator, allowList: onion },
      },
    },
    () => altcha.challenge(),
  );

  app.post(
    '/api/auth/signup',
    { preValidation: proofOfWork, config: limit(config.RATE_LIMIT_SIGNUP_PER_HOUR, '1 hour') },
    async (request, reply) => {
      const body = parseWith(Credentials, request.body);
      const lookup = phraseLookup(config.SERVER_PEPPER, checkedPhrase(body.phrase));
      const [account] = await db
        .insert(accounts)
        .values({ lookup })
        .onConflictDoNothing()
        .returning({ id: accounts.id });
      if (!account) throw new HttpError(409, 'phrase_taken', 'Generate a new passphrase and try again.');
      setSessionCookie(
        reply,
        await createSession(db, account.id, config.SESSION_TTL_DAYS),
        config.SESSION_TTL_DAYS,
      );
      return reply.code(201).send({ id: account.id });
    },
  );

  app.post(
    '/api/auth/login',
    { preValidation: proofOfWork, config: limit(config.RATE_LIMIT_LOGIN_PER_15MIN, '15 minutes') },
    async (request, reply) => {
      const body = parseWith(Credentials, request.body);
      const lookup = phraseLookup(config.SERVER_PEPPER, checkedPhrase(body.phrase));
      const [account] = await db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.lookup, lookup));
      const unknown = new HttpError(
        401,
        'unknown_phrase',
        'No account uses this passphrase. Check it word by word.',
      );
      if (!account) throw unknown;
      // The account may be deleted between the lookup and here (a foreign-key violation).
      const token = await createSession(db, account.id, config.SESSION_TTL_DAYS).catch((err: unknown) => {
        const e = err as { code?: string; cause?: { code?: string } };
        throw (e.cause?.code ?? e.code) === '23503' ? unknown : err;
      });
      setSessionCookie(reply, token, config.SESSION_TTL_DAYS);
      return { id: account.id };
    },
  );

  app.post('/api/auth/logout', { preHandler: requireSession(db) }, async (request, reply) => {
    await deleteSession(db, sessionOf(request).tokenHash);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });

  app.post('/api/auth/logout-all', { preHandler: requireSession(db) }, async (request, reply) => {
    const { accountId } = sessionOf(request);
    await deleteAccountSessions(db, accountId);
    // Whoever else was logged in must not keep a call going either.
    await calls.endCalls(accountId);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });
}
