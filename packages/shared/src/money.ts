// Money is always an integer number of micro-USD (1 USD = 1,000,000 micros).
// JavaScript numbers are exact integers up to 2^53, about 9 billion USD, which is plenty.

export const MICROS_PER_USD = 1_000_000;

export function assertMicros(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Not an integer micro-USD amount: ${value}`);
  }
  return value;
}

/**
 * Parses a decimal string into an integer scaled by 10^decimals, without floating point:
 * parseDecimal("1.5", 4) is 15000. More decimals than `decimals` is an error, unless `rounding`
 * is "up", which rounds towards positive infinity.
 */
export function parseDecimal(input: string, decimals: number, rounding: 'exact' | 'up' = 'exact'): number {
  const match = /^\s*(-)?(\d+)(?:\.(\d+))?\s*$/.exec(input);
  if (!match) throw new RangeError(`Not a decimal number: "${input}"`);
  const [, sign, whole = '0', fraction = ''] = match;
  let scaled =
    Number(whole) * 10 ** decimals + Number(fraction.slice(0, decimals).padEnd(decimals, '0') || '0');
  if (/[1-9]/.test(fraction.slice(decimals))) {
    if (rounding === 'exact') throw new RangeError(`More than ${decimals} decimals: "${input}"`);
    if (!sign) scaled += 1;
  }
  if (!Number.isSafeInteger(scaled)) throw new RangeError(`Number too large: "${input}"`);
  return sign && scaled !== 0 ? -scaled : scaled;
}

/**
 * Parses a decimal USD string such as "10", "0.0045" or "-1.5" into micro-USD. More than six
 * decimals is an error, unless `rounding` is "up" (carrier costs are rounded up so we never
 * undercharge).
 */
export function parseUsd(input: string, rounding: 'exact' | 'up' = 'exact'): number {
  return assertMicros(parseDecimal(input, 6, rounding));
}

function splitMicros(micros: number, minDecimals: number): { sign: string; whole: number; fraction: string } {
  assertMicros(micros);
  const abs = Math.abs(micros);
  let fraction = String(abs % MICROS_PER_USD)
    .padStart(6, '0')
    .replace(/0+$/, '');
  if (fraction.length < minDecimals) fraction = fraction.padEnd(minDecimals, '0');
  return { sign: micros < 0 ? '-' : '', whole: Math.floor(abs / MICROS_PER_USD), fraction };
}

/**
 * Formats micro-USD as "$1,234.50" or "$0.0165": at least `minDecimals` decimals (default 2) and
 * as many more as needed to show the exact amount.
 */
export function formatUsd(micros: number, minDecimals = 2): string {
  const { sign, whole, fraction } = splitMicros(micros, minDecimals);
  return `${sign}$${whole.toLocaleString('en-US')}${fraction ? `.${fraction}` : ''}`;
}

/** Plain exact decimal for files and spreadsheets: "1234.50", "-0.0165". */
export function formatDecimal(micros: number, minDecimals = 2): string {
  const { sign, whole, fraction } = splitMicros(micros, minDecimals);
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}
