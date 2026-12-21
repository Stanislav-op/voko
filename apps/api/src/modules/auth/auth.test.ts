import { generatePhrase, normalizePhrase } from '@app/shared/passphrase';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTestApp, ORIGIN, sessionCookie, solveAltcha } from '../../../test/app.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { accounts, appMeta, sessions } from '../../db/schema.ts';
import { createBucketKeys } from '../../http/rate-limit.ts';
import { createAltcha } from './altcha.ts';
import { phraseLookup } from './lookup.ts';
import { PepperMismatchError, verifyPepper } from './pepper.ts';

// Valid BIP39 test vectors.
const PHRASE_A = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const PHRASE_B = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';
const PHRASE_C = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';

let t: TestDatabase;
let app: FastifyInstance;
let pepper: Buffer;

beforeAll(async () => {
  t = await createTestDatabase();
  const built = await buildTestApp(t.db);
  app = built.app;
  pepper = built.config.SERVER_PEPPER;
});

afterAll(async () => {
  await app.close();
  await t.drop();
});

const post = async (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers: { origin: ORIGIN, ...headers } });

const signup = async (phrase: string) => post('/api/auth/signup', { phrase, altcha: await solveAltcha(app) });
const login = async (phrase: string) => post('/api/auth/login', { phrase, altcha: await solveAltcha(app) });

describe('signup and login', () => {
  it('creates an account from a phrase and stores only its HMAC lookup', async () => {
    const response = await signup(PHRASE_A);
    expect(response.statusCode).toBe(201);
    const cookie = response.cookies.find((c) => c.name === '__Host-sid');
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: 30 * 24 * 3600,
    });
    expect(cookie?.domain).toBeUndefined();

    const { id } = response.json<{ id: string }>();
    const [row] = await t.db.select().from(accounts).where(eq(accounts.id, id));
    expect(row?.lookup).toEqual(phraseLookup(pepper, PHRASE_A));
    // Nothing anywhere in the database contains the phrase.
    const dump = await t.db.execute(
      sql`select string_agg(t::text, ' ') as all from (select * from accounts) t`,
    );
    expect(JSON.stringify(dump.rows)).not.toContain('legal');
  });

  it('uses a cookie without Secure on the onion site, and reads it only there', async () => {
    const onion = { 'x-onion-request': '1' };
    const response = await post(
      '/api/auth/login',
      { phrase: PHRASE_A, altcha: await solveAltcha(app) },
      onion,
    );
    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((c) => c.name === 'sid');
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
    expect(cookie?.secure).toBeFalsy();
    expect(response.cookies.find((c) => c.name === '__Host-sid')).toBeUndefined();
    const account = (headers: Record<string, string>) =>
      app.inject({
        method: 'GET',
        url: '/api/account',
        headers: { cookie: `sid=${cookie?.value}`, ...headers },
      });
    expect((await account(onion)).statusCode).toBe(200);
    expect((await account({})).statusCode).toBe(401);
    const logout = await post('/api/auth/logout', {}, { cookie: `sid=${cookie?.value}`, ...onion });
    expect(logout.cookies.find((c) => c.name === 'sid')?.value).toBe('');
  });

  it('logs in with the same phrase however it is typed', async () => {
    const messy = `  ${PHRASE_A.toUpperCase().replaceAll(' ', '   ')}\n`;
    expect(normalizePhrase(messy)).toBe(PHRASE_A);
    const response = await login(messy);
    expect(response.statusCode).toBe(200);
    const account = await app.inject({
      method: 'GET',
      url: '/api/account',
      headers: { cookie: sessionCookie(response) },
    });
    expect(account.json()).toMatchObject({ balanceMicros: 0, status: 'active' });
    expect(JSON.stringify(account.json())).not.toContain('lookup');
  });

  it('refuses unknown, malformed and duplicate phrases with clear errors', async () => {
    expect((await login(PHRASE_B)).json()).toMatchObject({ error: { code: 'unknown_phrase' } });
    const short = await login(PHRASE_B.split(' ').slice(0, 11).join(' '));
    expect(short.statusCode).toBe(400);
    expect(short.json()).toMatchObject({
      error: { code: 'invalid_phrase', message: 'Your passphrase has 12 words; this has 11.' },
    });
    expect((await login(PHRASE_C.replace('wrong', 'zoo'))).json()).toMatchObject({
      error: { code: 'invalid_phrase' },
    });
    expect((await signup(PHRASE_A)).statusCode).toBe(409);
  });

  it('requires the account endpoint to have a session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/account' })).statusCode).toBe(401);
    const forged = await app.inject({
      method: 'GET',
      url: '/api/account',
      headers: { cookie: `__Host-sid=${'a'.repeat(43)}` },
    });
    expect(forged.statusCode).toBe(401);
  });
});

