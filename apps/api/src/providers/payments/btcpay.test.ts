import { describe, expect, it } from 'vitest';
import { fakeBtcpay } from '../../../test/payments.ts';
import { WebhookSignatureError, type CheckoutRequest } from './types.ts';

const request = (over: Partial<CheckoutRequest> = {}): CheckoutRequest => ({
  paymentId: '0b7e5a52-3c1d-4f6e-9a8b-7c6d5e4f3a2b',
  amountMicros: 10_000_000,
  returnUrl: 'https://example.org/topup/return?payment=x',
  cancelUrl: 'https://example.org/topup',
  description: 'Call credit',
  viaOnion: false,
  ...over,
});

describe('BTCPay checkout', () => {
  it('creates a USD invoice with our ids in the metadata and returns its checkout link', async () => {
    const btcpay = fakeBtcpay();
    const checkout = await btcpay.provider.createCheckout(request());
    expect(checkout).toEqual({ externalId: 'inv1', url: 'https://pay.example.org/i/inv1' });
    expect(btcpay.requests[0]).toEqual({
      method: 'POST',
      url: `https://pay.example.org/api/v1/stores/${btcpay.storeId}/invoices`,
      auth: 'token btcpay-api-key',
      body: {
        amount: '10.00',
        currency: 'USD',
        metadata: { payment_id: request().paymentId, itemDesc: 'Call credit' },
        checkout: {
          redirectURL: request().returnUrl,
          redirectAutomatically: true,
          paymentTolerance: 0,
          speedPolicy: 'MediumSpeed',
          expirationMinutes: 120,
          monitoringMinutes: 1440,
        },
      },
    });
  });

  it('sends onion visitors to the onion address of the same server', async () => {
    const btcpay = fakeBtcpay({ onionUrl: 'http://btcpayexampleonionaddress.onion' });
    const checkout = await btcpay.provider.createCheckout(request({ viaOnion: true }));
    expect(checkout.url).toBe('http://btcpayexampleonionaddress.onion/i/inv1');
    const clearnet = await btcpay.provider.createCheckout(request());
    expect(clearnet.url).toBe('https://pay.example.org/i/inv2');
  });
});

describe('BTCPay coins', () => {
  const sentCheckout = (btcpay: ReturnType<typeof fakeBtcpay>) =>
    (btcpay.requests[0]?.body as { checkout: Record<string, unknown> }).checkout;

  it('limits the invoice to the chosen coin', async () => {
    const bitcoin = fakeBtcpay();
    await bitcoin.provider.createCheckout(request({ coin: 'bitcoin' }));
    expect(sentCheckout(bitcoin).paymentMethods).toEqual(['BTC-CHAIN', 'BTC-LN']);
    const monero = fakeBtcpay();
    await monero.provider.createCheckout(request({ coin: 'monero' }));
    expect(sentCheckout(monero).paymentMethods).toEqual(['XMR-CHAIN']);
    const any = fakeBtcpay();
    await any.provider.createCheckout(request());
    expect(sentCheckout(any)).not.toHaveProperty('paymentMethods');
  });

  it('sends other coins to Trocador with the invoice’s Bitcoin address and amount', async () => {
    const btcpay = fakeBtcpay({ address: 'bc1qexampleaddress' });
    const checkout = await btcpay.provider.createCheckout(request({ coin: 'other' }));
    expect(sentCheckout(btcpay)).toMatchObject({ paymentMethods: ['BTC-CHAIN'], lazyPaymentMethods: false });
    expect(btcpay.requests[1]).toMatchObject({
      method: 'GET',
      url: 'https://pay.example.org/api/v1/invoices/inv1/payment-methods',
    });
    expect(checkout.externalId).toBe('inv1');
    const url = new URL(checkout.url);
    expect(url.origin + url.pathname).toBe('https://trocador.app/anonpay/');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ticker_to: 'btc',
      network_to: 'Mainnet',
      address: 'bc1qexampleaddress',
      amount: '0.00012345',
      description: 'Call credit',
      remove_direct_pay: 'True',
      min_kycrating: 'A',
    });
  });

  it('fails when BTCPay has no Bitcoin address for the invoice', async () => {
    const btcpay = fakeBtcpay();
    await expect(btcpay.provider.createCheckout(request({ coin: 'other' }))).rejects.toThrow(
      /no Bitcoin address/,
    );
  });
});

describe('BTCPay webhooks', () => {
  it('rejects a missing or wrong signature, or a changed body', async () => {
    const btcpay = fakeBtcpay();
    const good = btcpay.deliver('InvoiceExpired', 'inv1');
    const parse = (payload: string, headers: Record<string, string>) =>
      btcpay.provider.parseWebhook(Buffer.from(payload), headers);
    await expect(parse(good.payload, {})).rejects.toBeInstanceOf(WebhookSignatureError);
    const forged = btcpay.deliver('InvoiceExpired', 'inv1', {}, 'another-secret');
    await expect(parse(forged.payload, forged.headers)).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(parse(good.payload.replace('inv1', 'inv2'), good.headers)).rejects.toBeInstanceOf(
      WebhookSignatureError,
    );
    await expect(parse(good.payload, good.headers)).resolves.toEqual([
      { type: 'expired', externalId: 'inv1' },
    ]);
  });

  it('re-reads a settled invoice and reports what BTCPay holds', async () => {
    const btcpay = fakeBtcpay();
    const { externalId } = await btcpay.provider.createCheckout(request());
    const delivery = btcpay.deliver('InvoiceSettled', externalId);
    const parse = () => btcpay.provider.parseWebhook(Buffer.from(delivery.payload), delivery.headers);

    // The delivery claims "settled", but BTCPay still says New: nothing happens.
    await expect(parse()).resolves.toEqual([]);

    const invoice = btcpay.invoices.get(externalId);
    if (!invoice) throw new Error('no invoice');
    invoice.status = 'Settled';
    await expect(parse()).resolves.toEqual([
      { type: 'settled', externalId, amountMicros: 10_000_000, ours: true },
    ]);
    expect(btcpay.requests.at(-1)).toMatchObject({
      method: 'GET',
      url: `https://pay.example.org/api/v1/stores/${btcpay.storeId}/invoices/${externalId}`,
    });
  });

  it('ignores other stores, unknown invoices and events we do not use', async () => {
    const btcpay = fakeBtcpay();
    const parse = (delivery: { payload: string; headers: Record<string, string> }) =>
      btcpay.provider.parseWebhook(Buffer.from(delivery.payload), delivery.headers);
    await expect(parse(btcpay.deliver('InvoiceSettled', 'nope'))).resolves.toEqual([]);
    await expect(parse(btcpay.deliver('InvoiceExpired', 'inv1', { storeId: 'other' }))).resolves.toEqual([]);
    await expect(parse(btcpay.deliver('InvoiceReceivedPayment', 'inv1'))).resolves.toEqual([]);
    await expect(parse(btcpay.deliver('InvoiceInvalid', 'inv1'))).resolves.toEqual([
      { type: 'failed', externalId: 'inv1' },
    ]);
  });
});
