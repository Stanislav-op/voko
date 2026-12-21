import { describe, expect, it } from 'vitest';
import { assertMicros, formatUsd, parseUsd } from './money.ts';

describe('parseUsd', () => {
  it('parses whole and fractional amounts exactly', () => {
    expect(parseUsd('10')).toBe(10_000_000);
    expect(parseUsd('0.0045')).toBe(4_500);
    expect(parseUsd(' 1.5 ')).toBe(1_500_000);
    expect(parseUsd('-1.5')).toBe(-1_500_000);
    expect(parseUsd('0.000001')).toBe(1);
    expect(parseUsd('-0')).toBe(0);
  });

  it('rejects more than six decimals unless rounding up', () => {
    expect(() => parseUsd('0.0000001')).toThrow(RangeError);
    expect(parseUsd('0.0000001', 'up')).toBe(1);
    expect(parseUsd('1.0000001', 'up')).toBe(1_000_001);
    expect(parseUsd('0.0045000', 'up')).toBe(4_500);
    expect(parseUsd('-1.0000009', 'up')).toBe(-1_000_000);
  });

  it('rejects things that are not plain decimal amounts', () => {
    for (const bad of ['', 'abc', '1e3', '1.2.3', '$5', '1,000', '.5', '5.']) {
      expect(() => parseUsd(bad), bad).toThrow(RangeError);
    }
  });

  it('rejects amounts beyond the safe integer range', () => {
    expect(() => parseUsd('9007199255')).toThrow(RangeError);
  });
});

describe('formatUsd', () => {
  it('shows at least two decimals and as many as needed', () => {
    expect(formatUsd(10_000_000)).toBe('$10.00');
    expect(formatUsd(16_500)).toBe('$0.0165');
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(-1_500_000)).toBe('-$1.50');
    expect(formatUsd(1_234_567_000_000)).toBe('$1,234,567.00');
    expect(formatUsd(1)).toBe('$0.000001');
  });

  it('honours a custom minimum number of decimals', () => {
    expect(formatUsd(10_000_000, 0)).toBe('$10');
    expect(formatUsd(16_500, 4)).toBe('$0.0165');
  });
});

describe('assertMicros', () => {
  it('accepts safe integers only', () => {
    expect(assertMicros(42)).toBe(42);
    expect(() => assertMicros(1.5)).toThrow(RangeError);
    expect(() => assertMicros(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
  });
});
