import { parseUsd } from '@app/shared';
import { generatePhrase } from '@app/shared/passphrase';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp, ORIGIN, sessionCookie, solveAltcha } from '../../../test/app.ts';
import { testConfig } from '../../../test/config.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { fakeTelnyx } from '../../../test/telnyx.ts';
import { runCli } from '../../cli.ts';
import { accounts, appMeta, rates } from '../../db/schema.ts';
import { createTelnyx } from '../../providers/telephony/telnyx.ts';
import { setAccountStatus } from '../account/accounts.ts';
import { parseRateDeck } from '../rates/deck.ts';
import { loadNumberLists } from '../rates/lists.ts';
import { replaceRates } from '../rates/rates.ts';
import type { LiveCall } from './service.ts';

const UK_MOBILE = '+447400123456'; // $0.02 cost → $0.039/min
const UK_FIXED = '+442071234567';
const UK_CALLER = '+442079460000';
const US_CALLER = '+12025550199';

const BASE = {
  RATE_LIMIT_SIGNUP_PER_HOUR: '1000',
  RATE_LIMIT_CALLS_PER_MIN: '1000',
};

interface Harness {
  app: FastifyInstance;
  api: ReturnType<typeof fakeTelnyx>;
  logs: string[];
}

let t: TestDatabase;
const harnesses: Harness[] = [];
const DECK = parseRateDeck(
  '44,United Kingdom,0.0045\n447,United Kingdom - Mobile,0.02\n1,United States,0.005\n',
);
/** The rate table as `rates:import` leaves it with our UK and US numbers. */
const importRates = (rows = DECK.rows, numbers = [UK_CALLER, US_CALLER]) =>
  replaceRates(
    t.db,
    ['GB', 'US'].flatMap((origin) => rows.map((r) => ({ ...r, origin }))),
    numbers,
  );

beforeAll(async () => {
  t = await createTestDatabase();
  await importRates();
});
afterAll(async () => {
  for (const h of harnesses) await h.app.close();
  await t.drop();
});

async function harness(config: Record<string, string> = {}, more: string[] = []): Promise<Harness> {
  const api = fakeTelnyx();
  // The fake account has UK_CALLER on the Call Control app; add a US number, and one elsewhere.
  api.numbers.push(
    { phone_number: US_CALLER, connection_id: 'app-1', status: 'active' },
    { phone_number: '+33140000000', connection_id: 'other-app', status: 'active' },
    ...more.map((phone_number) => ({ phone_number, connection_id: 'app-1', status: 'active' })),
  );
  const logs: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, done) {
      logs.push(String(chunk));
      done();
    },
  });
  const { app } = await buildTestApp(t.db, {
    config: { ...BASE, ...config },
    logStream,
    telephony: createTelnyx({
      apiKey: 'KEY_TEST',
      publicKey: api.publicKey,
      credentialConnectionId: 'conn-1',
      callControlAppId: 'app-1',
      fetch: api.fetch,
    }),
  });
  const h = { app, api, logs };
  harnesses.push(h);
  return h;
}

async function caller(h: Harness, funding?: { usd: string; card?: boolean }) {
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { phrase: generatePhrase(), altcha: await solveAltcha(h.app) },
  });
  const id = response.json<{ id: string }>().id;
  if (funding) {
    await t.db
      .update(accounts)
      .set({
        balanceMicros: parseUsd(funding.usd),
        firstTopupAt: new Date(),
        lastCardTopupAt: funding.card ? new Date() : null,
      })
      .where(eq(accounts.id, id));
  }
  return { id, cookie: sessionCookie(response) };
}

const post = (h: Harness, cookie: string, url: string, payload?: object) =>
  h.app.inject({ method: 'POST', url, headers: { origin: ORIGIN, cookie }, ...(payload ? { payload } : {}) });

type Extra = { id?: string; occurredAt?: Date };

/** Delivers a signed webhook; `hook` also expects it to be accepted. */
function send(h: Harness, type: string, payload: Record<string, unknown>, extra: Extra = {}) {
  const delivery = h.api.webhook(type, payload, extra);
  return h.app.inject({
    method: 'POST',
    url: '/api/webhooks/telnyx',
    headers: delivery.headers,
    payload: delivery.body,
  });
}

async function hook(h: Harness, type: string, payload: Record<string, unknown>, extra: Extra = {}) {
  expect((await send(h, type, payload, extra)).statusCode).toBe(200);
}

interface Started {
  id: string;
  token: string | null;
  answerCode: string;
  maxSecs: number;
  priceMicrosPerMin: number;
}

/** Starts a call and takes it to the destination ringing. */
async function ringing(h: Harness, cookie: string, to = UK_MOBILE, extra: object = {}) {
  const start = await post(h, cookie, '/api/calls', { to, ...extra });
  expect(start.statusCode).toBe(201);
  const call = start.json<Started>();
  expect((await post(h, cookie, `/api/calls/${call.id}/ready`)).statusCode).toBe(204);
  const browserLeg = h.api.dials.at(-1)?.legId ?? '';
  await hook(h, 'call.answered', { call_control_id: browserLeg, client_state: `${call.id}/browser` });
  const destinationLeg = h.api.dials.at(-1)?.legId ?? '';
  expect(destinationLeg).not.toBe(browserLeg);
  const leg = (which: 'browser' | 'destination') => ({
    call_control_id: which === 'browser' ? browserLeg : destinationLeg,
    client_state: `${call.id}/${which}`,
  });
  return { call, browserLeg, destinationLeg, leg };
}

/** The call as the server holds it, in memory. */
const row = (h: Harness, id: string) => h.app.calls.get(id);

