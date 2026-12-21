// Stand-ins for BTCPay and Stripe: real adapters talking to in-memory fakes, plus helpers that
// sign webhook deliveries the way each provider does.
import { createHmac } from 'node:crypto';
import Stripe from 'stripe';
import { vi } from 'vitest';
import { createBtcpay } from '../src/providers/payments/btcpay.ts';
import { createStripe } from '../src/providers/payments/stripe.ts';

export interface Delivery {
  payload: string;
  headers: Record<string, string>;
}

interface FakeInvoice {
  id: string;
  storeId: string;
  checkoutLink: string;
  status: string;
  amount: string;
  currency: string;
  metadata: Record<string, unknown>;
}

export function fakeBtcpay(options: { onionUrl?: string; address?: string | null } = {}) {
  const storeId = 'store123';
  const secret = 'btcpay-webhook-secret';
  const invoices = new Map<string, FakeInvoice>();
  const requests: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
  let next = 1;

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetch = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({
      method,
      url: url.toString(),
      auth: new Headers(init?.headers).get('authorization'),
      body,
    });
    const created = url.pathname === `/api/v1/stores/${storeId}/invoices`;
    if (method === 'POST' && created) {
      const request = body as { amount: string; currency: string; metadata: Record<string, unknown> };
      const id = `inv${next++}`;
      const invoice: FakeInvoice = {
        id,
        storeId,
        checkoutLink: `https://pay.example.org/i/${id}`,
        status: 'New',
        amount: request.amount,
        currency: request.currency,
        metadata: request.metadata,
      };
      invoices.set(id, invoice);
      return Promise.resolve(json(200, invoice));
    }
    const methods = url.pathname.match(/^\/api\/v1\/invoices\/([^/]+)\/payment-methods$/);
    if (method === 'GET' && methods?.[1] && invoices.has(decodeURIComponent(methods[1]))) {
      return Promise.resolve(
        json(200, [
          { paymentMethodId: 'BTC-CHAIN', destination: options.address ?? null, due: '0.00012345' },
        ]),
      );
    }
    const match = url.pathname.match(new RegExp(`^/api/v1/stores/${storeId}/invoices/([^/]+)$`));
    const invoice = match?.[1] ? invoices.get(decodeURIComponent(match[1])) : undefined;
    if (method === 'GET' && invoice) return Promise.resolve(json(200, invoice));
    return Promise.resolve(json(404, { code: 'not-found', message: 'Not found' }));
  });

  const provider = createBtcpay({
    url: 'https://pay.example.org',
    storeId,
    apiKey: 'btcpay-api-key',
    webhookSecret: secret,
    onionUrl: options.onionUrl,
    fetch,
  });

  /** A webhook delivery as BTCPay sends it: indented JSON, signed with the webhook secret. */
  const deliver = (
    type: string,
    invoiceId: string,
    extra: Record<string, unknown> = {},
    signWith = secret,
  ): Delivery => {
    const payload = JSON.stringify(
      { deliveryId: `d${next++}`, webhookId: 'wh1', isRedelivery: false, type, storeId, invoiceId, ...extra },
      null,
      2,
    );
    const signature = createHmac('sha256', signWith).update(payload).digest('hex');
    return { payload, headers: { 'content-type': 'application/json', 'btcpay-sig': `sha256=${signature}` } };
  };

  return { provider, storeId, invoices, requests, fetch, deliver };
}

export function fakeStripe() {
  const secret = 'whsec_test_secret';
  const signer = new Stripe('sk_test_unused');
  let next = 1;
  const create = vi.fn((params: Stripe.Checkout.SessionCreateParams) => {
    const id = `cs_test_${next++}`;
    return Promise.resolve({ id, url: `https://checkout.stripe.com/c/pay/${id}`, metadata: params.metadata });
  });
  /** PaymentIntents by id, with the metadata a checkout copied onto them. */
  const intents = new Map<string, { id: string; metadata: Record<string, string> }>();
  const retrieve = vi.fn((id: string) => {
    const intent = intents.get(id);
    return intent
      ? Promise.resolve({ object: 'payment_intent', ...intent })
      : Promise.reject(
          new Stripe.errors.StripeInvalidRequestError({
            type: 'invalid_request_error',
            code: 'resource_missing',
          }),
        );
  });
  const client = {
    webhooks: signer.webhooks,
    checkout: { sessions: { create } },
    paymentIntents: { retrieve },
  } as unknown as Stripe;

  const provider = createStripe({
    secretKey: 'sk_test_unused',
    webhookSecret: secret,
    paymentMethods: ['card'],
    client,
  });

  /** Headers for a payload signed the way Stripe signs deliveries, now unless `timestamp` says. */
  const sign = (payload: string, signWith = secret, timestamp?: number): Record<string, string> => ({
    'content-type': 'application/json',
    'stripe-signature': signer.webhooks.generateTestHeaderString({
      payload,
      secret: signWith,
      ...(timestamp === undefined ? {} : { timestamp }),
    }),
  });

  /** A signed event delivery, from test mode like the key unless `livemode` says otherwise. */
  const event = (
    type: string,
    object: Record<string, unknown>,
    signWith = secret,
    livemode = false,
  ): Delivery => {
    const payload = JSON.stringify({
      id: `evt_${next++}`,
      object: 'event',
      api_version: '2026-10-28.endive',
      type,
      livemode,
      data: { object },
    });
    return { payload, headers: sign(payload, signWith) };
  };

  /** A PaymentIntent of ours (with our payment id) or of another app on the account; its id. */
  const intent = (ours = true): string => {
    const id = `pi_test_${next++}`;
    intents.set(id, { id, metadata: ours ? { payment_id: `p${next}` } : {} });
    return id;
  };

  return { provider, create, event, sign, intent, retrieve };
}
