// Stripe Checkout, the hosted page only, so no Stripe script ever loads on our site.
// Sessions: https://docs.stripe.com/api/checkout/sessions/create
// Webhooks: https://docs.stripe.com/webhooks
// Refunds (refund.created is the event Stripe recommends): https://docs.stripe.com/refunds#refund-events
// Refund object (payment_intent): https://docs.stripe.com/api/refunds/object
// Disputes: https://docs.stripe.com/api/disputes/object
// PaymentIntents (retrieve, metadata): https://docs.stripe.com/api/payment_intents/retrieve
// Restricted key permissions: https://docs.stripe.com/keys/restricted-api-keys
import Stripe from 'stripe';
import {
  header,
  WebhookClockError,
  WebhookSignatureError,
  type PaymentEvent,
  type PaymentProvider,
} from './types.ts';

export interface StripeOptions {
  secretKey: string;
  webhookSecret: string;
  paymentMethods: string[];
  /** Tests pass a stand-in client. */
  client?: Stripe;
}

const MICROS_PER_CENT = 10_000;

export function createStripe(options: StripeOptions): PaymentProvider {
  // Events from the other mode (test events with a live key, or the reverse) never credit anything.
  const live = !/^(sk|rk)_test_/.test(options.secretKey);
  const stripe =
    options.client ??
    new Stripe(options.secretKey, {
      apiVersion: '2026-10-28.endive',
      telemetry: false,
      maxNetworkRetries: 2,
    });

  /**
   * Whether a refunded or disputed payment is one of our top-ups: our checkouts put our payment id
   * on the PaymentIntent. Events carry only its id, so this asks Stripe (Payment Intents: Read).
   */
  const ours = async (paymentIntent: string | Stripe.PaymentIntent | null): Promise<boolean> => {
    if (!paymentIntent) return false;
    let intent = paymentIntent;
    if (typeof intent === 'string') {
      try {
        intent = await stripe.paymentIntents.retrieve(intent, {}, { timeout: 10_000 });
      } catch (err) {
        if (err instanceof Stripe.errors.StripePermissionError) {
          throw new Error(
            'The Stripe key can’t read payments, so a refund or dispute can’t be matched to a top-up: give it Payment Intents: Read',
            { cause: err },
          );
        }
        throw err;
      }
    }
    return typeof intent.metadata?.payment_id === 'string';
  };

  return {
    id: 'stripe',
    kind: 'card',

    async createCheckout(checkout) {
      if (checkout.amountMicros % MICROS_PER_CENT !== 0)
        throw new RangeError('Card payments are whole cents');
      // Only our random payment id goes to Stripe, never the account. No Customer object is
      // created in payment mode.
      const metadata = { payment_id: checkout.paymentId };
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: checkout.amountMicros / MICROS_PER_CENT,
              product_data: { name: checkout.description },
            },
          },
        ],
        metadata,
        payment_intent_data: { metadata },
        allowed_payment_method_types: options.paymentMethods,
        wallet_options: { link: { display: 'never' } },
        success_url: checkout.returnUrl,
        cancel_url: checkout.cancelUrl,
      });
      if (!session.url) throw new Error('Stripe returned no checkout URL');
      return { externalId: session.id, url: session.url };
    },

    async parseWebhook(rawBody, headers) {
      let event: Stripe.Event;
      try {
        event = await stripe.webhooks.constructEventAsync(
          rawBody,
          header(headers, 'stripe-signature'),
          options.webhookSecret,
        );
      } catch (err) {
        if (err instanceof Stripe.errors.StripeSignatureVerificationError) {
          // Stripe checks the time only once the signature matched, and allows 5 minutes.
          const sent = /(?:^|,)t=(\d+)/.exec(header(headers, 'stripe-signature'))?.[1];
          if (err.message === 'Timestamp outside the tolerance zone' && sent) {
            throw new WebhookClockError(Math.trunc(Date.now() / 1000 - Number(sent)));
          }
          throw new WebhookSignatureError('Bad Stripe-Signature header');
        }
        // A setup problem, such as an event destination sending "thin" events: log it as such.
        throw err;
      }
      const events: PaymentEvent[] = [];
      if (event.livemode !== live) return events;
      switch (event.type) {
        case 'checkout.session.completed':
        case 'checkout.session.async_payment_succeeded': {
          const session = event.data.object;
          // "completed" can come before a delayed payment method has actually paid.
          if (
            session.payment_status === 'paid' &&
            session.currency === 'usd' &&
            session.amount_total !== null
          ) {
            events.push({
              type: 'settled',
              externalId: session.id,
              amountMicros: session.amount_total * MICROS_PER_CENT,
              ours: typeof session.metadata?.payment_id === 'string',
            });
          }
          break;
        }
        case 'checkout.session.async_payment_failed':
          events.push({ type: 'failed', externalId: event.data.object.id });
          break;
        case 'checkout.session.expired':
          events.push({ type: 'expired', externalId: event.data.object.id });
          break;
        // Only our top-ups: refunds and disputes of another app on the same account aren't ours.
        case 'refund.created': {
          const refund = event.data.object;
          if (
            refund.currency === 'usd' &&
            refund.status !== 'failed' &&
            refund.status !== 'canceled' &&
            (await ours(refund.payment_intent))
          ) {
            events.push({
              type: 'refunded',
              reference: `stripe:refund:${refund.id}`,
              amountMicros: refund.amount * MICROS_PER_CENT,
            });
          }
          break;
        }
        case 'charge.dispute.created': {
          const dispute = event.data.object;
          if (dispute.currency === 'usd' && (await ours(dispute.payment_intent))) {
            events.push({
              type: 'disputed',
              reference: `stripe:dispute:${dispute.id}`,
              amountMicros: dispute.amount * MICROS_PER_CENT,
            });
          }
          break;
        }
        default:
          break;
      }
      return events;
    },
  };
}
