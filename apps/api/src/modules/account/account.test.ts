import { generatePhrase } from '@app/shared/passphrase';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp, ORIGIN, sessionCookie, solveAltcha } from '../../../test/app.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { accounts, sessions } from '../../db/schema.ts';

let t: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDatabase();
  ({ app } = await buildTestApp(t.db, { config: { RATE_LIMIT_SIGNUP_PER_HOUR: '100' } }));
});

afterAll(async () => {
  await app.close();
  await t.drop();
});

async function signedUp(phrase: string): Promise<{ id: string; cookie: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { phrase, altcha: await solveAltcha(app) },
  });
  return { id: response.json<{ id: string }>().id, cookie: sessionCookie(response) };
}

describe('session check', () => {
  it('answers 200 with or without a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/me' })).json()).toEqual({ account: null });
    const { id, cookie } = await signedUp(generatePhrase());
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.json()).toMatchObject({ account: { id, balanceMicros: 0, status: 'active' } });
  });
});

describe('account deletion', () => {
  it('needs explicit confirmation, then removes every trace at once', async () => {
    const phrase = generatePhrase();
    const { id, cookie } = await signedUp(phrase);
    await t.db.update(accounts).set({ balanceMicros: 1_000_000 }).where(eq(accounts.id, id));

    const unconfirmed = await app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { cookie, origin: ORIGIN },
      payload: {},
    });
    expect(unconfirmed.statusCode).toBe(400);

    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { cookie, origin: ORIGIN },
      payload: { confirm: true },
    });
    expect(deleted.statusCode).toBe(204);
    expect(deleted.cookies.find((c) => c.name === '__Host-sid')?.value).toBe('');
    for (const table of [accounts, sessions]) {
      expect(
        await t.db
          .select()
          .from(table)
          .where(eq('accountId' in table ? table.accountId : accounts.id, id)),
      ).toHaveLength(0);
    }

    const again = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN },
      payload: { phrase, altcha: await solveAltcha(app) },
    });
    expect(again.json()).toMatchObject({ error: { code: 'unknown_phrase' } });
  });
});
