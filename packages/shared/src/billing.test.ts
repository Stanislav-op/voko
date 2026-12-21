import { describe, expect, it } from 'vitest';
import {
  billableSecs,
  callCost,
  costMicros,
  effectiveIncrements,
  maxDurationSecs,
  sellPricePerMin,
  type Increments,
  type PriceRule,
} from './billing.ts';

const RULE: PriceRule = {
  markupBp: 15_000,
  fixedMicrosPerMin: 6_000,
  minMicrosPerMin: 20_000,
  stepMicros: 1,
};
const PER_MINUTE: Increments = { minSecs: 60, incrementSecs: 60 };
const PER_SECOND: Increments = { minSecs: 30, incrementSecs: 1 };

describe('sellPricePerMin', () => {
  it('adds the fixed cost, applies the markup and rounds up', () => {
    // (0.1000 + 0.006) × 1.5 = 0.159
    expect(sellPricePerMin(100_000, RULE)).toBe(159_000);
    // (0.000001 + 0.006) × 1.5 = 0.0090015 → rounded up to the micro
    expect(sellPricePerMin(1, { ...RULE, minMicrosPerMin: 0 })).toBe(9_002);
  });

  it('never goes below the minimum price', () => {
    // US at published starting rates: (0.005 + 0.006) × 1.5 = 0.0165 < 0.02
    expect(sellPricePerMin(5_000, RULE)).toBe(20_000);
  });

  it('rounds up to the price step', () => {
    const cents = { ...RULE, stepMicros: 10_000 };
    // (0.017 + 0.006) × 1.5 = 0.0345 → 0.04
    expect(sellPricePerMin(17_000, cents)).toBe(40_000);
    expect(sellPricePerMin(100_000, cents)).toBe(160_000);
    expect(sellPricePerMin(5_000, cents)).toBe(20_000);
    // 0 shows exact prices.
    expect(sellPricePerMin(100_000, { ...RULE, stepMicros: 0 })).toBe(159_000);
  });
});

describe('billableSecs', () => {
  it('bills nothing for unanswered calls', () => {
    expect(billableSecs(0, PER_MINUTE)).toBe(0);
  });

  it('bills whole minutes with 60/60 increments', () => {
    expect(billableSecs(1, PER_MINUTE)).toBe(60);
    expect(billableSecs(11, PER_MINUTE)).toBe(60);
    expect(billableSecs(60, PER_MINUTE)).toBe(60);
    expect(billableSecs(61, PER_MINUTE)).toBe(120);
    expect(billableSecs(96, PER_MINUTE)).toBe(120);
  });

  it('applies the minimum, then the increment', () => {
    expect(billableSecs(5, PER_SECOND)).toBe(30);
    expect(billableSecs(31, PER_SECOND)).toBe(31);
    expect(billableSecs(30.2, PER_SECOND)).toBe(31);
    expect(billableSecs(61, { minSecs: 30, incrementSecs: 6 })).toBe(66);
    // Increments count from the minimum, not from zero.
    expect(billableSecs(21, { minSecs: 20, incrementSecs: 6 })).toBe(26);
  });
});

describe('costMicros and callCost', () => {
  it('rounds up to the next micro-USD', () => {
    expect(costMicros(60, 20_000)).toBe(20_000);
    expect(costMicros(1, 20_000)).toBe(334); // 333.33… → 334
    expect(callCost(61, 20_000, PER_MINUTE)).toBe(40_000);
  });

  it('covers our cost on the cheapest destinations (worked check)', () => {
    // One answered minute to the US: PSTN leg 0.005 + 0.002, browser leg up to 2 × 0.004.
    const ourWorstCase = 7_000 + 8_000;
    expect(callCost(60, sellPricePerMin(5_000, RULE), PER_MINUTE)).toBeGreaterThan(ourWorstCase);
  });
});

describe('effectiveIncrements', () => {
  it('prefers the carrier increments from the rate deck', () => {
    expect(effectiveIncrements({ minSecs: 1, incrementSecs: 1 }, PER_MINUTE)).toEqual({
      minSecs: 1,
      incrementSecs: 1,
    });
    expect(effectiveIncrements({ minSecs: null, incrementSecs: null }, PER_MINUTE)).toEqual(PER_MINUTE);
  });
});

describe('maxDurationSecs', () => {
  it('allows whole minutes only with 60/60', () => {
    // $0.35 at $0.10/min → 3 minutes, not 3.5
    expect(maxDurationSecs(350_000, 100_000, PER_MINUTE, 14_400)).toBe(180);
  });

  it('returns 0 when the shortest call is not covered', () => {
    expect(maxDurationSecs(99_999, 100_000, PER_MINUTE, 14_400)).toBe(0);
    expect(maxDurationSecs(0, 100_000, PER_MINUTE, 14_400)).toBe(0);
    // Per-second billing still needs the carrier's 30 s minimum time limit.
    expect(maxDurationSecs(40_000, 100_000, { minSecs: 1, incrementSecs: 1 }, 14_400)).toBe(0);
  });

  it('stops where a billing step ends', () => {
    // 32 s at $0.06/min with 20/6: 20 + 2 × 6, all paid for.
    expect(maxDurationSecs(32_000, 60_000, { minSecs: 20, incrementSecs: 6 }, 14_400)).toBe(32);
  });

  it('respects the cap', () => {
    expect(maxDurationSecs(1_000_000_000, 20_000, PER_MINUTE, 14_400)).toBe(14_400);
  });

  it('never allows a call that costs more than the balance', () => {
    for (let i = 0; i < 2_000; i += 1) {
      const available = Math.floor(Math.random() * 5_000_000);
      const price = 1 + Math.floor(Math.random() * 2_000_000);
      const inc = Math.random() < 0.5 ? PER_MINUTE : PER_SECOND;
      const secs = maxDurationSecs(available, price, inc, 14_400);
      if (secs > 0) {
        expect(callCost(secs, price, inc)).toBeLessThanOrEqual(available);
        expect(secs % inc.incrementSecs).toBe(0);
        // One more increment would not have been affordable (unless capped).
        if (secs + inc.incrementSecs <= 14_400) {
          expect(callCost(secs + inc.incrementSecs, price, inc)).toBeGreaterThan(available);
        }
      }
    }
  });
});
