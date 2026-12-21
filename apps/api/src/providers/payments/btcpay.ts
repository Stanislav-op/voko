// BTCPay Server through its Greenfield API.
// API: https://docs.btcpayserver.org/API/Greenfield/v1/
// Webhooks: https://docs.btcpayserver.org/FAQ/General/#how-to-create-a-webhook
// Integration guide: https://docs.btcpayserver.org/Development/ecommerce-integration-guide/
import { formatDecimal, parseUsd } from '@app/shared';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  header,
  WebhookSignatureError,
  type Coin,
  type PaymentEvent,
  type PaymentProvider,
} from './types.ts';

export interface BtcpayOptions {
  /** The public URL: BTCPay builds checkout links from the host it was called on. */
  url: string;
  storeId: string;
  apiKey: string;
  webhookSecret: string;
  /** The same server's onion address, for visitors on the onion site. */
  onionUrl?: string | undefined;
  fetch?: typeof fetch;
}

const Invoice = z.looseObject({
  id: z.string(),
  checkoutLink: z.string(),
  status: z.string(),
  amount: z.string(),
  currency: z.string(),
  metadata: z.looseObject({ payment_id: z.string().optional() }).nullish(),
});

const InvoicePaymentMethods = z.array(
  z.looseObject({ paymentMethodId: z.string(), destination: z.string().nullish(), due: z.string() }),
);

/**
 * Payment method ids per coin (BTCPay 2.x: "<CODE>-CHAIN", "-LN"; the Monero plugin uses CHAIN).
 * BTCPay drops any the store hasn't enabled.
 * https://github.com/btcpayserver/btcpayserver/blob/master/BTCPayServer/Payments/PaymentTypes.cs
 */
const PAYMENT_METHODS: Record<Coin, string[]> = {
  monero: ['XMR-CHAIN'],
  bitcoin: ['BTC-CHAIN', 'BTC-LN'],
  other: ['BTC-CHAIN'],
};

/**
 * Trocador's AnonPay page: the visitor swaps any coin it lists into exactly the invoice's Bitcoin
 * amount, sent to the invoice's address. Only exchanges with Trocador's top KYC rating (A), and no
 * paying in Bitcoin there (that's the Bitcoin option). https://trocador.app/anonpaydocumentation
 */
export function trocadorUrl(address: string, amountBtc: string, description: string): string {
  const query = new URLSearchParams({
    ticker_to: 'btc',
    network_to: 'Mainnet',
    address,
    amount: amountBtc,
    description,
    remove_direct_pay: 'True',
    min_kycrating: 'A',
  });
  return `https://trocador.app/anonpay/?${query.toString()}`;
}

const Delivery = z.looseObject({
  type: z.string(),
  invoiceId: z.string().optional(),
  storeId: z.string().optional(),
});

