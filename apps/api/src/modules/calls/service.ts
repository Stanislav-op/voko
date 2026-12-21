// Calls live in memory only. The browser gets a receive-only login: we ring it, then dial the
// destination and bridge the two.
import {
  billableSecs,
  callCost,
  costMicros,
  dailyCap,
  maxDurationSecs,
  MIN_TIME_LIMIT_SECS,
  type Increments,
} from '@app/shared';
import { countryForPrefix, matchPrefix, parseDialInput } from '@app/shared/phone';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { createHmac, randomUUID } from 'node:crypto';
import type { Config } from '../../config.ts';
import type { Db, Executor } from '../../db/client.ts';
import { accounts } from '../../db/schema.ts';
import { HttpError } from '../../http/errors.ts';
import { errorText } from '../../logger.ts';
import type { TelephonyEvent, TelephonyProvider } from '../../providers/telephony/types.ts';
import { capRules } from '../account/caps.ts';
import { AccountNotFoundError, changeBalance, lockAccount } from '../balance/balance.ts';
import type { NumberLists } from '../rates/lists.ts';
import { findRates, priceRate, rateTable, staleDays, staleWarning, type RateTable } from '../rates/rates.ts';

type Status = 'connecting' | 'dialing' | 'answered' | 'ending' | 'completed' | 'failed' | 'cancelled';
type Outcome = 'completed' | 'failed' | 'cancelled';

export interface LiveCall {
  id: string;
  accountId: string;
  status: Status;
  /** Cleared once dialed. */
  destination: string | null;
  country: string | null;
  callerId: string;
  priceMicrosPerMin: number;
  minSecs: number;
  incrementSecs: number;
  maxDurationSecs: number;
  reservedMicros: number;
  credentialId: string | null;
  sipUsername: string | null;
  credentialDeletedAt: Date | null;
  aLegId: string | null;
  bLegId: string | null;
  createdAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  /** The carrier's hang-up time. A call closed before it is billed to a guess, then rebilled. */
  destinationEndedAt: Date | null;
  billedSecs: number | null;
  costMicros: number | null;
  hangupCause: string | null;
  billing: boolean;
  /** Counts toward the card daily cap. */
  capped: boolean;
}

const FINAL: readonly Status[] = ['completed', 'failed', 'cancelled'];
const isFinal = (call: LiveCall): boolean => FINAL.includes(call.status);
const isEnding = (call: LiveCall): boolean => call.status === 'ending' || isFinal(call);
/** Ended calls stay this long so the call screen can show the cost. */
const ENDED_CALL_KEEP_MS = 600_000;
/** ...or this long while an event is owed: Telnyx doesn't say how long it retries. */
const OWED_EVENT_KEEP_MS = 3_600_000;
/** Past Telnyx's 4 h leg limit. */
const STRAY_LEG_KEEP_MS = 5 * 3_600_000;
const SEEN_EVENT_MS = 24 * 3_600_000;

const BROWSER_RING_SECS = 20;
/** The carrier's cut-off can land a second late, and one extra second bills a whole increment. */
const TIME_LIMIT_MARGIN_SECS = 3;
const PREPARED_MIN_LEFT_MS = 60_000;
const MAX_PREPARED_PER_ACCOUNT = 2;
/** Causes that mean the destination answered, even if its answer event hasn't arrived. */
const ANSWERED_CAUSES = new Set(['normal_clearing', 'time_limit']);
const PENDING = 'pending';

export interface CallServiceDeps {
  db: Db;
  config: Config;
  lists: NumberLists;
  telephony: TelephonyProvider | null;
  callerNumbers: string[];
  log: FastifyBaseLogger;
}

interface Destination {
  e164: string;
  digits: string;
  country: string | null;
  description: string;
  priceMicrosPerMin: number;
  increments: Increments;
  /** Country the call goes out from; '' without numbers. */
  origin: string;
  callers: string[];
  prices: Array<{ from: string; priceMicrosPerMin: number }>;
}

interface Prepared {
  accountId: string;
  credentialId: string;
  sipUsername: string;
  expiresAt: Date;
}

export type CallService = ReturnType<typeof createCallService>;

