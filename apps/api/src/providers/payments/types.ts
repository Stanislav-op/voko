// What a payment provider implements; the payments service applies its events.

export type ProviderId = 'btcpay' | 'stripe' | 'fake';

export interface CheckoutRequest {
  /** The only id of ours the provider sees. */
  paymentId: string;
  /** Whole cents, in micro-USD. */
  amountMicros: number;
  returnUrl: string;
  cancelUrl: string;
  description: string;
  viaOnion: boolean;
  /** BTCPay only. "other" pays the BTC address through a swap. */
  coin?: Coin | undefined;
}

export type Coin = 'monero' | 'bitcoin' | 'other';

export interface Checkout {
  externalId: string;
  url: string;
}

export type PaymentEvent =
  | {
      type: 'settled';
      externalId: string;
      amountMicros: number;
      /** It carries our payment id, so it is one of our top-ups even if no row is left for it. */
      ours: boolean;
    }
  | { type: 'expired' | 'failed'; externalId: string }
  | {
      type: 'refunded' | 'disputed';
      /** Unique per refund or dispute, e.g. "stripe:refund:re_123". */
      reference: string;
      amountMicros: number;
    };

export class WebhookSignatureError extends Error {
  override name = 'WebhookSignatureError';
}

/** Correctly signed but stamped too far from our time: usually our clock is off. */
export class WebhookClockError extends WebhookSignatureError {
  override name = 'WebhookClockError';
  readonly offsetSecs: number;

  constructor(offsetSecs: number) {
    super(`The webhook's time is ${offsetSecs} s from ours`);
    this.offsetSecs = offsetSecs;
  }
}

export type Headers = Record<string, string | string[] | undefined>;

export interface PaymentProvider {
  readonly id: ProviderId;
  /** Cards can be charged back months later; this picks the daily cap. */
  readonly kind: 'card' | 'crypto';
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  /** Verifies the signature first. Unrelated events give []. */
  parseWebhook(rawBody: Buffer, headers: Headers): Promise<PaymentEvent[]>;
  /** For providers that don't retry webhooks for long: checks a top-up still pending. */
  checkPayment?: (externalId: string) => Promise<PaymentEvent[]>;
}

export const header = (headers: Headers, name: string): string =>
  typeof headers[name] === 'string' ? headers[name] : '';
