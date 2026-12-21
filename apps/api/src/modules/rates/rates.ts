import { effectiveIncrements, sellPricePerMin, type Increments, type PriceRule } from '@app/shared';
import { prefixesOf } from '@app/shared/phone';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { Config } from '../../config.ts';
import type { Db, Executor } from '../../db/client.ts';
import { appMeta, rates } from '../../db/schema.ts';
import type { RateInput } from './deck.ts';

export type Rate = typeof rates.$inferSelect;

export interface PricedRate {
  prefix: string;
  description: string;
  country: string | null;
  costMicrosPerMin: number;
  priceMicrosPerMin: number;
  increments: Increments;
}

export function priceRule(config: Config): PriceRule {
  return {
    markupBp: config.MARKUP,
    fixedMicrosPerMin: config.CARRIER_FIXED_COST_PER_MIN_USD,
    minMicrosPerMin: config.MIN_PRICE_PER_MIN_USD,
    stepMicros: config.PRICE_STEP_USD,
  };
}

export function defaultIncrements(config: Config): Increments {
  return { minSecs: config.BILLING_MIN_SECS, incrementSecs: config.BILLING_INCREMENT_SECS };
}

export function priceRate(rate: Rate, config: Config): PricedRate {
  return {
    prefix: rate.prefix,
    description: rate.description,
    country: rate.country,
    costMicrosPerMin: rate.costMicrosPerMin,
    priceMicrosPerMin: sellPricePerMin(rate.costMicrosPerMin, priceRule(config)),
    increments: effectiveIncrements(rate, defaultIncrements(config)),
  };
}

/** Our numbers (E.164, JSON) the rate table was priced for. */
const CALLERS_KEY = 'rates_caller_numbers';
/** Telnyx announces price changes 3 days ahead, so 30 days is likely stale. */
export const STALE_DAYS = 30;

/**
 * Replaces the table in one transaction, with the numbers it was priced for (calls don't go out
 * from numbers added later). Rows without `origin` are for any caller.
 */
export async function replaceRates(
  db: Db,
  rows: Array<RateInput & { origin?: string }>,
  callerNumbers: readonly string[],
): Promise<void> {
  const value = JSON.stringify([...callerNumbers].sort());
  await db.transaction(async (tx) => {
    await tx.delete(rates);
    for (let i = 0; i < rows.length; i += 1000) {
      await tx.insert(rates).values(rows.slice(i, i + 1000));
    }
    await tx
      .insert(appMeta)
      .values({ key: CALLERS_KEY, value })
      .onConflictDoUpdate({ target: appMeta.key, set: { value } });
  });
}

export interface RateTable {
  rows: number;
  /** Countries of our numbers with prices ('' for any caller). */
  origins: Set<string>;
  /** Null when the import didn't record them (an older version). */
  callerNumbers: Set<string> | null;
  importedAt: Date | null;
}

export async function rateTable(executor: Executor): Promise<RateTable> {
  const byOrigin = await executor
    .select({
      origin: rates.origin,
      rows: sql<string>`count(*)`,
      importedAt: sql<Date>`min(${rates.importedAt})`.mapWith(rates.importedAt),
    })
    .from(rates)
    .groupBy(rates.origin);
  const [meta] = await executor
    .select({ value: appMeta.value })
    .from(appMeta)
    .where(eq(appMeta.key, CALLERS_KEY));
  const times = byOrigin.map((r) => r.importedAt.getTime());
  return {
    rows: byOrigin.reduce((sum, r) => sum + Number(r.rows), 0),
    origins: new Set(byOrigin.map((r) => r.origin)),
    callerNumbers: meta ? new Set(JSON.parse(meta.value) as string[]) : null,
    importedAt: times.length ? new Date(Math.min(...times)) : null,
  };
}

export function staleDays(table: RateTable, now = Date.now()): number | null {
  if (!table.importedAt) return null;
  const days = Math.floor((now - table.importedAt.getTime()) / 86_400_000);
  return days > STALE_DAYS ? days : null;
}

export const staleWarning = (days: number): string =>
  `The rates were imported ${days} days ago, and Telnyx changes prices with 3 days' notice: download the deck again and run rates:import.`;

/** Longest-prefix match per origin: the country of our number, '' for any. */
export async function findRates(executor: Executor, digits: string): Promise<Map<string, Rate>> {
  const rows = await executor
    .select()
    .from(rates)
    .where(inArray(rates.prefix, prefixesOf(digits)))
    .orderBy(desc(sql`length(${rates.prefix})`));
  const best = new Map<string, Rate>();
  for (const row of rows) if (!best.has(row.origin)) best.set(row.origin, row);
  return best;
}

/** One rate per prefix, the cheapest of our numbers'. */
export async function ratesForCountry(executor: Executor, country: string): Promise<Rate[]> {
  const rows = await executor
    .select()
    .from(rates)
    .where(sql`${rates.country} = ${country}`)
    .orderBy(rates.prefix, rates.costMicrosPerMin);
  return rows.filter((row, i) => rows[i - 1]?.prefix !== row.prefix);
}

interface CostRange {
  minCost: number;
  maxCost: number;
}

/** Min and max carrier cost per country, overall and per origin, for the price overview. */
export async function countryRanges(
  executor: Executor,
  excludePrefixes: Iterable<string> = [],
  maxCost = Number.MAX_SAFE_INTEGER,
): Promise<Array<{ country: string; origins: Array<{ origin: string } & CostRange> } & CostRange>> {
  const patterns = [...excludePrefixes].map((prefix) => sql`${`${prefix}%`}`);
  const notExcluded = patterns.length
    ? sql`not (${rates.prefix} like any (array[${sql.join(patterns, sql`, `)}]::text[]))`
    : sql`true`;
  const rows = await executor
    .select({
      country: rates.country,
      origin: rates.origin,
      minCost: sql<string>`min(${rates.costMicrosPerMin})`,
      maxCost: sql<string>`max(${rates.costMicrosPerMin})`,
    })
    .from(rates)
    .where(sql`${rates.country} is not null and ${notExcluded} and ${rates.costMicrosPerMin} <= ${maxCost}`)
    .groupBy(rates.country, rates.origin)
    .orderBy(rates.country, rates.origin);
  const byCountry = new Map<string, Array<{ origin: string } & CostRange>>();
  for (const r of rows) {
    const country = r.country ?? '';
    const origins = byCountry.get(country) ?? [];
    origins.push({ origin: r.origin, minCost: Number(r.minCost), maxCost: Number(r.maxCost) });
    byCountry.set(country, origins);
  }
  return [...byCountry].map(([country, origins]) => ({
    country,
    minCost: Math.min(...origins.map((o) => o.minCost)),
    maxCost: Math.min(...origins.map((o) => o.maxCost)),
    origins,
  }));
}
