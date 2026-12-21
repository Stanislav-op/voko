import { formatUsd } from '@app/shared';

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

export function countryName(code: string): string {
  try {
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** "$0.0200/min": prices per minute always show at least four decimals so they compare at a glance. */
export const perMinute = (micros: number): string => `${formatUsd(micros, 4)}/min`;

/** "$0.039 a minute": for a price someone reads in a sentence. */
export const aMinute = (micros: number): string => `${formatUsd(micros)} a minute`;

/** "From $0.02 a minute", or just the price when every number costs the same. */
export const formatRange = (min: number, max: number): string =>
  min === max ? aMinute(min) : `From ${aMinute(min)}`;

/** How a call is billed, in words. */
export function billingWords(minSecs: number, incrementSecs: number): string {
  if (minSecs === 60 && incrementSecs === 60) return 'per started minute';
  if (incrementSecs === 1) return minSecs > 1 ? `per second after the first ${minSecs} s` : 'per second';
  return `first ${minSecs} s, then every ${incrementSecs} s`;
}

export function duration(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const dateTime = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

/** "$10" for whole dollars, "$12.50" otherwise: for amounts people choose, not prices. */
export const dollars = (micros: number): string => formatUsd(micros, micros % 1_000_000 === 0 ? 0 : 2);

export const day = (date: Date): string =>
  new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long' }).format(date);
