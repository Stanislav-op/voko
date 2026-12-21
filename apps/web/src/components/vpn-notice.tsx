import { EyeOffIcon } from './icons.tsx';

/** The VPN recommendation that login and signup ask people to confirm. */
export function VpnNotice({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <div className="grid gap-4 rounded border border-line bg-tint p-5">
      <p className="flex gap-3">
        <EyeOffIcon className="mt-1 shrink-0 text-accent" />
        <span>
          <strong>Voko highly recommends a VPN.</strong> The phone network sees the IP address you call from.
          Use a VPN app for your whole device, such as{' '}
          <a href="https://mullvad.net" target="_blank" rel="noreferrer">
            Mullvad VPN
          </a>
          . A browser extension or split tunneling can leave it visible during calls.
        </span>
      </p>
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          required
          className="mt-1 h-4.5 w-4.5"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>I understand that without a VPN app, the phone network sees my IP address during calls.</span>
      </label>
    </div>
  );
}
