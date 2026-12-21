import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { onOnion } from '../lib/site.tsx';
import { EyeOffIcon } from './icons.tsx';

// Kept in memory only: a reload asks again, since the connection may have changed.
let dismissedFor: string | null = null;

const checkVpn = () => api<{ vpn: boolean | null }>('/api/vpn').then((body) => body.vpn);

/** A full-screen warning for logged-in visitors whose address isn't on a known VPN list. */
export function VpnWarning() {
  const id = useAuth().account?.id;
  const ref = useRef<HTMLDialogElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!id || dismissedFor === id || onOnion()) return;
    let live = true;
    checkVpn().then(
      (vpn) => {
        if (live && vpn === false) setOpen(true);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [id]);

  useEffect(() => {
    if (!open || ref.current?.open) return;
    ref.current?.showModal();
    // The dialog would focus the first link; start on the button instead.
    continueRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const recheck = async () => {
    setChecking(true);
    setStatus('');
    try {
      if ((await checkVpn()) === false) setStatus('Still no VPN detected.');
      else ref.current?.close();
    } catch {
      setStatus('Couldn’t check. Try again.');
    } finally {
      setChecking(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby="vpn-warning-title"
      className="m-0 size-full max-h-none max-w-none overflow-y-auto border-0 bg-ground p-0 text-ink"
      // Escape doesn't skip it: the button below is the way on.
      onCancel={(e) => e.preventDefault()}
      onClose={() => {
        dismissedFor = id ?? null;
        setOpen(false);
      }}
    >
      <div className="mx-auto flex min-h-full max-w-3xl flex-col justify-center gap-4 px-4 py-8">
        <div>
          <div className="flex items-center gap-4">
            <span className="grid size-12 shrink-0 place-items-center rounded-full bg-tint text-[1.6rem] text-accent">
              <EyeOffIcon />
            </span>
            <h2 id="vpn-warning-title" className="text-[1.85rem] sm:text-[2.125rem]">
              No VPN detected
            </h2>
          </div>
          <p className="mt-3 text-lg text-muted">
            Without a VPN, police or anyone with a court order could link you to your calls.
          </p>
        </div>
        <ol className="grid list-decimal gap-2 pl-6 marker:font-semibold marker:text-accent">
          <li>The phone network records your IP address with every call.</li>
          <li>A court order can get that record, and your internet provider can say whose IP it was.</li>
          <li>
            Your internet provider also sees when you use Voko and when you’re on a call, not who you call.
          </li>
        </ol>
        <p>Voko keeps no record of your IP address, and the person you call never sees it.</p>
        <p className="rounded border border-line bg-tint p-4">
          <strong>To fix it,</strong> turn on a VPN app for your whole device, such as{' '}
          <a href="https://mullvad.net" target="_blank" rel="noreferrer" className="text-accent">
            Mullvad VPN
          </a>
          , then check again. A browser extension isn’t enough.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="btn btn-primary"
            ref={continueRef}
            onClick={() => ref.current?.close()}
          >
            I understand, continue
          </button>
          <button type="button" className="btn btn-quiet" disabled={checking} onClick={() => void recheck()}>
            {checking ? 'Checking…' : 'Check again'}
          </button>
          <p role="status" className="font-semibold">
            {status}
          </p>
        </div>
        <p className="text-sm text-muted">
          Checked against public VPN lists, in memory on our server. Nothing kept. A VPN we don’t know can
          show up as no VPN.
        </p>
      </div>
    </dialog>
  );
}