export function createBtcpay(options: BtcpayOptions): PaymentProvider {
  const http = options.fetch ?? fetch;
  const api = `${options.url.replace(/\/+$/, '')}/api/v1`;
  const store = `/stores/${encodeURIComponent(options.storeId)}`;

  /** A Greenfield call; paths start with `store` unless the endpoint isn't store-scoped. */
  const request = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await http(`${api}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `token ${options.apiKey}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`BTCPay answered ${response.status}`);
    return response.json();
  };

  const verify = (rawBody: Buffer, signature: string): void => {
    const expected = Buffer.from(
      `sha256=${createHmac('sha256', options.webhookSecret).update(rawBody).digest('hex')}`,
    );
    const given = Buffer.from(signature);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new WebhookSignatureError('Bad BTCPay-Sig header');
    }
  };

  /** The invoice as BTCPay reports it now, as an event; none while it's open or unknown. */
  const current = async (invoiceId: string): Promise<PaymentEvent[]> => {
    const found = await request(`${store}/invoices/${encodeURIComponent(invoiceId)}`);
    if (found === null) return [];
    const invoice = Invoice.parse(found);
    if (invoice.status === 'Expired') return [{ type: 'expired', externalId: invoice.id }];
    if (invoice.status === 'Invalid') return [{ type: 'failed', externalId: invoice.id }];
    if (invoice.status !== 'Settled' || invoice.currency.toUpperCase() !== 'USD') return [];
    return [
      {
        type: 'settled',
        externalId: invoice.id,
        amountMicros: parseUsd(invoice.amount),
        ours: typeof invoice.metadata?.payment_id === 'string',
      },
    ];
  };

  return {
    id: 'btcpay',
    kind: 'crypto',

    async createCheckout(checkout) {
      const created = await request(`${store}/invoices`, {
        amount: formatDecimal(checkout.amountMicros),
        currency: 'USD',
        // Only our random payment id, never the account.
        metadata: {
          payment_id: checkout.paymentId,
          itemDesc: checkout.description,
        },
        checkout: {
          // Without a coin, the store offers everything it has enabled.
          ...(checkout.coin ? { paymentMethods: PAYMENT_METHODS[checkout.coin] } : {}),
          // A swap needs the address now, even if the store creates them only when asked.
          ...(checkout.coin === 'other' ? { lazyPaymentMethods: false } : {}),
          redirectURL: checkout.returnUrl,
          redirectAutomatically: true,
          // Settled only when paid in full, whatever tolerance the store allows.
          paymentTolerance: 0,
          // Settled after one confirmation, whatever the store's speed policy: an unconfirmed
          // transaction can still be replaced by one that pays someone else. The Monero plugin
          // follows it unless its own threshold is set.
          // https://docs.btcpayserver.org/API/Greenfield/v1/#operation/Invoices_CreateInvoice
          speedPolicy: 'MediumSpeed',
          // Two hours to pay, so a swap from another coin still arrives in time (Trocador's
          // plugin asks for at least 120: https://github.com/GergelyGombai/trocador-plugin), and
          // a day to confirm. Set here so a store setting can't stretch them: a payment that
          // settles after the top-up is deleted (2 days) would find nothing to credit.
          expirationMinutes: 120,
          monitoringMinutes: 1440,
        },
      });
      if (created === null) throw new Error('BTCPay store not found: check BTCPAY_URL and BTCPAY_STORE_ID');
      const invoice = Invoice.parse(created);
      if (checkout.coin === 'other') {
        // https://docs.btcpayserver.org/API/Greenfield/v1/#operation/Invoices_GetInvoicePaymentMethods
        const methods = InvoicePaymentMethods.parse(
          await request(`/invoices/${encodeURIComponent(invoice.id)}/payment-methods`),
        );
        const chain = methods.find((m) => m.paymentMethodId === 'BTC-CHAIN');
        if (!chain?.destination)
          throw new Error('BTCPay gave no Bitcoin address: is on-chain Bitcoin enabled?');
        return {
          externalId: invoice.id,
          url: trocadorUrl(chain.destination, chain.due, checkout.description),
        };
      }
      const link = new URL(invoice.checkoutLink);
      const url =
        checkout.viaOnion && options.onionUrl
          ? new URL(link.pathname + link.search, options.onionUrl).toString()
          : link.toString();
      return { externalId: invoice.id, url };
    },

    async parseWebhook(rawBody, headers) {
      verify(rawBody, header(headers, 'btcpay-sig'));
      const delivery = Delivery.parse(JSON.parse(rawBody.toString('utf8')));
      const invoiceId = delivery.invoiceId;
      if (!invoiceId || (delivery.storeId !== undefined && delivery.storeId !== options.storeId)) return [];
      switch (delivery.type) {
        case 'InvoiceSettled':
          // Trust the invoice as BTCPay reports it now, not the delivery alone.
          return (await current(invoiceId)).filter((event) => event.type === 'settled');
        case 'InvoiceExpired':
          return [{ type: 'expired', externalId: invoiceId }];
        case 'InvoiceInvalid':
          return [{ type: 'failed', externalId: invoiceId }];
        default:
          return [];
      }
    },

    checkPayment: current,
  };
}
