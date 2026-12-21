import { generatePhrase } from '@app/shared/passphrase';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildTestApp, ORIGIN, sessionCookie, solveAltcha } from '../../../test/app.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { fakeBtcpay, fakeStripe, type Delivery } from '../../../test/payments.ts';
import { accounts, payments, revenueDaily } from '../../db/schema.ts';
import { createFakePayments } from '../../providers/payments/fake.ts';
import { deleteAccountData } from '../account/accounts.ts';
import { applyPaymentEvent, checkPendingPayments } from './service.ts';

const ONION = 'http://exampleonionsiteaddress.onion';
const btcpay = fakeBtcpay({ onionUrl: 'http://btcpayonionaddress.onion' });
const stripe = fakeStripe();
let t: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDatabase();
  ({ app } = await buildTestApp(t.db, {
    config: {
      RATE_LIMIT_SIGNUP_PER_HOUR: '100',
      RATE_LIMIT_TOPUPS_PER_HOUR: '100',
      PUBLIC_ORIGINS: `${ORIGIN},${ONION}`,
    },
    payments: [btcpay.provider, stripe.provider, createFakePayments()],
  }));
});

afterAll(async () => {
  await app.close();
  await t.drop();
});

async function signedUp(): Promise<{ id: string; cookie: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { origin: ORIGIN },
    payload: { phrase: generatePhrase(), altcha: await solveAltcha(app) },
  });
  return { id: response.json<{ id: string }>().id, cookie: sessionCookie(response) };
}

const topup = (cookie: string, provider: string, amountUsd: string, origin = ORIGIN) =>
  app.inject({
    method: 'POST',
    url: '/api/topups',
    headers: { origin, cookie },
    payload: { provider, amountUsd },
  });

/** Starts a top-up and returns our payment id and the provider's id for it. */
async function started(cookie: string, provider: 'btcpay' | 'stripe', amountUsd: string) {
  const response = await topup(cookie, provider, amountUsd);
  expect(response.statusCode).toBe(201);
  const { id, url } = response.json<{ id: string; url: string }>();
  return { id, externalId: url.split('/').at(-1) ?? '' };
}

const webhook = (provider: string, delivery: Delivery) =>
  app.inject({
    method: 'POST',
    url: `/api/webhooks/${provider}`,
    headers: delivery.headers,
    payload: delivery.payload,
  });

async function account(id: string) {
  const [row] = await t.db.select().from(accounts).where(eq(accounts.id, id));
  if (!row) throw new Error('no account');
  return row;
}

const payment = async (id: string) => (await t.db.select().from(payments).where(eq(payments.id, id)))[0];

async function revenue(provider: string, kind: string): Promise<number> {
  const rows = await t.db
    .select({ amount: revenueDaily.amountMicros })
    .from(revenueDaily)
    .where(and(eq(revenueDaily.provider, provider), eq(revenueDaily.kind, kind)));
  return rows.reduce((sum, row) => sum + row.amount, 0);
}

function settleInvoice(invoiceId: string, changes: { amount?: string } = {}) {
  const invoice = btcpay.invoices.get(invoiceId);
  if (!invoice) throw new Error(`no invoice ${invoiceId}`);
  Object.assign(invoice, { status: 'Settled' }, changes);
}

const paidSession = (id: string, cents: number) => ({
  id,
  object: 'checkout.session',
  payment_status: 'paid',
  currency: 'usd',
  amount_total: cents,
  metadata: { payment_id: 'x' },
});

const midnight = /T00:00:00\.000Z$/;

describe('top-up settings', () => {
  it('lists the enabled methods, the limits and the daily caps', async () => {
    const config = (await app.inject({ method: 'GET', url: '/api/config' })).json<Record<string, unknown>>();
    expect(config.topup).toEqual({
      minMicros: 10_000_000,
      maxMicros: 200_000_000,
      presetsMicros: [10_000_000, 20_000_000, 50_000_000, 100_000_000],
      methods: [
        { id: 'btcpay', kind: 'crypto', monero: false, lightning: false, altcoins: false },
        { id: 'stripe', kind: 'card' },
        { id: 'fake', kind: 'crypto' },
      ],
    });
    expect(config.caps).toEqual({
      cardMicros: 15_000_000,
      cardNewMicros: 5_000_000,
      newAccountDays: 7,
      cardRiskDays: 120,
    });
  });
});

