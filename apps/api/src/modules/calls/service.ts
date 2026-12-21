// Calls: authorization, setup, the carrier's events and billing. The browser never hands a number
// to the carrier. It logs in with a receive-only credential; we dial it, then dial the destination
// and bridge the two. Every limit is checked here, before the first leg exists.
//
// Nothing about a call is ever written to disk. Live calls are kept in memory only: the number is
// forgotten as soon as it's dialed, and the rest minutes after the call ends (up to an hour while
// the carrier still owes us the destination's hang-up). Only the balance change reaches the
// database. A crash forgets live calls (they go unbilled); a normal stop ends and bills them first
// (shutdown). Nothing about past calls is kept either, except, for accounts under the card limit,
// one number: what they spent today.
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

/** A call the server is handling, in memory only. */
export interface LiveCall {
  id: string;
  accountId: string;
  status: Status;
  /** E.164, only until the destination is dialed. */
  destination: string | null;
  country: string | null;
  /** Our number the destination sees. */
  callerId: string;
  priceMicrosPerMin: number;
  minSecs: number;
  incrementSecs: number;
  maxDurationSecs: number;
  /** Credit set aside while it runs. */
  reservedMicros: number;
  credentialId: string | null;
  sipUsername: string | null;
  credentialDeletedAt: Date | null;
  aLegId: string | null;
  bLegId: string | null;
  createdAt: Date;
  answeredAt: Date | null;
  endedAt: Date | null;
  /**
   * When the carrier reported the destination's hang-up. A call closed before that (at its time
   * limit, a hang-up from our side, a stop) is billed to our guess, then billed again to this.
   */
  destinationEndedAt: Date | null;
  billedSecs: number | null;
  costMicros: number | null;
  hangupCause: string | null;
  /** Set while it is being billed, so it is billed once. */
  billing: boolean;
  /** Under the card limit when it started: its charges count toward today's spending. */
  capped: boolean;
}

const FINAL: readonly Status[] = ['completed', 'failed', 'cancelled'];
const isFinal = (call: LiveCall): boolean => FINAL.includes(call.status);
/** Hung up from the caller's side, or over. */
const isEnding = (call: LiveCall): boolean => call.status === 'ending' || isFinal(call);
/** A finished call stays this long, so the call screen can show its cost; then it's forgotten. */
const ENDED_CALL_KEEP_MS = 600_000;
/**
 * ...or this long while the carrier still owes an event that changes its bill, so a late one still
 * counts. Telnyx retries failed deliveries but doesn't say for how long.
 */
const OWED_EVENT_KEEP_MS = 3_600_000;
/** A leg can't outlive the carrier's 4 h time limit: a hang-up isn't retried after this. */
const STRAY_LEG_KEEP_MS = 5 * 3_600_000;
/** How long carrier event ids are remembered, so a redelivered event is applied once. */
const SEEN_EVENT_MS = 24 * 3_600_000;

/** How long the browser leg may ring before we give up on it. */
const BROWSER_RING_SECS = 20;
/** The carrier's cut-off can land a second late, and one extra second bills a whole increment. */
const TIME_LIMIT_MARGIN_SECS = 3;
/** A prepared credential needs this much life left to be used for a call. */
const PREPARED_MIN_LEFT_MS = 60_000;
const MAX_PREPARED_PER_ACCOUNT = 2;
/** Hang-up causes that mean the destination had answered (its answer event may still be on its way). */
const ANSWERED_CAUSES = new Set(['normal_clearing', 'time_limit']);
/** The destination leg while it is being dialed. */
const PENDING = 'pending';

export interface CallServiceDeps {
  db: Db;
  config: Config;
  lists: NumberLists;
  telephony: TelephonyProvider | null;
  /** Our numbers, E.164: calls go out from these. */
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
  /** Country of our number it is priced from and goes out from; '' when we have none. */
  origin: string;
  /** Our numbers in that country the rates were priced for: the call goes out from one of them. */
  callers: string[];
  /** The price from each country we have numbers in that can call it, cheapest first. */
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
  /** Events being handled right now. */
  const handling = new Set<string>();
  /** Legs the carrier wouldn't hang up, with when it first failed: the sweeper tries again. */
  const strays = new Map<string, number>();
  /** Credentials the carrier wouldn't delete: the cleanup job tries again. */
  const staleCredentials = new Set<string>();
  const prepared = new Map<string, Prepared>();
  /** Spending today (UTC) of accounts under the card limit. Nothing else about their calls. */
  const cardSpent = new Map<string, { day: number; micros: number }>();
  const attempts = new Map<string, number[]>();
  let callbacks: number[] = [];
  /** Set once the server is stopping: no new call starts, so every live one can be billed. */
  let stopping = false;
  /** What the carrier setup check found last time (the server doesn't start unless it's empty). */
  let setupProblems: string[] = [];

