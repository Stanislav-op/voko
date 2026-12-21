import { dailyCap, newAccountUntil, type CapRules } from '@app/shared';
import type { Account } from './auth.tsx';
import type { PaymentMethod } from './site.tsx';

/** "Monero, Bitcoin or Lightning", for the coins the BTCPay store takes. */
export function cryptoWords(method: PaymentMethod | undefined, last: 'or' | 'and' = 'or'): string {
  const words = [
    method?.monero && 'Monero',
    'Bitcoin',
    method?.lightning && 'Lightning',
    method?.altcoins && 'other coins',
  ].filter((word): word is string => Boolean(word));
  const end = words.pop();
  return words.length ? `${words.join(', ')} ${last} ${end}` : 'Bitcoin';
}

/** Which coins a BTCPay top-up takes. */
export type Coin = 'monero' | 'bitcoin' | 'other';

/** One option on the top-up page: BTCPay is split by coin, the other providers aren't. */
export interface PayChoice {
  method: PaymentMethod;
  coin?: Coin;
}

export function payChoices(methods: readonly PaymentMethod[]): PayChoice[] {
  return methods.flatMap((method): PayChoice[] => {
    if (method.id !== 'btcpay') return [{ method }];
    const coins: Coin[] = [
      ...(method.monero ? ['monero' as const] : []),
      'bitcoin',
      ...(method.altcoins ? ['other' as const] : []),
    ];
    return coins.map((coin) => ({ method, coin }));
  });
}

export function choiceText({ method, coin }: PayChoice): { label: string; detail: string } {
  switch (coin) {
    case 'monero':
      return {
        label: 'Monero',
        detail:
          'Our recommendation: private, unlike Bitcoin. Paid straight to our own BTCPay Server, no sign-up.',
      };
    case 'bitcoin':
      return {
        label: method.lightning ? 'Bitcoin or Lightning' : 'Bitcoin',
        detail:
          'Paid straight to our own BTCPay Server: no sign-up, no payment company. Bitcoin payments are public on the blockchain.',
      };
    case 'other':
      return {
        label: 'Other coins',
        detail: `ETH, USDT, SOL and more. Trocador, an outside exchange, swaps them to Bitcoin and can check or hold a payment${method.monero ? ', so Monero is the better choice' : ''}. It doesn’t bring you back here; the credit appears by itself, usually within 30 minutes.`,
      };
    default:
      return methodText(method);
  }
}

export function methodText(method: PaymentMethod): { label: string; detail: string } {
  switch (method.id) {
    case 'btcpay':
      return choiceText({ method, coin: 'bitcoin' });
    case 'stripe':
      return {
        label: 'Card',
        detail:
          'Not anonymous: Stripe and your bank know who paid, but not which account. Stripe asks for your email and card details, sometimes your name and billing address. Card credit has a daily spending limit.',
      };
    case 'fake':
      return {
        label: 'Test payment',
        detail: 'Development only: the credit is added at once and no money moves.',
      };
  }
}

/** "Bitcoin, Lightning or a card", for the methods this instance offers. */
export function paymentWords(methods: readonly PaymentMethod[]): string {
  const crypto = methods.find((m) => m.id === 'btcpay');
  const card = methods.some((m) => m.id === 'stripe');
  if (crypto && !card) return cryptoWords(crypto);
  if (card && !crypto) return 'a card';
  return `${cryptoWords(crypto).replace(' or ', ', ')} or a card`;
}

export interface CapPreview {
  /** The daily limit right after this top-up, or null for none. */
  nowMicros: number | null;
  /** When the lower new-account limit ends and what it becomes. */
  later: { from: Date; capMicros: number | null } | null;
  /** A crypto top-up that still gets card limits because of an earlier card payment. */
  cardFromEarlier: boolean;
}

/** The limit the account would have after topping up with this kind of payment. */
export function capPreview(
  account: Pick<Account, 'firstTopupAt' | 'lastCardTopupAt'>,
  rules: CapRules,
  kind: PaymentMethod['kind'],
  now: Date = new Date(),
): CapPreview {
  const after = {
    firstTopupAt: account.firstTopupAt ? new Date(account.firstTopupAt) : now,
    lastCardTopupAt:
      kind === 'card' ? now : account.lastCardTopupAt ? new Date(account.lastCardTopupAt) : null,
  };
  const current = dailyCap(after, rules, now);
  const from = newAccountUntil(after.firstTopupAt, rules);
  return {
    nowMicros: current.capMicros,
    later:
      current.newAccount && current.capMicros !== null
        ? { from, capMicros: dailyCap(after, rules, from).capMicros }
        : null,
    cardFromEarlier: kind === 'crypto' && current.funding === 'card',
  };
}
