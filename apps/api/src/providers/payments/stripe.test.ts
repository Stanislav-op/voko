import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { fakeStripe } from '../../../test/payments.ts';
import { WebhookClockError, WebhookSignatureError, type CheckoutRequest } from './types.ts';

const request = (over: Partial<CheckoutRequest> = {}): CheckoutRequest => ({
  paymentId: '0b7e5a52-3c1d-4f6e-9a8b-7c6d5e4f3a2b',
  amountMicros: 25_000_000,
  returnUrl: 'https://example.org/topup/return?payment=x',
  cancelUrl: 'https://example.org/topup',
  description: 'Call credit',
  viaOnion: false,
  ...over,
});

const parse = (
  stripe: ReturnType<typeof fakeStripe>,
  delivery: { payload: string; headers: Record<string, string> },
) => stripe.provider.parseWebhook(Buffer.from(delivery.payload), delivery.headers);

describe('Stripe checkout', () => {
  it('opens a card-only hosted checkout with only our random payment id attached', async () => {
    const stripe = fakeStripe();
    const checkout = await stripe.provider.createCheckout(request());
    expect(checkout).toEqual({ externalId: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    const metadata = { payment_id: request().paymentId };
    expect(stripe.create).toHaveBeenCalledWith({
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: { currency: 'usd', unit_amount: 2500, product_data: { name: 'Call credit' } },
        },
      ],
      metadata,
      payment_intent_data: { metadata },
      allowed_payment_method_types: ['card'],
      wallet_options: { link: { display: 'never' } },
      success_url: request().returnUrl,
      cancel_url: request().cancelUrl,
    });
  });

  it('refuses fractions of a cent', async () => {
    const stripe = fakeStripe();
    await expect(stripe.provider.createCheckout(request({ amountMicros: 10_005_000 }))).rejects.toThrow(
      RangeError,
    );
  });
});

