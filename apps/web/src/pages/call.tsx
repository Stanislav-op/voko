import { formatUsd } from '@app/shared';
import {
  callingCode,
  countryForPrefix,
  formatInternational,
  formatTyping,
  parseDialInput,
} from '@app/shared/phone';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, Redirect } from 'wouter';
import { EmergencyNotice } from '../components/emergency-notice.tsx';
import { AlertIcon } from '../components/icons.tsx';
import { Loading, PageTitle } from '../components/layout.tsx';
import {
  defaultCountry,
  useCountryRanges,
  type CountryRange,
  type PriceRange,
} from '../components/rate-lookup.tsx';
import { api, ApiError } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import {
  costSoFar,
  flag,
  isOver,
  lengthWords,
  microphoneText,
  refusalText,
  type CallRecord,
  type Quote,
  type StartedCall,
} from '../lib/calls.ts';
import { aMinute, billingWords, countryName, duration, formatRange } from '../lib/format.ts';
import { openLine, StorageBlockedError, type PhoneLine } from '../lib/phone-line.ts';
import { playKeyTone } from '../lib/tones.ts';
import { useSite } from '../lib/site.tsx';

const AUDIO_ID = 'call-audio';
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

type Phase = 'idle' | 'starting' | 'ringing' | 'talking' | 'ending' | 'ended';

const message = (err: unknown): string =>
  err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';

const withTimeout = <T,>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