/** Moves one of a live call's times into the past. */
function ago(call: LiveCall | undefined, field: 'createdAt' | 'answeredAt' | 'endedAt', secs: number) {
  if (!call) throw new Error('no such call');
  call[field] = new Date(Date.now() - secs * 1000);
}
const balance = async (id: string) =>
  (await t.db.select({ b: accounts.balanceMicros }).from(accounts).where(eq(accounts.id, id)))[0]?.b;

describe('a call from start to bill', () => {
  it('dials the browser with its code, then the destination, and bills the answered time', async () => {
    const h = await harness({ LOG_LEVEL: 'info' });
    const { id, cookie } = await caller(h, { usd: '1' });
    const { call, browserLeg, destinationLeg, leg } = await ringing(h, cookie);

    // $1 at $0.039/min covers 25 whole minutes; the carrier gets 3 s less.
    expect(call.maxSecs).toBe(1500);
    expect(call.priceMicrosPerMin).toBe(39_000);
    expect(call.token).toMatch(/^jwt-cred-/);
    expect(call.answerCode).toMatch(/^[0-9a-f]{32}$/);
    const [browserDial, destinationDial] = h.api.dials.map((d) => d.body);
    expect(h.api.created()[0]?.body).toMatchObject({ name: call.id, tag: call.id });
    expect(String(browserDial?.to)).toMatch(/^sip:gencred\d+@sip\.telnyx\.com$/);
    expect(browserDial).toMatchObject({
      from: UK_CALLER,
      custom_headers: [{ name: 'X-Answer-Code', value: call.answerCode }],
    });
    expect(destinationDial).toMatchObject({
      to: UK_MOBILE,
      from: UK_CALLER,
      link_to: browserLeg,
      bridge_on_answer: true,
      time_limit_secs: 1497,
    });
    // The credential goes as soon as the browser has answered, and the number once it's dialed.
    expect(row(h, call.id)?.credentialDeletedAt).not.toBeNull();
    expect(row(h, call.id)?.destination).toBeNull();
    expect(h.api.credentialIds()).toEqual([]);

    const answeredAt = new Date(Date.now() - 70_000);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    expect(row(h, call.id)?.status).toBe('answered');
    // Reserved while it runs: the whole time limit.
    expect(row(h, call.id)?.reservedMicros).toBe(975_000);

    // Key presses cross the bridge on their own; sending them again would double them.
    await hook(h, 'call.dtmf.received', { ...leg('browser'), digit: '5' });
    expect(h.api.commands(destinationLeg, 'send_dtmf')).toEqual([]);

    await hook(
      h,
      'call.hangup',
      { ...leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: new Date(answeredAt.getTime() + 61_000) },
    );
    const done = row(h, call.id);
    expect(done).toMatchObject({
      status: 'completed',
      billedSecs: 120,
      costMicros: 78_000,
      reservedMicros: 0,
    });
    expect(await balance(id)).toBe(1_000_000 - 78_000);
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);

    const status = await h.app.inject({ method: 'GET', url: `/api/calls/${call.id}`, headers: { cookie } });
    expect(status.json()).toMatchObject({ status: 'completed', billedSecs: 120, costMicros: 78_000 });
    // Nothing in the logs gives the number away.
    expect(h.logs.join('')).not.toContain('7400123456');

    // Minutes after the end, nothing is left of the call.
    await h.app.calls.sweep();
    expect(row(h, call.id)).toBeDefined();
    ago(row(h, call.id), 'endedAt', 11 * 60);
    await h.app.calls.sweep();
    expect(row(h, call.id)).toBeUndefined();
  });

  it('ignores repeated events and dials the destination once', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { call, browserLeg, leg } = await ringing(h, cookie);
    const again = { call_control_id: browserLeg, client_state: `${call.id}/browser` };
    await hook(h, 'call.answered', again, { id: 'same-event' });
    await hook(h, 'call.answered', again, { id: 'same-event' });
    expect(h.api.dials).toHaveLength(2);

    const answeredAt = new Date(Date.now() - 30_000);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    const hangup = { ...leg('destination'), hangup_cause: 'normal_clearing' };
    const end = { id: 'end-event', occurredAt: new Date(answeredAt.getTime() + 20_000) };
    await hook(h, 'call.hangup', hangup, end);
    await hook(h, 'call.hangup', hangup, end);
    await hook(h, 'call.hangup', hangup, { occurredAt: new Date() });
    expect(row(h, call.id)?.costMicros).toBe(39_000);
  });

  it('waits for an answer event that arrives after the hang-up', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { call, leg } = await ringing(h, cookie);
    const answeredAt = new Date(Date.now() - 200_000);
    await hook(
      h,
      'call.hangup',
      { ...leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: new Date(answeredAt.getTime() + 125_000) },
    );
    expect(row(h, call.id)?.status).toBe('ending');
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 180, costMicros: 117_000 });
  });

  it('charges nothing when the caller hangs up before the answer', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '5' });
    const { call, browserLeg, destinationLeg, leg } = await ringing(h, cookie);
    expect((await post(h, cookie, `/api/calls/${call.id}/hangup`)).statusCode).toBe(204);
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
    expect(h.api.commands(destinationLeg, 'hangup')).toHaveLength(1);
    await hook(h, 'call.hangup', { ...leg('destination'), hangup_cause: 'originator_cancel' });
    expect(row(h, call.id)).toMatchObject({ status: 'cancelled', costMicros: 0, reservedMicros: 0 });
    expect(await balance(id)).toBe(5_000_000);
  });

  it('bills an answer that arrives after the caller hung up, before or after the destination’s hang-up', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '5' });
    const answeredAt = new Date(Date.now() - 100_000);
    const endedAt = new Date(answeredAt.getTime() + 95_000);

    // The answer arrives late (a delivery that failed and was retried), after the hang-up.
    const first = await ringing(h, cookie);
    await post(h, cookie, `/api/calls/${first.call.id}/hangup`);
    await hook(
      h,
      'call.hangup',
      { ...first.leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: endedAt },
    );
    expect(row(h, first.call.id)).toMatchObject({ status: 'cancelled', costMicros: 0 });
    await hook(h, 'call.answered', first.leg('destination'), { occurredAt: answeredAt });
    expect(row(h, first.call.id)).toMatchObject({ status: 'completed', billedSecs: 120, costMicros: 78_000 });
    expect(h.api.commands(first.destinationLeg, 'hangup').length).toBeGreaterThanOrEqual(1);

    // The answer arrives after the caller hung up but before the destination's hang-up.
    const second = await ringing(h, cookie);
    await post(h, cookie, `/api/calls/${second.call.id}/hangup`);
    await hook(h, 'call.answered', second.leg('destination'), { occurredAt: answeredAt });
    await hook(
      h,
      'call.hangup',
      { ...second.leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: endedAt },
    );
    expect(row(h, second.call.id)).toMatchObject({
      status: 'completed',
      billedSecs: 120,
      costMicros: 78_000,
    });
    expect(await balance(id)).toBe(5_000_000 - 2 * 78_000);
  });

  it('bills an answer that is handled while the hang-up is being billed', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '5' });
    const answeredAt = new Date(Date.now() - 100_000);
    const endedAt = new Date(answeredAt.getTime() + 95_000);
    const { call, leg } = await ringing(h, cookie);
    await post(h, cookie, `/api/calls/${call.id}/hangup`);
    // Hold the account row so the hang-up's bill waits; the answer arrives meanwhile.
    let hangup: Promise<void> = Promise.resolve();
    await t.db.transaction(async (tx) => {
      await tx.select().from(accounts).where(eq(accounts.id, id)).for('update');
      hangup = hook(
        h,
        'call.hangup',
        { ...leg('destination'), hangup_cause: 'normal_clearing' },
        { occurredAt: endedAt },
      );
      for (let i = 0; i < 400 && !row(h, call.id)?.billing; i += 1)
        await new Promise((r) => setTimeout(r, 5));
      expect(row(h, call.id)?.billing).toBe(true);
      await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    });
    await hangup;
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 120, costMicros: 78_000 });
    expect(await balance(id)).toBe(5_000_000 - 78_000);
  });

  it('cancels a call the browser hung up on before the destination was dialed', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const start = (await post(h, cookie, '/api/calls', { to: UK_FIXED })).json<Started>();
    await post(h, cookie, `/api/calls/${start.id}/ready`);
    const browserLeg = h.api.dials.at(-1)?.legId ?? '';
    await hook(h, 'call.hangup', {
      call_control_id: browserLeg,
      client_state: `${start.id}/browser`,
      hangup_cause: 'call_rejected',
    });
    expect(row(h, start.id)).toMatchObject({ status: 'cancelled', costMicros: 0 });
    expect(h.api.dials).toHaveLength(1);
  });
});