describe('Stripe webhooks', () => {
  const session = (over: Record<string, unknown> = {}) => ({
    id: 'cs_test_9',
    object: 'checkout.session',
    payment_status: 'paid',
    currency: 'usd',
    amount_total: 2500,
    metadata: { payment_id: 'p' },
    ...over,
  });

  it('rejects deliveries that Stripe did not sign', async () => {
    const stripe = fakeStripe();
    const forged = stripe.event('checkout.session.completed', session(), 'whsec_other');
    await expect(parse(stripe, forged)).rejects.toBeInstanceOf(WebhookSignatureError);
    const good = stripe.event('checkout.session.completed', session());
    await expect(parse(stripe, { payload: good.payload, headers: {} })).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    const tampered = { payload: good.payload.replace('2500', '250000'), headers: good.headers };
    await expect(parse(stripe, tampered)).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('says when a correctly signed delivery is refused for its time, so a wrong clock shows', async () => {
    const stripe = fakeStripe();
    const { payload } = stripe.event('checkout.session.completed', session());
    const old = Math.floor(Date.now() / 1000) - 900;
    const refused = await stripe.provider
      .parseWebhook(Buffer.from(payload), stripe.sign(payload, undefined, old))
      .catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(WebhookClockError);
    expect((refused as WebhookClockError).offsetSecs).toBeGreaterThanOrEqual(900);
    // An old forged one is only a bad signature: nobody else can make us report the clock.
    const forged = stripe.provider.parseWebhook(Buffer.from(payload), stripe.sign(payload, 'whsec_x', old));
    await expect(forged).rejects.not.toBeInstanceOf(WebhookClockError);
    await expect(forged).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('tells a setup problem apart from a bad signature', async () => {
    const stripe = fakeStripe();
    const thin = stripe.event('v1.checkout.session.completed', {});
    const payload = JSON.stringify({ ...(JSON.parse(thin.payload) as object), object: 'v2.core.event' });
    const signed = stripe.sign(payload);
    const result = stripe.provider.parseWebhook(Buffer.from(payload), signed);
    await expect(result).rejects.toThrow(/thin event/);
    await expect(result).rejects.not.toBeInstanceOf(WebhookSignatureError);
  });

  it('ignores events from the other mode than its key', async () => {
    const stripe = fakeStripe();
    const live = stripe.event('checkout.session.completed', session(), undefined, true);
    await expect(parse(stripe, live)).resolves.toEqual([]);
  });

  it('credits only sessions that are actually paid', async () => {
    const stripe = fakeStripe();
    const settled = [{ type: 'settled', externalId: 'cs_test_9', amountMicros: 25_000_000, ours: true }];
    await expect(parse(stripe, stripe.event('checkout.session.completed', session()))).resolves.toEqual(
      settled,
    );
    await expect(
      parse(stripe, stripe.event('checkout.session.completed', session({ payment_status: 'unpaid' }))),
    ).resolves.toEqual([]);
    await expect(
      parse(stripe, stripe.event('checkout.session.async_payment_succeeded', session())),
    ).resolves.toEqual(settled);
    await expect(
      parse(stripe, stripe.event('checkout.session.completed', session({ currency: 'eur' }))),
    ).resolves.toEqual([]);
    await expect(
      parse(stripe, stripe.event('checkout.session.async_payment_failed', session())),
    ).resolves.toEqual([{ type: 'failed', externalId: 'cs_test_9' }]);
    await expect(parse(stripe, stripe.event('checkout.session.expired', session()))).resolves.toEqual([
      { type: 'expired', externalId: 'cs_test_9' },
    ]);
    await expect(parse(stripe, stripe.event('customer.created', { id: 'cus_1' }))).resolves.toEqual([]);
  });

  it('reports refunds and disputes of our top-ups, with their amounts only', async () => {
    const stripe = fakeStripe();
    const ours = stripe.intent();
    const refund = {
      id: 're_1',
      object: 'refund',
      amount: 700,
      currency: 'usd',
      status: 'succeeded',
      charge: 'ch_1',
      payment_intent: ours,
    };
    await expect(parse(stripe, stripe.event('refund.created', refund))).resolves.toEqual([
      { type: 'refunded', reference: 'stripe:refund:re_1', amountMicros: 7_000_000 },
    ]);
    const failed = { ...refund, id: 're_3', status: 'failed' };
    await expect(parse(stripe, stripe.event('refund.created', failed))).resolves.toEqual([]);

    const dispute = {
      id: 'dp_1',
      object: 'dispute',
      amount: 2500,
      currency: 'usd',
      charge: 'ch_1',
      payment_intent: ours,
    };
    await expect(parse(stripe, stripe.event('charge.dispute.created', dispute))).resolves.toEqual([
      { type: 'disputed', reference: 'stripe:dispute:dp_1', amountMicros: 25_000_000 },
    ]);
  });

  it('ignores refunds and disputes of payments that are not our top-ups', async () => {
    const stripe = fakeStripe();
    const theirs = stripe.intent(false);
    const refund = { id: 're_9', object: 'refund', amount: 700, currency: 'usd', status: 'succeeded' };
    const dispute = { id: 'dp_9', object: 'dispute', amount: 700, currency: 'usd', charge: 'ch_9' };
    for (const paymentIntent of [theirs, null]) {
      await expect(
        parse(stripe, stripe.event('refund.created', { ...refund, payment_intent: paymentIntent })),
      ).resolves.toEqual([]);
      await expect(
        parse(stripe, stripe.event('charge.dispute.created', { ...dispute, payment_intent: paymentIntent })),
      ).resolves.toEqual([]);
    }
  });

  it('says which permission the key lacks when it can’t look a payment up', async () => {
    const stripe = fakeStripe();
    stripe.retrieve.mockRejectedValueOnce(
      new Stripe.errors.StripePermissionError({ type: 'invalid_request_error', message: 'no permission' }),
    );
    const refund = {
      id: 're_8',
      object: 'refund',
      amount: 700,
      currency: 'usd',
      status: 'succeeded',
      payment_intent: stripe.intent(),
    };
    await expect(parse(stripe, stripe.event('refund.created', refund))).rejects.toThrow(
      'give it Payment Intents: Read',
    );
  });
});
