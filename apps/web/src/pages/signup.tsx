import { dailyCap, PROJECT_NAME, type CapRules } from '@app/shared';
import { generatePhrase, normalizePhrase } from '@app/shared/passphrase';
import { useCallback, useEffect, useRef, useState, type FormEvent, type Ref } from 'react';
import { Link, Redirect, useLocation } from 'wouter';
import { AltchaField } from '../components/altcha-field.tsx';
import { AlertIcon, CheckIcon, CopyIcon, DownloadIcon } from '../components/icons.tsx';
import { accountsWork, InsecureNotice } from '../components/insecure-notice.tsx';
import { PageTitle } from '../components/layout.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useAuth, type Account } from '../lib/auth.tsx';
import { useSite } from '../lib/site.tsx';
import { VpnNotice } from '../components/vpn-notice.tsx';

type Step = 'intro' | 'phrase' | 'confirm' | 'create';

function pickThree(): number[] {
  const picked = new Set<number>();
  const random = new Uint32Array(1);
  while (picked.size < 3) {
    crypto.getRandomValues(random);
    picked.add((random[0] ?? 0) % 12);
  }
  return [...picked].sort((a, b) => a - b);
}

function downloadPhrase(phrase: string): void {
  const text = [
    `${PROJECT_NAME} passphrase`,
    '',
    phrase,
    '',
    'This passphrase is the only way into your account. Anyone with it can use your account and its credit.',
    'It can’t be recovered. Keep it safe and private.',
    '',
  ].join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'passphrase.txt';
  link.click();
  URL.revokeObjectURL(url);
}

/** Focused on each step change, so screen readers announce the new step. */
function StepHeader({ number, title, ref }: { number: number; title: string; ref: Ref<HTMLHeadingElement> }) {
  return (
    <h2
      ref={ref}
      tabIndex={-1}
      className="mb-2 text-sm font-semibold tracking-normal text-muted outline-none"
    >
      Step {number} of 4 · <span className="text-ink">{title}</span>
    </h2>
  );
}

const LEAVING = 'Leave now? Your account isn’t created yet, and this passphrase will be lost.';

/** Asks before a reload, a closed tab or a link throws the phrase away. */
function useLeaveWarning(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const unload = (event: BeforeUnloadEvent) => event.preventDefault();
    const click = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="/"]') : null;
      if (link && !window.confirm(LEAVING)) event.preventDefault();
    };
    window.addEventListener('beforeunload', unload);
    document.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('beforeunload', unload);
      document.removeEventListener('click', click, true);
    };
  }, [on]);
}

/** A brand-new account as the server makes it, so the account page needs no extra request. */
function newAccount(id: string, rules: CapRules): Account {
  const none = { firstTopupAt: null, lastCardTopupAt: null };
  return {
    id,
    balanceMicros: 0,
    status: 'active',
    createdAt: `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`,
    ...none,
    dailyCap: dailyCap(none, rules),
  };
}

export default function Signup() {
  const { account, loggedIn } = useAuth();
  const [, navigate] = useLocation();
  // A new round starts from scratch: a page kept in memory must not show the last phrase again.
  const [round, setRound] = useState(0);
  if (account) return <Redirect to="/account" replace />;
  return (
    <Steps
      key={round}
      onCreated={(created) => {
        setRound((n) => n + 1);
        loggedIn(created);
        navigate('/account?welcome=1');
      }}
    />
  );
}

