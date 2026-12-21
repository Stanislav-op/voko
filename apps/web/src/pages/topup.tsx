import { formatDecimal, parseUsd, type CapRules } from '@app/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, Redirect } from 'wouter';
import { AlertIcon } from '../components/icons.tsx';
import { Loading, PageTitle } from '../components/layout.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useAuth, type Account } from '../lib/auth.tsx';
import { day, dollars } from '../lib/format.ts';
import { capPreview, choiceText, payChoices, type PayChoice } from '../lib/payments.ts';
import { useSite, type PaymentMethod } from '../lib/site.tsx';

const keyOf = (choice: PayChoice): string => `${choice.method.id}:${choice.coin ?? ''}`;

type Amount = { micros: number; error: null } | { micros: null; error: string | null };

function parseAmount(text: string, min: number, max: number): Amount {
  const cleaned = text.trim().replace(/^\$/, '');
  if (!cleaned) return { micros: null, error: null };
  let micros: number;
  try {
    micros = parseUsd(cleaned);
  } catch {
    return { micros: null, error: 'Enter an amount in dollars, like 25.' };
  }
  if (micros % 10_000 !== 0) return { micros: null, error: 'Whole cents only.' };
  if (micros < min || micros > max)
    return { micros: null, error: `Between ${dollars(min)} and ${dollars(max)}.` };
  return { micros, error: null };
}

/** The limit this top-up leads to, said plainly before paying. */
function LimitAfter({
  account,
  rules,
  method,
}: {
  account: Account;
  rules: CapRules;
  method: PaymentMethod;
}) {
  const preview = capPreview(account, rules, method.kind);
  if (preview.nowMicros === null) {
    return (
      <p className="text-sm" aria-live="polite">
        After this top-up, there’s <strong>no daily limit</strong> on what you spend.
      </p>
    );
  }
  return (
    <p className="text-sm" aria-live="polite">
      After this top-up, your account can spend up to{' '}
      <strong className="figures">{dollars(preview.nowMicros)} a day</strong>
      {preview.later ? (
        <>
          {' '}
          until {day(preview.later.from)}, then{' '}
          {preview.later.capMicros === null ? 'no limit' : `${dollars(preview.later.capMicros)} a day`}
        </>
      ) : null}
      .
      {preview.cardFromEarlier
        ? ` Card limits apply for ${rules.cardRiskDays} days after a card payment, and you paid by card recently.`
        : ''}
    </p>
  );
}

function LimitsTable({ rules, minMicros }: { rules: CapRules; minMicros: number }) {
  const days = rules.newAccountDays;
  return (
    <section className="panel p-6" aria-labelledby="limits-heading">
      <h2 id="limits-heading" className="text-lg">
        Daily spending limits
      </h2>
      <p className="mt-2 text-sm text-muted">
        Stolen cards fund expensive calls, so card credit is spent more slowly. Crypto can’t be reversed, so
        it has no limit. Credit never expires.
      </p>
      <table className="figures mt-4 w-full text-left text-sm">
        <thead className="text-muted">
          <tr>
            <th className="py-1.5 font-semibold" scope="col">
              Paid with
            </th>
            {days > 0 ? (
              <th className="py-1.5 font-semibold" scope="col">
                First {days} {days === 1 ? 'day' : 'days'}
              </th>
            ) : null}
            <th className="py-1.5 font-semibold" scope="col">
              {days > 0 ? 'After that' : 'Every day'}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line border-t border-line">
          <tr>
            <th className="py-2 font-normal" scope="row">
              Card
            </th>
            {days > 0 ? <td className="py-2">{dollars(rules.cardNewMicros)} a day</td> : null}
            <td className="py-2">{dollars(rules.cardMicros)} a day</td>
          </tr>
          <tr>
            <th className="py-2 font-normal" scope="row">
              Crypto only
            </th>
            <td className="py-2" colSpan={days > 0 ? 2 : 1}>
              No limit
            </td>
          </tr>
        </tbody>
      </table>
      <ul className="mt-4 grid gap-2 text-sm text-muted">
        {days > 0 && rules.cardNewMicros < minMicros ? (
          <li>
            For example, a new account that adds {dollars(minMicros)} by card can spend{' '}
            {dollars(rules.cardNewMicros)} of it on its first day, and the rest over the next days.
          </li>
        ) : null}
        <li>
          A card payment keeps the card limits for {rules.cardRiskDays} days, even if you also pay with
          crypto.
        </li>
        <li>“First {days} days” counts from your first top-up.</li>
      </ul>
    </section>
  );
}

