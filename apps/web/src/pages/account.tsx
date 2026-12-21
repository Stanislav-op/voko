import { dailyCap, formatUsd, newAccountUntil } from '@app/shared';
import { useState, type FormEvent } from 'react';
import { Link, Redirect, useLocation } from 'wouter';
import { AlertIcon, CheckIcon, CopyIcon } from '../components/icons.tsx';
import { Loading, PageTitle, useOneTimeFlag } from '../components/layout.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useAuth, type Account } from '../lib/auth.tsx';
import { day, dollars } from '../lib/format.ts';
import { useSite } from '../lib/site.tsx';

function StatusNotice({ account }: { account: Account }) {
  if (account.status === 'active') return null;
  const text =
    account.status === 'flagged'
      ? 'Calling is paused on this account while it’s reviewed. Your credit is safe.'
      : 'This account was closed for breaking the acceptable use policy. It can’t call or add credit.';
  return (
    <p className="mb-8 flex max-w-2xl gap-3 rounded border border-alarm bg-alarm-panel p-5" role="status">
      <AlertIcon className="mt-0.5 shrink-0 text-alarm" />
      <span>{text}</span>
    </p>
  );
}

function Balance({ account }: { account: Account }) {
  const { caps } = useSite();
  const funding = {
    firstTopupAt: account.firstTopupAt ? new Date(account.firstTopupAt) : null,
    lastCardTopupAt: account.lastCardTopupAt ? new Date(account.lastCardTopupAt) : null,
  };
  const until = funding.firstTopupAt ? newAccountUntil(funding.firstTopupAt, caps) : null;
  const cap = account.dailyCap;
  const later = cap.newAccount && until ? dailyCap(funding, caps, until).capMicros : null;
  return (
    <div className="panel p-6">
      <h2 className="text-lg">Balance</h2>
      <p className="figures mt-2 text-[2.5rem] leading-tight font-bold text-credit">
        {formatUsd(account.balanceMicros)}
      </p>
      {account.status !== 'banned' ? (
        <div className="mt-4 flex flex-wrap gap-3">
          {account.firstTopupAt !== null && account.status === 'active' ? (
            <Link href="/call" className="btn btn-primary">
              Make a call
            </Link>
          ) : null}
          <Link
            href="/topup"
            className={`btn ${account.firstTopupAt !== null && account.status === 'active' ? 'btn-quiet' : 'btn-primary'}`}
          >
            Add credit
          </Link>
        </div>
      ) : null}
      {account.firstTopupAt === null ? (
        <p className="mt-4 text-sm text-muted">Add credit to start calling.</p>
      ) : cap.capMicros !== null ? (
        <p className="mt-4 text-sm text-muted">
          You can spend up to <span className="figures text-ink">{dollars(cap.capMicros)}</span> a day
          {later !== null && until && later !== cap.capMicros
            ? `, rising to ${dollars(later)} on ${day(until)}`
            : ''}
          .
        </p>
      ) : null}
    </div>
  );
}

