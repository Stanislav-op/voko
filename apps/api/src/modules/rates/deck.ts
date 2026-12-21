// Parses a carrier rate deck: CSV with prefix, description and cost per minute, plus optional
// billing increments. Accepts a header row with common column names (including Telnyx's
// downloadable deck), or no header at all.
//
// Telnyx's deck (portal → Billing → My Pricing → Global Conversational): ISO, Country,
// Origination Prefixes, Destination Prefixes, Description, Interval 1, Interval N, Rate, Price Per
// Call, Exact Match. Origination prefixes are comma-separated calling codes or number ranges of
// callers the row is for, or "local" for callers with a Telnyx number of the destination's own
// country; Exact Match is "YES" on rows for one whole number. The same fields are in Telnyx's
// public price list, https://api.telnyx.com/v2/pricing/products/elastic-sip-outbound
// (origination_prefixes, exact_match), and the origination scenarios are explained at
// https://support.telnyx.com/en/articles/6974437-updates-to-global-conversational-rate-deck
import { parseUsd } from '@app/shared';
import { countryForPrefix, parseDialInput } from '@app/shared/phone';
import { parse } from 'csv-parse/sync';

export interface RateInput {
  prefix: string;
  description: string;
  country: string | null;
  costMicrosPerMin: number;
  minSecs: number | null;
  incrementSecs: number | null;
}

export interface DeckResult {
  rows: RateInput[];
  errors: string[];
  /** Rows priced for callers whose numbers we don't use (see `callerIds`). */
  skipped: number;
}

// Header names per field, in order of preference.
const ALIASES = {
  prefix: [
    'prefix',
    'dial_code',
    'dialcode',
    'code',
    'destination_code',
    'destination_prefixes',
    'destination_prefix',
  ],
  description: ['description', 'destination', 'name', 'country'],
  costMicrosPerMin: [
    'cost_per_min',
    'cost_per_minute',
    'rate',
    'rate_per_min',
    'rate_per_minute',
    'cost',
    'price',
  ],
  minSecs: ['min_secs', 'minimum_secs', 'initial_increment', 'first_increment', 'minimum', 'interval_1'],
  incrementSecs: ['increment_secs', 'subsequent_increment', 'next_increment', 'increment', 'interval_n'],
  increments: ['billing_increment', 'billing_increments', 'increments', 'billing'],
  origination: ['origination_prefixes', 'origination_prefix', 'origination'],
  iso: ['iso', 'iso_code', 'country_iso'],
  perCall: ['price_per_call', 'per_call', 'connection_fee', 'setup_fee'],
  exact: ['exact_match', 'exact'],
};
type Field = keyof typeof ALIASES;

const normalize = (header: string): string =>
  header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');

const looksLikeAmount = (value: string | undefined): boolean =>
  value !== undefined && /^\s*\$?\d+(\.\d+)?\s*$/.test(value);

// Lists are separated by commas or semicolons only: a space inside an entry ("44 20") is a mistake,
// not two prefixes.
const digitsList = (value: string): string[] =>
  value
    .replace(/\+/g, '')
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean);
const PREFIX = /^[1-9]\d{0,14}$/;

/** Some decks write ranges with X for any digit ("1XXX311"): each X becomes ten prefixes. */
function expandWildcards(prefix: string): string[] {
  const wildcards = (prefix.match(/x/gi) ?? []).length;
  if (wildcards === 0) return [prefix];
  if (wildcards > 4) throw new Error(`prefix "${prefix}" has too many X wildcards`);
  let out = [''];
  for (const char of prefix) {
    out = /x/i.test(char)
      ? out.flatMap((p) => [...'0123456789'].map((d) => p + d))
      : out.map((p) => p + char);
  }
  return out;
}

function positiveInt(value: string | undefined, field: string): number | null {
  if (value === undefined || value.trim() === '') return null;
  if (!/^\d+$/.test(value.trim()) || Number(value) <= 0)
    throw new Error(`${field} must be a positive whole number of seconds`);
  return Number(value);
}

function usdCell(value: string, what: string): number {
  let micros: number;
  try {
    micros = parseUsd(value.replace('$', ''), 'up');
  } catch {
    throw new Error(`${what} "${value}" is not a USD amount`);
  }
  if (micros < 0) throw new Error(`${what} cannot be negative`);
  return micros;
}

