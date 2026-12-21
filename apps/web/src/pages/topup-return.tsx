import { formatUsd } from '@app/shared';
import { useEffect, useState } from 'react';
import { Link, Redirect, useSearch } from 'wouter';
import { AlertIcon, CheckIcon } from '../components/icons.tsx';
import { Loading, PageTitle } from '../components/layout.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { useSite } from '../lib/site.tsx';

interface Payment {
  id: string;
  provider: 'btcpay' | 'stripe' | 'fake';
  amountMicros: number;
  status: 'pending' | 'settled' | 'expired' | 'failed';
}

const FAST_MS = 2_000;
const SLOW_MS = 6_000;
/** After this the page stops asking; the credit still arrives on its own. */
const GIVE_UP_MS = 30 * 60_000;

function Waiting({ payment, gaveUp }: { payment: Payment; gaveUp: boolean }) {
  const btcpay = useSite().topup.methods.find((m) => m.id === 'btcpay');
  return (
    <div className="panel max-w-2xl p-6" role="status">
      <p className="flex items-center gap-3 text-lg font-semibold">
        {gaveUp ? null : <span className="wait-lamp" aria-hidden="true" />}
        {gaveUp
          ? 'Still waiting for the payment'
          : `Waiting for your payment of ${formatUsd(payment.amountMicros)}`}
      </p>
      <p className="mt-3 text-muted">
        {payment.provider === 'stripe'
          ? 'Card payments usually confirm within a few seconds.'
          : `${btcpay?.lightning ? 'Lightning payments confirm in seconds. On-chain Bitcoin' : 'Bitcoin'}${btcpay?.monero ? ' and Monero wait' : ' waits'} for the network, which can take 10 to 60 minutes.${btcpay?.altcoins ? ' Other coins also wait for the swap.' : ''}`}{' '}
        You can close this page; the credit is added by itself once the payment confirms.
      </p>
    </div>
  );
}

export default function TopupReturn() {
  const { account, loading, refresh, forget } = useAuth();
  const contact = useSite().operator.contact ?? 'us';
  const search = useSearch();
  const id = new URLSearchParams(search).get('payment');
  const accountId = account?.id;
  const [payment, setPayment] = useState<Payment | null>(null);
  const [missing, setMissing] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);

  useEffect(() => {
    if (!id || !accountId) return;
    let stopped = false;
    let timer: number | undefined;
    const started = Date.now();
    const again = () => {
      const waited = Date.now() - started;
      if (waited > GIVE_UP_MS) setGaveUp(true);
      else timer = window.setTimeout(poll, waited < 60_000 ? FAST_MS : SLOW_MS);
    };
    const poll = () => {
      api<Payment>(`/api/topups/${encodeURIComponent(id)}`).then(
        (next) => {
          if (stopped) return;
          setPayment(next);
          if (next.status === 'pending') again();
          else if (next.status === 'settled') void refresh();
        },
        (err: unknown) => {
          if (stopped) return;
          if (err instanceof ApiError && (err.status === 404 || err.status === 400)) setMissing(true);
          else if (err instanceof ApiError && err.status === 401) forget();
          else again();
        },
      );
    };
    poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [id, accountId, refresh, forget]);

  if (loading) return <Loading />;
  // Back here after logging in.
  if (!account) return <Redirect to={`/login?next=${encodeURIComponent(`/topup/return?${search}`)}`} />;

  if (!id || missing) {
    return (
      <>
        <PageTitle>Payment not found</PageTitle>
        <p className="max-w-2xl text-muted">
          This link doesn’t match a top-up on this account, or the top-up is over (we delete payment details
          about an hour after the credit is added). Your <Link href="/account">account page</Link> shows your
          balance.
        </p>
      </>
    );
  }

  return (
    <>
      <PageTitle>
        {payment?.status === 'settled'
          ? 'Credit added'
          : payment?.status === 'expired' || payment?.status === 'failed'
            ? 'No credit added'
            : 'Confirming your payment'}
      </PageTitle>
      {payment === null ? <p className="text-muted">Checking your payment…</p> : null}
      {payment?.status === 'pending' ? <Waiting payment={payment} gaveUp={gaveUp} /> : null}
      {payment?.status === 'settled' ? (
        <div className="panel max-w-2xl p-6" role="status">
          <p className="flex items-center gap-3 text-lg font-semibold">
            <CheckIcon className="text-ok" /> {formatUsd(payment.amountMicros)} is on your account.
          </p>
          <p className="mt-2 text-muted">
            Your balance is now{' '}
            <strong className="figures text-credit">{formatUsd(account.balanceMicros)}</strong>.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link href="/account" className="btn btn-primary">
              Go to your account
            </Link>
          </div>
        </div>
      ) : null}
      {payment?.status === 'expired' || payment?.status === 'failed' ? (
        <div className="max-w-2xl rounded border border-alarm bg-alarm-panel p-6" role="status">
          <p className="flex items-center gap-3 text-lg font-semibold">
            <AlertIcon className="shrink-0 text-alarm" />
            {payment.status === 'expired'
              ? 'This payment expired before it was paid.'
              : 'The payment didn’t go through.'}
          </p>
          <p className="mt-2">
            Nothing was added to your account.
            {payment.status === 'expired'
              ? ` If you paid after the time ran out, email ${contact} your account reference and the checkout link, and we’ll add it by hand.`
              : ''}
          </p>
          <div className="mt-5">
            <Link href="/topup" className="btn btn-quiet">
              Try again
            </Link>
          </div>
        </div>
      ) : null}
    </>
  );
}