function Reference({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
      setError(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setError(true);
    }
  };
  return (
    <div>
      <h2 className="text-lg">Account reference</h2>
      <p className="mt-1 text-sm text-muted">
        Quote this if you contact support. It isn’t secret and can’t log you in.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code className="figures rounded-md border border-line bg-ground px-2.5 py-1.5 text-sm break-all">
          {id}
        </code>
        <button type="button" className="btn btn-quiet min-h-9 px-3 text-sm" onClick={() => void copy()}>
          {copied ? <CheckIcon /> : <CopyIcon />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {error ? (
        <p className="mt-2 text-sm text-alarm" role="alert">
          Copying isn’t allowed here. Select the reference and copy it yourself.
        </p>
      ) : null}
    </div>
  );
}

function NoHistory() {
  return (
    <section aria-labelledby="history-heading">
      <h2 id="history-heading" className="text-[1.5rem]">
        Call history
      </h2>
      <p className="mt-2 max-w-[60ch] text-muted">
        We don’t keep one. A call is held in memory only, then deleted. The phone network keeps its own
        records; see the <Link href="/privacy">privacy policy</Link>.
      </p>
    </section>
  );
}

function Sessions() {
  const { forget } = useAuth();
  const [, navigate] = useLocation();
  const [error, setError] = useState<string | null>(null);
  const leave = async (everywhere: boolean) => {
    setError(null);
    try {
      await api(everywhere ? '/api/auth/logout-all' : '/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // 401: already logged out. Anything else: the server may still accept this login.
      if (!(err instanceof ApiError && err.status === 401)) {
        setError(`${err instanceof ApiError ? err.message : 'That didn’t work.'} You are still logged in.`);
        return;
      }
    }
    forget();
    navigate('/');
  };
  return (
    <section aria-labelledby="sessions-heading">
      <h2 id="sessions-heading" className="text-lg">
        Sessions
      </h2>
      <p className="mt-1 text-sm text-muted">“Log out everywhere” ends every login on every device.</p>
      <div className="mt-3 flex flex-wrap gap-3">
        <button type="button" className="btn btn-quiet" onClick={() => void leave(false)}>
          Log out
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => void leave(true)}>
          Log out everywhere
        </button>
      </div>
      {error ? (
        <p className="mt-3 text-alarm" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function DeleteAccount({ balanceMicros }: { balanceMicros: number }) {
  const { forget } = useAuth();
  const [, navigate] = useLocation();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api('/api/account', { method: 'DELETE', body: { confirm: true } });
      forget();
      navigate('/?deleted=1');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That didn’t work. Please try again.');
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby="delete-heading"
      className="grid gap-4 rounded border border-alarm p-5 sm:p-6 lg:grid-cols-[1fr_auto] lg:items-end lg:gap-x-10"
    >
      <div>
        <h2 id="delete-heading" className="text-lg text-alarm">
          Delete account and all data
        </h2>
        <p className="mt-2 max-w-[65ch] text-muted">
          Deletes the account and its credit
          {balanceMicros > 0 ? (
            <>
              {' '}
              (<strong className="text-ink">{formatUsd(balanceMicros)}</strong>)
            </>
          ) : null}{' '}
          right away. It can’t be undone, and payments still being confirmed are lost.
        </p>
      </div>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => void submit(e)}>
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">Type DELETE to confirm</span>
          <input
            className="field w-48"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
          />
        </label>
        <button type="submit" className="btn btn-danger" disabled={typed.trim() !== 'DELETE' || busy}>
          Delete everything
        </button>
      </form>
      {error ? <p className="text-alarm lg:col-span-2">{error}</p> : null}
    </section>
  );
}

export default function AccountPage() {
  const { account, loading } = useAuth();
  const welcome = useOneTimeFlag('welcome');
  if (loading) return <Loading />;
  if (!account) return <Redirect to="/login" />;
  return (
    <>
      <PageTitle>Your account</PageTitle>
      {welcome ? (
        <p className="mb-8 flex max-w-2xl gap-3 rounded border border-ok p-5" role="status">
          <CheckIcon className="mt-0.5 shrink-0 text-ok" />
          <span>Your account is ready. Keep your passphrase safe: it’s the only way back in.</span>
        </p>
      ) : null}
      <StatusNotice account={account} />
      <div className="grid gap-8 lg:grid-cols-[minmax(0,22rem)_1fr] lg:gap-x-12">
        <div className="grid content-start gap-8">
          <Balance account={account} />
          <Sessions />
        </div>
        <div className="grid content-start gap-8">
          <NoHistory />
          <Reference id={account.id} />
        </div>
        <div className="lg:col-span-2">
          <DeleteAccount balanceMicros={account.balanceMicros} />
        </div>
      </div>
    </>
  );
}
