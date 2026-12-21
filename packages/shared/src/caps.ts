// Daily spending cap. Card payments can be charged back for months, so after a card top-up spending
// is capped (lower in the first days after the first top-up). Crypto can't be reversed: no cap.
// Shared with the web app.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since 1970, in UTC. Top-up dates are stored as days, so the windows count days. */
const utcDay = (date: Date): number => Math.floor(date.getTime() / DAY_MS);

/** On the day of `from` or one of the `days` days after it: at least `days` full days. */
const within = (from: Date | null, days: number, now: Date): boolean =>
  from !== null && days > 0 && utcDay(now) - utcDay(from) <= days;

export interface CapRules {
  cardMicros: number;
  cardNewMicros: number;
  /** Days after the first top-up that get the lower "new" caps. */
  newAccountDays: number;
  /** A card top-up keeps the card caps for this long. */
  cardRiskDays: number;
}

export interface DailyCap {
  /** The most the account can spend on calls in a day (UTC), or null for no limit. */
  capMicros: number | null;
  funding: 'card' | 'crypto';
  newAccount: boolean;
}

export function dailyCap(
  account: { firstTopupAt: Date | null; lastCardTopupAt: Date | null },
  rules: CapRules,
  now: Date = new Date(),
): DailyCap {
  const newAccount = account.firstTopupAt === null || within(account.firstTopupAt, rules.newAccountDays, now);
  const card = within(account.lastCardTopupAt, rules.cardRiskDays, now);
  const capMicros = card ? (newAccount ? rules.cardNewMicros : rules.cardMicros) : null;
  return { capMicros, funding: card ? 'card' : 'crypto', newAccount };
}

/** When the account stops counting as new: midnight UTC after the last of those days. */
export const newAccountUntil = (firstTopupAt: Date, rules: CapRules): Date =>
  new Date((utcDay(firstTopupAt) + rules.newAccountDays + 1) * DAY_MS);
