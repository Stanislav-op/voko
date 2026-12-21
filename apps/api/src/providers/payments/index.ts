import type { Config } from '../../config.ts';
import { createBtcpay } from './btcpay.ts';
import { createFakePayments } from './fake.ts';
import { createStripe } from './stripe.ts';
import type { PaymentProvider } from './types.ts';

/** The payment providers this instance has enabled, in the order the top-up page lists them. */
export function paymentProviders(config: Config): PaymentProvider[] {
  const providers: PaymentProvider[] = [];
  // The config check guarantees these are set when a provider is enabled.
  const { BTCPAY_URL: url, BTCPAY_STORE_ID: storeId, BTCPAY_API_KEY: apiKey } = config;
  if (config.BTCPAY_ENABLED && url && storeId && apiKey && config.BTCPAY_WEBHOOK_SECRET) {
    providers.push(
      createBtcpay({
        url,
        storeId,
        apiKey,
        webhookSecret: config.BTCPAY_WEBHOOK_SECRET,
        onionUrl: config.BTCPAY_ONION_URL,
      }),
    );
  }
  if (config.STRIPE_ENABLED && config.STRIPE_SECRET_KEY && config.STRIPE_WEBHOOK_SECRET) {
    providers.push(
      createStripe({
        secretKey: config.STRIPE_SECRET_KEY,
        webhookSecret: config.STRIPE_WEBHOOK_SECRET,
        paymentMethods: config.STRIPE_PAYMENT_METHODS,
      }),
    );
  }
  if (config.FAKE_PAYMENTS) providers.push(createFakePayments());
  return providers;
}