describe('starting a top-up', () => {
  it('needs a session', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/topups',
      headers: { origin: ORIGIN },
      payload: { provider: 'btcpay', amountUsd: '20' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('checks the method and the amount', async () => {
    const { cookie } = await signedUp();
    const code = async (provider: string, amount: string) => {
      const response = await topup(cookie, provider, amount);
      return [response.statusCode, response.json<{ error?: { code: string } }>().error?.code];
    };
    expect(await code('paypal', '20')).toEqual([400, 'method_unavailable']);
    expect(await code('btcpay', '9.99')).toEqual([400, 'invalid_amount']);
    expect(await code('btcpay', '200.01')).toEqual([400, 'invalid_amount']);
    expect(await code('btcpay', '20.005')).toEqual([400, 'invalid_amount']);
    expect(await code('btcpay', 'twenty')).toEqual([400, 'invalid_amount']);
    expect(await code('btcpay', '$20')).toEqual([201, undefined]);
    expect(await code('stripe', '200')).toEqual([201, undefined]);
  });

  it('takes a coin only for BTCPay, and only one the store offers', async () => {
    const { cookie } = await signedUp();
    const code = async (provider: string, coin: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/topups',
        headers: { origin: ORIGIN, cookie },
        payload: { provider, coin, amountUsd: '20' },
      });
      return [response.statusCode, response.json<{ error?: { code: string } }>().error?.code];
    };
    expect(await code('btcpay', 'bitcoin')).toEqual([201, undefined]);
    expect(await code('btcpay', 'monero')).toEqual([400, 'method_unavailable']);
    expect(await code('btcpay', 'other')).toEqual([400, 'method_unavailable']);
    expect(await code('stripe', 'bitcoin')).toEqual([400, 'method_unavailable']);
    expect((btcpay.requests.at(-1)?.body as { checkout: object }).checkout).toMatchObject({
      paymentMethods: ['BTC-CHAIN', 'BTC-LN'],
    });
  });

  it('opens an invoice and a pending payment that only its owner can see', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'btcpay', '20');
    const sent = btcpay.requests.at(-1)?.body as { metadata: object; checkout: object };
    // Only our random payment id: BTCPay never learns the account.
    expect(sent.metadata).toEqual({ payment_id: id, itemDesc: 'Call credit' });
    expect(sent.checkout).toEqual({
      redirectURL: `${ORIGIN}/topup/return?payment=${id}`,
      redirectAutomatically: true,
      paymentTolerance: 0,
      speedPolicy: 'MediumSpeed',
      expirationMinutes: 120,
      monitoringMinutes: 1440,
    });
    expect(externalId).toMatch(/^inv\d+$/);

    const own = await app.inject({
      method: 'GET',
      url: `/api/topups/${id}`,
      headers: { cookie: user.cookie },
    });
    expect(own.json()).toMatchObject({ id, provider: 'btcpay', amountMicros: 20_000_000, status: 'pending' });
    const other = await signedUp();
    const foreign = await app.inject({
      method: 'GET',
      url: `/api/topups/${id}`,
      headers: { cookie: other.cookie },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('brings onion visitors back to the onion site, through the onion checkout', async () => {
    const { cookie } = await signedUp();
    const response = await topup(cookie, 'btcpay', '10', ONION);
    const { id, url } = response.json<{ id: string; url: string }>();
    expect(url).toMatch(/^http:\/\/btcpayonionaddress\.onion\/i\/inv\d+$/);
    expect(btcpay.requests.at(-1)?.body).toMatchObject({
      checkout: { redirectURL: `${ONION}/topup/return?payment=${id}` },
    });
  });

  it('refuses banned accounts', async () => {
    const user = await signedUp();
    await t.db.update(accounts).set({ status: 'banned' }).where(eq(accounts.id, user.id));
    expect((await topup(user.cookie, 'btcpay', '20')).statusCode).toBe(403);
  });

  it('lets flagged accounts top up', async () => {
    const user = await signedUp();
    await t.db.update(accounts).set({ status: 'flagged' }).where(eq(accounts.id, user.id));
    expect((await topup(user.cookie, 'btcpay', '20')).statusCode).toBe(201);
  });

  it('says so when the provider is down, and keeps no payment row', async () => {
    const user = await signedUp();
    btcpay.fetch.mockImplementationOnce(() => Promise.resolve(new Response('oops', { status: 500 })));
    const response = await topup(user.cookie, 'btcpay', '20');
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'provider_error' } });
    expect(await t.db.select().from(payments).where(eq(payments.accountId, user.id))).toEqual([]);
  });

  it('says the visitor is logged out when the account is deleted while the provider answers', async () => {
    const user = await signedUp();
    const answer = btcpay.fetch.getMockImplementation();
    btcpay.fetch.mockImplementationOnce(async (input, init) => {
      await deleteAccountData(t.db, user.id);
      return answer ? answer(input, init) : new Response(null, { status: 500 });
    });
    const response = await topup(user.cookie, 'btcpay', '20');
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'not_logged_in' } });
  });

  it('settles development top-ups at once', async () => {
    const user = await signedUp();
    const response = await topup(user.cookie, 'fake', '10');
    const { id, url } = response.json<{ id: string; url: string }>();
    expect(url).toBe(`${ORIGIN}/topup/return?payment=${id}`);
    expect(await payment(id)).toMatchObject({ status: 'settled' });
    const row = await account(user.id);
    expect(row.balanceMicros).toBe(10_000_000);
    // The day only, so the time can't be matched to the payment.
    expect(row.firstTopupAt?.toISOString()).toMatch(midnight);
    expect(row.lastCardTopupAt).toBeNull();
  });
});

