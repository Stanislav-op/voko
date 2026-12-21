import type { Config } from '../../config.ts';
import { createTelnyx } from './telnyx.ts';
import type { TelephonyProvider } from './types.ts';

/** The configured carrier, or null when calls are switched off. */
export function telephonyProvider(config: Config): TelephonyProvider | null {
  const { TELNYX_API_KEY: apiKey, TELNYX_PUBLIC_KEY: publicKey } = config;
  const { TELNYX_CREDENTIAL_CONNECTION_ID: credentialConnectionId } = config;
  const { TELNYX_CALL_CONTROL_APP_ID: callControlAppId } = config;
  // The config check guarantees these are set when Telnyx is chosen.
  if (
    config.TELEPHONY_PROVIDER === 'telnyx' &&
    apiKey &&
    publicKey &&
    credentialConnectionId &&
    callControlAppId
  ) {
    return createTelnyx({ apiKey, publicKey, credentialConnectionId, callControlAppId });
  }
  return null;
}