  /** Our numbers: a call is priced by the country of the number it goes out from. */
  const callerIds = deps.callerNumbers.flatMap((e164) => {
    const country = countryForPrefix(e164.slice(1));
    return country ? [{ e164, country }] : [];
  });

  // What the last rate import was priced for, re-read at most once a minute: the import runs in
  // another process.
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
  /**
   * Our numbers calls may go out from: only those the rates were priced for, in a country they
   * have prices for. Another number may cost more (carriers price some number ranges higher), and
   * rates for any caller don't say what any of them costs.
   */
  const pricedCallers = async (): Promise<Array<{ e164: string; country: string }>> => {
    const table = await importedTable();
    return callerIds.filter((n) => table.callerNumbers?.has(n.e164) && table.origins.has(n.country));
  };
  /** Countries calls can go out from. */
  const pricedOrigins = async (): Promise<string[]> => [
    ...new Set((await pricedCallers()).map((n) => n.country)),
  ];
  /** Countries a caller can pick a number from. */
  const callerCountries = async (): Promise<string[]> =>
    config.CALLER_ID_MODE === 'number' ? pricedOrigins() : [];

  // ---------- helpers ----------

  const carrier = (): TelephonyProvider => {
    if (!telephony) throw new HttpError(503, 'calls_unavailable', 'Calling isn’t set up on this server.');
    return telephony;
  };

  const notStopping = (): void => {
    if (stopping)
      throw new HttpError(503, 'server_stopping', 'The server is restarting. Try again in a minute.');
  };

  /** No browser gets a login while the carrier setup could let one place calls itself. */
  const notPaused = (): void => {
    if (setupProblems.length)
      throw new HttpError(503, 'calls_paused', 'Calling is paused on this server. Try again later.');
  };

  const hmac = (label: string, value: string): Buffer =>
    createHmac('sha256', pepper).update(`${label}:${value}`).digest();

  /** The code the browser must see on our call before it answers. Derived, so never stored. */
  const answerCode = (callId: string): string => hmac('answer-code', callId).toString('hex').slice(0, 32);

  const checkPicked = async (from: string | undefined): Promise<void> => {
    if (from && !(await callerCountries()).includes(from)) {
      throw new HttpError(400, 'unknown_caller_id', 'There’s no number to call from in that country.');
    }
  };

  /** Opening the dialer (a browser login) and calling share one allowance per minute. */
  const limit = (accountId: string): void => {
    const now = Date.now();
    const recent = (attempts.get(accountId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= config.RATE_LIMIT_CALLS_PER_MIN) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait a minute and try again.');
    }
    recent.push(now);
    attempts.set(accountId, recent);
  };

  /** Best effort; a leg the carrier won't hang up is tried again by the sweeper. */
  async function hangUp(legId: string): Promise<void> {
    if (!telephony) return;
    try {
      await telephony.hangup(legId);
    } catch (err) {
      if (!strays.has(legId)) strays.set(legId, Date.now());
      log.warn({ err }, 'hanging up a leg failed; the sweeper tries again');
    }
  }

  /** Best effort; true when it's gone. One the carrier won't delete is tried again by the cleanup job. */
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

  /** The account's calls that haven't ended yet. */
  const activeCalls = (accountId: string): LiveCall[] =>
    [...live.values()].filter((c) => c.accountId === accountId && !isFinal(c));

  const ownCall = (accountId: string, callId: string): LiveCall => {
    const call = live.get(callId);
    if (!call || call.accountId !== accountId) throw new HttpError(404, 'not_found', 'No such call.');
    return call;
  };

  /** The number to call and its price from the picked country, else from our cheapest number. */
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
      // Above the cap a destination is refused: a deck mistake or a fraud range, not a call to sell.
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

  /** Why this account can't call at all right now, if it can't. */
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

  /** What the account may spend on a new call: balance and daily cap, minus live reservations. */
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

  /** Both legs at once, so a slow carrier delays the bill that follows only once. */
  async function hangupLegs(call: LiveCall): Promise<void> {
    const legs = [realLeg(call.aLegId), realLeg(call.bLegId)].filter((leg) => leg !== null);
    await Promise.all(legs.map(hangUp));
  }