describe('events that come late, twice or not at all', () => {
  it('bills a call closed at its time limit to the real hang-up when that comes late', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '0.08' }); // 2 minutes at $0.039
    const { call, leg } = await ringing(h, cookie);
    expect(call.maxSecs).toBe(120);
    const answeredAt = new Date(Date.now() - 200_000);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    // The far end hung up 10 s in, but that webhook failed. Past its limit, the call is billed as
    // having run to it.
    expect(await h.app.calls.sweep()).toBe(1);
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 120, costMicros: 78_000 });
    // Telnyx's retry arrives: the difference is refunded.
    await hook(
      h,
      'call.hangup',
      { ...leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: new Date(answeredAt.getTime() + 10_000) },
    );
    expect(row(h, call.id)).toMatchObject({ billedSecs: 60, costMicros: 39_000 });
    expect(await balance(id)).toBe(80_000 - 39_000);

    // One that turns out to have ended as it was answered is refunded in full.
    const next = await ringing(h, cookie);
    await hook(h, 'call.answered', next.leg('destination'), { occurredAt: answeredAt });
    expect(await h.app.calls.sweep()).toBe(1);
    expect(row(h, next.call.id)?.costMicros).toBeGreaterThan(0);
    await hook(
      h,
      'call.hangup',
      { ...next.leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: answeredAt },
    );
    expect(row(h, next.call.id)).toMatchObject({ status: 'completed', billedSecs: 0, costMicros: 0 });
    expect(await balance(id)).toBe(80_000 - 39_000);
  });

  it('bills a late answer to the real hang-up, not to when the sweeper gave up', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '5' });
    const { call, destinationLeg, leg } = await ringing(h, cookie);
    // A 5 s call whose webhooks are both late. With the leg gone, the sweeper gives up on it.
    const answeredAt = new Date(Date.now() - 170_000);
    ago(row(h, call.id), 'createdAt', 200);
    h.api.alive.delete(destinationLeg);
    expect(await h.app.calls.sweep()).toBe(1);
    expect(row(h, call.id)).toMatchObject({ status: 'failed', hangupCause: 'setup_timeout' });
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    await hook(
      h,
      'call.hangup',
      { ...leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: new Date(answeredAt.getTime() + 5_000) },
    );
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 60, costMicros: 39_000 });
    expect(await balance(id)).toBe(5_000_000 - 39_000);
  });

  it('keeps a call going while its destination is up, though its answer event is late', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { call, browserLeg, destinationLeg } = await ringing(h, cookie);
    // The destination answered long ago and is talking; its webhook is being retried.
    ago(row(h, call.id), 'createdAt', 160);
    expect(await h.app.calls.sweep()).toBe(0);
    expect(h.api.commands(destinationLeg, 'hangup')).toEqual([]);
    expect(h.api.commands(browserLeg, 'hangup')).toEqual([]);
    expect(row(h, call.id)?.status).toBe('dialing');
  });

  it('keeps hanging up legs the carrier refused to, and bills to their real end', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '5' });
    const { call, browserLeg, destinationLeg, leg } = await ringing(h, cookie);
    const answeredAt = new Date(Date.now() - 50_000);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    await setAccountStatus(t.db, id, 'banned', 'test');
    h.api.failures.set('POST /calls/', { status: 503 }); // Telnyx's call commands fail for a while
    expect(await h.app.calls.sweep()).toBe(1);
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 60, costMicros: 39_000 });
    // Not forgotten while its destination is up.
    ago(row(h, call.id), 'endedAt', 2 * 3600);
    await h.app.calls.sweep();
    expect(row(h, call.id)).toBeDefined();
    ago(row(h, call.id), 'endedAt', 11 * 60);
    expect([h.api.alive.has(browserLeg), h.api.alive.has(destinationLeg)]).toEqual([true, true]);
    h.api.failures.clear();
    await h.app.calls.sweep();
    expect([h.api.alive.has(browserLeg), h.api.alive.has(destinationLeg)]).toEqual([false, false]);
    await h.app.calls.sweep(); // the carrier confirms they're gone: no more tries
    const tries = h.api.sent('POST', '/calls/').length;
    await h.app.calls.sweep();
    expect(h.api.sent('POST', '/calls/')).toHaveLength(tries);
    // Its hang-up event bills the time it really ran.
    await hook(
      h,
      'call.hangup',
      { ...leg('destination'), hangup_cause: 'normal_clearing' },
      { occurredAt: new Date(answeredAt.getTime() + 90_000) },
    );
    expect(row(h, call.id)).toMatchObject({ billedSecs: 120, costMicros: 78_000 });
    expect(await balance(id)).toBe(5_000_000 - 78_000);
  });

  it('answers 503 to a copy of an event still being handled, so a failed first try is retried', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '0.08' });
    const { call, leg } = await ringing(h, cookie);
    const answeredAt = new Date(Date.now() - 40_000);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: answeredAt });
    const hangup = { ...leg('destination'), hangup_cause: 'normal_clearing' };
    const event = { id: 'hangup-event', occurredAt: new Date(answeredAt.getTime() + 20_000) };
    // The bill waits on the account row, so the delivery is slow and Telnyx sends the event
    // again. Then the first attempt's query fails.
    const client = await t.pool.connect();
    let first: Awaited<ReturnType<typeof send>> | undefined;
    let copy: Awaited<ReturnType<typeof send>> | undefined;
    try {
      await client.query('begin');
      await client.query('select 1 from accounts where id = $1 for update', [id]);
      const pending = send(h, 'call.hangup', hangup, event);
      for (let i = 0; i < 400 && !row(h, call.id)?.billing; i += 1)
        await new Promise((r) => setTimeout(r, 5));
      copy = await send(h, 'call.hangup', hangup, event);
      await t.pool.query(
        `select pg_cancel_backend(pid) from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      first = await pending;
      await client.query('rollback');
    } finally {
      client.release();
    }
    expect([first?.statusCode, copy?.statusCode]).toEqual([500, 503]);
    // Telnyx retries: applied once.
    await hook(h, 'call.hangup', hangup, event);
    await hook(h, 'call.hangup', hangup, event);
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 60, costMicros: 39_000 });
    expect(await balance(id)).toBe(80_000 - 39_000);
  });

  it('doesn’t dial the destination when the browser answers while its hang-up is billed', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '5' });
    const start = (await post(h, cookie, '/api/calls', { to: UK_MOBILE })).json<Started>();
    await post(h, cookie, `/api/calls/${start.id}/ready`);
    const browserLeg = h.api.dials.at(-1)?.legId ?? '';
    const browser = { call_control_id: browserLeg, client_state: `${start.id}/browser` };
    // The browser answers and drops at once; Telnyx delivers both webhooks together.
    let hungUp: Promise<void> = Promise.resolve();
    await t.db.transaction(async (tx) => {
      await tx.select().from(accounts).where(eq(accounts.id, id)).for('update');
      hungUp = hook(h, 'call.hangup', { ...browser, hangup_cause: 'normal_clearing' });
      for (let i = 0; i < 400 && !row(h, start.id)?.billing; i += 1)
        await new Promise((r) => setTimeout(r, 5));
      expect(row(h, start.id)?.billing).toBe(true);
      await hook(h, 'call.answered', browser);
    });
    await hungUp;
    expect(row(h, start.id)?.status).toBe('cancelled');
    expect(h.api.dials).toHaveLength(1);
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
  });
});

describe('refusals and limits', () => {
  it('never gives an account that never paid a credential', async () => {
    const h = await harness();
    const { cookie } = await caller(h);
    const prepare = await post(h, cookie, '/api/calls/prepare');
    const start = await post(h, cookie, '/api/calls', { to: UK_MOBILE });
    expect([prepare.statusCode, start.json<{ error: { code: string } }>().error.code]).toEqual([
      402,
      'no_topup',
    ]);
    expect(h.api.created()).toHaveLength(0);
    const quote = await post(h, cookie, '/api/calls/quote', { to: UK_MOBILE });
    expect(quote.json()).toMatchObject({ priceMicrosPerMin: 39_000, maxSecs: 0, reason: 'no_topup' });
  });

  it('gives no login to an account that couldn’t pay for a call', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '0.01' });
    const prepare = await post(h, cookie, '/api/calls/prepare');
    expect(prepare.json()).toMatchObject({ error: { code: 'insufficient_credit' } });
    expect(h.api.created()).toHaveLength(0);
  });

  it('counts opening the dialer and calling against one allowance per minute', async () => {
    const h = await harness({ RATE_LIMIT_CALLS_PER_MIN: '2' });
    const { cookie } = await caller(h, { usd: '5' });
    expect((await post(h, cookie, '/api/calls/prepare')).statusCode).toBe(201);
    expect((await post(h, cookie, '/api/calls/prepare')).statusCode).toBe(201);
    const call = await post(h, cookie, '/api/calls', { to: UK_MOBILE });
    expect(call.json()).toMatchObject({ error: { code: 'rate_limited' } });
  });

  it('refuses emergency, blocked and unpriced numbers, and calls the balance can’t cover', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '0.01' });
    const code = async (payload: object) =>
      (await post(h, cookie, '/api/calls', payload)).json<{ error: { code: string } }>().error.code;
    expect(await code({ to: '999', country: 'GB' })).toBe('emergency_number');
    expect(await code({ to: '+44 999' })).toBe('emergency_number');
    expect(await code({ to: '+447012345678' })).toBe('destination_blocked');
    expect(await code({ to: '+33612345678' })).toBe('no_rate');
    expect(await code({ to: UK_MOBILE })).toBe('insufficient_credit');
    expect(h.api.created()).toHaveLength(0);
  });

  it('allows one call at a time', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '20' });
    const first = (await post(h, cookie, '/api/calls', { to: UK_MOBILE })).json<Started>();
    const second = await post(h, cookie, '/api/calls', { to: UK_FIXED });
    expect(second.json<{ error: { code: string } }>().error.code).toBe('call_active');
    await post(h, cookie, `/api/calls/${first.id}/hangup`);
    expect((await post(h, cookie, '/api/calls', { to: UK_FIXED })).statusCode).toBe(201);
  });

  it('caps new card-funded accounts at the new-account daily limit; crypto has none', async () => {
    const h = await harness();
    const card = await caller(h, { usd: '50', card: true });
    const crypto = await caller(h, { usd: '50' });
    const quote = async (cookie: string) =>
      (await post(h, cookie, '/api/calls/quote', { to: UK_MOBILE })).json<{ maxSecs: number }>().maxSecs;
    expect(await quote(card.cookie)).toBe(7680); // $5 at $0.039/min, whole minutes
    expect(await quote(crypto.cookie)).toBe(14_400); // the longest call allowed
    // What the card account spends today comes off its limit.
    const { leg } = await ringing(h, card.cookie);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: new Date(Date.now() - 90_000) });
    await hook(h, 'call.hangup', { ...leg('destination'), hangup_cause: 'normal_clearing' });
    expect(await quote(card.cookie)).toBe(7560); // $4.922 left today
  });
});

describe('the admin tools and live calls', () => {
  it('ends the calls of an account an admin paused or banned, and bills them', async () => {
    for (const status of ['flagged', 'banned'] as const) {
      const h = await harness();
      const { id, cookie } = await caller(h, { usd: '5' });
      const { call, browserLeg, destinationLeg, leg } = await ringing(h, cookie);
      await hook(h, 'call.answered', leg('destination'), { occurredAt: new Date(Date.now() - 90_000) });
      expect(await h.app.calls.sweep()).toBe(0);
      await setAccountStatus(t.db, id, status, 'test');
      expect(await h.app.calls.sweep()).toBe(1);
      expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
      expect(h.api.commands(destinationLeg, 'hangup')).toHaveLength(1);
      await hook(h, 'call.hangup', { ...leg('destination'), hangup_cause: 'normal_clearing' });
      expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 120, costMicros: 78_000 });
      expect(await balance(id)).toBe(5_000_000 - 78_000);
    }
  });

  it('bills a live call before `debit` takes the credit back', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '10' });
    const { call, leg } = await ringing(h, cookie);
    await hook(h, 'call.answered', leg('destination'), { occurredAt: new Date(Date.now() - 90_000) });
    const config = testConfig();
    const out: string[] = [];
    const code = await runCli(['debit', id, '5'], {
      db: t.db,
      config,
      lists: loadNumberLists(config),
      callerNumbers: () => Promise.resolve([]),
      out: (line) => out.push(line),
      // What the API does while the CLI waits: its sweep ends the call and bills it at once, even
      // when the carrier's hang-up events are late.
      settle: async () => {
        await h.app.calls.sweep();
      },
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Done. New balance $4.922.');
    expect(row(h, call.id)).toMatchObject({ status: 'completed', costMicros: 78_000 });
    await hook(h, 'call.hangup', { ...leg('destination'), hangup_cause: 'normal_clearing' });
    expect(row(h, call.id)).toMatchObject({ status: 'completed', costMicros: 78_000 });
    expect(await balance(id)).toBe(10_000_000 - 78_000 - 5_000_000);
    const [account] = await t.db.select().from(accounts).where(eq(accounts.id, id));
    expect(account).toMatchObject({ status: 'active', statusReason: null });
  });
});

describe('setup details', () => {
  it('uses a credential prepared when the dialer opened', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const prepared = (await post(h, cookie, '/api/calls/prepare')).json<{
      prepareId: string;
      token: string;
    }>();
    expect(prepared.token).toMatch(/^jwt-cred-/);
    const start = (
      await post(h, cookie, '/api/calls', { to: UK_MOBILE, prepareId: prepared.prepareId })
    ).json<Started>();
    expect(start).toMatchObject({ id: prepared.prepareId, token: null });
    expect(h.api.created()).toHaveLength(1);
    await post(h, cookie, `/api/calls/${start.id}/hangup`);
    // A prepare id works once; after that a fresh credential is made.
    const again = (
      await post(h, cookie, '/api/calls', { to: UK_MOBILE, prepareId: prepared.prepareId })
    ).json<Started>();
    expect(again.id).not.toBe(prepared.prepareId);
    expect(again.token).toMatch(/^jwt-cred-/);
  });

  it('calls from a number in the country the caller picks', async () => {
    const h = await harness();
    const config = (await h.app.inject({ method: 'GET', url: '/api/config' })).json<{
      calls: { callerCountries: string[] };
    }>();
    expect(config.calls.callerCountries).toEqual(['GB', 'US']);
    const { cookie } = await caller(h, { usd: '5' });
    const refused = await post(h, cookie, '/api/calls', { to: UK_MOBILE, from: 'FR' });
    expect(refused.json<{ error: { code: string } }>().error.code).toBe('unknown_caller_id');
    await ringing(h, cookie, UK_MOBILE, { from: 'US' });
    expect(h.api.dials.map((d) => d.body.from)).toEqual(['+12025550199', '+12025550199']);
  });

  it('prices a call by the number it goes out from, the cheapest unless the caller picks one', async () => {
    // From our US number, UK mobiles cost less than from the UK one.
    await replaceRates(
      t.db,
      [
        ...DECK.rows.map((r) => ({ ...r, origin: 'GB' })),
        ...DECK.rows.map((r) => ({
          ...r,
          origin: 'US',
          ...(r.prefix === '447' ? { costMicrosPerMin: 1_000 } : {}),
        })),
      ],
      [UK_CALLER, US_CALLER],
    );
    try {
      const h = await harness();
      const { cookie } = await caller(h, { usd: '5' });
      const quote = (to: string, from?: string) =>
        post(h, cookie, '/api/calls/quote', { to, ...(from ? { from } : {}) }).then((r) =>
          r.json<{ from: string | null; priceMicrosPerMin: number }>(),
        );
      expect(await quote(UK_MOBILE)).toMatchObject({
        from: 'US',
        priceMicrosPerMin: 20_000,
        fromPrices: [
          { from: 'US', priceMicrosPerMin: 20_000 },
          { from: 'GB', priceMicrosPerMin: 39_000 },
        ],
      });
      expect(await quote(UK_MOBILE, 'GB')).toMatchObject({ from: 'GB', priceMicrosPerMin: 39_000 });
      // Same price from both: a number from the country being called.
      expect(await quote('+442071234567')).toMatchObject({ from: 'GB' });
      const { call } = await ringing(h, cookie, UK_MOBILE);
      expect(row(h, call.id)?.priceMicrosPerMin).toBe(20_000);
      expect(h.api.dials.at(-1)?.body.from).toBe(US_CALLER);
    } finally {
      await importRates();
    }
  });

  it('doesn’t call from a country the rates have no prices for, and says so at startup', async () => {
    await replaceRates(
      t.db,
      DECK.rows.map((r) => ({ ...r, origin: 'GB' })),
      [UK_CALLER],
    );
    try {
      const h = await harness();
      const config = (await h.app.inject({ method: 'GET', url: '/api/config' })).json<{
        calls: { callerCountries: string[] };
      }>();
      expect(config.calls.callerCountries).toEqual(['GB']);
      expect(await h.app.calls.ratesProblems()).toEqual([
        {
          level: 'error',
          message:
            "1 of your numbers (in US) were added after the rates were imported, so calls don't go out from them: run rates:import again.",
        },
      ]);
      const { cookie } = await caller(h, { usd: '5' });
      const refused = await post(h, cookie, '/api/calls/quote', { to: UK_MOBILE, from: 'US' });
      expect(refused.json<{ error: { code: string } }>().error.code).toBe('unknown_caller_id');
      const quote = (await post(h, cookie, '/api/calls/quote', { to: UK_MOBILE })).json<{ from: string }>();
      expect(quote.from).toBe('GB');
    } finally {
      await importRates();
    }
  });

  it('never calls from a number added after the rates were imported', async () => {
    // A second UK number: the carrier may charge calls from it more (some UK ranges cost $0.835/min
    // to UK mobiles), and the import didn't price it.
    const h = await harness({}, ['+441632960000']);
    expect((await h.app.calls.ratesProblems())[0]?.message).toContain('1 of your numbers (in GB)');
    const { cookie } = await caller(h, { usd: '20' });
    for (let i = 0; i < 12; i += 1) {
      const { call, leg } = await ringing(h, cookie, UK_MOBILE, { from: 'GB' });
      await post(h, cookie, `/api/calls/${call.id}/hangup`);
      await hook(h, 'call.hangup', { ...leg('destination'), hangup_cause: 'originator_cancel' });
    }
    expect(new Set(h.api.dials.map((d) => d.body.from))).toEqual(new Set([UK_CALLER]));
  });

  it('refuses calls when the rates weren’t priced for our numbers', async () => {
    // Imported while Telnyx wasn't set up: prices for any caller, which don't say what ours cost.
    await replaceRates(t.db, DECK.rows, []);
    try {
      const h = await harness();
      expect(await h.app.calls.ratesProblems()).toEqual([
        {
          level: 'error',
          message:
            'The rates weren’t imported for your current numbers, so every call is refused: run rates:import again.',
        },
      ]);
      const { cookie } = await caller(h, { usd: '5' });
      const refused = await post(h, cookie, '/api/calls/quote', { to: UK_MOBILE });
      expect(refused.json<{ error: { code: string } }>().error.code).toBe('no_rate');
      // Imported by a version that didn't record the numbers.
      await importRates();
      await t.db.delete(appMeta).where(eq(appMeta.key, 'rates_caller_numbers'));
      const older = await harness();
      expect((await older.app.calls.ratesProblems())[0]?.level).toBe('error');
      const again = await post(older, cookie, '/api/calls', { to: UK_MOBILE });
      expect(again.json<{ error: { code: string } }>().error.code).toBe('no_rate');
      expect(older.api.dials).toEqual([]);
    } finally {
      await importRates();
    }
  });

  it('refuses premium-rate numbers and destinations that cost more than the cap', async () => {
    const h = await harness({ MAX_COST_PER_MIN_USD: '0.01' });
    const { cookie } = await caller(h, { usd: '5' });
    const code = async (to: string) =>
      (await post(h, cookie, '/api/calls/quote', { to })).json<{ error?: { code: string } }>().error?.code;
    expect(await code('+447640123456')).toBe('destination_blocked'); // UK pager
    expect(await code('+15002345678')).toBe('destination_blocked'); // personal number
    expect(await code(UK_MOBILE)).toBe('no_rate'); // $0.02/min, above the $0.01 cap
    expect(await code(UK_FIXED)).toBeUndefined();
    const listed = await h.app.inject({ method: 'GET', url: '/api/rates?country=GB' });
    expect(listed.json<{ rates: Array<{ prefix: string }> }>().rates.map((r) => r.prefix)).toEqual(['44']);
  });

  it('warns at startup when the rates are old', async () => {
    await t.db.update(rates).set({ importedAt: new Date(Date.now() - 40 * 86_400_000) });
    try {
      const h = await harness();
      expect(await h.app.calls.ratesProblems()).toEqual([
        {
          level: 'warn',
          message:
            "The rates were imported 40 days ago, and Telnyx changes prices with 3 days' notice: download the deck again and run rates:import.",
        },
      ]);
    } finally {
      await importRates();
    }
  });

  it('refuses webhooks with a bad signature', async () => {
    const h = await harness();
    const before = h.api.requests.length;
    const delivery = h.api.webhook('call.initiated', { call_control_id: 'v3:x', direction: 'incoming' });
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/webhooks/telnyx',
      headers: { ...delivery.headers, 'telnyx-signature-ed25519': Buffer.alloc(64).toString('base64') },
      payload: delivery.body,
    });
    expect(response.statusCode).toBe(400);
    expect(h.api.requests).toHaveLength(before);
  });

  it('warns once a minute when real webhooks are refused because the server clock is off', async () => {
    const h = await harness({ LOG_LEVEL: 'warn' });
    for (let i = 0; i < 2; i += 1) {
      const delivery = h.api.webhook(
        'call.initiated',
        { call_control_id: 'v3:x', direction: 'incoming' },
        { timestamp: Math.floor(Date.now() / 1000) - 400 },
      );
      const response = await h.app.inject({
        method: 'POST',
        url: '/api/webhooks/telnyx',
        headers: delivery.headers,
        payload: delivery.body,
      });
      expect(response.statusCode).toBe(400);
    }
    const warnings = h.logs.filter((line) => line.includes('check the server clock'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/"provider":"telnyx","offsetSecs":40\d/);
  });

  it('answers calls to our numbers with the message, within a rate limit', async () => {
    const h = await harness({ CALLBACKS_PER_MIN: '1', CALLBACK_MESSAGE: 'Outgoing calls only.' });
    h.api.alive.add('v3:in-1');
    await hook(h, 'call.initiated', { call_control_id: 'v3:in-1', direction: 'incoming' });
    expect(h.api.commands('v3:in-1', 'answer')[0]?.body).toEqual({
      client_state: Buffer.from('callback').toString('base64'),
    });
    await hook(h, 'call.answered', { call_control_id: 'v3:in-1', client_state: 'callback' });
    expect(h.api.commands('v3:in-1', 'speak')[0]?.body).toMatchObject({ payload: 'Outgoing calls only.' });
    await hook(h, 'call.speak.ended', { call_control_id: 'v3:in-1', client_state: 'callback' });
    expect(h.api.commands('v3:in-1', 'hangup')).toHaveLength(1);

    h.api.alive.add('v3:in-2');
    await hook(h, 'call.initiated', { call_control_id: 'v3:in-2', direction: 'incoming' });
    expect(h.api.commands('v3:in-2', 'reject')).toHaveLength(1);
    expect(h.api.commands('v3:in-2', 'answer')).toHaveLength(0);
  });

  it('ends the live call when the account logs out everywhere', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { call, browserLeg, destinationLeg } = await ringing(h, cookie);
    expect((await post(h, cookie, '/api/auth/logout-all')).statusCode).toBe(204);
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
    expect(h.api.commands(destinationLeg, 'hangup')).toHaveLength(1);
    expect(row(h, call.id)?.status).toBe('ending');
  });

  it('hangs up active calls when the account is deleted', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { browserLeg, destinationLeg } = await ringing(h, cookie);
    const response = await h.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { origin: ORIGIN, cookie },
      payload: { confirm: true },
    });
    expect(response.statusCode).toBe(204);
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
    expect(h.api.commands(destinationLeg, 'hangup')).toHaveLength(1);
  });
});

describe('background jobs', () => {
  it('cancels calls the browser never got ready for, and ends calls past their limit', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '1' });
    const stalled = (await post(h, cookie, '/api/calls', { to: UK_FIXED })).json<Started>();
    ago(row(h, stalled.id), 'createdAt', 120);
    expect(await h.app.calls.sweep()).toBe(1);
    expect(row(h, stalled.id)).toMatchObject({ status: 'cancelled', costMicros: 0 });
    expect(row(h, stalled.id)?.credentialDeletedAt).not.toBeNull();

    const { call, destinationLeg, leg } = await ringing(h, cookie);
    await hook(h, 'call.answered', leg('destination'));
    ago(row(h, call.id), 'answeredAt', 2000);
    expect(await h.app.calls.sweep()).toBe(1);
    expect(h.api.commands(destinationLeg, 'hangup')).toHaveLength(1);
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 1500, costMicros: 975_000 });
    expect(await balance(id)).toBe(25_000);
  });

  it('ends and bills live calls when the server stops, since they exist only in memory', async () => {
    const h = await harness();
    const { id, cookie } = await caller(h, { usd: '1' });
    const { call, browserLeg, destinationLeg, leg } = await ringing(h, cookie);
    await hook(h, 'call.answered', leg('destination'));
    ago(row(h, call.id), 'answeredAt', 90);
    await h.app.calls.shutdown();
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
    expect(h.api.commands(destinationLeg, 'hangup')).toHaveLength(1);
    expect(row(h, call.id)).toMatchObject({ status: 'completed', billedSecs: 120, costMicros: 78_000 });
    expect(await balance(id)).toBe(1_000_000 - 78_000);
  });

  it('starts nothing new while it stops', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { call } = await ringing(h, cookie);
    const stopped = h.app.calls.shutdown();
    for (const url of ['/api/calls/prepare', '/api/calls']) {
      const response = await post(h, cookie, url, url === '/api/calls' ? { to: UK_FIXED } : undefined);
      expect(response.json()).toMatchObject({ error: { code: 'server_stopping' } });
    }
    await stopped;
    expect(row(h, call.id)).toMatchObject({ status: 'cancelled', costMicros: 0 });
  });

  it('hangs up the legs of a call it no longer knows, for example after a restart', async () => {
    const h = await harness();
    await hook(h, 'call.answered', {
      call_control_id: 'v3:orphan',
      client_state: '6f1c2d4e-9a8b-4c7d-8e6f-5a4b3c2d1e0f/destination',
    });
    expect(h.api.commands('v3:orphan', 'hangup')).toHaveLength(1);
  });

  it('hangs up the leg of a dial that failed on our side but went through', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const start = (await post(h, cookie, '/api/calls', { to: UK_MOBILE })).json<Started>();
    await post(h, cookie, `/api/calls/${start.id}/ready`);
    const browserLeg = h.api.dials.at(-1)?.legId ?? '';
    const initiated = (legId: string, leg: 'browser' | 'destination') =>
      hook(h, 'call.initiated', {
        call_control_id: legId,
        client_state: `${start.id}/${leg}`,
        direction: 'outgoing',
      });
    // Our own leg of a live call stays up.
    await initiated(browserLeg, 'browser');
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(0);

    // The destination dial fails on our side, but Telnyx made the leg: its first event arrives
    // while the dial is still waiting.
    let release = (): void => undefined;
    h.api.holds.set(
      'POST /calls',
      new Promise<void>((resolve) => {
        release = () => resolve();
      }),
    );
    h.api.failures.set('POST /calls', { status: 504 });
    const answering = hook(h, 'call.answered', {
      call_control_id: browserLeg,
      client_state: `${start.id}/browser`,
    });
    for (let i = 0; i < 400 && row(h, start.id)?.bLegId !== 'pending'; i += 1)
      await new Promise((r) => setTimeout(r, 5));
    await initiated('v3:made', 'destination');
    expect(row(h, start.id)?.bLegId).toBe('v3:made');
    release();
    await answering;
    h.api.failures.clear();
    expect(row(h, start.id)).toMatchObject({ status: 'failed', hangupCause: 'dial_failed' });
    expect(h.api.commands(browserLeg, 'hangup')).toHaveLength(1);
    expect(h.api.commands('v3:made', 'hangup')).toHaveLength(1);

    // One that arrives after the call is over is hung up too.
    await initiated('v3:late', 'destination');
    expect(h.api.commands('v3:late', 'hangup')).toHaveLength(1);
  });

  it('pauses calls while the carrier setup is unsafe, and logs each change once', async () => {
    const h = await harness({ LOG_LEVEL: 'info' });
    const { cookie } = await caller(h, { usd: '5' });
    const outbound = h.api.connection.outbound;
    h.api.connection.outbound = { outbound_voice_profile_id: '1293384261075731499' };
    await h.app.calls.cleanupCredentials();
    await h.app.calls.cleanupCredentials();
    for (const url of ['/api/calls/prepare', '/api/calls']) {
      const response = await post(h, cookie, url, url === '/api/calls' ? { to: UK_FIXED } : undefined);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'calls_paused' } });
    }
    const quote = await post(h, cookie, '/api/calls/quote', { to: UK_FIXED });
    expect(quote.json()).toMatchObject({ reason: 'calls_paused' });
    expect(h.api.created()).toHaveLength(0);

    h.api.connection.outbound = outbound;
    await h.app.calls.cleanupCredentials();
    expect((await post(h, cookie, '/api/calls/prepare')).statusCode).toBe(201);
    const paused = h.logs.filter((line) => line.includes('calls are paused'));
    expect(paused).toHaveLength(1);
    expect(paused[0]).toContain('outbound voice profile');
    expect(h.logs.filter((line) => line.includes('calls are allowed again'))).toHaveLength(1);
  });

  it('retries credentials that could not be deleted outside a call too', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    const { prepareId } = (await post(h, cookie, '/api/calls/prepare')).json<{ prepareId: string }>();
    expect((await post(h, cookie, '/api/calls', { to: UK_FIXED })).statusCode).toBe(201);
    h.api.failures.set('DELETE /telephony_credentials/', { status: 503 });
    // Refused (a call is in progress): its prepared login can't be deleted yet.
    const refused = await post(h, cookie, '/api/calls', { to: UK_FIXED, prepareId });
    expect(refused.statusCode).toBe(409);
    // The account is deleted: neither can the call's.
    const deleted = await h.app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { origin: ORIGIN, cookie },
      payload: { confirm: true },
    });
    expect(deleted.statusCode).toBe(204);
    expect(h.api.credentialIds()).toHaveLength(2);
    h.api.failures.clear();
    await h.app.calls.cleanupCredentials();
    expect(h.api.credentialIds()).toEqual([]);
  });

  it('retries credentials that could not be deleted', async () => {
    const h = await harness();
    const { cookie } = await caller(h, { usd: '5' });
    h.api.failures.set('DELETE /telephony_credentials/', { status: 503 });
    const { call } = await ringing(h, cookie);
    expect(row(h, call.id)?.credentialDeletedAt).toBeNull();
    h.api.failures.clear();
    expect(await h.app.calls.cleanupCredentials()).toBeGreaterThanOrEqual(1);
    expect(row(h, call.id)?.credentialDeletedAt).not.toBeNull();
    expect(h.api.credentialIds()).toEqual([]);
  });
});