export default function Topup() {
  const { account, loading } = useAuth();
  const site = useSite();
  const { topup, caps } = site;
  const [preset, setPreset] = useState<number | 'other'>(topup.presetsMicros[1] ?? topup.minMicros);
  const [other, setOther] = useState('');
  const [choiceKey, setChoiceKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Back from the payment page can restore this page as it was left: still busy.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);

  if (loading || !site.loaded) return <Loading />;
  if (!account) return <Redirect to="/login" />;

  const lead = 'Prepaid credit. No subscriptions.';
  if (account.status === 'banned') {
    return (
      <>
        <PageTitle>Add credit</PageTitle>
        <p className="flex max-w-2xl gap-3 rounded border border-alarm bg-alarm-panel p-5" role="status">
          <AlertIcon className="mt-0.5 shrink-0 text-alarm" />
          <span>This account has been closed and can’t add credit.</span>
        </p>
      </>
    );
  }
  if (topup.methods.length === 0) {
    return (
      <>
        <PageTitle lead={lead}>Add credit</PageTitle>
        <p className="text-muted">No payment method is set up on this server yet.</p>
      </>
    );
  }

  const presets = topup.presetsMicros;
  const chosenPreset = preset === 'other' || presets.includes(preset) ? preset : (presets[0] ?? 'other');
  const amount: Amount =
    chosenPreset === 'other'
      ? parseAmount(other, topup.minMicros, topup.maxMicros)
      : { micros: chosenPreset, error: null };
  const choices = payChoices(topup.methods);
  const choice = choices.find((c) => keyOf(c) === choiceKey) ?? choices[0];
  const method = choice?.method;
  const cards = topup.methods.some((m) => m.kind === 'card');
  // Crypto-only: no limit to explain, unless an earlier card payment still sets one.
  const showLimit = cards || account.dailyCap.capMicros !== null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (amount.micros === null || !method) return;
    setBusy(true);
    setError(null);
    try {
      const { url } = await api<{ url: string }>('/api/topups', {
        method: 'POST',
        body: { provider: method.id, coin: choice.coin, amountUsd: formatDecimal(amount.micros) },
      });
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  return (
    <>
      <PageTitle lead={lead}>Add credit</PageTitle>
      <div className="grid gap-8">
        <form className="grid gap-x-10 gap-y-5 lg:grid-cols-2" onSubmit={(e) => void submit(e)}>
          <fieldset>
            <legend className="text-lg font-semibold">Amount</legend>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {presets.map((micros) => (
                <label key={micros} className="choice justify-center">
                  <input
                    type="radio"
                    name="amount"
                    className="sr-only"
                    checked={chosenPreset === micros}
                    onChange={() => setPreset(micros)}
                  />
                  <span className="figures text-lg font-semibold">{dollars(micros)}</span>
                </label>
              ))}
            </div>
            <div className="choice mt-3 items-center">
              <label className="flex cursor-pointer items-center gap-3">
                <input
                  type="radio"
                  name="amount"
                  className="sr-only"
                  checked={chosenPreset === 'other'}
                  onChange={() => setPreset('other')}
                />
                <span className="choice-dot mt-0" aria-hidden="true" />
                <span className="font-semibold">Other amount</span>
              </label>
              <span className="relative ml-auto w-36">
                <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted">
                  $
                </span>
                <input
                  className="field figures pl-7"
                  inputMode="decimal"
                  autoComplete="off"
                  aria-label="Other amount in US dollars"
                  aria-describedby="amount-hint"
                  value={other}
                  onFocus={() => setPreset('other')}
                  onChange={(e) => setOther(e.target.value)}
                />
              </span>
            </div>
            <p id="amount-hint" className={`mt-2 text-sm ${amount.error ? 'text-alarm' : 'text-muted'}`}>
              {amount.error ??
                `Between ${dollars(topup.minMicros)} and ${dollars(topup.maxMicros)}, in US dollars.`}
            </p>
          </fieldset>

          <fieldset>
            <legend className="text-lg font-semibold">Pay with</legend>
            <div className="mt-3 grid gap-3">
              {choices.map((c) => (
                <label key={keyOf(c)} className="choice">
                  <input
                    type="radio"
                    name="method"
                    className="sr-only"
                    checked={choice === c}
                    onChange={() => setChoiceKey(keyOf(c))}
                  />
                  <span className="choice-dot" aria-hidden="true" />
                  <span>
                    <span className="block font-semibold">{choiceText(c).label}</span>
                    <span className="block text-sm text-muted">{choiceText(c).detail}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {method ? (
            <div className="flex flex-wrap items-center gap-x-6 gap-y-4 rounded border border-line bg-tint p-4 sm:p-5 lg:col-span-2">
              <div className="min-w-[16rem] flex-1">
                {showLimit ? <LimitAfter account={account} rules={caps} method={method} /> : null}
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <button type="submit" className="btn btn-primary" disabled={amount.micros === null || busy}>
                  {amount.micros === null
                    ? 'Choose an amount'
                    : method.id === 'fake'
                      ? `Add ${dollars(amount.micros)} of test credit`
                      : `Continue to pay ${dollars(amount.micros)}`}
                </button>
                {method.id !== 'fake' && choice.coin !== 'other' ? (
                  <span className="text-sm text-muted">You’ll come back here after paying.</span>
                ) : null}
              </div>
            </div>
          ) : null}
          {error ? (
            <p className="text-alarm lg:col-span-2" role="alert">
              {error}
            </p>
          ) : null}
        </form>

        <div className="grid max-w-2xl content-start gap-6">
          {cards ? <LimitsTable rules={caps} minMicros={topup.minMicros} /> : null}
          <p className="text-sm text-muted">
            Prices are on the <Link href="/rates">rates page</Link>. What each payment provider sees is in the{' '}
            <Link href="/privacy">privacy policy</Link>.
          </p>
          <p className="text-sm text-muted">
            Paid but no credit after a few hours? Email {site.operator.contact ?? 'us'} your account reference
            (on your <Link href="/account">account page</Link>) and the checkout link. We’ll add it by hand.
          </p>
        </div>
      </div>
    </>
  );
}