export function createCallService(deps: CallServiceDeps) {
  const { db, config, lists, telephony, log } = deps;
  const pepper = config.SERVER_PEPPER;
  const live = new Map<string, LiveCall>();
  const seenEvents = new Map<string, number>();
  const handling = new Set<string>();
  /** Legs that failed to hang up, with the first failure time. The sweeper retries. */
  const strays = new Map<string, number>();
  const staleCredentials = new Set<string>();
  const prepared = new Map<string, Prepared>();
  /** Today's spend of card-capped accounts. Nothing else about their calls. */
  const cardSpent = new Map<string, { day: number; micros: number }>();
  const attempts = new Map<string, number[]>();
  let callbacks: number[] = [];
  let stopping = false;
  let setupProblems: string[] = [];

  const callerIds = deps.callerNumbers.flatMap((e164) => {
    const country = countryForPrefix(e164.slice(1));
    return country ? [{ e164, country }] : [];
  });

  // Re-read at most once a minute: the import runs in another process.
  let imported: { at: number; table: Promise<RateTable> } | null = null;
  const importedTable = (): Promise<RateTable> => {
    if (!imported || Date.now() - imported.at > 60_000) {
      const read = rateTable(db);
      imported = { at: Date.now(), table: read };
      read.catch(() => {
        imported = null;
      });
    }
    return imported.table;
  };
  /** Only numbers the rates were priced for: another may cost more. */
  const pricedCallers = async (): Promise<Array<{ e164: string; country: string }>> => {
    const table = await importedTable();
    return callerIds.filter((n) => table.callerNumbers?.has(n.e164) && table.origins.has(n.country));
  };
  const pricedOrigins = async (): Promise<string[]> => [
    ...new Set((await pricedCallers()).map((n) => n.country)),
  ];
  const callerCountries = async (): Promise<string[]> =>
    config.CALLER_ID_MODE === 'number' ? pricedOrigins() : [];

  const carrier = (): TelephonyProvider => {
    if (!telephony) throw new HttpError(503, 'calls_unavailable', 'Calling isn’t set up on this server.');
    return telephony;
  };

  const notStopping = (): void => {
    if (stopping)
      throw new HttpError(503, 'server_stopping', 'The server is restarting. Try again in a minute.');
  };

  const notPaused = (): void => {
    if (setupProblems.length)
      throw new HttpError(503, 'calls_paused', 'Calling is paused on this server. Try again later.');
  };

  const hmac = (label: string, value: string): Buffer =>
    createHmac('sha256', pepper).update(`${label}:${value}`).digest();

  /** Derived, so never stored. */
  const answerCode = (callId: string): string => hmac('answer-code', callId).toString('hex').slice(0, 32);

  const checkPicked = async (from: string | undefined): Promise<void> => {
    if (from && !(await callerCountries()).includes(from)) {
      throw new HttpError(400, 'unknown_caller_id', 'There’s no number to call from in that country.');
    }
  };

  const limit = (accountId: string): void => {
    const now = Date.now();
    const recent = (attempts.get(accountId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= config.RATE_LIMIT_CALLS_PER_MIN) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.');
    }
    recent.push(now);
    attempts.set(accountId, recent);
  };

  async function hangUp(legId: string): Promise<void> {
    if (!telephony) return;
    try {
      await telephony.hangup(legId);
    } catch (err) {
      if (!strays.has(legId)) strays.set(legId, Date.now());
      log.warn({ err }, 'hanging up a leg failed; the sweeper tries again');
    }
  }

  async function dropCredential(credentialId: string): Promise<boolean> {
    if (!telephony) return false;
    try {
      await telephony.deleteCredential(credentialId);
      staleCredentials.delete(credentialId);
      return true;
    } catch (err) {
      staleCredentials.add(credentialId);
      log.warn({ err }, 'credential not deleted yet; the cleanup job retries');
      return false;
    }
  }

  const realLeg = (legId: string | null): string | null => (legId && legId !== PENDING ? legId : null);

  const activeCalls = (accountId: string): LiveCall[] =>
    [...live.values()].filter((c) => c.accountId === accountId && !isFinal(c));

  const ownCall = (accountId: string, callId: string): LiveCall => {
    const call = live.get(callId);
    if (!call || call.accountId !== accountId) throw new HttpError(404, 'not_found', 'No such call.');
    return call;
  };

  async function resolveDestination(
    to: string,
    country: string | undefined,
    picked: string | undefined,
  ): Promise<Destination> {
    const parsed = parseDialInput(to, country, lists.emergency);
    if (!parsed.ok && parsed.reason === 'emergency') {
      throw new HttpError(
        400,
        'emergency_number',
        'Emergency numbers can’t be called here. Use a phone to call emergency services.',
      );
    }
    if (!parsed.ok && parsed.reason === 'invalid')
      throw new HttpError(400, 'invalid_number', 'That isn’t a valid phone number.');
    if (!parsed.ok || matchPrefix(parsed.digits, lists.blocked)) {
      throw new HttpError(403, 'destination_blocked', 'Calls to this number aren’t allowed.');
    }
    const found = await findRates(db, parsed.digits);
    // Without numbers (no carrier) only a quote is possible, from rates for any caller.
    const callers = deps.callerNumbers.length ? await pricedCallers() : null;
    const from = callers ? [...new Set(callers.map((n) => n.country))] : [''];
    const options = from.flatMap((origin) => {
      const rate = found.get(origin);
      // Above the cap: a deck mistake or a fraud range.
      if (!rate || rate.costMicrosPerMin > config.MAX_COST_PER_MIN_USD) return [];
      const priced = priceRate(rate, config);
      return [{ origin, priced, local: origin === (parsed.country ?? priced.country) }];
    });
    // Cheapest first; on a tie, a number from the country being called.
    options.sort(
      (a, b) => a.priced.priceMicrosPerMin - b.priced.priceMicrosPerMin || Number(b.local) - Number(a.local),
    );
    const chosen = picked ? options.find((o) => o.origin === picked) : options[0];
    if (!chosen) throw new HttpError(403, 'no_rate', 'Calls to this destination aren’t available.');
    return {
      e164: parsed.e164,
      digits: parsed.digits,
      country: parsed.country ?? chosen.priced.country,
      description: chosen.priced.description,
      priceMicrosPerMin: chosen.priced.priceMicrosPerMin,
      increments: chosen.priced.increments,
      origin: chosen.origin,
      callers: (callers ?? []).filter((n) => n.country === chosen.origin).map((n) => n.e164),
      prices: options.map((o) => ({ from: o.origin, priceMicrosPerMin: o.priced.priceMicrosPerMin })),
    };
  }

  async function loadAccount(executor: Executor, accountId: string, lock: boolean) {
    const query = executor
      .select({
        balanceMicros: accounts.balanceMicros,
        status: accounts.status,
        firstTopupAt: accounts.firstTopupAt,
        lastCardTopupAt: accounts.lastCardTopupAt,
      })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    const [account] = lock ? await query.for('update') : await query;
    if (!account) throw new HttpError(401, 'not_logged_in', 'Log in with your passphrase to continue.');
    return account;
  }
  type Account = Awaited<ReturnType<typeof loadAccount>>;

  const refusal = (account: Account): HttpError | null => {
    if (account.status === 'banned')
      return new HttpError(403, 'account_banned', 'This account has been closed.');
    if (account.status === 'flagged') {
      return new HttpError(
        403,
        'account_flagged',
        'Calls are paused on this account while it is checked. Contact us if you think this is a mistake.',
      );
    }
    if (!account.firstTopupAt) return new HttpError(402, 'no_topup', 'Add credit to start calling.');
    return null;
  };

  const today = (): number => Math.floor(Date.now() / 86_400_000);
  const spentToday = (accountId: string): number => {
    const entry = cardSpent.get(accountId);
    return entry?.day === today() ? entry.micros : 0;
  };

  function availableMicros(accountId: string, account: Account): number {
    const reserved = activeCalls(accountId).reduce((sum, c) => sum + c.reservedMicros, 0);
    let available = account.balanceMicros - reserved;
    const cap = dailyCap(account, capRules(config));
    if (cap.capMicros !== null) {
      available = Math.min(available, cap.capMicros - spentToday(accountId) - reserved);
    }
    return Math.max(0, available);
  }

  const maxSecsFor = (available: number, destination: Destination): number =>
    maxDurationSecs(
      available,
      destination.priceMicrosPerMin,
      destination.increments,
      config.MAX_CALL_DURATION_SECS,
    );

  const takePrepared = (prepareId: string, accountId: string): Prepared | null => {
    const entry = prepared.get(prepareId);
    if (!entry || entry.accountId !== accountId) return null;
    prepared.delete(prepareId);
    if (entry.expiresAt.getTime() - Date.now() < PREPARED_MIN_LEFT_MS) {
      void dropCredential(entry.credentialId);
      return null;
    }
    return entry;
  };

  async function removeCredential(call: LiveCall): Promise<void> {
    if (!call.credentialId || call.credentialDeletedAt) return;
    if (await dropCredential(call.credentialId)) call.credentialDeletedAt = new Date();
  }

  /** Both at once, so a slow carrier delays the bill only once. */
  async function hangupLegs(call: LiveCall): Promise<void> {
    const legs = [realLeg(call.aLegId), realLeg(call.bLegId)].filter((leg) => leg !== null);
    await Promise.all(legs.map(hangUp));
  }

  const increments = (call: LiveCall): Increments => ({
    minSecs: call.minSecs,
    incrementSecs: call.incrementSecs,
  });

  /** Brings the charge to what `billed` seconds cost, capped by the reservation and balance. */
  const charge = (call: LiveCall, billed: number): Promise<number> =>
    db.transaction(async (tx) => {
      const { balanceMicros } = await lockAccount(tx, call.accountId);
      const charged = call.costMicros ?? 0;
      const cap = callCost(call.maxDurationSecs, call.priceMicrosPerMin, increments(call));
      const due = Math.min(costMicros(billed, call.priceMicrosPerMin), cap);
      const change = Math.min(due - charged, balanceMicros);
      if (change !== 0) {
        await changeBalance(tx, {
          accountId: call.accountId,
          amountMicros: -change,
          revenue: [
            change > 0
              ? { provider: 'calls', kind: 'call_charge', amountMicros: change }
              : { provider: 'calls', kind: 'call_refund', amountMicros: change },
          ],
        });
      }
      if (call.capped && change !== 0) {
        cardSpent.set(call.accountId, {
          day: today(),
          micros: Math.max(0, spentToday(call.accountId) + change),
        });
      }
      return charged + change;
    });

  const endKnown = (call: LiveCall): boolean => !realLeg(call.bLegId) || call.destinationEndedAt !== null;

  const billedEnd = (call: LiveCall, guess: Date): Date =>
    // A destination leg whose dial failed on our side was never bridged to the caller.
    realLeg(call.bLegId) && call.destinationEndedAt ? call.destinationEndedAt : guess;

  const owesEvent = (call: LiveCall): boolean =>
    !endKnown(call) || (call.status === 'completed' && !call.answeredAt);

  /** Bills the answered time once and releases the reservation. */
  async function finalize(
    callId: string,
    end: { outcome: Outcome; cause: string; endedAt: Date },
  ): Promise<void> {
    const call = live.get(callId);
    if (!call || isFinal(call) || call.billing) return;
    call.billing = true;
    const answeredAt = call.answeredAt;
    const endedAt = billedEnd(call, end.endedAt);
    const seconds = answeredAt ? Math.max(0, (endedAt.getTime() - answeredAt.getTime()) / 1000) : 0;
    const billed = billableSecs(seconds, increments(call));
    let cost: number;
    try {
      cost = await charge(call, billed);
    } catch (err) {
      // Account deleted: nobody to bill, but the call must not go on.
      if (err instanceof AccountNotFoundError) {
        live.delete(callId);
        await hangupLegs(call);
        return;
      }
      throw err;
    } finally {
      call.billing = false;
    }
    Object.assign(call, {
      status: answeredAt ? 'completed' : end.outcome,
      destination: null,
      endedAt,
      billedSecs: billed,
      costMicros: cost,
      hangupCause: end.cause.slice(0, 64),
      reservedMicros: 0,
    });
    // The destination's answer or hang-up came in while this bill was being taken.
    await rebill(call);
    await removeCredential(call);
  }

  /** A late answer or hang-up (events arrive out of order or are retried): bill again. */
  async function rebill(call: LiveCall): Promise<void> {
    // Again if another one arrives while this bill is being changed.
    while (isFinal(call) && !call.billing && call.answeredAt && call.endedAt) {
      const endedAt = billedEnd(call, call.endedAt);
      const seconds = Math.max(0, (endedAt.getTime() - call.answeredAt.getTime()) / 1000);
      const billed = billableSecs(seconds, increments(call));
      if (billed === call.billedSecs && endedAt.getTime() === call.endedAt.getTime()) return;
      // Answered after the end: nothing to bill.
      if (billed === 0 && !call.billedSecs) {
        call.endedAt = endedAt;
        return;
      }
      let cost = call.costMicros ?? 0;
      if (billed !== call.billedSecs) {
        call.billing = true;
        try {
          cost = await charge(call, billed);
        } catch (err) {
          if (err instanceof AccountNotFoundError) return;
          throw err;
        } finally {
          call.billing = false;
        }
      }
      Object.assign(call, { status: 'completed', endedAt, billedSecs: billed, costMicros: cost });
    }
  }

  async function onBrowserAnswered(call: LiveCall, legId: string): Promise<void> {
    const provider = carrier();
    // Claim the dial so a repeated event can't dial twice, and forget the number.
    if (call.status !== 'dialing' || call.bLegId !== null || !call.destination) return;
    if (stopping) {
      await hangUp(legId);
      await finalize(call.id, { outcome: 'cancelled', cause: 'server_stopped', endedAt: new Date() });
      return;
    }
    const to = call.destination;
    call.aLegId ??= legId;
    call.bLegId = PENDING;
    call.destination = null;
    let destinationLeg: string;
    try {
      ({ legId: destinationLeg } = await provider.dial({
        callId: call.id,
        leg: 'destination',
        to,
        from: call.callerId,
        ringTimeoutSecs: config.RING_TIMEOUT_SECS,
        timeLimitSecs: Math.max(MIN_TIME_LIMIT_SECS, call.maxDurationSecs - TIME_LIMIT_MARGIN_SECS),
        linkTo: legId,
        withheld: config.CALLER_ID_MODE === 'withheld',
      }));
    } catch (err) {
      log.error({ err, callId: call.id }, 'could not dial the destination');
      await hangUp(legId);
      await finalize(call.id, { outcome: 'failed', cause: 'dial_failed', endedAt: new Date() });
      // The dial may have gone through anyway. A leg already reported ends here, a later one in
      // onLegInitiated.
      const made = realLeg(call.bLegId);
      if (made) await hangUp(made);
      return;
    }
    if (call.bLegId === PENDING) call.bLegId = destinationLeg;
    // The caller hung up during the dial.
    if (call.bLegId !== destinationLeg || isEnding(call) || call.billing) await hangUp(destinationLeg);
    // Not needed once the browser has answered.
    await removeCredential(call);
  }

  async function onLegInitiated(call: LiveCall, legId: string, browser: boolean): Promise<void> {
    if (!isFinal(call)) {
      // Its dial hasn't returned yet (and may still fail): from now on hanging up reaches it.
      if (browser) call.aLegId ??= legId;
      else if (call.bLegId === PENDING) call.bLegId = legId;
      if (legId === (browser ? call.aLegId : call.bLegId)) return;
    }
    // Over, e.g. the dial timed out on our side but went through.
    await hangUp(legId);
  }

  async function onDestinationAnswered(call: LiveCall, legId: string, at: Date): Promise<void> {
    if (call.answeredAt) return;
    if (call.status === 'dialing' && !call.billing) {
      call.status = 'answered';
      call.answeredAt = at;
      return;
    }
    if (call.status === 'ending' && call.hangupCause && call.endedAt) {
      // The destination's hang-up came first and is waiting for this answer time.
      call.answeredAt = at;
      await finalize(call.id, { outcome: 'completed', cause: call.hangupCause, endedAt: call.endedAt });
      return;
    }
    // Answered after the caller hung up or the call closed: end it and bill the time.
    await hangUp(legId);
    call.answeredAt = at;
    await rebill(call);
  }

  async function onBrowserHangup(call: LiveCall, at: Date, cause: string): Promise<void> {
    if (isFinal(call)) return;
    if (call.bLegId === null) {
      // The destination was never dialed: nothing to bill.
      await finalize(call.id, { outcome: 'cancelled', cause, endedAt: at });
      return;
    }
    if (call.status === 'dialing' || call.status === 'answered') {
      call.status = 'ending';
      call.endedAt = at;
    }
    // If the destination is still being dialed, onBrowserAnswered hangs it up when the dial returns.
    const destination = realLeg(call.bLegId);
    if (destination) await hangUp(destination);
  }

  async function onDestinationHangup(call: LiveCall, at: Date, cause: string): Promise<void> {
    // Set first: a bill in progress picks it up.
    call.destinationEndedAt ??= at;
    const browser = realLeg(call.aLegId);
    if (browser) await hangUp(browser);
    // Closed on a guessed end, or answered late: bill it to the real end.
    if (isFinal(call)) return rebill(call);
    if (!call.answeredAt && call.status === 'dialing' && ANSWERED_CAUSES.has(cause)) {
      // Answered, but its answer event hasn't arrived yet: wait for it (the sweeper finalizes).
      call.status = 'ending';
      call.endedAt = at;
      call.hangupCause = cause;
      return;
    }
    await finalize(call.id, {
      outcome: call.status === 'ending' ? 'cancelled' : 'failed',
      cause,
      endedAt: at,
    });
  }

  async function onIncoming(legId: string): Promise<void> {
    const provider = carrier();
    const now = Date.now();
    callbacks = callbacks.filter((t) => now - t < 60_000);
    if (callbacks.length >= config.CALLBACKS_PER_MIN) {
      await provider.rejectIncoming(legId);
      return;
    }
    callbacks.push(now);
    await provider.answerIncoming(legId);
  }

  async function checkSetup(provider: TelephonyProvider): Promise<void> {
    const problems = await provider
      .checkSetup()
      .catch((err: unknown) => [`Could not check the carrier setup: ${errorText(err)}`]);
    const changed = problems.join('\n') !== setupProblems.join('\n');
    setupProblems = problems;
    if (!changed) return;
    if (problems.length) log.error({ problems }, 'calls are paused until the carrier setup is fixed');
    else log.info('the carrier setup is fixed; calls are allowed again');
  }

  async function handleEvent(event: TelephonyEvent): Promise<void> {
    if (event.type === 'incoming') return onIncoming(event.legId);
    if (event.callback) {
      if (event.type === 'answered') await carrier().speak(event.legId, config.CALLBACK_MESSAGE);
      if (event.type === 'speak_ended') await carrier().hangup(event.legId);
      return;
    }
    if (!event.callId || !event.leg) return;
    const call = live.get(event.callId);
    if (!call) {
      // A leg of an unknown call (deleted account or restart): end it.
      if (event.type !== 'hangup') await hangUp(event.legId);
      return;
    }
    const browser = event.leg === 'browser';
    switch (event.type) {
      case 'initiated':
        return onLegInitiated(call, event.legId, browser);
      case 'answered':
        // Answered after the call ended: hang up and don't dial the destination.
        if (browser && (isFinal(call) || call.billing)) return hangUp(event.legId);
        return browser
          ? onBrowserAnswered(call, event.legId)
          : onDestinationAnswered(call, event.legId, event.at);
      case 'hangup':
        return browser
          ? onBrowserHangup(call, event.at, event.cause)
          : onDestinationHangup(call, event.at, event.cause);
      default:
        return;
    }
  }

  async function endCall(call: LiveCall, cause = 'caller_cancelled'): Promise<void> {
    if (isFinal(call)) return;
    if (!call.aLegId) {
      await finalize(call.id, { outcome: 'cancelled', cause, endedAt: new Date() });
      return;
    }
    if (call.status === 'dialing' || call.status === 'answered') {
      call.status = 'ending';
      call.endedAt = new Date();
    }
    await hangupLegs(call);
  }

  /** Bills at once; the carrier's hang-up corrects it later. */
  async function endAndBill(call: LiveCall, cause: string): Promise<void> {
    await endCall(call, cause);
    const answered = call.hangupCause !== null && ANSWERED_CAUSES.has(call.hangupCause);
    await finalize(call.id, {
      outcome: answered ? 'completed' : 'cancelled',
      cause: call.hangupCause ?? cause,
      endedAt: call.endedAt ?? new Date(),
    });
  }

  return {
    enabled: telephony !== null,
    callerCountries,
    finalize,

    async ratesProblems(): Promise<Array<{ level: 'error' | 'warn'; message: string }>> {
      if (!deps.callerNumbers.length) return [];
      const table = await importedTable();
      if (!table.rows)
        return [
          { level: 'error', message: 'No rates are imported, so every call is refused: run rates:import.' },
        ];
      const problems: Array<{ level: 'error' | 'warn'; message: string }> = [];
      const priced = new Set((await pricedCallers()).map((n) => n.e164));
      const unpriced = callerIds.filter((n) => !priced.has(n.e164));
      if (unpriced.length === callerIds.length) {
        problems.push({
          level: 'error',
          message:
            'The rates weren’t imported for your current numbers, so every call is refused: run rates:import again.',
        });
      } else if (unpriced.length) {
        const countries = [...new Set(unpriced.map((n) => n.country))].join(', ');
        problems.push({
          level: 'error',
          message: `${unpriced.length} of your numbers (in ${countries}) were added after the rates were imported, so calls don't go out from them: run rates:import again.`,
        });
      }
      const days = staleDays(table);
      if (days !== null) problems.push({ level: 'warn', message: staleWarning(days) });
      return problems;
    },

    /** False if already applied. A failed one isn't marked seen, so Telnyx's retry runs it. */
    async handle(event: TelephonyEvent): Promise<boolean> {
      // A copy while the first is still running gets a 503, so Telnyx retries it (not on a 4xx).
      // https://developers.telnyx.com/docs/voice/programmable-voice/voice-api-webhooks#response-codes
      if (handling.has(event.id)) {
        throw new HttpError(503, 'event_in_progress', 'This event is still being handled.');
      }
      if (seenEvents.has(event.id)) return false;
      handling.add(event.id);
      try {
        await handleEvent(event);
      } finally {
        handling.delete(event.id);
      }
      seenEvents.set(event.id, Date.now());
      return true;
    },

    get: (callId: string): LiveCall | undefined => live.get(callId),

    async quote(
      accountId: string,
      input: { to: string; country?: string | undefined; from?: string | undefined },
    ) {
      await checkPicked(input.from);
      const destination = await resolveDestination(input.to, input.country, input.from);
      const countries = await callerCountries();
      const account = await loadAccount(db, accountId, false);
      const blocked = refusal(account);
      const available = availableMicros(accountId, account);
      const maxSecs = blocked ? 0 : maxSecsFor(available, destination);
      return {
        e164: destination.e164,
        country: destination.country,
        description: destination.description,
        from: countries.includes(destination.origin) ? destination.origin : null,
        fromPrices: destination.prices.filter((p) => countries.includes(p.from)),
        priceMicrosPerMin: destination.priceMicrosPerMin,
        minSecs: destination.increments.minSecs,
        incrementSecs: destination.increments.incrementSecs,
        balanceMicros: account.balanceMicros,
        availableMicros: available,
        maxSecs,
        reason: !telephony
          ? 'calls_unavailable'
          : setupProblems.length
            ? 'calls_paused'
            : (blocked?.code ?? (maxSecs === 0 ? 'insufficient_credit' : null)),
      };
    },

    async prepare(accountId: string) {
      const provider = carrier();
      notStopping();
      notPaused();
      limit(accountId);
      const account = await loadAccount(db, accountId, false);
      const blocked = refusal(account);
      if (blocked) throw blocked;
      // Only for an account that can pay for a minute at the lowest price.
      if (availableMicros(accountId, account) < config.MIN_PRICE_PER_MIN_USD) {
        throw new HttpError(402, 'insufficient_credit', 'Add credit to start calling.');
      }
      const mine = [...prepared].filter(([, p]) => p.accountId === accountId);
      for (const [id, entry] of mine.slice(0, Math.max(0, mine.length - MAX_PREPARED_PER_ACCOUNT + 1))) {
        prepared.delete(id);
        void dropCredential(entry.credentialId);
      }
      // Named with the future call id and nothing else.
      const id = randomUUID();
      let credential;
      try {
        credential = await provider.createCredential(id, config.TELNYX_CREDENTIAL_TTL_SECS);
      } catch (err) {
        log.error({ err }, 'could not create a credential');
        throw new HttpError(502, 'provider_error', 'The phone network didn’t answer. Please try again.');
      }
      prepared.set(id, {
        accountId,
        credentialId: credential.id,
        sipUsername: credential.sipUsername,
        expiresAt: credential.expiresAt,
      });
      return { prepareId: id, token: credential.token, expiresAt: credential.expiresAt };
    },

    async start(
      accountId: string,
      input: {
        to: string;
        country?: string | undefined;
        from?: string | undefined;
        prepareId?: string | undefined;
      },
    ) {
      const provider = carrier();
      notStopping();
      notPaused();
      await checkPicked(input.from);
      limit(accountId);
      const destination = await resolveDestination(input.to, input.country, input.from);
      const ready = input.prepareId ? takePrepared(input.prepareId, accountId) : null;
      const callId = ready && input.prepareId ? input.prepareId : randomUUID();

      let call: LiveCall;
      try {
        call = await db.transaction(async (tx) => {
          // The account row stays locked until the call is in memory, so a second call waits for it.
          const account = await loadAccount(tx, accountId, true);
          const blocked = refusal(account);
          if (blocked) throw blocked;
          if (activeCalls(accountId).length >= config.MAX_CONCURRENT_CALLS) {
            throw new HttpError(409, 'call_active', 'You already have a call in progress.');
          }
          const maxSecs = maxSecsFor(availableMicros(accountId, account), destination);
          if (maxSecs === 0) {
            throw new HttpError(402, 'insufficient_credit', 'Not enough credit for a call to this number.');
          }
          const created: LiveCall = {
            id: callId,
            accountId,
            status: 'connecting',
            destination: destination.e164,
            country: destination.country,
            callerId: destination.callers[Math.floor(Math.random() * destination.callers.length)] ?? '',
            priceMicrosPerMin: destination.priceMicrosPerMin,
            minSecs: destination.increments.minSecs,
            incrementSecs: destination.increments.incrementSecs,
            maxDurationSecs: maxSecs,
            reservedMicros: callCost(maxSecs, destination.priceMicrosPerMin, destination.increments),
            credentialId: ready?.credentialId ?? null,
            sipUsername: ready?.sipUsername ?? null,
            credentialDeletedAt: null,
            aLegId: null,
            bLegId: null,
            createdAt: new Date(),
            answeredAt: null,
            endedAt: null,
            destinationEndedAt: null,
            billedSecs: null,
            costMicros: null,
            hangupCause: null,
            billing: false,
            capped: dailyCap(account, capRules(config)).capMicros !== null,
          };
          live.set(callId, created);
          return created;
        });
      } catch (err) {
        live.delete(callId);
        if (ready) void dropCredential(ready.credentialId);
        throw err;
      }

      let token: string | null = null;
      if (!ready) {
        try {
          const credential = await provider.createCredential(callId, config.TELNYX_CREDENTIAL_TTL_SECS);
          call.credentialId = credential.id;
          call.sipUsername = credential.sipUsername;
          token = credential.token;
        } catch (err) {
          log.error({ err, callId }, 'could not create a credential');
          await finalize(callId, { outcome: 'failed', cause: 'credential_failed', endedAt: new Date() });
          throw new HttpError(502, 'provider_error', 'The phone network didn’t answer. Please try again.');
        }
      }
      return {
        id: callId,
        /** Null when the browser is already logged in with the prepared credential. */
        token,
        answerCode: answerCode(callId),
        e164: destination.e164,
        country: destination.country,
        description: destination.description,
        priceMicrosPerMin: call.priceMicrosPerMin,
        minSecs: call.minSecs,
        incrementSecs: call.incrementSecs,
        maxSecs: call.maxDurationSecs,
      };
    },

    async ready(accountId: string, callId: string): Promise<void> {
      const provider = carrier();
      notStopping();
      const call = ownCall(accountId, callId);
      if (call.status !== 'connecting' || !call.sipUsername) return; // already ringing, or already over
      call.status = 'dialing';
      let legId: string;
      try {
        ({ legId } = await provider.dial({
          callId,
          leg: 'browser',
          to: call.sipUsername,
          from: call.callerId,
          ringTimeoutSecs: BROWSER_RING_SECS,
          // A backstop only: the destination leg carries the real limit.
          timeLimitSecs: Math.min(14_400, call.maxDurationSecs + config.RING_TIMEOUT_SECS + 60),
          answerCode: answerCode(callId),
        }));
      } catch (err) {
        log.error({ err, callId }, 'could not dial the browser');
        await finalize(callId, { outcome: 'failed', cause: 'dial_failed', endedAt: new Date() });
        // The dial may have gone through anyway.
        await hangupLegs(call);
        throw new HttpError(502, 'provider_error', 'The phone network didn’t answer. Please try again.');
      }
      if (call.aLegId === null) {
        call.aLegId = legId;
        // Hung up while we were dialing.
        if (isFinal(call)) await hangUp(legId);
      }
    },

    async hangup(accountId: string, callId: string): Promise<void> {
      await endCall(ownCall(accountId, callId));
    },

    async endCalls(accountId: string): Promise<void> {
      for (const call of activeCalls(accountId)) await endCall(call);
    },

    status(accountId: string, callId: string) {
      const call = ownCall(accountId, callId);
      return {
        id: call.id,
        status: call.status,
        country: call.country,
        priceMicrosPerMin: call.priceMicrosPerMin,
        minSecs: call.minSecs,
        incrementSecs: call.incrementSecs,
        maxSecs: call.maxDurationSecs,
        createdAt: call.createdAt,
        answeredAt: call.answeredAt,
        endedAt: call.endedAt,
        billedSecs: call.billedSecs,
        costMicros: call.costMicros,
      };
    },

    async endAllFor(accountId: string): Promise<void> {
      cardSpent.delete(accountId);
      attempts.delete(accountId);
      for (const call of [...live.values()].filter((c) => c.accountId === accountId)) {
        if (!isFinal(call)) await hangupLegs(call);
        await removeCredential(call);
        live.delete(call.id);
      }
      for (const [id, entry] of prepared) {
        if (entry.accountId !== accountId) continue;
        prepared.delete(id);
        await dropCredential(entry.credentialId);
      }
    },

    async shutdown(): Promise<void> {
      stopping = true;
      // A call can still be mid-setup or mid-billing while this runs: go round until none is left.
      for (let pass = 0; pass < 10; pass += 1) {
        const open = [...live.values()].filter((c) => !isFinal(c));
        if (!open.length) break;
        if (pass > 0) await new Promise((resolve) => setTimeout(resolve, 200));
        for (const call of open) {
          try {
            await endAndBill(call, 'server_stopped');
          } catch (err) {
            log.error({ err, callId: call.id }, 'could not bill a call before stopping');
          }
        }
      }
      // Nothing tries these again after this.
      await Promise.all([...strays.keys()].map(hangUp));
      for (const [id, entry] of prepared) {
        prepared.delete(id);
        await dropCredential(entry.credentialId);
      }
    },

    /** Every 15 s. Safe to run twice at once. */
    async sweep(): Promise<number> {
      // First, since `debit` waits for it (SETTLE_SECS in cli.ts): end and bill the calls of accounts
      // banned or paused from the CLI.
      const open = [...live.values()].filter((c) => !isEnding(c));
      let paused: LiveCall[] = [];
      if (open.length) {
        const ids = [...new Set(open.map((c) => c.accountId))];
        const rows = await db
          .select({ id: accounts.id })
          .from(accounts)
          .where(and(inArray(accounts.id, ids), eq(accounts.status, 'active')));
        const active = new Set(rows.map((r) => r.id));
        paused = open.filter((c) => !active.has(c.accountId));
        for (const call of paused) await endAndBill(call, 'account_paused');
      }

      const now = Date.now();
      const ringingFor = (BROWSER_RING_SECS + config.RING_TIMEOUT_SECS + 90) * 1000;
      // It may have answered with the event still on its way: wait while Telnyx says it's up.
      const destinationUp = async (call: LiveCall): Promise<boolean> => {
        const leg = realLeg(call.bLegId);
        if (!leg || !telephony) return false;
        if (call.createdAt.getTime() + ringingFor + call.maxDurationSecs * 1000 < now) return false;
        return telephony.isAlive(leg).catch((err: unknown) => {
          log.warn({ err }, 'could not ask the carrier whether a call is up');
          return true;
        });
      };
      const due = [...live.values()].filter(
        (c) =>
          (c.status === 'connecting' && c.createdAt.getTime() < now - 60_000) ||
          (c.status === 'dialing' && c.createdAt.getTime() < now - ringingFor) ||
          (c.status === 'answered' &&
            c.answeredAt !== null &&
            c.answeredAt.getTime() + (c.maxDurationSecs + 30) * 1000 < now) ||
          (c.status === 'ending' && c.endedAt !== null && c.endedAt.getTime() < now - 15_000),
      );
      const stuck: LiveCall[] = [];
      for (const call of due) if (call.status !== 'dialing' || !(await destinationUp(call))) stuck.push(call);
      // Each is billed to our guess of its end; the destination's hang-up, if it comes, corrects it.
      for (const call of stuck) {
        await hangupLegs(call);
        if (call.status === 'connecting') {
          await finalize(call.id, { outcome: 'cancelled', cause: 'browser_not_ready', endedAt: new Date() });
        } else if (call.status === 'dialing') {
          await finalize(call.id, { outcome: 'failed', cause: 'setup_timeout', endedAt: new Date() });
        } else if (call.status === 'answered' && call.answeredAt) {
          const end = new Date(call.answeredAt.getTime() + call.maxDurationSecs * 1000);
          await finalize(call.id, { outcome: 'completed', cause: 'time_limit', endedAt: end });
        } else {
          const cause = call.hangupCause;
          const outcome: Outcome = cause
            ? ANSWERED_CAUSES.has(cause)
              ? 'completed'
              : 'failed'
            : 'cancelled';
          await finalize(call.id, { outcome, cause: cause ?? 'ended', endedAt: call.endedAt ?? new Date() });
        }
      }

      for (const call of live.values()) {
        if (!isFinal(call) || !call.endedAt) continue;
        const keepMs = owesEvent(call) ? OWED_EVENT_KEEP_MS : ENDED_CALL_KEEP_MS;
        // Kept while the destination is up: its hang-up bills to the real end.
        if (call.endedAt.getTime() < now - keepMs && !strays.has(call.bLegId ?? '')) live.delete(call.id);
      }

      const provider = telephony;
      if (provider) {
        await Promise.all(
          [...strays].map(async ([leg, since]) => {
            try {
              if (since < now - STRAY_LEG_KEEP_MS || !(await provider.isAlive(leg))) strays.delete(leg);
              else await provider.hangup(leg);
            } catch {
              // Still failing: the next sweep tries again.
            }
          }),
        );
      }
      for (const [id, at] of seenEvents) if (at < now - SEEN_EVENT_MS) seenEvents.delete(id);
      for (const [accountId, times] of attempts) {
        if (times.every((t) => now - t >= 60_000)) attempts.delete(accountId);
      }
      for (const [accountId, entry] of cardSpent) if (entry.day !== today()) cardSpent.delete(accountId);
      return stuck.length + paused.length;
    },

    /** Rechecks the Telnyx setup and deletes leftover credentials. */
    async cleanupCredentials(): Promise<number> {
      if (!telephony) return 0;
      await checkSetup(telephony);
      const now = Date.now();
      const ttl = config.TELNYX_CREDENTIAL_TTL_SECS * 1000;
      // Over, answered by the browser, or expired.
      const leftovers = [...live.values()].filter(
        (c) =>
          c.credentialId !== null &&
          c.credentialDeletedAt === null &&
          (isFinal(c) || c.bLegId !== null || c.createdAt.getTime() < now - ttl),
      );
      // Earlier failures outside a live call.
      const retried = [...staleCredentials];
      for (const call of leftovers) await removeCredential(call);
      for (const [id, entry] of prepared) {
        if (entry.expiresAt.getTime() > now) continue;
        prepared.delete(id);
        await dropCredential(entry.credentialId);
      }
      for (const id of retried) await dropCredential(id);
      const expired = await telephony.deleteExpiredCredentials();
      return leftovers.length + retried.length + expired;
    },
  };
}