describe('ALTCHA', () => {
  it('rejects missing, garbage, forged and replayed solutions', async () => {
    expect((await post('/api/auth/login', { phrase: PHRASE_A })).json()).toMatchObject({
      error: { code: 'invalid_request' },
    });
    expect((await post('/api/auth/login', { phrase: PHRASE_A, altcha: 'bm9wZQ==' })).json()).toMatchObject({
      error: { code: 'altcha_failed' },
    });

    const payload = await solveAltcha(app);
    const forged = JSON.parse(Buffer.from(payload, 'base64').toString()) as {
      challenge: { parameters: { cost: number } };
    };
    forged.challenge.parameters.cost = 2;
    const forgedPayload = Buffer.from(JSON.stringify(forged)).toString('base64');
    expect((await post('/api/auth/login', { phrase: PHRASE_A, altcha: forgedPayload })).statusCode).toBe(400);

    expect((await post('/api/auth/login', { phrase: PHRASE_A, altcha: payload })).statusCode).toBe(200);
    expect((await post('/api/auth/login', { phrase: PHRASE_A, altcha: payload })).json()).toMatchObject({
      error: { code: 'altcha_failed' },
    });
  });

  it('rejects expired challenges and challenges from before a restart', async () => {
    // A challenge issued two minutes ago with a one-minute lifetime.
    const altcha = createAltcha({ cost: 1, ttlSecs: 60, now: () => Date.now() - 120_000 });
    const { app: other } = await buildTestApp(t.db, { altcha });
    const stale = await solveAltcha(other);
    expect(await altcha.verify(stale)).toBe(false);

    const beforeRestart = await solveAltcha(app);
    expect(await createAltcha({ cost: 1 }).verify(beforeRestart)).toBe(false);
    await other.close();
  });
});

describe('sessions', () => {
  it('logs out one session, then everywhere', async () => {
    await signup(PHRASE_B);
    const one = sessionCookie(await login(PHRASE_B));
    const two = sessionCookie(await login(PHRASE_B));
    const me = (cookie: string) => app.inject({ method: 'GET', url: '/api/account', headers: { cookie } });

    const logout = await post('/api/auth/logout', {}, { cookie: one });
    expect(logout.statusCode).toBe(204);
    expect(logout.cookies.find((c) => c.name === '__Host-sid')?.value).toBe('');
    expect((await me(one)).statusCode).toBe(401);
    expect((await me(two)).statusCode).toBe(200);

    const three = sessionCookie(await login(PHRASE_B));
    expect((await post('/api/auth/logout-all', {}, { cookie: two })).statusCode).toBe(204);
    expect((await me(two)).statusCode).toBe(401);
    expect((await me(three)).statusCode).toBe(401);
  });

  it('keeps only the day a login expires, never the time it was made', async () => {
    const response = await login(PHRASE_A);
    const { id } = response.json<{ id: string }>();
    const rows = await t.db.execute<{ expires_at: Date }>(
      sql`select * from sessions where account_id = ${id}`,
    );
    for (const row of rows.rows) {
      expect(Object.keys(row).sort()).toEqual(['account_id', 'expires_at', 'token_hash']);
      const expires = new Date(row.expires_at);
      expect(expires.toISOString()).toMatch(/T00:00:00\.000Z$/);
      // At least the 30-day lifetime, at most a day more.
      const days = (expires.getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThanOrEqual(30);
      expect(days).toBeLessThanOrEqual(31);
    }
  });

  it('expires sessions after their lifetime', async () => {
    const cookie = sessionCookie(await login(PHRASE_A));
    await t.db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await app.inject({ method: 'GET', url: '/api/account', headers: { cookie } })).statusCode).toBe(
      401,
    );
  });
});

describe('origin check', () => {
  it('refuses state changes that do not come from our own pages', async () => {
    const body = { phrase: PHRASE_A, altcha: 'x' };
    const noOrigin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: body });
    expect(noOrigin.json()).toMatchObject({ error: { code: 'bad_origin' } });
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: body,
      headers: { origin: 'https://evil.example' },
    });
    expect(foreign.statusCode).toBe(403);
    const crossSite = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: body,
      headers: { origin: 'null', 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.statusCode).toBe(403);
    // "Origin: null" (sent because of Referrer-Policy: no-referrer) is fine when the browser
    // says the request is same-origin.
    const sameSite = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: body,
      headers: { origin: 'null', 'sec-fetch-site': 'same-origin' },
    });
    expect(sameSite.json()).toMatchObject({ error: { code: 'altcha_failed' } });
  });

  it('only accepts JSON bodies', async () => {
    const text = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: '{"phrase":"x"}',
      headers: { origin: ORIGIN, 'content-type': 'text/plain' },
    });
    expect(text.statusCode).toBe(415);
  });
});

