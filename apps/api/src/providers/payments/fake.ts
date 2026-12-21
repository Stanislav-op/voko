// Development only: no checkout page or webhooks; top-ups settle at once.
import { WebhookSignatureError, type PaymentProvider } from './types.ts';

export function createFakePayments(): PaymentProvider {
  return {
    id: 'fake',
    kind: 'crypto',
    createCheckout: (checkout) =>
      Promise.resolve({ externalId: `fake_${checkout.paymentId}`, url: checkout.returnUrl }),
    parseWebhook: () => Promise.reject(new WebhookSignatureError('The fake provider has no webhooks')),
  };
}
