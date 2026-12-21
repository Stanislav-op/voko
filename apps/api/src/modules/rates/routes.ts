import { sellPricePerMin } from '@app/shared';
import { matchPrefix } from '@app/shared/phone';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Db } from '../../db/client.ts';
import { parseWith } from '../../http/errors.ts';
import type { PaymentProvider } from '../../providers/payments/types.ts';
import { capRules } from '../account/caps.ts';
import type { NumberLists } from './lists.ts';
import { countryRanges, priceRate, priceRule, ratesForCountry } from './rates.ts';

const PUBLIC_CACHE = 'public, max-age=300';
/** The country overview reads the whole rate table, so it is worked out at most this often. */
const OVERVIEW_MS = 5 * 60_000;

/** Public, non-personal endpoints: site settings and the rate card. */
export function registerPublicRoutes(
  app: FastifyInstance,
  deps: {
    db: Db;
    config: Config;
    lists: NumberLists;
    providers: readonly PaymentProvider[];
    callsEnabled: boolean;
    callerCountries: () => Promise<string[]>;
  },
): void {
  const { db, config, lists, providers } = deps;

  app.get('/api/config', async (_request, reply) => {
    void reply.header('cache-control', PUBLIC_CACHE);
    return {
      operator: {
        name: config.OPERATOR_NAME ?? null,
        contact: config.OPERATOR_CONTACT ?? null,
        jurisdiction: config.OPERATOR_JURISDICTION ?? null,
        hosting: config.OPERATOR_HOSTING ?? null,
        refunds: config.OPERATOR_REFUNDS ?? null,
        liabilityPeriod: config.OPERATOR_LIABILITY_PERIOD ?? null,
        updated: config.LEGAL_UPDATED ?? null,
      },
      sourceUrl: config.SOURCE_URL ?? null,
      webUrl: config.PUBLIC_ORIGINS.find((origin) => origin.startsWith('https:')) ?? null,
      onionUrl: config.PUBLIC_ORIGINS.find((origin) => new URL(origin).hostname.endsWith('.onion')) ?? null,
      sessionDays: config.SESSION_TTL_DAYS,
      backupDays: config.BACKUP_RETENTION_DAYS ?? null,
      billing: { minSecs: config.BILLING_MIN_SECS, incrementSecs: config.BILLING_INCREMENT_SECS },
      topup: {
        minMicros: config.TOPUP_MIN_USD,
        maxMicros: config.TOPUP_MAX_USD,
        presetsMicros: config.TOPUP_PRESETS_USD.filter(
          (amount) => amount >= config.TOPUP_MIN_USD && amount <= config.TOPUP_MAX_USD,
        ),
        methods: providers.map((provider) => ({
          id: provider.id,
          kind: provider.kind,
          ...(provider.id === 'btcpay'
            ? {
                monero: config.BTCPAY_MONERO,
                lightning: config.BTCPAY_LIGHTNING,
                altcoins: config.BTCPAY_ALTCOINS,
              }
            : {}),
        })),
      },
      caps: capRules(config),
      // The dialer warns as soon as one is typed; the API refuses them either way.
      calls: {
        enabled: deps.callsEnabled,
        callerIdWithheld: config.CALLER_ID_MODE === 'withheld',
        emergencyNumbers: [...lists.emergency].sort(),
        // Callers pick which of these countries' numbers the people they call see.
        callerCountries: deps.callsEnabled ? await deps.callerCountries() : [],
      },
    };
  });

  // Public and unauthenticated: one shared answer per page, so a flood of requests can't tie up
  // the database or the CPU. Rates only change when the operator imports a deck.
  const cache = new Map<string, { at: number; body: Promise<unknown> }>();
  const shared = (key: string, load: () => Promise<unknown>): Promise<unknown> => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < OVERVIEW_MS) return hit.body;
    const entry = { at: Date.now(), body: load() };
    cache.set(key, entry);
    // A failed query isn't kept.
    entry.body.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
    return entry.body;
  };

  const countriesOverview = async (): Promise<unknown> => {
    const rule = priceRule(config);
    return countryRanges(db, lists.blocked, config.MAX_COST_PER_MIN_USD).then((ranges) => ({
      countries: ranges.map((r) => ({
        country: r.country,
        minPriceMicrosPerMin: sellPricePerMin(r.minCost, rule),
        maxPriceMicrosPerMin: sellPricePerMin(r.maxCost, rule),
        // The same from each country's numbers, for callers who pick one.
        from: r.origins
          .filter((o) => o.origin !== '')
          .map((o) => ({
            from: o.origin,
            minPriceMicrosPerMin: sellPricePerMin(o.minCost, rule),
            maxPriceMicrosPerMin: sellPricePerMin(o.maxCost, rule),
          })),
      })),
    }));
  };

  const countryRates = async (code: string): Promise<unknown> => ({
    country: code,
    rates: (await ratesForCountry(db, code))
      // Destinations under a blocked prefix or above the cost cap can't be called, so they aren't
      // advertised.
      .filter(
        (rate) =>
          matchPrefix(rate.prefix, lists.blocked) === null &&
          rate.costMicrosPerMin <= config.MAX_COST_PER_MIN_USD,
      )
      .map((rate) => {
        const priced = priceRate(rate, config);
        return {
          prefix: priced.prefix,
          description: priced.description,
          priceMicrosPerMin: priced.priceMicrosPerMin,
          minSecs: priced.increments.minSecs,
          incrementSecs: priced.increments.incrementSecs,
        };
      }),
  });

  app.get('/api/rates/countries', async (_request, reply) => {
    const body = await shared('', countriesOverview);
    void reply.header('cache-control', PUBLIC_CACHE);
    return body;
  });

  app.get('/api/rates', async (request, reply) => {
    const { country } = parseWith(z.object({ country: z.string().regex(/^[A-Za-z]{2}$/) }), request.query);
    const code = country.toUpperCase();
    const body = await shared(code, () => countryRates(code));
    void reply.header('cache-control', PUBLIC_CACHE);
    return body;
  });
}
