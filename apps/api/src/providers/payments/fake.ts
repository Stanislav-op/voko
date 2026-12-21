// A payment provider for development: no checkout page and no webhooks. The payments service
// settles its top-ups as soon as they're created. The config refuses it in production.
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