describe('BTCPay webhooks', () => {
  it('credits a settled invoice once, however often it arrives', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'btcpay', '20');
    const before = await revenue('btcpay', 'topup');
    settleInvoice(externalId);
    const delivery = btcpay.deliver('InvoiceSettled', externalId);
    for (let i = 0; i < 3; i++) expect((await webhook('btcpay', delivery)).statusCode).toBe(200);

    const row = await account(user.id);
    expect(row.balanceMicros).toBe(20_000_000);
    expect(row.firstTopupAt).toBeInstanceOf(Date);
    expect(row.lastCardTopupAt).toBeNull();
    expect(await payment(id)).toMatchObject({ status: 'settled', settledAt: expect.any(Date) as Date });
    expect((await revenue('btcpay', 'topup')) - before).toBe(20_000_000);

    const polled = await app.inject({
      method: 'GET',
      url: `/api/topups/${id}`,
      headers: { cookie: user.cookie },
    });
    expect(polled.json()).toMatchObject({ status: 'settled' });
  });

  it('rejects a bad signature and changes nothing', async () => {
    const user = await signedUp();
    const { externalId } = await started(user.cookie, 'btcpay', '20');
    settleInvoice(externalId);
    const forged = btcpay.deliver('InvoiceSettled', externalId, {}, 'guessed-secret');
    expect((await webhook('btcpay', forged)).statusCode).toBe(400);
    expect(
      (await webhook('btcpay', { ...forged, headers: { 'content-type': 'application/json' } })).statusCode,
    ).toBe(400);
    expect((await account(user.id)).balanceMicros).toBe(0);
  });

  it('does not credit an invoice whose amount differs from the top-up', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'btcpay', '10');
    settleInvoice(externalId, { amount: '50.00' });
    expect((await webhook('btcpay', btcpay.deliver('InvoiceSettled', externalId))).statusCode).toBe(200);
    expect((await account(user.id)).balanceMicros).toBe(0);
    expect(await payment(id)).toMatchObject({ status: 'pending' });
  });

  it('ignores invoices this server did not create', async () => {
    const user = await signedUp();
    btcpay.invoices.set('elsewhere', {
      id: 'elsewhere',
      storeId: btcpay.storeId,
      checkoutLink: 'https://pay.example.org/i/elsewhere',
      status: 'Settled',
      amount: '10.00',
      currency: 'USD',
      metadata: {},
    });
    expect((await webhook('btcpay', btcpay.deliver('InvoiceSettled', 'elsewhere'))).statusCode).toBe(200);
    expect((await account(user.id)).balanceMicros).toBe(0);
  });

  it('tells a top-up paid after its row was deleted apart from a payment that isn’t ours', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'btcpay', '10');
    await t.db.delete(payments).where(eq(payments.id, id));
    const before = await revenue('btcpay', 'unclaimed');
    const late = { type: 'settled', externalId, amountMicros: 10_000_000 } as const;
    expect(await applyPaymentEvent(t.db, btcpay.provider, { ...late, ours: false })).toBe('ignored');
    expect(await applyPaymentEvent(t.db, btcpay.provider, { ...late, ours: true })).toBe('orphaned');
    // The money reached us: it counts in the daily totals, once, without an account.
    expect(await applyPaymentEvent(t.db, btcpay.provider, { ...late, ours: true })).toBe('duplicate');
    expect((await revenue('btcpay', 'unclaimed')) - before).toBe(10_000_000);
    expect((await account(user.id)).balanceMicros).toBe(0);
  });

  it('counts a top-up paid after its account was deleted as unclaimed, and a credited one only once', async () => {
    const user = await signedUp();
    const credited = await started(user.cookie, 'btcpay', '20');
    const unpaid = await started(user.cookie, 'btcpay', '50');
    settleInvoice(credited.externalId);
    await webhook('btcpay', btcpay.deliver('InvoiceSettled', credited.externalId));
    const before = {
      topup: await revenue('btcpay', 'topup'),
      unclaimed: await revenue('btcpay', 'unclaimed'),
    };

    expect(await deleteAccountData(t.db, user.id)).toBe(true);
    settleInvoice(unpaid.externalId);
    for (const externalId of [unpaid.externalId, credited.externalId, unpaid.externalId]) {
      expect((await webhook('btcpay', btcpay.deliver('InvoiceSettled', externalId))).statusCode).toBe(200);
    }
    expect({
      topup: (await revenue('btcpay', 'topup')) - before.topup,
      unclaimed: (await revenue('btcpay', 'unclaimed')) - before.unclaimed,
    }).toEqual({ topup: 0, unclaimed: 50_000_000 });
  });

  it('marks expired invoices, and still credits one the operator settles by hand', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'btcpay', '10');
    await webhook('btcpay', btcpay.deliver('InvoiceExpired', externalId));
    expect(await payment(id)).toMatchObject({ status: 'expired' });

    settleInvoice(externalId);
    await webhook('btcpay', btcpay.deliver('InvoiceSettled', externalId, { manuallyMarked: true }));
    expect(await payment(id)).toMatchObject({ status: 'settled' });
    expect((await account(user.id)).balanceMicros).toBe(10_000_000);

    // A late "expired" doesn't undo a settlement.
    await webhook('btcpay', btcpay.deliver('InvoiceExpired', externalId));
    expect(await payment(id)).toMatchObject({ status: 'settled' });
  });

  it('asks BTCPay about top-ups still pending after 15 minutes, so a missed webhook loses nothing', async () => {
    const user = await signedUp();
    const paid = await started(user.cookie, 'btcpay', '10');
    const unpaid = await started(user.cookie, 'btcpay', '20');
    const recent = await started(user.cookie, 'btcpay', '30');
    settleInvoice(paid.externalId);
    Object.assign(btcpay.invoices.get(unpaid.externalId) ?? {}, { status: 'Expired' });
    settleInvoice(recent.externalId);
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 20 * 60_000) })
      .where(inArray(payments.id, [paid.id, unpaid.id]));

    const warn = vi.fn();
    expect(await checkPendingPayments(t.db, [btcpay.provider, stripe.provider], { warn })).toBe(1);
    expect(await payment(paid.id)).toMatchObject({ status: 'settled' });
    expect(await payment(unpaid.id)).toMatchObject({ status: 'expired' });
    // Its webhooks may still be on their way.
    expect(await payment(recent.id)).toMatchObject({ status: 'pending' });
    expect((await account(user.id)).balanceMicros).toBe(10_000_000);
    expect(warn).not.toHaveBeenCalled();
    // Nothing left to do the next time.
    expect(await checkPendingPayments(t.db, [btcpay.provider], { warn })).toBe(0);
  });

  it('keeps asking about expired and invalid top-ups, so one settled later is still credited', async () => {
    const user = await signedUp();
    const expired = await started(user.cookie, 'btcpay', '10');
    const invalid = await started(user.cookie, 'btcpay', '20');
    await webhook('btcpay', btcpay.deliver('InvoiceExpired', expired.externalId));
    await webhook('btcpay', btcpay.deliver('InvoiceInvalid', invalid.externalId));
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 60 * 60_000) })
      .where(inArray(payments.id, [expired.id, invalid.id]));
    const warn = vi.fn();
    expect(await checkPendingPayments(t.db, [btcpay.provider], { warn })).toBe(0);

    // Paid late or marked settled by the operator, and the webhooks were missed.
    settleInvoice(expired.externalId);
    settleInvoice(invalid.externalId);
    expect(await checkPendingPayments(t.db, [btcpay.provider], { warn })).toBe(2);
    expect(await payment(expired.id)).toMatchObject({ status: 'settled' });
    expect(await payment(invalid.id)).toMatchObject({ status: 'settled' });
    expect((await account(user.id)).balanceMicros).toBe(30_000_000);
    expect(warn).not.toHaveBeenCalled();
  });

  it('checks the other top-ups when BTCPay can’t answer about one', async () => {
    const user = await signedUp();
    const failing = await started(user.cookie, 'btcpay', '10');
    const paid = await started(user.cookie, 'btcpay', '20');
    settleInvoice(paid.externalId);
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 30 * 60_000) })
      .where(eq(payments.id, failing.id));
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 20 * 60_000) })
      .where(eq(payments.id, paid.id));
    const answer = btcpay.fetch.getMockImplementation();
    btcpay.fetch.mockImplementation((input, init) =>
      (input instanceof Request ? input.url : input.toString()).endsWith(`/invoices/${failing.externalId}`)
        ? Promise.resolve(new Response('oops', { status: 500 }))
        : answer
          ? answer(input, init)
          : Promise.reject(new Error('no fake')),
    );
    const warn = vi.fn();
    try {
      expect(await checkPendingPayments(t.db, [btcpay.provider], { warn })).toBe(1);
    } finally {
      if (answer) btcpay.fetch.mockImplementation(answer);
    }
    expect((await account(user.id)).balanceMicros).toBe(20_000_000);
    expect(warn).toHaveBeenCalledWith(
      { provider: 'btcpay', err: expect.any(Error) as Error },
      'could not check a top-up with the provider; trying again later',
    );
    // Nothing that ties the failure to a payment or an account.
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(new RegExp(`${failing.externalId}|${user.id}`));
  });

  it('marks invalid invoices as failed', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'btcpay', '10');
    await webhook('btcpay', btcpay.deliver('InvoiceInvalid', externalId));
    expect(await payment(id)).toMatchObject({ status: 'failed' });
  });
});