function yesNo(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  if (['', 'no', 'n', 'false', '0'].includes(v)) return false;
  if (['yes', 'y', 'true', '1'].includes(v)) return true;
  throw new Error(`exact match "${value ?? ''}" should be YES or empty`);
}

interface DeckRow extends RateInput {
  /** Only for the number itself, not the numbers it starts. */
  exact: boolean;
}

/** Rates by prefix, the highest cost when a prefix is listed twice. */
interface Pool {
  prefix: Map<string, DeckRow>;
  exact: Map<string, DeckRow>;
}

const newPool = (): Pool => ({ prefix: new Map(), exact: new Map() });

function add(pool: Pool, row: DeckRow): void {
  const target = row.exact ? pool.exact : pool.prefix;
  const had = target.get(row.prefix);
  if (!had || row.costMicrosPerMin > had.costMicrosPerMin) target.set(row.prefix, row);
}

/** The row a destination (or a longer number starting with it) is priced by in one pool. */
function match(pool: Pool, digits: string, exact: boolean): DeckRow | null {
  const whole = exact ? pool.exact.get(digits) : undefined;
  if (whole) return whole;
  for (let length = digits.length; length > 0; length -= 1) {
    const row = pool.prefix.get(digits.slice(0, length));
    if (row) return row;
  }
  return null;
}

const dearer = (a: DeckRow | null, b: DeckRow | null): DeckRow | null =>
  !a || (b && b.costMicrosPerMin > a.costMicrosPerMin) ? b : a;

/**
 * What one caller pays for `digits`. A row priced for the caller that is as long as the general
 * match or longer is the caller's price. When a longer general row matches, carriers don't say
 * which applies, so the dearer of the two is taken.
 */
function costFor(general: Pool, ours: Pool, digits: string, exact: boolean): DeckRow | null {
  const g = match(general, digits, exact);
  const o = match(ours, digits, exact);
  if (o && (!g || o.prefix.length >= g.prefix.length)) return o;
  return dearer(g, o);
}

/**
 * `callerIds` are our caller-ID numbers (E.164 digits) in one country; a call goes out from any of
 * them. Some decks price a destination by the caller's number: a row for one of these numbers, or a
 * "local" row for a destination in their own country, is that number's price, and rows for other
 * callers are skipped. Each number is priced on its own (its longest match), and every prefix any
 * of them is priced by gets the highest of their prices, so whichever number a call goes out from,
 * the price never falls below what the carrier charges. A prefix listed twice keeps its higher
 * cost. Without caller numbers the rows are for any caller.
 */
