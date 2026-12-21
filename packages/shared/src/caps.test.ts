import { describe, expect, it } from 'vitest';
import { dailyCap, newAccountUntil, type CapRules } from './caps.ts';

const RULES: CapRules = {
  cardMicros: 15_000_000,
  cardNewMicros: 5_000_000,
  newAccountDays: 7,
  cardRiskDays: 120,
};
const NOW = new Date('2026-11-17T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

describe('daily spending cap', () => {
  it('has no limit for crypto-only accounts', () => {
    expect(dailyCap({ firstTopupAt: daysAgo(1), lastCardTopupAt: null }, RULES, NOW)).toEqual({
      capMicros: null,
      funding: 'crypto',
      newAccount: true,
    });
    expect(dailyCap({ firstTopupAt: null, lastCardTopupAt: null }, RULES, NOW).capMicros).toBeNull();
  });

  it('caps card-funded accounts, lower for 7 days after the first top-up', () => {
    expect(dailyCap({ firstTopupAt: daysAgo(0), lastCardTopupAt: daysAgo(0) }, RULES, NOW)).toEqual({
      capMicros: 5_000_000,
      funding: 'card',
      newAccount: true,
    });
    expect(dailyCap({ firstTopupAt: daysAgo(7), lastCardTopupAt: daysAgo(1) }, RULES, NOW).capMicros).toBe(
      5_000_000,
    );
    expect(dailyCap({ firstTopupAt: daysAgo(8), lastCardTopupAt: daysAgo(1) }, RULES, NOW).capMicros).toBe(
      15_000_000,
    );
    expect(newAccountUntil(daysAgo(1), RULES)).toEqual(new Date('2026-11-24T00:00:00Z'));
  });

  it('counts whole days, so a top-up late in the day still gets the full 7 days', () => {
    // Dates are kept as days (midnight UTC): a top-up at 23:59 is stored as that morning.
    const topup = { firstTopupAt: new Date('2026-11-17T00:00:00Z'), lastCardTopupAt: null };
    const late = new Date('2026-11-17T23:59:00Z');
    const card = { ...topup, lastCardTopupAt: topup.firstTopupAt };
    expect(dailyCap(card, RULES, new Date('2026-11-24T23:59:00Z')).capMicros).toBe(5_000_000);
    expect(dailyCap(card, RULES, new Date('2026-11-25T00:00:00Z')).capMicros).toBe(15_000_000);
    expect(newAccountUntil(late, RULES)).toEqual(new Date('2026-11-25T00:00:00Z'));
    // 0 days turns a rule off.
    const off = { ...RULES, newAccountDays: 0, cardRiskDays: 0 };
    expect(dailyCap(card, off, late)).toEqual({ capMicros: null, funding: 'crypto', newAccount: false });
  });

  it('lifts the card cap CARD_RISK_DAYS full days after the last card top-up', () => {
    expect(
      dailyCap({ firstTopupAt: daysAgo(300), lastCardTopupAt: daysAgo(119) }, RULES, NOW).capMicros,
    ).toBe(15_000_000);
    expect(
      dailyCap({ firstTopupAt: daysAgo(300), lastCardTopupAt: daysAgo(120) }, RULES, NOW).capMicros,
    ).toBe(15_000_000);
    expect(dailyCap({ firstTopupAt: daysAgo(300), lastCardTopupAt: daysAgo(121) }, RULES, NOW)).toMatchObject(
      {
        capMicros: null,
        funding: 'crypto',
      },
    );
  });
});
