// Call pricing and billing math. All amounts are integer micro-USD; durations are whole seconds.
// The API and the dialer use the same functions, so the price and maximum call length shown
// before a call are exactly what the server enforces.

export interface Increments {
  /** Minimum billed duration of an answered call, in seconds. */
  minSecs: number;
  /** Billing step after the minimum, in seconds. */
  incrementSecs: number;
}

export interface PriceRule {
  /** Markup in basis points: 1.5x is 15000. */
  markupBp: number;
  /** Fixed per-minute platform cost added to the carrier rate before the markup. */
  fixedMicrosPerMin: number;
  /** Floor for the sell price per minute. */
  minMicrosPerMin: number;
  /** Prices are rounded up to a multiple of this, so they're easy to read: 10000 is whole cents. */
  stepMicros: number;
}

/** The carrier's minimum time limit for a call leg, in seconds. */
export const MIN_TIME_LIMIT_SECS = 30;

const ceilDiv = (a: number, b: number): number => Math.floor((a + b - 1) / b);

/**
 * Sell price per minute: (carrier cost + fixed cost) × markup, never below the minimum, rounded up
 * to the step.
 */
export function sellPricePerMin(costMicrosPerMin: number, rule: PriceRule): number {
  const marked = ceilDiv((costMicrosPerMin + rule.fixedMicrosPerMin) * rule.markupBp, 10_000);
  const step = Math.max(rule.stepMicros, 1);
  return ceilDiv(Math.max(marked, rule.minMicrosPerMin), step) * step;
}

/** The billing increments for a prefix: the carrier's when the rate deck has them, else ours. */
export function effectiveIncrements(
  prefixIncrements: { minSecs: number | null; incrementSecs: number | null },
  defaults: Increments,
): Increments {
  return {
    minSecs: prefixIncrements.minSecs ?? defaults.minSecs,
    incrementSecs: prefixIncrements.incrementSecs ?? defaults.incrementSecs,
  };
}

/**
 * Billed seconds for a call that lasted `durationSecs` after being answered: the minimum, then
 * whole increments counted from it, as carriers bill (20/6 bills a 21 s call as 26 s).
 */
export function billableSecs(durationSecs: number, inc: Increments): number {
  if (durationSecs <= 0) return 0;
  const secs = Math.ceil(durationSecs);
  if (secs <= inc.minSecs) return inc.minSecs;
  return inc.minSecs + ceilDiv(secs - inc.minSecs, inc.incrementSecs) * inc.incrementSecs;
}

/** Cost of `billedSecs` at `pricePerMin`, rounded up to the next micro-USD. */
export function costMicros(billedSecs: number, pricePerMin: number): number {
  return ceilDiv(billedSecs * pricePerMin, 60);
}

/** Cost of a call that lasted `durationSecs`. */
export function callCost(durationSecs: number, pricePerMin: number, inc: Increments): number {
  return costMicros(billableSecs(durationSecs, inc), pricePerMin);
}

/**
 * The longest call `available` micro-USD pays for: a whole number of increments, at least the
 * carrier's 30 s minimum and our minimum billed duration, capped at `capSecs`. Returns 0 when the
 * balance doesn't cover the shortest possible call.
 */
export function maxDurationSecs(
  available: number,
  pricePerMin: number,
  inc: Increments,
  capSecs: number,
): number {
  if (pricePerMin <= 0) throw new RangeError('price must be positive');
  if (available <= 0) return 0;
  const step = inc.incrementSecs;
  let secs = Math.floor((available * 60) / pricePerMin);
  secs = Math.min(secs, capSecs);
  // Down to where a billing step ends: the minimum plus whole increments.
  secs =
    secs > inc.minSecs ? inc.minSecs + Math.floor((secs - inc.minSecs) / step) * step : secs - (secs % step);
  while (secs > 0 && callCost(secs, pricePerMin, inc) > available) secs -= step;
  return secs >= Math.max(MIN_TIME_LIMIT_SECS, inc.minSecs) ? secs : 0;
}
