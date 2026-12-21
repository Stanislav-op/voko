import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp, ORIGIN, sessionCookie, solveAltcha } from '../test/app.ts';
import { createTestDatabase, type TestDatabase } from '../test/db.ts';
import { errorText, scrub, scrubLine } from './logger.ts';

const PHRASE = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
const IPV4 = '203.0.113.77';
const IPV6 = '2001:db8:85a3::8a2e:370:7334';
const NUMBER = '+447700900123';
const TOKEN = randomBytes(32).toString('base64url');
const SIGNUP_PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

function captureLogs(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { lines, stream };
}

describe('scrub', () => {
  it('removes IP addresses', () => {
    expect(scrub(`from ${IPV4} and ${IPV6} and [::1]:443`)).toBe('from [ip] and [ip] and [[ip]]:443');
    expect(scrub('full 2001:0db8:0000:0000:0000:ff00:0042:8329 end')).toBe('full [ip] end');
  });

  it('removes phone numbers in common shapes', () => {
    for (const n of [
      NUMBER,
      '+44 7700 900123',
      '+1 (415) 555-0100',
      '%2B447700900123',
      '447700900123',
      '07700 900123',
      '06 12 34 56 78',
      '0161/496/0000',
      '+44+7700+900123',
      '%2B44%207700%20900123',
    ]) {
      expect(scrub(`to ${n}.`), n).toBe('to [number].');
    }
  });

  it('removes BIP39 phrases, also URL-encoded and in other case', () => {
    expect(scrub(`{"phrase":"${PHRASE}"}`)).toBe('{"phrase":"[phrase]"}');
    expect(scrub(`failed with ${PHRASE} zzz`)).toBe('failed with [phrase] zzz');
    expect(scrub(encodeURIComponent(PHRASE))).toBe('[phrase]');
    expect(scrub(PHRASE.toUpperCase())).toBe('[phrase]');
  });

  it('keeps short runs of ordinary words that happen to be BIP39 words', () => {
    expect(scrub('the call was able to connect')).toBe('the call was able to connect');
  });

  it('removes session tokens, JWTs and SHA-256 digests', () => {
    expect(scrub(`sid=${TOKEN};`)).toBe('sid=[token];');
    expect(scrub('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl x')).toBe('jwt [token] x');
    expect(scrub(randomBytes(32).toString('hex'))).toBe('[token]');
  });

  it('sees through JSON escapes in a finished log line', () => {
    const line = JSON.stringify({
      msg: `invalid input "to:\n447700900123" from ${PHRASE.replaceAll(' ', '\n')}`,
      err: { words: PHRASE.split(' '), ip: `x\t${IPV4}`, query: `select $1::int` },
    });
    const out = scrubLine(`${line}\n`);
    expect(out.endsWith('}\n')).toBe(true);
    expect(out).not.toMatch(/447700900123|abandon|203\.0/);
    expect(JSON.parse(out)).toMatchObject({ err: { words: ['[phrase]'] } });
  });

  it('catches encoded addresses and tokens, and keeps dates and amounts', () => {
    expect(scrub('ip=2001%3Adb8%3A%3A1&x')).toBe('ip=[ip]&x');
    expect(scrub(`sid%3D${TOKEN}`)).toBe('sid%3D[token]');
    expect(scrub('at 2026-12-08 15:39:25+00 for 10000000')).toBe('at 2026-12-08 15:39:25+00 for [number]');
    expect(scrubLine('{"amountMicros":10000000}\n')).toBe('{"amountMicros":10000000}\n');
  });

  it('prints an error with its causes but without query values', () => {
    const err = new Error('Failed query: select 1\nparams: 447700900123', {
      cause: new Error(`password authentication failed for ${IPV4}`),
    });
    expect(errorText(err)).toBe(
      'Failed query: select 1\nparams: [omitted]: password authentication failed for [ip]',
    );
  });

  it('leaves ordinary log fields alone', () => {
    const line = JSON.stringify({
      time: '2026-11-16T23:40:10.193Z',
      level: 30,
      reqId: randomUUID(),
      req: { method: 'GET', route: '/api/calls/:id' },
      res: { statusCode: 404 },
      responseTime: 1.234567,
      pid: 12345,
      msg: 'request completed in the usual way for this kind of thing',
    });
    expect(scrub(line)).toBe(line);
  });
});

describe('request logging', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t.drop();
  });

  it('never writes client IPs, phone numbers, phrases or session tokens', async () => {
    const { lines, stream } = captureLogs();
    const { app } = await buildTestApp(t.db, {
      config: { TRUST_PROXY: 'true', LOG_LEVEL: 'info' },
      logStream: stream,
      routes: (app) => {
        app.get('/api/test-error', () => {
          throw new Error(`lookup failed for ${NUMBER} from ${IPV4} with ${PHRASE}`);
        });
        // Drizzle puts query parameters into its error messages; they must never reach the log.
        app.get('/api/test-db-error', () => {
          const cause = Object.assign(new Error('duplicate key value violates unique constraint'), {
            code: '23505',
            detail: `Key (to)=(${NUMBER}) already exists.`,
          });
          throw new Error(
            `Failed query: insert into "calls" ("destination") values ($1)\nparams: 07400123456,${PHRASE}`,
            { cause },
          );
        });
      },
    });

    const headers = {
      'x-forwarded-for': `${IPV4}, ${IPV6}`,
      'x-real-ip': IPV4,
      cookie: `__Host-sid=${TOKEN}`,
      authorization: `Bearer ${TOKEN}`,
    };
    await app.inject({ method: 'GET', url: '/api/health', headers });
    await app.inject({
      method: 'GET',
      url: `/api/calls/${encodeURIComponent(NUMBER)}?phrase=${encodeURIComponent(PHRASE)}`,
      headers,
    });
    await app.inject({ method: 'GET', url: '/api/test-error', headers });
    await app.inject({ method: 'GET', url: '/api/test-db-error', headers });
    await app.inject({
      method: 'POST',
      url: '/api/health',
      headers,
      payload: { phrase: PHRASE, to: NUMBER },
    });

    // A full signup, login and logout: the phrase travels in bodies, the session in cookies.
    const json = { ...headers, origin: ORIGIN };
    const signup = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: json,
      payload: { phrase: SIGNUP_PHRASE, altcha: await solveAltcha(app) },
    });
    expect(signup.statusCode).toBe(201);
    const cookie = sessionCookie(signup);
    await app.inject({ method: 'GET', url: '/api/account', headers: { ...headers, cookie } });
    await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: json,
      payload: { phrase: SIGNUP_PHRASE, altcha: await solveAltcha(app) },
    });
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...json, cookie } });
    await app.close();

    const log = lines.join('');
    // Requests aren't logged one by one; only the two failures are.
    expect(lines.length).toBe(2);
    expect(log).not.toContain('incoming request');
    expect(log).not.toContain('request completed');
    const sessionToken = cookie.slice('__Host-sid='.length);
    for (const secret of [
      IPV4,
      IPV6,
      '7700900123',
      '900123',
      '07400123456',
      'abandon ability',
      'Key (to)',
      TOKEN,
      sessionToken,
      'legal winner thank',
    ]) {
      expect(log, secret).not.toContain(secret);
    }
    expect(log).toContain('"route":"/api/test-error"');
    expect(log).toContain('lookup failed for [number] from [ip] with [phrase]');
    expect(log).toContain('params: [omitted]');
    expect(log).toContain('"code":"23505"');
  });
});
