import { normalizePhrase, phraseProblem } from '@app/shared/passphrase';
import { useCallback, useState, type FormEvent } from 'react';
import { Link, Redirect, useLocation, useSearch } from 'wouter';
import { AltchaField } from '../components/altcha-field.tsx';
import { accountsWork, InsecureNotice } from '../components/insecure-notice.tsx';
import { PageTitle } from '../components/layout.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { nextPath, withoutNumbers } from '../lib/login.ts';
import { VpnNotice } from '../components/vpn-notice.tsx';

function hint(raw: string): string | null {
  const normalized = normalizePhrase(raw);
  if (!normalized) return null;
  const problem = phraseProblem(normalized);
  if (!problem) return null;
  if (problem.kind === 'word_count')
    return problem.count < 12
      ? `${problem.count} of 12 words`
      : `${problem.count} words; your passphrase has 12`;
  if (problem.kind === 'unknown_words') return `Not in the word list: ${problem.words.join(', ')}`;
  return 'These words don’t form a valid passphrase. Check their order and spelling.';
}

export default function Login() {
  const { account, loggedIn } = useAuth();
  const [, navigate] = useLocation();
  const next = nextPath(useSearch());
  const [phrase, setPhrase] = useState('');
  const [altcha, setAltcha] = useState<string | null>(null);
  const [widgetKey, setWidgetKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [vpnRead, setVpnRead] = useState(false);
  const onAltcha = useCallback((payload: string | null) => setAltcha(payload), []);
  const cleaned = withoutNumbers(phrase);
  const problem = hint(cleaned);
  const ready = cleaned.trim() !== '' && problem === null && altcha !== null && vpnRead;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api('/api/auth/login', { method: 'POST', body: { phrase: cleaned, altcha } });
      setPhrase('');
      loggedIn();
      navigate(next);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
      setAltcha(null);
      setWidgetKey((k) => k + 1);
    } finally {
      setBusy(false);
    }
  };

  if (account) return <Redirect to={next} replace />;

  return (
    <>
      <PageTitle lead="Enter your 12-word passphrase.">Log in</PageTitle>
      {accountsWork() ? null : (
        <div className="mb-6 max-w-xl">
          <InsecureNotice />
        </div>
      )}
      <form className="grid max-w-xl gap-5" onSubmit={(e) => void submit(e)}>
        <label className="grid gap-1.5">
          <span className="font-semibold">Your passphrase</span>
          <textarea
            className="field min-h-28 resize-y leading-relaxed"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-describedby="phrase-hint"
            placeholder="twelve words separated by spaces"
          />
          <span id="phrase-hint" className="min-h-6 text-sm text-muted" aria-live="polite">
            {problem ?? (cleaned.trim() ? 'Looks right.' : ' ')}
          </span>
        </label>
        {accountsWork() ? (
          <div className="max-w-sm">
            <AltchaField key={widgetKey} onChange={onAltcha} />
          </div>
        ) : null}
        <VpnNotice checked={vpnRead} onChange={setVpnRead} />
        {error ? (
          <p className="text-alarm" role="alert">
            {error}
          </p>
        ) : null}
        <div>
          <button type="submit" className="btn btn-primary" disabled={!ready || busy}>
            {busy ? 'Logging in…' : 'Log in'}
          </button>
        </div>
        <p className="text-muted">
          No passphrase yet? <Link href="/signup">Create an account</Link>. Lost it? It can’t be recovered;
          create a new account.
        </p>
      </form>
    </>
  );
}