describe('Stripe webhooks', () => {
  it('credits a paid checkout once and moves the account to the card caps', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'stripe', '25');
    expect(externalId).toMatch(/^cs_test_/);
    const delivery = stripe.event('checkout.session.completed', paidSession(externalId, 2500));
    expect((await webhook('stripe', delivery)).statusCode).toBe(200);
    expect((await webhook('stripe', delivery)).statusCode).toBe(200);

    const row = await account(user.id);
    expect(row.balanceMicros).toBe(25_000_000);
    expect(row.lastCardTopupAt?.toISOString()).toMatch(midnight);
    expect(await payment(id)).toMatchObject({ status: 'settled' });

    const me = await app.inject({ method: 'GET', url: '/api/account', headers: { cookie: user.cookie } });
    expect(me.json()).toMatchObject({
      dailyCap: { capMicros: 5_000_000, funding: 'card', newAccount: true },
    });
  });

  it('ignores sessions that are not paid yet, and records failed ones', async () => {
    const user = await signedUp();
    const { id, externalId } = await started(user.cookie, 'stripe', '25');
    const unpaid = { ...paidSession(externalId, 2500), payment_status: 'unpaid' };
    await webhook('stripe', stripe.event('checkout.session.completed', unpaid));
    expect(await payment(id)).toMatchObject({ status: 'pending' });
    await webhook('stripe', stripe.event('checkout.session.async_payment_failed', unpaid));
    expect(await payment(id)).toMatchObject({ status: 'failed' });
    expect((await account(user.id)).balanceMicros).toBe(0);
  });

  it('records refunds and disputes in the daily totals once, without touching any balance', async () => {
    const user = await signedUp();
    const { externalId } = await started(user.cookie, 'stripe', '25');
    await webhook('stripe', stripe.event('checkout.session.completed', paidSession(externalId, 2500)));
    const before = {
      refund: await revenue('stripe', 'refund'),
      chargeback: await revenue('stripe', 'chargeback'),
    };
    const ours = stripe.intent();
    const refund = stripe.event('refund.created', {
      id: 're_1',
      object: 'refund',
      amount: 1000,
      currency: 'usd',
      status: 'succeeded',
      charge: 'ch_1',
      payment_intent: ours,
    });
    const dispute = stripe.event('charge.dispute.created', {
      id: 'dp_1',
      object: 'dispute',
      amount: 2500,
      currency: 'usd',
      charge: 'ch_1',
      payment_intent: ours,
    });
    // Another app's payments on the same Stripe account.
    const theirs = stripe.intent(false);
    const otherRefund = stripe.event('refund.created', {
      id: 're_2',
      object: 'refund',
      amount: 9900,
      currency: 'usd',
      status: 'succeeded',
      charge: 'ch_2',
      payment_intent: theirs,
    });
    const otherDispute = stripe.event('charge.dispute.created', {
      id: 'dp_2',
      object: 'dispute',
      amount: 4200,
      currency: 'usd',
      charge: 'ch_3',
      payment_intent: null,
    });
    for (const delivery of [refund, refund, dispute, dispute, otherRefund, otherDispute]) {
      expect((await webhook('stripe', delivery)).statusCode).toBe(200);
    }
    expect((await revenue('stripe', 'refund')) - before.refund).toBe(-10_000_000);
    expect((await revenue('stripe', 'chargeback')) - before.chargeback).toBe(-25_000_000);
    // Nothing links the payment to the account any more, so the balance stays as it was.
    expect(await account(user.id)).toMatchObject({ balanceMicros: 25_000_000, status: 'active' });
  });

  it('rejects unsigned deliveries', async () => {
    const delivery = stripe.event('checkout.session.completed', { id: 'cs_x' }, 'whsec_wrong');
    expect((await webhook('stripe', delivery)).statusCode).toBe(400);
  });
});