  const increments = (call: LiveCall): Increments => ({
    minSecs: call.minSecs,
    incrementSecs: call.incrementSecs,
  });

  /**
   * Brings the call's charge to what `billed` seconds cost, never more than its reservation or the
   * balance: takes the difference, or refunds it. Returns the new charge.
   */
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

  /** No destination leg to report a hang-up, or it was reported. */
  const endKnown = (call: LiveCall): boolean => !realLeg(call.bLegId) || call.destinationEndedAt !== null;

  /** The bill ends at the destination's hang-up once the carrier reports it, else at our guess. */
  const billedEnd = (call: LiveCall, guess: Date): Date =>
    // A destination leg whose dial failed on our side was never bridged to the caller.
    realLeg(call.bLegId) && call.destinationEndedAt ? call.destinationEndedAt : guess;

  /** The destination's hang-up, or the answer of a call it says was answered. */
  const owesEvent = (call: LiveCall): boolean =>
    !endKnown(call) || (call.status === 'completed' && !call.answeredAt);

  /**
   * Ends a call once: bills the answered time (from the destination's answer to its hang-up) in
   * its increments, never more than the reservation or the balance, and releases the reservation.
   */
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
      // The account was deleted: there is nobody to bill. Make sure the call doesn't go on.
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

  /**
   * The destination's answer or hang-up arrived after the call was closed (events can arrive out
   * of order, and a failed delivery is retried later): bill it again from the real times.
   */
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

  // ---------- carrier events ----------

