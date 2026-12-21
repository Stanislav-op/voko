import { AlertIcon } from './icons.tsx';

/** The anti-bot check needs Web Crypto, so a secure context. Onion Browser on iPhone isn't one. */
export const accountsWork = (): boolean => window.isSecureContext;

export function InsecureNotice() {
  return (
    <div className="flex gap-3 rounded border border-alarm bg-alarm-panel p-5" role="alert">
      <AlertIcon className="mt-0.5 shrink-0 text-alarm" />
      <p>
        <strong>Accounts don’t work in this browser on this address.</strong> It doesn’t treat the page as
        secure. Use Tor Browser, a Brave private window with Tor, or this site’s https address.
      </p>
    </div>
  );
}