describe('rate limits', () => {
  it('limits signups per hashed IP bucket, and never counts onion visitors', async () => {
    const { app: limited } = await buildTestApp(t.db, {
      config: { RATE_LIMIT_SIGNUP_PER_HOUR: '2' },
    });
    const attempt = async (headers: Record<string, string>, solved = true) =>
      limited.inject({
        method: 'POST',
        url: '/api/auth/signup',
        remoteAddress: '10.0.0.1',
        payload: { phrase: 'x', altcha: solved ? await solveAltcha(limited) : 'x' },
        headers: { origin: ORIGIN, ...headers },
      });
    const fromA = { 'x-forwarded-for': '203.0.113.5' };
    // Without a solved challenge an attempt doesn't count, so nobody can use up a shared allowance
    // for free.
    for (let i = 0; i < 5; i += 1) {
      expect((await attempt(fromA, false)).json()).toMatchObject({ error: { code: 'altcha_failed' } });
    }
    expect((await attempt(fromA)).statusCode).toBe(400);
    expect((await attempt(fromA)).statusCode).toBe(400);
    const blocked = await attempt(fromA);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: 'rate_limited' } });
    // No counters that visitors sharing a bucket could watch.
    expect(Object.keys(blocked.headers).filter((h) => h.startsWith('x-ratelimit'))).toEqual([]);
    expect((await attempt({ 'x-forwarded-for': '203.0.113.6' })).statusCode).toBe(400);
    // All onion visitors share one address: one of them could otherwise lock out the rest.
    for (let i = 0; i < 5; i += 1) expect((await attempt({ 'x-onion-request': '1' })).statusCode).toBe(400);
    await limited.close();
  });

  it('never limits onion logins, so one visitor can’t lock the others out', async () => {
    const { app: limited } = await buildTestApp(t.db, {
      config: { RATE_LIMIT_LOGIN_PER_15MIN: '1' },
    });
    const login = async (headers: Record<string, string>) =>
      limited.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { phrase: generatePhrase(), altcha: await solveAltcha(limited) },
        headers: { origin: ORIGIN, ...headers },
      });
    for (let i = 0; i < 3; i += 1) expect((await login({ 'x-onion-request': '1' })).statusCode).toBe(401);
    expect((await login({ 'x-forwarded-for': '203.0.113.7' })).statusCode).toBe(401);
    expect((await login({ 'x-forwarded-for': '203.0.113.7' })).statusCode).toBe(429);
    await limited.close();
  });

  it('never limits challenges for onion visitors, who all share one address', async () => {
    const { app: limited } = await buildTestApp(t.db);
    const challenge = (headers: Record<string, string>) =>
      limited.inject({ method: 'GET', url: '/api/altcha/challenge', headers });
    for (let i = 0; i < 130; i += 1)
      expect((await challenge({ 'x-onion-request': '1' })).statusCode).toBe(200);
    const codes = [];
    for (let i = 0; i < 121; i += 1) codes.push((await challenge({})).statusCode);
    expect(codes.at(-1)).toBe(429);
    await limited.close();
  });

  it('keys buckets by a rotating HMAC that never contains the IP', () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const keys = createBucketKeys(1000);
    const first = keys.bucketFor('203.0.113.5');
    expect(first).not.toContain('203');
    expect(keys.bucketFor('203.0.113.5')).toBe(first);
    expect(keys.bucketFor('203.0.113.6')).not.toBe(first);
    // One IPv6 client holds a whole /64.
    expect(keys.bucketFor('2001:db8:1:2::1')).toBe(keys.bucketFor('2001:db8:1:2:ffff:ffff:ffff:9'));
    expect(keys.bucketFor('2001:db8:1:3::1')).not.toBe(keys.bucketFor('2001:db8:1:2::1'));
    // Replaced on a timer, so an idle server doesn't keep the key either.
    vi.advanceTimersByTime(1000);
    expect(keys.bucketFor('203.0.113.5')).not.toBe(first);
    vi.useRealTimers();
  });
});

describe('pepper check', () => {
  it('records the pepper fingerprint on a new database and refuses a different pepper', async () => {
    const fresh = await createTestDatabase();
    try {
      await verifyPepper(fresh.db, pepper);
      await verifyPepper(fresh.db, pepper);
      await expect(verifyPepper(fresh.db, Buffer.alloc(32, 9))).rejects.toBeInstanceOf(PepperMismatchError);
    } finally {
      await fresh.drop();
    }
  });

  it('refuses any pepper for a database that has accounts but no fingerprint', async () => {
    await t.db.insert(accounts).values({ lookup: phraseLookup(pepper, generatePhrase()) });
    await t.db.delete(appMeta).where(eq(appMeta.key, 'pepper_fingerprint'));
    await expect(verifyPepper(t.db, pepper)).rejects.toBeInstanceOf(PepperMismatchError);
  });
});
