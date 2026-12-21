import { callCost } from '@app/shared';

export interface Quote {
  e164: string;
  country: string | null;
  description: string;
  /** Country of the number the call goes out from (priced by it), when the caller can pick one. */
  from: string | null;
  /** What it costs from each country the caller can pick, cheapest first. */
  fromPrices: Array<{ from: string; priceMicrosPerMin: number }>;
  priceMicrosPerMin: number;
  minSecs: number;
  incrementSecs: number;
  balanceMicros: number;
  availableMicros: number;
  maxSecs: number;
  /** Why this number can't be called now, or null. */
  reason: string | null;
}

export interface StartedCall {
  id: string;
  /** A fresh login for the browser, or null when the prepared one is used. */
  token: string | null;
  answerCode: string;
  e164: string;
  country: string | null;
  description: string;
  priceMicrosPerMin: number;
  minSecs: number;
  incrementSecs: number;
  maxSecs: number;
}

export type CallStatus =
  'connecting' | 'dialing' | 'answered' | 'ending' | 'completed' | 'failed' | 'cancelled';

export interface CallRecord {
  id: string;
  status: CallStatus;
  answeredAt: string | null;
  endedAt: string | null;
  billedSecs: number | null;
  costMicros: number | null;
}

export const isOver = (status: CallStatus): boolean =>
  status === 'completed' || status === 'failed' || status === 'cancelled';

/** The emoji flag for a country code ("GB" → 🇬🇧). */
export const flag = (country: string): string =>
  String.fromCodePoint(...[...country.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));

/** "25 min", "2 h 5 min", "45 s". */
export function lengthWords(secs: number): string {
  if (secs >= 3600) {
    const hours = Math.floor(secs / 3600);
    const minutes = Math.floor((secs % 3600) / 60);
    return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  }
  return secs >= 60 ? `${Math.floor(secs / 60)} min` : `${secs} s`;
}

/** What an answered call has cost after `secs`, exactly as the server bills it. */
export const costSoFar = (
  secs: number,
  call: Pick<StartedCall, 'priceMicrosPerMin' | 'minSecs' | 'incrementSecs'>,
): number =>
  callCost(secs, call.priceMicrosPerMin, { minSecs: call.minSecs, incrementSecs: call.incrementSecs });

/** Why a number can't be called, in words, and where to go about it. */
export function refusalText(reason: string): { text: string; action?: { href: string; label: string } } {
  switch (reason) {
    case 'no_topup':
      return { text: 'Add credit to start calling.', action: { href: '/topup', label: 'Add credit' } };
    case 'insufficient_credit':
      return {
        text: 'Not enough credit for a call to this number.',
        action: { href: '/topup', label: 'Add credit' },
      };
    case 'account_flagged':
      return {
        text: 'Calls are paused on this account while it’s reviewed. Contact us if this is a mistake.',
      };
    case 'account_banned':
      return { text: 'This account has been closed.' };
    case 'calls_unavailable':
      return { text: 'Calling isn’t set up on this server yet.' };
    case 'calls_paused':
      return { text: 'Calling is paused on this server. Try again later.' };
    default:
      return { text: 'This number can’t be called right now.' };
  }
}

/** A microphone error, in words. */
export function microphoneText(error: unknown): string {
  const name = error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Your browser is blocking the microphone. Allow it for this site (usually from the icon next to the address), then try again.';
  }
  if (name === 'NotFoundError') return 'No microphone was found. Connect one, then try again.';
  if (name === 'NotReadableError') return 'Another app is using the microphone. Close it, then try again.';
  return 'The microphone couldn’t be started. Check your browser’s settings, then try again.';
}