describe('rate limit', () => {
  it('limits top-ups per account only, so no address is paired with an account', async () => {
    const { app: limited } = await buildTestApp(t.db, {
      config: { RATE_LIMIT_TOPUPS_PER_HOUR: '2' },
      payments: [createFakePayments()],
    });
    try {
      const start = async (cookie: string | null) =>
        (
          await limited.inject({
            method: 'POST',
            url: '/api/topups',
            headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) },
            payload: { provider: 'fake', amountUsd: '10' },
          })
        ).statusCode;
      // Attempts without a login don't count.
      for (let i = 0; i < 3; i++) expect(await start(null)).toBe(401);
      const a = await signedUp();
      const b = await signedUp();
      expect([await start(a.cookie), await start(a.cookie), await start(a.cookie)]).toEqual([201, 201, 429]);
      // Same address, another account: its own allowance.
      expect(await start(b.cookie)).toBe(201);
    } finally {
      await limited.close();
    }
  });
});

describe('disabled providers', () => {
  it('have no webhook routes and cannot be chosen', async () => {
    const { app: bare } = await buildTestApp(t.db, { payments: [] });
    try {
      for (const provider of ['btcpay', 'stripe', 'fake']) {
        const response = await bare.inject({
          method: 'POST',
          url: `/api/webhooks/${provider}`,
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        });
        expect(response.statusCode, provider).toBe(404);
      }
      const config = (await bare.inject({ method: 'GET', url: '/api/config' })).json<{
        topup: { methods: [] };
      }>();
      expect(config.topup.methods).toEqual([]);
    } finally {
      await bare.close();
    }
  });
});