/** Re-renders every second while `on`, and returns the time. */
function useClock(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

/** One call at a time, from authorization to the final bill. */
function useCallFlow() {
  const { refresh } = useAuth();
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [call, setCall] = useState<StartedCall | null>(null);
  const [record, setRecord] = useState<CallRecord | null>(null);
  const [talkingSince, setTalkingSince] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const line = useRef<PhoneLine | null>(null);
  const prepared = useRef<{ id: string; expiresAt: number } | null>(null);
  const preparing = useRef(false);
  const active = useRef<string | null>(null);
  /** The page is gone: work still in flight must not log in or place a call. */
  const gone = useRef(false);

  const closeLine = () => {
    line.current?.close();
    line.current = null;
  };
  const cancel = (id: string) => api(`/api/calls/${id}/hangup`, { method: 'POST' }).catch(() => undefined);

  // Leaving the page ends any call and the login.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (active.current) void cancel(active.current);
      closeLine();
    };
  }, []);

  /** Logs the browser in ahead of time, so Call starts at once. */
  const prepare = useCallback(async () => {
    if (preparing.current || (prepared.current && prepared.current.expiresAt - Date.now() > 90_000)) return;
    preparing.current = true;
    try {
      const result = await api<{ prepareId: string; token: string; expiresAt: string }>(
        '/api/calls/prepare',
        {
          method: 'POST',
        },
      );
      if (active.current || gone.current) return;
      closeLine();
      line.current = openLine(result.token, AUDIO_ID);
      prepared.current = { id: result.prepareId, expiresAt: Date.parse(result.expiresAt) };
    } catch {
      // Not fatal: the call itself makes a fresh login.
    } finally {
      preparing.current = false;
    }
  }, []);

  const start = useCallback(async (to: string, country: string | null, from: string | null) => {
    setError(null);
    setRecord(null);
    setTalkingSince(null);
    setMuted(false);
    setPhase('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    } catch (err) {
      setError(microphoneText(err));
      setPhase('idle');
      return;
    }
    if (gone.current) return;

    const prepareId = prepared.current?.id;
    prepared.current = null;
    let started: StartedCall;
    try {
      started = await api<StartedCall>('/api/calls', {
        method: 'POST',
        body: {
          to,
          ...(country ? { country } : {}),
          ...(from ? { from } : {}),
          ...(prepareId ? { prepareId } : {}),
        },
      });
    } catch (err) {
      setError(message(err));
      setPhase('idle');
      return;
    }
    if (gone.current) {
      void cancel(started.id);
      return;
    }
    active.current = started.id;
    setCall(started);

    if (started.token || !line.current) {
      closeLine();
      if (started.token) line.current = openLine(started.token, AUDIO_ID);
    }
    const current = line.current;
    const fail = async (text: string) => {
      await cancel(started.id);
      active.current = null;
      closeLine();
      setError(text);
      setPhase('idle');
    };
    if (!current) return fail('Something went wrong. Please try again.');
    // Tell the server too: if the carrier's hang-up notice got lost, the call still ends and is
    // billed to here, not to its time limit.
    current.onEnded(() => {
      void cancel(started.id);
      setPhase((p) => (p === 'ended' ? p : 'ending'));
    });
    try {
      await withTimeout(current.ready, 30_000);
    } catch (err) {
      return fail(
        err instanceof StorageBlockedError
          ? 'Your browser blocks this site’s data storage, which calls need. Allow cookies and site data for this site, then try again.'
          : 'Couldn’t connect to the phone network. Check your connection; some networks and browser settings block calls.',
      );
    }
    // Leaving the page already hung up.
    if (gone.current) return;
    current.expect(started.answerCode).catch(() => undefined);
    try {
      await api(`/api/calls/${started.id}/ready`, { method: 'POST' });
    } catch (err) {
      return fail(message(err));
    }
    setPhase('ringing');
  }, []);

  // Follow the call on the server: it knows when the other side answers and what it cost.
  const following = phase === 'ringing' || phase === 'talking' || phase === 'ending';
  const callId = call?.id;
  useEffect(() => {
    if (!following || !callId) return;
    let stopped = false;
    let busy = false;
    const poll = async () => {
      // A slow server mustn't pile up requests: skip a tick while one is still out.
      if (busy) return;
      busy = true;
      try {
        const next = await api<CallRecord>(`/api/calls/${callId}`);
        if (stopped) return;
        setRecord(next);
        if (next.status === 'answered') {
          setTalkingSince((since) => since ?? Date.now());
          setPhase((p) => (p === 'ringing' ? 'talking' : p));
        }
        if (isOver(next.status)) {
          active.current = null;
          closeLine();
          setPhase('ended');
          void refresh();
        }
      } catch {
        // Try again on the next tick.
      } finally {
        busy = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [following, callId, refresh]);

  const hangup = useCallback(() => {
    line.current?.hangup();
    if (active.current) void cancel(active.current);
    setPhase((p) => (p === 'ended' ? p : 'ending'));
  }, []);

  return {
    phase,
    error,
    call,
    record,
    talkingSince,
    muted,
    prepare,
    start,
    hangup,
    clearError: () => setError(null),
    dtmf: (key: string) => line.current?.dtmf(key),
    toggleMute: () =>
      setMuted((m) => {
        line.current?.setMuted(!m);
        return !m;
      }),
    reset: () => {
      setPhase('idle');
      setCall(null);
      setRecord(null);
    },
  };
}

type Flow = ReturnType<typeof useCallFlow>;

function Dialer({ flow }: { flow: Flow }) {
  const site = useSite();
  const emergency = useMemo(() => new Set(site.calls.emergencyNumbers), [site.calls.emergencyNumbers]);
  const { countries } = useCountryRanges();
  const [chosen, setChosen] = useState<string | null>(null);
  const [input, setInput] = useState('');
  // Each answer remembers the pick it was asked for (null: the cheapest).
  const [latest, setQuote] = useState<{ quote: Quote; pick: string | null } | null>(null);
  const [problem, setProblem] = useState<{ e164: string; pick: string | null; text: string } | null>(null);
  const asked = useRef(0);

  const range = useMemo(() => {
    if (!countries?.length) return null;
    const wanted = chosen ?? defaultCountry(countries);
    return countries.find((c) => c.country === wanted) ?? countries[0] ?? null;
  }, [countries, chosen]);
  const country = range?.country ?? null;
  const code = country ? callingCode(country) : null;
  // A typed calling code picks its country: "1" is the US, "44" the UK.
  const followCode = (digits: string) => {
    const found = digits ? countryForPrefix(digits) : null;
    if (found && countries?.some((c) => c.country === found)) setChosen(found);
  };

  // The calling code follows the country; clicking it lets the caller type another (null: not edited).
  const [codeEdit, setCodeEdit] = useState<string | null>(null);
  const prefix = codeEdit ?? code ?? '';
  // A number typed with "+" or "00" ignores the code box, and so does any number while the box only
  // follows the country (so the country's own exit code, like "011" in the US, works too).
  const full = /^\s*(\+|00)/.test(input) || codeEdit === null ? input : `${prefix} ${input}`;
  const parsed =
    input.replace(/\D/g, '').length >= 2 ? parseDialInput(full, country ?? undefined, emergency) : null;
  const e164 = parsed?.ok ? parsed.e164 : null;

  // Which of our numbers they see: the caller's pick, else the cheapest for this number.
  const callers = useMemo(
    () => site.calls.callerCountries.toSorted((a, b) => countryName(a).localeCompare(countryName(b))),
    [site.calls.callerCountries],
  );
  // Countries we have no number in yet, shown greyed out.
  const unavailable = useMemo(
    () => (countries ?? []).map((c) => c.country).filter((c) => !callers.includes(c)),
    [countries, callers],
  );
  const [fromChosen, setFromChosen] = useState<string | null>(null);
  const picked = fromChosen && callers.includes(fromChosen) ? fromChosen : null;
  // A country's prices from the picked number, or from the cheapest of ours.
  const pricesTo = (c: CountryRange): PriceRange =>
    (picked ? c.from?.find((f) => f.from === picked) : null) ?? c;
  const quote = latest?.quote.e164 === e164 && latest.pick === picked ? latest.quote : null;
  // Each country's price for this number (the same whichever one is picked).
  const prices = latest?.quote.e164 === e164 ? latest.quote.fromPrices : null;
  const priceFrom = (c: string) => prices?.find((p) => p.from === c)?.priceMicrosPerMin;
  const cheapest = prices?.[0]?.from;

  useEffect(() => {
    if (!e164) return;
    const ask = ++asked.current;
    const timer = setTimeout(() => {
      const body = { to: e164, ...(picked ? { from: picked } : {}) };
      api<Quote>('/api/calls/quote', { method: 'POST', body }).then(
        (next) => {
          if (ask !== asked.current) return;
          setQuote({ quote: next, pick: picked });
          setProblem(null);
        },
        (err: unknown) => {
          if (ask !== asked.current) return;
          // The picked country can't call this number: fall back to the cheapest that can.
          if (picked && err instanceof ApiError && err.code === 'no_rate') setFromChosen(null);
          else setProblem({ e164, pick: picked, text: message(err) });
        },
      );
    }, 300);
    return () => clearTimeout(timer);
  }, [e164, picked]);

  const callable = quote !== null && quote.reason === null;
  const { prepare } = flow;
  useEffect(() => {
    if (callable) void prepare();
  }, [callable, prepare]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (callable && e164) void flow.start(e164, parsed?.ok ? parsed.country : null, picked ?? quote.from);
  };

  const refusal = quote?.reason ? refusalText(quote.reason) : null;
  const busy = flow.phase === 'starting';
  return (
    <form className="panel grid gap-5 p-5 sm:p-6" onSubmit={submit}>
      <p className="text-sm text-muted">
        The phone network sees your IP address once you enter a number. Use a VPN app, not a browser
        extension.
      </p>
      <div className="grid gap-x-6 gap-y-4 sm:grid-cols-[minmax(0,19rem)_1fr]">
        <div className="grid content-start gap-1.5">
          <label htmlFor="dial-country" className="font-semibold">
            Country
          </label>
          <select
            id="dial-country"
            className="field"
            value={country ?? ''}
            onChange={(e) => {
              setChosen(e.target.value);
              setCodeEdit(null);
              flow.clearError();
            }}
            disabled={!countries?.length}
            aria-describedby="country-price"
          >
            {(countries ?? []).map((c) => {
              const p = pricesTo(c);
              return (
                <option key={c.country} value={c.country}>
                  {`${flag(c.country)} ${countryName(c.country)} · ${p.minPriceMicrosPerMin === p.maxPriceMicrosPerMin ? '' : 'from '}${formatUsd(p.minPriceMicrosPerMin)}/min`}
                </option>
              );
            })}
          </select>
          <span id="country-price" className="text-sm text-muted">
            {range
              ? formatRange(pricesTo(range).minPriceMicrosPerMin, pricesTo(range).maxPriceMicrosPerMin)
              : null}
          </span>
        </div>
        <div className="grid content-start gap-1.5">
          <label htmlFor="dial-number" className="font-semibold">
            Number
          </label>
          <div className="flex gap-2">
            <input
              className={`field figures w-20 shrink-0 text-center text-lg ${codeEdit === null ? 'bg-tint' : ''}`}
              type="tel"
              inputMode="tel"
              autoComplete="off"
              aria-label="Country code"
              value={prefix}
              // Until it's changed, the code follows the country: select it all so typing replaces it.
              onFocus={(e) => {
                if (codeEdit === null) e.currentTarget.select();
              }}
              onClick={(e) => {
                if (codeEdit === null) e.currentTarget.select();
              }}
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, '').slice(0, 3);
                setCodeEdit(`+${digits}`);
                followCode(digits);
                flow.clearError();
              }}
              onBlur={() => setCodeEdit((value) => (value === '+' || value === code ? null : value))}
            />
            <input
              id="dial-number"
              className="field figures min-w-0 flex-1 text-lg"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              spellCheck={false}
              placeholder="Phone number"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                const international = /^\s*(?:\+|00)([\d\s()-]+)/.exec(e.target.value);
                if (international?.[1]) followCode(international[1].replace(/\D/g, ''));
                flow.clearError();
              }}
              onBlur={() =>
                setInput((value) =>
                  value.trim().startsWith('+') || codeEdit === null
                    ? formatTyping(value, country ?? undefined)
                    : value,
                )
              }
              aria-describedby="number-hint"
            />
          </div>
          <span id="number-hint" className="text-sm text-muted" aria-live="polite">
            {parsed && !parsed.ok
              ? parsed.reason === 'emergency'
                ? 'Emergency numbers can’t be called here. Use a phone.'
                : parsed.reason === 'blocked'
                  ? 'Premium-rate and similar numbers can’t be called here.'
                  : 'Not a complete or valid number.'
              : e164
                ? `${formatInternational(e164)}${quote ? ` · ${quote.description}` : ''}`
                : 'The rest of the number, with its area code.'}
          </span>
        </div>
        {callers.length ? (
          <div className="grid content-start gap-1.5">
            <label htmlFor="dial-from" className="font-semibold">
              Call from
            </label>
            <select
              id="dial-from"
              className="field"
              value={picked ?? ''}
              onChange={(e) => {
                setFromChosen(e.target.value || null);
                flow.clearError();
              }}
              aria-describedby="from-hint"
            >
              <option value="">
                {cheapest
                  ? `Cheapest for this number: ${flag(cheapest)} ${countryName(cheapest)}`
                  : 'Cheapest for this number'}
              </option>
              {callers.map((c) => {
                const price = priceFrom(c);
                return (
                  <option key={c} value={c} disabled={prices !== null && price === undefined}>
                    {`${flag(c)} ${countryName(c)} number${price === undefined ? '' : ` · ${formatUsd(price)}/min`}`}
                  </option>
                );
              })}
              {unavailable.length ? (
                <optgroup label="Not available yet">
                  {unavailable.map((c) => (
                    <option key={c} value={c} disabled>{`${flag(c)} ${countryName(c)}`}</option>
                  ))}
                </optgroup>
              ) : null}
            </select>
            <span id="from-hint" className="text-sm text-muted">
              The number the person you call sees.
            </span>
          </div>
        ) : null}
        <div
          className={`flex flex-wrap items-center gap-4 self-center rounded border border-line bg-tint p-4 ${callers.length ? '' : 'sm:col-span-2'}`}
        >
          <div className="grid min-w-[12rem] flex-1 gap-1" aria-live="polite">
            {quote ? (
              <>
                <p className="figures text-[1.5rem] leading-tight font-bold">
                  {aMinute(quote.priceMicrosPerMin)}
                </p>
                <p className="text-sm text-muted">
                  Billed {billingWords(quote.minSecs, quote.incrementSecs)} from when they answer.
                  {quote.maxSecs > 0 ? ` Your credit covers up to ${lengthWords(quote.maxSecs)}.` : ''}
                </p>
                {refusal ? (
                  <p className="mt-2 text-sm">
                    {refusal.text}{' '}
                    {refusal.action ? <Link href={refusal.action.href}>{refusal.action.label}</Link> : null}
                  </p>
                ) : null}
              </>
            ) : (
              <p className="text-muted">Enter a number to see the price.</p>
            )}
          </div>
          <button type="submit" className="btn btn-primary min-w-36" disabled={!callable || busy}>
            {busy ? 'Connecting…' : 'Call'}
          </button>
        </div>
      </div>

      {parsed && !parsed.ok && parsed.reason === 'emergency' ? <EmergencyNotice /> : null}
      {problem && problem.e164 === e164 && problem.pick === picked ? (
        <p className="text-alarm" role="alert">
          {problem.text}
        </p>
      ) : null}
      {flow.error ? (
        <p className="flex gap-2.5 text-alarm" role="alert">
          <AlertIcon className="mt-1 shrink-0" />
          <span>{flow.error}</span>
        </p>
      ) : null}
    </form>
  );
}

