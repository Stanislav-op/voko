// Payment providers turn their own APIs and webhooks into these few events, and the payments
// service applies the events to balances. Adding a provider means implementing this interface.

export type ProviderId = 'btcpay' | 'stripe' | 'fake';

export interface CheckoutRequest {
  /** Our random payment id, the only id of ours the provider sees. */
  paymentId: string;
  /** Whole cents, in micro-USD. */
  amountMicros: number;
  returnUrl: string;
  cancelUrl: string;
  description: string;
  /** The visitor is on the onion site. */
  viaOnion: boolean;
  /** BTCPay only: which coins the invoice takes. "other" pays its Bitcoin address through a swap. */
  coin?: Coin | undefined;
}

export type Coin = 'monero' | 'bitcoin' | 'other';

export interface Checkout {
  externalId: string;
  /** Where to send the browser to pay. */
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

/** A correctly signed webhook stamped too far from our time: usually the server's clock is off. */
export class WebhookClockError extends WebhookSignatureError {
  override name = 'WebhookClockError';
  /** Our clock minus the webhook's, in seconds. */
  readonly offsetSecs: number;

  constructor(offsetSecs: number) {
    super(`The webhook's time is ${offsetSecs} s from ours`);
    this.offsetSecs = offsetSecs;
  }
}

export type Headers = Record<string, string | string[] | undefined>;

export interface PaymentProvider {
  readonly id: ProviderId;
  /** Cards can be charged back months later; crypto can't. This picks the daily spending cap. */
  readonly kind: 'card' | 'crypto';
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  /** Checks the signature on the raw body, then says what happened. Unrelated events give []. */
  parseWebhook(rawBody: Buffer, headers: Headers): Promise<PaymentEvent[]>;
  /**
   * What the provider says about a checkout now, for providers whose missed webhooks are not
   * retried for long: a top-up still pending after a while is checked with it.
   */
  checkPayment?: (externalId: string) => Promise<PaymentEvent[]>;
}

export const header = (headers: Headers, name: string): string =>
  typeof headers[name] === 'string' ? headers[name] : '';
