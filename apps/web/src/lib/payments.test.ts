import { describe, expect, it } from 'vitest';
import { capPreview, choiceText, cryptoWords, payChoices, paymentWords } from './payments.ts';

const RULES = {
  cardMicros: 15_000_000,
  cardNewMicros: 5_000_000,
  newAccountDays: 7,
  cardRiskDays: 120,
};
const NOW = new Date('2026-11-17T12:00:00Z');

describe('paymentWords', () => {
  it('names only the methods that are enabled', () => {
    expect(paymentWords([{ id: 'btcpay', kind: 'crypto' }])).toBe('Bitcoin');
    expect(paymentWords([{ id: 'btcpay', kind: 'crypto', lightning: true }])).toBe('Bitcoin or Lightning');
    expect(paymentWords([{ id: 'stripe', kind: 'card' }])).toBe('a card');
    expect(
      paymentWords([
        { id: 'btcpay', kind: 'crypto' },
        { id: 'stripe', kind: 'card' },
      ]),
    ).toBe('Bitcoin or a card');
    expect(
      paymentWords([
        { id: 'btcpay', kind: 'crypto', monero: true, lightning: true },
        { id: 'stripe', kind: 'card' },
      ]),
    ).toBe('Monero, Bitcoin, Lightning or a card');
  });

  it('lists the coins for the privacy page', () => {
    expect(cryptoWords({ id: 'btcpay', kind: 'crypto', monero: true }, 'and')).toBe('Monero and Bitcoin');
  });

  it('names other coins when the store swaps them', () => {
    const method = { id: 'btcpay', kind: 'crypto', lightning: true, altcoins: true } as const;
    expect(cryptoWords(method)).toBe('Bitcoin, Lightning or other coins');
    expect(paymentWords([method, { id: 'stripe', kind: 'card' }])).toBe(
      'Bitcoin, Lightning, other coins or a card',
    );
  });

  it('splits BTCPay into Monero, Bitcoin and other coins', () => {
    const all = { id: 'btcpay', kind: 'crypto', monero: true, lightning: true, altcoins: true } as const;
    const choices = payChoices([all, { id: 'stripe', kind: 'card' }]);
    expect(choices.map((c) => [c.method.id, c.coin])).toEqual([
      ['btcpay', 'monero'],
      ['btcpay', 'bitcoin'],
      ['btcpay', 'other'],
      ['stripe', undefined],
    ]);
    expect(choices.map((c) => choiceText(c).label)).toEqual([
      'Monero',
      'Bitcoin or Lightning',
      'Other coins',
      'Card',
    ]);
    expect(choiceText({ method: all, coin: 'monero' }).detail).toMatch(/recommendation/);
    expect(choiceText({ method: all, coin: 'other' }).detail).toMatch(
      /Trocador.*Monero is the better choice/,
    );
  });

  it('offers only the coins the store takes', () => {
    const plain = { id: 'btcpay', kind: 'crypto' } as const;
    expect(payChoices([plain]).map((c) => c.coin)).toEqual(['bitcoin']);
    expect(choiceText({ method: plain, coin: 'bitcoin' }).label).toBe('Bitcoin');
    const swaps = choiceText({ method: { ...plain, altcoins: true }, coin: 'other' }).detail;
    expect(swaps).toMatch(/Trocador/);
    expect(swaps).not.toMatch(/Monero/);
  });
});

describe('capPreview', () => {
  const fresh = { firstTopupAt: null, lastCardTopupAt: null };

  it('shows a new card user the low first-week limit and when it rises', () => {
    expect(capPreview(fresh, RULES, 'card', NOW)).toEqual({
      nowMicros: 5_000_000,
      later: { from: new Date('2026-11-25T00:00:00Z'), capMicros: 15_000_000 },
      cardFromEarlier: false,
    });
  });

  it('gives crypto no limit', () => {
    expect(capPreview(fresh, RULES, 'crypto', NOW)).toEqual({
      nowMicros: null,
      later: null,
      cardFromEarlier: false,
    });
  });

  it('keeps card limits for crypto top-ups after a recent card payment', () => {
    const paidByCard = { firstTopupAt: '2026-01-01T00:00:00Z', lastCardTopupAt: '2026-10-01T00:00:00Z' };
    expect(capPreview(paidByCard, RULES, 'crypto', NOW)).toEqual({
      nowMicros: 15_000_000,
      later: null,
      cardFromEarlier: true,
    });
  });
});