function CallScreen({ flow }: { flow: Flow }) {
  const { call, record, phase, talkingSince } = flow;
  const now = useClock(phase === 'talking');
  const [keypad, setKeypad] = useState(false);
  const [pressed, setPressed] = useState('');
  if (!call) return null;

  const elapsed = talkingSince ? Math.max(0, Math.floor((now - talkingSince) / 1000)) : 0;
  const left = call.maxSecs - elapsed;
  const status: Record<Phase, string> = {
    idle: '',
    starting: 'Connecting…',
    ringing: 'Ringing…',
    talking: 'Connected',
    ending: 'Hanging up…',
    ended: 'Call ended',
  };
  const ended = phase === 'ended';
  const answered = Boolean(record?.answeredAt);

  return (
    <section className="panel mx-auto grid max-w-md gap-6 p-6 text-center sm:p-8" aria-label="Call">
      <div>
        <p className="text-sm text-muted">
          {call.country ? `${flag(call.country)} ` : ''}
          {call.description}
        </p>
        <p className="figures mt-1 text-[1.6rem] font-bold">{formatInternational(call.e164)}</p>
        <p className="mt-2 font-semibold text-accent" aria-live="polite">
          {ended && !answered
            ? record?.status === 'cancelled'
              ? 'Call cancelled'
              : 'No answer'
            : status[phase]}
        </p>
      </div>

      {ended ? (
        <div className="grid gap-1">
          <p className="figures text-[2.5rem] leading-none font-bold">{formatUsd(record?.costMicros ?? 0)}</p>
          <p className="text-sm text-muted">
            {answered
              ? `Billed for ${duration(record?.billedSecs ?? 0)} at ${aMinute(call.priceMicrosPerMin)}.`
              : 'Nothing was charged.'}
          </p>
        </div>
      ) : (
        <div className="grid gap-1">
          <p
            className="figures text-[2.75rem] leading-none font-bold"
            aria-label={`Talk time ${duration(elapsed)}`}
          >
            {duration(elapsed)}
          </p>
          <p className="figures text-sm text-muted">
            {formatUsd(talkingSince ? costSoFar(Math.max(elapsed, 1), call) : 0)} so far ·{' '}
            {aMinute(call.priceMicrosPerMin)}
          </p>
          <p className={`text-sm ${talkingSince && left <= 60 ? 'font-semibold text-alarm' : 'text-muted'}`}>
            {talkingSince && left <= 60
              ? `Less than a minute of credit left`
              : `Up to ${lengthWords(call.maxSecs)} with your credit`}
          </p>
        </div>
      )}

      {ended ? (
        <div className="flex flex-wrap justify-center gap-3">
          <button type="button" className="btn btn-primary" onClick={flow.reset}>
            New call
          </button>
          <Link href="/account" className="btn btn-quiet">
            Your balance
          </Link>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap justify-center gap-3">
            <button
              type="button"
              className="btn btn-quiet"
              aria-pressed={flow.muted}
              onClick={flow.toggleMute}
              disabled={phase !== 'talking'}
            >
              {flow.muted ? 'Unmute' : 'Mute'}
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              aria-expanded={keypad}
              onClick={() => setKeypad((k) => !k)}
              disabled={phase !== 'talking'}
            >
              Keypad
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={flow.hangup}
              disabled={phase === 'ending'}
            >
              Hang up
            </button>
          </div>
          {keypad && phase === 'talking' ? (
            <div className="grid gap-3">
              <p className="figures min-h-7 text-lg tracking-widest" aria-live="polite">
                {pressed}
              </p>
              <div className="mx-auto grid w-full max-w-60 grid-cols-3 gap-2.5">
                {KEYS.map((key) => (
                  <button
                    key={key}
                    type="button"
                    className="btn btn-quiet figures text-lg"
                    onClick={() => {
                      playKeyTone(key);
                      flow.dtmf(key);
                      setPressed((p) => `${p}${key}`.slice(-24));
                    }}
                  >
                    {key}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

const canMakeCalls = (): boolean =>
  typeof RTCPeerConnection !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';

export default function Call() {
  const { account, loading } = useAuth();
  const site = useSite();
  const flow = useCallFlow();
  if (loading || !site.loaded) return <Loading />;
  if (!account) return <Redirect to="/login" />;

  return (
    <>
      <PageTitle>Make a call</PageTitle>
      <div className="grid gap-5">
        {!site.calls.enabled ? (
          <p className="text-muted">Calling isn’t set up on this server yet.</p>
        ) : !canMakeCalls() ? (
          <p className="panel p-6">
            This browser can’t make calls: WebRTC is off or missing. Tor Browser can’t make calls; use a
            regular browser with a VPN.
          </p>
        ) : flow.phase === 'idle' || flow.phase === 'starting' ? (
          <>
            <EmergencyNotice />
            <Dialer flow={flow} />
          </>
        ) : (
          <CallScreen flow={flow} />
        )}
      </div>
      {/* The other side's voice plays here. */}
      <audio id={AUDIO_ID} autoPlay />
    </>
  );
}