export function parseRateDeck(text: string, callerIds: string[] = []): DeckResult {
  const records: string[][] = parse(text, {
    bom: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
  });
  const errors: string[] = [];
  const general = newPool();
  const forCallers: Array<{
    line: number;
    origins: string[] | 'local';
    countries: Array<string | null>;
    row: DeckRow;
  }> = [];
  if (records.length === 0) return { rows: [], errors: ['The file is empty.'], skipped: 0 };

  // Map columns: from the header when there is one, otherwise the documented order.
  const first = records[0] ?? [];
  const hasHeader = !looksLikeAmount(first[2]);
  const column: Partial<Record<Field, number>> = {};
  if (hasHeader) {
    const names = first.map(normalize);
    for (const [field, aliases] of Object.entries(ALIASES) as Array<[Field, string[]]>) {
      const at = aliases.map((alias) => names.indexOf(alias)).find((i) => i >= 0);
      if (at !== undefined) column[field] = at;
    }
    for (const field of ['prefix', 'description', 'costMicrosPerMin'] as const) {
      if (column[field] === undefined)
        errors.push(`No ${ALIASES[field][0]} column in the header (found: ${first.join(', ')}).`);
    }
    if (errors.length) return { rows: [], errors, skipped: 0 };
  } else {
    Object.assign(column, { prefix: 0, description: 1, costMicrosPerMin: 2, minSecs: 3, incrementSecs: 4 });
  }
  const width = hasHeader ? first.length : 5;

  records.slice(hasHeader ? 1 : 0).forEach((record, index) => {
    const line = index + (hasHeader ? 2 : 1);
    const cell = (field: Field): string | undefined => {
      const at = column[field];
      return at === undefined ? undefined : record[at];
    };
    try {
      // A decimal comma ("0,725") splits a price in two and shifts every column after it.
      if (record.length > width)
        throw new Error(`${record.length} columns where there should be ${width}; write decimals with a dot`);
      const prefixes = digitsList(cell('prefix') ?? '').flatMap(expandWildcards);
      if (prefixes.length === 0 || !prefixes.every((p) => PREFIX.test(p))) {
        throw new Error(
          `prefix "${cell('prefix') ?? ''}" must be 1-15 digits of an E.164 number (like 44, not 0044)`,
        );
      }
      const origination = (cell('origination') ?? '').trim();
      const origins = origination.toLowerCase() === 'local' ? 'local' : digitsList(origination);
      if (origins !== 'local' && !origins.every((p) => PREFIX.test(p)))
        throw new Error(`origination prefixes "${origination}" must be numbers separated by commas`);
      const description = (cell('description') ?? '').replace(/^trunking outbound minute\s*-\s*/i, '').trim();
      if (!description) throw new Error('description is empty');
      let costMicrosPerMin = usdCell(cell('costMicrosPerMin') ?? '', 'cost');
      let minSecs = positiveInt(cell('minSecs'), 'minimum');
      let incrementSecs = positiveInt(cell('incrementSecs'), 'increment');
      const combined = cell('increments');
      if (combined) {
        const parts = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(combined);
        if (!parts) throw new Error(`increments "${combined}" should look like 60/60`);
        minSecs = positiveInt(parts[1], 'minimum');
        incrementSecs = positiveInt(parts[2], 'increment');
      }
      // A per-call fee is added to the per-minute cost, and every call bills at least a minute,
      // so even the shortest call covers it.
      const perCall = cell('perCall') ? usdCell(cell('perCall') ?? '', 'price per call') : 0;
      if (perCall > 0) {
        costMicrosPerMin += perCall;
        minSecs = Math.max(minSecs ?? 60, 60);
      }
      const exact = yesNo(cell('exact'));
      const iso = cell('iso');
      for (const prefix of prefixes) {
        // An exact row for a short code or a number type we never dial can't apply to any call.
        if (exact && !parseDialInput(`+${prefix}`, undefined, new Set()).ok) continue;
        const row = {
          prefix,
          description,
          country: countryForPrefix(prefix),
          costMicrosPerMin,
          minSecs,
          incrementSecs,
          exact,
        };
        if (!origins.length) add(general, row);
        else {
          const countries = iso ? iso.toUpperCase().split(/[\s/,]+/) : [row.country];
          forCallers.push({ line, origins, countries, row });
        }
      }
    } catch (err) {
      errors.push(`Line ${line}: ${(err as Error).message}`);
    }
  });

  // Each caller's own rows: for its number, or "local" ones for its own country.
  const used = new Set<number>();
  const callers = (callerIds.length ? callerIds : [null]).map((id) => {
    const ours = newPool();
    const country = id ? countryForPrefix(id) : null;
    for (const { line, origins, countries, row } of forCallers) {
      const applies =
        id !== null &&
        (origins === 'local'
          ? country !== null && countries.includes(country)
          : origins.some((origin) => id.startsWith(origin)));
      if (applies) {
        add(ours, row);
        used.add(line);
      }
    }
    return ours;
  });
  const skipped = new Set(forCallers.map((r) => r.line).filter((line) => !used.has(line))).size;

  // Every prefix anyone is priced by, at the highest price among our numbers. A whole-number row
  // also stands for longer numbers starting with it, so it takes the dearer of both readings.
  const prefixes = new Set(
    [general, ...callers].flatMap((pool) => [...pool.prefix.keys(), ...pool.exact.keys()]),
  );
  const rows: RateInput[] = [];
  for (const prefix of prefixes) {
    let best: DeckRow | null = null;
    for (const ours of callers) {
      best = dearer(best, costFor(general, ours, prefix, true));
      best = dearer(best, costFor(general, ours, prefix, false));
    }
    if (!best) continue;
    rows.push({
      prefix,
      description: best.description,
      country: best.prefix === prefix ? best.country : countryForPrefix(prefix),
      costMicrosPerMin: best.costMicrosPerMin,
      minSecs: best.minSecs,
      incrementSecs: best.incrementSecs,
    });
  }
  return { rows, errors, skipped };
}
