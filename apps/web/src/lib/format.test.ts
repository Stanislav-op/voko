import { describe, expect, it } from 'vitest';
import { billingWords, duration, formatRange, perMinute } from './format.ts';

describe('format helpers', () => {
  it('describe billing increments in words', () => {
    expect(billingWords(60, 60)).toBe('per started minute');
    expect(billingWords(30, 1)).toBe('per second after the first 30 s');
    expect(billingWords(1, 1)).toBe('per second');
    expect(billingWords(30, 6)).toBe('first 30 s, then every 6 s');
  });

  it("give a country's lowest price", () => {
    expect(formatRange(20_000, 1_134_000)).toBe('From $0.02 a minute');
    expect(formatRange(20_000, 20_000)).toBe('$0.02 a minute');
  });

  it('format prices and durations', () => {
    expect(perMinute(20_000)).toBe('$0.0200/min');
    expect(perMinute(189_000)).toBe('$0.1890/min');
    expect(duration(0)).toBe('0:00');
    expect(duration(125)).toBe('2:05');
  });
});
