import { generatePhrase } from '@app/shared/passphrase';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp, ORIGIN, sessionCookie, solveAltcha } from '../../../test/app.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { ONION_HEADER } from '../../http/rate-limit.ts';
import { createVpnCheck, parseRanges } from './vpn.ts';

const LISTS: Record<string, string> = {
  'https://lists.test/v4.txt':
    '# VPN ranges\n10.8.0.0/16\n203.0.113.7 ; one server\n\nnot-an-ip\n1.0.0.0/4\n',
  'https://lists.test/servers.json': JSON.stringify([
    { hostname: 'se-1', ipv4_addr_in: '198.51.100.9', ipv6_addr_in: '2001:db8::9', active: true },
  ]),
};

const fakeFetch =
  (lists: Record<string, string>): typeof fetch =>
  (url) => {
    const body = typeof url === 'string' ? lists[url] : undefined;
    return Promise.resolve(body === undefined ? new Response('', { status: 404 }) : new Response(body));
  };

describe('parseRanges', () => {
  it('reads one range per line, skipping comments, junk and very wide ranges', () => {
    expect(parseRanges(LISTS['https://lists.test/v4.txt'] ?? '')).toEqual(['10.8.0.0/16', '203.0.113.7']);
  });

  it('reads addresses out of a JSON server list', () => {
    expect(parseRanges(LISTS['https://lists.test/servers.json'] ?? '')).toEqual([
      '198.51.100.9',
      '2001:db8::9',
    ]);
    expect(parseRanges('{ broken')).toEqual([]);
  });
});

describe('createVpnCheck', () => {
  it('knows nothing until the lists load, then matches addresses', async () => {
    const check = createVpnCheck(Object.keys(LISTS), fakeFetch(LISTS));
    expect(check.isVpn('10.8.1.2')).toBeNull();
    expect(await check.refresh()).toEqual({ ranges: 4, failed: 0 });
    expect(check.isVpn('10.8.1.2')).toBe(true);
    expect(check.isVpn('::ffff:203.0.113.7')).toBe(true);
    expect(check.isVpn('2001:db8::9')).toBe(true);
    expect(check.isVpn('192.0.2.1')).toBe(false);
    expect(check.isVpn('2001:db8::10')).toBe(false);
  });

  it('keeps the old lists when a download fails', async () => {
    const lists = { ...LISTS };
    const check = createVpnCheck(Object.keys(LISTS), fakeFetch(lists));
    await check.refresh();
    for (const url of Object.keys(lists)) delete lists[url];
    expect(await check.refresh()).toEqual({ ranges: 0, failed: 2 });
    expect(check.isVpn('10.8.1.2')).toBe(true);
  });
});

describe('GET /api/vpn', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  let cookie: string;

  beforeAll(async () => {
    t = await createTestDatabase();
    const vpn = createVpnCheck(Object.keys(LISTS), fakeFetch(LISTS));
    await vpn.refresh();
    ({ app } = await buildTestApp(t.db, { vpn }));
    const signup = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { origin: ORIGIN },
      payload: { phrase: generatePhrase(), altcha: await solveAltcha(app) },
    });
    cookie = sessionCookie(signup);
  });

  afterAll(async () => {
    await app.close();
    await t.drop();
  });

  const check = (remoteAddress: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: '/api/vpn', remoteAddress, headers: { cookie, ...headers } });

  it('needs a session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/vpn', remoteAddress: '10.8.1.2' });
    expect(response.statusCode).toBe(401);
  });

  it("says whether the visitor's address is on a list", async () => {
    expect((await check('10.8.1.2')).json()).toEqual({ vpn: true });
    expect((await check('192.0.2.1')).json()).toEqual({ vpn: false });
  });

  it('has nothing to say about onion visitors', async () => {
    const onionCookie = cookie.replace('__Host-sid', 'sid');
    const response = await check('127.0.0.1', { [ONION_HEADER]: '1', cookie: onionCookie });
    expect(response.json()).toEqual({ vpn: null });
  });
});
