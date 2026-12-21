import type { CapRules } from '@app/shared';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from './api.ts';

export interface PaymentMethod {
  id: 'btcpay' | 'stripe' | 'fake';
  kind: 'card' | 'crypto';
  /** BTCPay only: the store takes Monero. */
  monero?: boolean;
  /** BTCPay only: the store takes Lightning. */
  lightning?: boolean;
  /** BTCPay only: the store takes other coins, swapped by Trocador. */
  altcoins?: boolean;
}

export interface SiteConfig {
  operator: {
    name: string | null;
    contact: string | null;
    jurisdiction: string | null;
    hosting: string | null;
    refunds: string | null;
    liabilityPeriod: string | null;
    updated: string | null;
  };
  sourceUrl: string | null;
  /** The https site's origin, if this instance has one. */
  webUrl: string | null;
  /** The onion site's origin, if this instance has one. */
  onionUrl: string | null;
  sessionDays: number;
  /** How long the operator keeps backups, or null when not set. */
  backupDays: number | null;
  billing: { minSecs: number; incrementSecs: number };
  topup: { minMicros: number; maxMicros: number; presetsMicros: number[]; methods: PaymentMethod[] };
  caps: CapRules;
  /** `callerCountries`: the countries callers can pick a number to call from. */
  calls: {
    enabled: boolean;
    callerIdWithheld: boolean;
    emergencyNumbers: string[];
    callerCountries: string[];
  };
}

/** Shown until /api/config answers: the defaults from .env.example. */
const FALLBACK: SiteConfig = {
  operator: {
    name: null,
    contact: null,
    jurisdiction: null,
    hosting: null,
    refunds: null,
    liabilityPeriod: null,
    updated: null,
  },
  sourceUrl: null,
  webUrl: null,
  onionUrl: null,
  sessionDays: 30,
  backupDays: null,
  billing: { minSecs: 60, incrementSecs: 60 },
  topup: {
    minMicros: 10_000_000,
    maxMicros: 200_000_000,
    presetsMicros: [10_000_000, 20_000_000, 50_000_000, 100_000_000],
    methods: [],
  },
  caps: {
    cardMicros: 15_000_000,
    cardNewMicros: 5_000_000,
    newAccountDays: 7,
    cardRiskDays: 120,
  },
  calls: { enabled: false, callerIdWithheld: false, emergencyNumbers: [], callerCountries: [] },
};

/** `loaded` is false while the defaults are still showing. */
export type Site = SiteConfig & { loaded: boolean };

const SiteContext = createContext<Site>({ ...FALLBACK, loaded: false });

export function SiteProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<Site>({ ...FALLBACK, loaded: false });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Pages wait for the real settings, so keep asking until the server answers.
    const load = (delayMs: number) => {
      api<SiteConfig>('/api/config').then(
        (loaded) => setConfig({ ...loaded, loaded: true }),
        () => {
          timer = setTimeout(() => load(Math.min(delayMs * 2, 30_000)), delayMs);
        },
      );
    };
    load(2_000);
    return () => clearTimeout(timer);
  }, []);
  return <SiteContext.Provider value={config}>{children}</SiteContext.Provider>;
}

export const useSite = (): Site => useContext(SiteContext);

/** True on the onion site, where Tor Browser can't make calls. */
export const onOnion = (): boolean => window.location.hostname.endsWith('.onion');