function Steps({ onCreated }: { onCreated: (account: Account) => void }) {
  const { caps } = useSite();
  const [step, setStep] = useState<Step>('intro');
  const [phrase] = useState(generatePhrase);
  const [positions] = useState(pickThree);
  const [understood, setUnderstood] = useState(false);
  const [vpnRead, setVpnRead] = useState(false);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [onClipboard, setOnClipboard] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [answers, setAnswers] = useState<string[]>(['', '', '']);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [altcha, setAltcha] = useState<string | null>(null);
  const [widgetKey, setWidgetKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The account exists already: a lost answer to an earlier try.
  const [taken, setTaken] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  const words = phrase.split(' ');
  const onAltcha = useCallback((payload: string | null) => setAltcha(payload), []);
  useLeaveWarning(step !== 'intro' && !taken);

  useEffect(() => {
    if (moved.current) heading.current?.focus();
  }, [step]);

  const go = (next: Step) => {
    moved.current = true;
    setCopyError(false);
    setStep(next);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(phrase);
      setOnClipboard(true);
      setCopyError(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopyError(true);
    }
  };

  const checkWords = (event: FormEvent) => {
    event.preventDefault();
    const wrong = positions.find((position, i) => normalizePhrase(answers[i] ?? '') !== words[position]);
    if (wrong !== undefined) {
      setConfirmError(`That isn’t word ${wrong + 1}. Check your saved passphrase.`);
      return;
    }
    setConfirmError(null);
    go('create');
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!altcha) return;
    // Clear the copied phrase now: later, without a recent click, browsers may refuse.
    if (onClipboard) {
      setOnClipboard(false);
      navigator.clipboard.writeText('').catch(() => undefined);
    }
    setBusy(true);
    setError(null);
    try {
      const { id } = await api<{ id: string }>('/api/auth/signup', {
        method: 'POST',
        body: { phrase, altcha },
      });
      onCreated(newAccount(id, caps));
      return;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'phrase_taken') setTaken(true);
      else setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
      setAltcha(null);
      setWidgetKey((k) => k + 1);
    }
    setBusy(false);
  };

  return (
    <>
      <PageTitle>Create an account</PageTitle>
      <div className="max-w-2xl">
        {step === 'intro' ? (
          <section>
            <StepHeader ref={heading} number={1} title="How your account works" />
            <p className="text-lg">
              No name, email or password. Your browser generates a random 12-word passphrase. It’s the only
              way back in.
            </p>
            <div className="mt-6 flex gap-3 rounded border border-alarm bg-alarm-panel p-5">
              <AlertIcon className="mt-0.5 shrink-0 text-alarm" />
              <p>
                <strong>No recovery.</strong> Lose the passphrase and you lose the account and its credit.
                Nobody can get it back, including us.
              </p>
            </div>
            {accountsWork() ? (
              <>
                <label className="mt-6 flex items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1 h-4.5 w-4.5"
                    checked={understood}
                    onChange={(e) => setUnderstood(e.target.checked)}
                  />
                  <span>I understand that losing my passphrase means losing my account and credit.</span>
                </label>
                <div className="mt-6">
                  <VpnNotice checked={vpnRead} onChange={setVpnRead} />
                </div>
                <div className="mt-6 flex gap-3">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!understood || !vpnRead}
                    onClick={() => go('phrase')}
                  >
                    Show my passphrase
                  </button>
                </div>
              </>
            ) : (
              // Stop before the phrase: one saved now would belong to no account.
              <div className="mt-6">
                <InsecureNotice />
              </div>
            )}
          </section>
        ) : null}

        {step === 'phrase' ? (
          <section>
            <StepHeader ref={heading} number={2} title="Save your passphrase" />
            <p>Write the words down in order, or save them in a password manager. They’re shown only once.</p>
            <ol className="panel mt-5 grid grid-cols-2 gap-2.5 p-5 sm:grid-cols-3" aria-label="Your 12 words">
              {words.map((word, i) => (
                <li key={i} className="word-chip text-lg">
                  {/* Not copied along with the words. */}
                  <small className="select-none">{i + 1}</small>
                  <span className="font-semibold">{word}</span>
                </li>
              ))}
            </ol>
            <div className="mt-4 flex flex-wrap gap-3">
              <button type="button" className="btn btn-quiet" onClick={() => void copy()}>
                {copied ? <CheckIcon /> : <CopyIcon />} {copied ? 'Copied' : 'Copy'}
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => downloadPhrase(phrase)}>
                <DownloadIcon /> Download as .txt
              </button>
            </div>
            {copyError ? (
              <p className="mt-3 text-alarm">
                Copying isn’t allowed here. Download the file or write the words down.
              </p>
            ) : null}
            <p className="mt-5 text-sm text-muted">
              No screenshots that sync to a cloud, and don’t share the words. We’ll never ask for them.
            </p>
            <label className="mt-6 flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 h-4.5 w-4.5"
                checked={saved}
                onChange={(e) => setSaved(e.target.checked)}
              />
              <span>I’ve saved my passphrase somewhere safe.</span>
            </label>
            <div className="mt-6 flex gap-3">
              <button type="button" className="btn btn-quiet" onClick={() => go('intro')}>
                Back
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!saved}
                onClick={() => go('confirm')}
              >
                Continue
              </button>
            </div>
          </section>
        ) : null}

        {step === 'confirm' ? (
          <form onSubmit={checkWords}>
            <StepHeader ref={heading} number={3} title="Check your passphrase" />
            <p>Type these three words from your saved passphrase.</p>
            <div className="mt-5 grid gap-4 sm:grid-cols-3">
              {positions.map((position, i) => (
                <label key={position} className="grid gap-1.5">
                  <span className="font-semibold">Word {position + 1}</span>
                  <input
                    className="field"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={answers[i]}
                    onChange={(e) => setAnswers((all) => all.map((a, j) => (j === i ? e.target.value : a)))}
                  />
                </label>
              ))}
            </div>
            {confirmError ? (
              <p className="mt-3 text-alarm" role="alert">
                {confirmError}
              </p>
            ) : null}
            <div className="mt-6 flex gap-3">
              <button type="button" className="btn btn-quiet" onClick={() => go('phrase')}>
                Show the passphrase again
              </button>
              <button type="submit" className="btn btn-primary" disabled={answers.some((a) => !a.trim())}>
                Continue
              </button>
            </div>
          </form>
        ) : null}

        {step === 'create' ? (
          <form onSubmit={(e) => void create(e)}>
            <StepHeader ref={heading} number={4} title="Create the account" />
            <p>A quick puzzle runs in your browser to keep bots out. No tracking, nothing to do.</p>
            {onClipboard ? (
              <p className="mt-3 text-sm text-muted">
                Creating the account also clears the copied passphrase from your clipboard.
              </p>
            ) : null}
            <div className="mt-5 max-w-sm">
              <AltchaField key={widgetKey} onChange={onAltcha} />
            </div>
            {taken ? (
              <p className="mt-3 text-alarm" role="alert">
                This passphrase already has an account, probably from your last try.{' '}
                <Link href="/login">Log in with it</Link>.
              </p>
            ) : error ? (
              <p className="mt-3 text-alarm" role="alert">
                {error}
              </p>
            ) : null}
            <div className="mt-6 flex gap-3">
              <button type="button" className="btn btn-quiet" onClick={() => go('confirm')}>
                Back
              </button>
              <button type="submit" className="btn btn-primary" disabled={!altcha || busy || taken}>
                {busy ? 'Creating…' : 'Create account'}
              </button>
            </div>
          </form>
        ) : null}

        <p className="mt-10 text-muted">
          Already have a passphrase? <Link href="/login">Log in</Link>
        </p>
      </div>
    </>
  );
}
