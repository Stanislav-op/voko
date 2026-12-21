// Pricing and billing math in integer micro-USD and whole seconds, shared by the API and the dialer.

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
  minMicrosPerMin: number;
  /** Prices round up to a multiple of this; 10000 is whole cents. */
  stepMicros: number;
}

/** The carrier's minimum time limit for a call leg, in seconds. */
export const MIN_TIME_LIMIT_SECS = 30;

const ceilDiv = (a: number, b: number): number => Math.floor((a + b - 1) / b);

/** (carrier cost + fixed cost) × markup, at least the minimum, rounded up to the step. */
export function sellPricePerMin(costMicrosPerMin: number, rule: PriceRule): number {
  const marked = ceilDiv((costMicrosPerMin + rule.fixedMicrosPerMin) * rule.markupBp, 10_000);
  const step = Math.max(rule.stepMicros, 1);
  return ceilDiv(Math.max(marked, rule.minMicrosPerMin), step) * step;
}

/** The deck's increments for a prefix, else ours. */
export function effectiveIncrements(
  prefixIncrements: { minSecs: number | null; incrementSecs: number | null },
  defaults: Increments,
): Increments {
  return {
    minSecs: prefixIncrements.minSecs ?? defaults.minSecs,
    incrementSecs: prefixIncrements.incrementSecs ?? defaults.incrementSecs,
  };
}

/** Billed seconds: the minimum, then whole increments (20/6 bills 21 s as 26 s). */
export function billableSecs(durationSecs: number, inc: Increments): number {
  if (durationSecs <= 0) return 0;
  const secs = Math.ceil(durationSecs);
  if (secs <= inc.minSecs) return inc.minSecs;
  return inc.minSecs + ceilDiv(secs - inc.minSecs, inc.incrementSecs) * inc.incrementSecs;
}

/** Rounded up to the next micro-USD. */
export function costMicros(billedSecs: number, pricePerMin: number): number {
  return ceilDiv(billedSecs * pricePerMin, 60);
}

export function callCost(durationSecs: number, pricePerMin: number, inc: Increments): number {
  return costMicros(billableSecs(durationSecs, inc), pricePerMin);
}

/** Longest call `available` pays for, in whole increments; 0 if it can't pay the shortest. */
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