  async function onBrowserAnswered(call: LiveCall, legId: string): Promise<void> {
    const provider = carrier();
    // Claim the destination dial, so a repeated event can't dial twice. The number is forgotten in
    // the same step: from here on only the carrier has it.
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
      // The dial may have gone through anyway. If its leg's first event came in meanwhile, end it
      // here; one that comes later finds the call over (onLegInitiated).
      const made = realLeg(call.bLegId);
      if (made) await hangUp(made);
      return;
    }
    if (call.bLegId === PENDING) call.bLegId = destinationLeg;
    // The caller hung up while the destination was being dialed. (It may also have answered
    // already, before the dial returned: that call goes on.)
    if (call.bLegId !== destinationLeg || isEnding(call) || call.billing) await hangUp(destinationLeg);
    // A credential can go as soon as the browser has answered: the call carries on without it.
    await removeCredential(call);
  }

  /** The carrier made one of our legs: keep it if it's the one this call is waiting for. */
  async function onLegInitiated(call: LiveCall, legId: string, browser: boolean): Promise<void> {
    if (!isFinal(call)) {
      // Its dial hasn't returned yet (and may still fail): from now on hanging up reaches it.
      if (browser) call.aLegId ??= legId;
      else if (call.bLegId === PENDING) call.bLegId = legId;
      if (legId === (browser ? call.aLegId : call.bLegId)) return;
    }
    // The call is over, for example because the dial timed out on our side but went through.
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
    // Answered after the caller hung up, or while or after the call was closed: end the leg, bill
    // the time (a bill being taken picks it up when it's done).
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
    // Before anything waits: a bill being taken right now picks it up when it's done.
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

  /** Pauses calls while the setup is unsafe (or can't be checked); logs when that changes. */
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
      // A leg of a call we no longer know (its account was deleted, or the server restarted): end it.
      if (event.type !== 'hangup') await hangUp(event.legId);
      return;
    }
    const browser = event.leg === 'browser';
    switch (event.type) {
      case 'initiated':
        return onLegInitiated(call, event.legId, browser);
      case 'answered':
        // Answered after the call was over, or while it's being closed: it must not stay up, and
        // the destination must not be dialed.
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

  /** Ends a call from our side; the carrier's hang-up events then bill it. */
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

  /**
   * Ends a call from our side and bills it at once, to when it was ended. The destination's
   * hang-up, when the carrier reports it, corrects that bill.
   */
  async function endAndBill(call: LiveCall, cause: string): Promise<void> {
    await endCall(call, cause);
    const answered = call.hangupCause !== null && ANSWERED_CAUSES.has(call.hangupCause);
    await finalize(call.id, {
      outcome: answered ? 'completed' : 'cancelled',
      cause: call.hangupCause ?? cause,
      endedAt: call.endedAt ?? new Date(),
    });
  }

  // ---------- public operations ----------

  return {
    enabled: telephony !== null,
    callerCountries,
    finalize,

    /** What's wrong with the rate table, for the log: errors refuse calls, warnings don't. */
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

    /**
     * Applies a carrier event once; false when it was applied before. A failed one isn't marked
     * seen, so the carrier's retry runs it again.
     */
    async handle(event: TelephonyEvent): Promise<boolean> {
      // A copy that comes while the first is still being handled gets a 503: Telnyx retries a 5xx
      // (not a 4xx), so the event comes back if the first attempt fails.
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

    /** A live call, for tests. */
    get: (callId: string): LiveCall | undefined => live.get(callId),

    /** Price and maximum length for a number, with the reason the account can't call it, if any. */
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
        /** Country of the number the call would go out from, when the caller can pick one. */
        from: countries.includes(destination.origin) ? destination.origin : null,
        /** What a call to it costs from each country the caller can pick, cheapest first. */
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

    /** Logs the browser in ahead of a call, so pressing Call doesn't wait for it. */
    async prepare(accountId: string) {
      const provider = carrier();
      notStopping();
      notPaused();
      limit(accountId);
      const account = await loadAccount(db, accountId, false);
      const blocked = refusal(account);
      if (blocked) throw blocked;
      // A login only for an account that could pay for a call: at least a minute at the lowest price.
      if (availableMicros(accountId, account) < config.MIN_PRICE_PER_MIN_USD) {
        throw new HttpError(402, 'insufficient_credit', 'Add credit to start calling.');
      }
      const mine = [...prepared].filter(([, p]) => p.accountId === accountId);
      for (const [id, entry] of mine.slice(0, Math.max(0, mine.length - MAX_PREPARED_PER_ACCOUNT + 1))) {
        prepared.delete(id);
        void dropCredential(entry.credentialId);
      }
      // The credential is named with the id the call will have, nothing else.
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

    /** Authorizes a call, reserves what it may cost and returns what the browser needs. */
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

    /** The browser is logged in: ring it. */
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
        // The dial may have gone through anyway: a leg its first event told us about meanwhile.
        await hangupLegs(call);
        throw new HttpError(502, 'provider_error', 'The phone network didn’t answer. Please try again.');
      }
      if (call.aLegId === null) {
        call.aLegId = legId;
        // Hung up while we were dialing.
        if (isFinal(call)) await hangUp(legId);
      }
    },

    /** The caller hung up (or gave up before it rang). */
    async hangup(accountId: string, callId: string): Promise<void> {
      await endCall(ownCall(accountId, callId));
    },

    /** "Log out everywhere": whoever was logged in must not keep a call going either. */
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

    /** Before an account is deleted: end its calls and credentials, best effort, and forget them. */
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

    /** Before the server stops: end and bill every live call, since nothing about it survives. */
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

    /**
     * Every 15 s: ends and bills the calls of accounts that can no longer call, ends calls whose
     * events never came, hangs up legs the carrier wouldn't hang up before, and forgets calls that
     * ended minutes ago. Safe to run twice at once.
     */
    async sweep(): Promise<number> {
      // First, since `debit` waits for it (SETTLE_SECS in cli.ts). The admin tools run in another
      // process and only change the database: when an account was banned or paused (`debit` pauses
      // it while it takes credit back), end its calls and bill them straight away.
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
      // A destination leg still up may have answered, its answer event on the way: wait while the
      // carrier says it's up (it can't outlive its ring time and time limit).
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
        // Kept while its destination is still up (and one sweep after): its hang-up bills the call
        // to the real end.
        if (call.endedAt.getTime() < now - keepMs && !strays.has(call.bLegId ?? '')) live.delete(call.id);
      }

      // Legs the carrier wouldn't hang up: again, until it says they're gone.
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

    /**
     * Every few minutes: checks the carrier setup again (a change in its portal could let browser
     * logins place calls), and deletes credentials that outlived their call or were never used.
     */
    async cleanupCredentials(): Promise<number> {
      if (!telephony) return 0;
      await checkSetup(telephony);
      const now = Date.now();
      const ttl = config.TELNYX_CREDENTIAL_TTL_SECS * 1000;
      // Over, or answered by the browser (the destination is only dialed after that), or expired.
      const leftovers = [...live.values()].filter(
        (c) =>
          c.credentialId !== null &&
          c.credentialDeletedAt === null &&
          (isFinal(c) || c.bLegId !== null || c.createdAt.getTime() < now - ttl),
      );
      // Ones that failed before, outside a live call: a replaced, unused or stale login, or one
      // of a deleted account.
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
