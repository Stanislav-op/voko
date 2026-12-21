// Admin command line. There is deliberately no web admin panel.
// Run inside the API container: node src/cli.ts <command> [options]   (help lists the commands)
import { formatDecimal, formatUsd, maxDurationSecs, parseUsd } from '@app/shared';
import { countryForPrefix, matchPrefix, parseDialInput } from '@app/shared/phone';
import { and, eq, gte, lte, or, sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig, type Config } from './config.ts';
import { connectDatabase, type Db } from './db/client.ts';
import { accounts, revenueDaily } from './db/schema.ts';
import { DEBIT_HOLD, setAccountStatus } from './modules/account/accounts.ts';
import { AccountNotFoundError, changeBalance, InsufficientBalanceError } from './modules/balance/balance.ts';
import { parseRateDeck } from './modules/rates/deck.ts';
import { loadNumberLists, type NumberLists } from './modules/rates/lists.ts';
import {
  findRates,
  priceRate,
  rateTable,
  replaceRates,
  staleDays,
  staleWarning,
} from './modules/rates/rates.ts';
import { telephonyProvider } from './providers/telephony/index.ts';

export interface CliContext {
  db: Db;
  config: Config;
  lists: NumberLists;
  /** Our numbers (E.164), for decks that price a call by the caller's number. */
  callerNumbers: () => Promise<string[]>;
  out: (line: string) => void;
  /** Waits while the API ends and bills the calls of an account `debit` paused. */
  settle: () => Promise<void>;
}

/**
 * How long `debit` keeps an account paused before taking credit. The API's sweep starts every 15 s
 * (a start is skipped while the one before still runs). Its first step hangs up the paused
 * account's calls (a carrier request times out after 10 s) and bills them at once, without waiting
 * for the carrier's events: within 15 + 10 s and the bill, or 30 + 10 s and the bill after a sweep
 * that a slow carrier kept busy for up to 30 s. The carrier's report of the real end corrects it.
 */
export const SETTLE_SECS = 60;

/** Larger credits and debits need --force: a typo such as 5000 for 50.00 is caught. */
const MAX_ADJUST_MICROS = 1_000_000_000;

class UsageError extends Error {
  override name = 'UsageError';
}

const HELP = `Usage: cli <command> [options]

Rates
  rates:import <file.csv> [--dry-run] [--force]
                                        Replace the rate table from a carrier CSV (--force: even
                                        when it has under half the rates in use now)
  rates:lookup <number> [--country XX]  Show how a number would be rated

Accounts
  account <account-id>                  Balance, status and dates (days only)
  credit <account-id> <usd> [--force]   Add credit (--force for more than $1,000)
  debit <account-id> <usd> [--force]    Remove credit (never below zero). Run it before you refund:
                                        it first ends and bills a call in progress (a minute)
  ban <account-id> [--reason …]         Block calls and top-ups, and end a call in progress
  unban <account-id>                    Re-activate a banned or flagged account
  flagged                               Accounts waiting for review

Reports
  stats                                 Accounts, balances and today's totals
  revenue [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--csv]
                                        Anonymous daily totals for tax records`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^[1-9]\d{3}-\d{2}-\d{2}$/;

/** A real day: 2026-02-31 is refused rather than read as March 3. */
const isDay = (value: string): boolean =>
  DAY.test(value) && new Date(Date.parse(`${value}T00:00:00Z`) || 0).toISOString().startsWith(value);

function accountId(value: string | undefined): string {
  if (!value || !UUID.test(value))
    throw new UsageError('Give an account id (the reference shown on the account page).');
  return value.toLowerCase();
}

function usdArg(value: string | undefined, force: boolean): number {
  if (!value) throw new UsageError('Give an amount in USD, e.g. 5 or 2.50.');
  let micros: number;
  try {
    micros = parseUsd(value);
  } catch {
    throw new UsageError(`"${value}" is not a USD amount.`);
  }
  if (micros <= 0) throw new UsageError('Give an amount more than zero, e.g. 5 or 2.50.');
  if (micros > MAX_ADJUST_MICROS && !force)
    throw new UsageError(
      `That is more than ${formatUsd(MAX_ADJUST_MICROS)}. Check the amount, and add --force if it is right.`,
    );
  return micros;
}

const table = (rows: string[][]): string[] => {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? [];
  return rows.map((r) =>
    r
      .map((cell, i) => cell.padEnd(widths[i] ?? 0))
      .join('  ')
      .trimEnd(),
  );
};

async function ratesImport(ctx: CliContext, args: string[], dryRun: boolean, force: boolean): Promise<void> {
  const file = args[0];
  if (!file) throw new UsageError('Give the path of the CSV file.');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`Can't read ${file}. Check the file's name (ls ~/Downloads/*.csv lists them).`);
  }
  // Carriers can price a destination by the caller's number: one set of rates per country we
  // call from, or one for any caller while we have no numbers. The numbers are recorded with the
  // rates, and the API calls only from those.
  const numbers: string[] = [];
  const byCountry = new Map<string, string[]>();
  for (const number of await ctx.callerNumbers()) {
    const digits = number.slice(1);
    const country = countryForPrefix(digits);
    if (!country) continue;
    numbers.push(number);
    byCountry.set(country, [...(byCountry.get(country) ?? []), digits]);
  }
  if (!byCountry.size && ctx.config.TELEPHONY_PROVIDER === 'telnyx') {
    throw new UsageError(
      'Telnyx lists no active number on the Call Control application, and some prices depend on the caller’s number: assign your numbers to it, then import again.',
    );
  }
  const origins: Array<[string, string[]]> = byCountry.size ? [...byCountry] : [['', []]];
  const decks = origins.map(([origin, ids]) => ({ origin, ...parseRateDeck(text, ids) }));
  const errors = [...new Set(decks.flatMap((d) => d.errors))];
  const { rows, skipped } = decks[0] ?? { rows: [], skipped: 0 };
  if (errors.length) {
    ctx.out(`${errors.length} problem(s); nothing was imported:`);
    for (const error of errors.slice(0, 20)) ctx.out(`  ${error}`);
    if (errors.length > 20) ctx.out(`  … and ${errors.length - 20} more`);
    throw new UsageError('Fix the file and try again.');
  }
  const empty = decks.filter((d) => d.rows.length === 0).map((d) => d.origin);
  if (empty.length) {
    throw new UsageError(
      empty[0]
        ? `The file has no rates for calls from your numbers in ${empty.join(', ')}, so nothing was imported.`
        : 'The file has no rates, so nothing was imported.',
    );
  }
  const blocked = rows.filter((r) => matchPrefix(r.prefix, ctx.lists.blocked) !== null).length;
  const countries = new Set(rows.map((r) => r.country).filter(Boolean)).size;
  const withIncrements = rows.filter((r) => r.incrementSecs !== null).length;
  ctx.out(
    `${rows.length} rates for ${countries} countries; ${withIncrements} with carrier billing increments.`,
  );
  ctx.out(`${blocked} of them fall under blocked prefixes and will be refused anyway.`);
  if (byCountry.size) ctx.out(`Priced for calls from your numbers in ${[...byCountry.keys()].join(', ')}.`);
  else if (skipped > 0) ctx.out(`${skipped} rows priced by the caller's number were skipped.`);
  if (dryRun) {
    ctx.out(
      `Sample sell prices${origins[0]?.[0] ? ` from your ${origins[0][0]} numbers` : ''} (dry run, nothing imported):`,
    );
    const sample = rows.slice(0, 10).map((r) => {
      const priced = priceRate({ ...r, origin: origins[0]?.[0] ?? '', importedAt: new Date() }, ctx.config);
      return [
        r.prefix,
        r.description,
        `${formatUsd(priced.priceMicrosPerMin, 4)}/min`,
        `${priced.increments.minSecs}/${priced.increments.incrementSecs}`,
      ];
    });
    for (const line of table([['prefix', 'description', 'price', 'billing'], ...sample]))
      ctx.out(`  ${line}`);
    return;
  }
  const next = decks.flatMap((deck) => deck.rows.map((row) => ({ ...row, origin: deck.origin })));
  // A cut-off download or the wrong file would quietly leave most destinations without a price.
  const current = (await rateTable(ctx.db)).rows;
  if (next.length < current / 2 && !force) {
    throw new UsageError(
      `That's ${next.length} rates, under half of the ${current} in use now, so nothing was imported. Check the file, or add --force to import it anyway.`,
    );
  }
  await replaceRates(ctx.db, next, numbers);
  ctx.out('Imported. The previous rate table was replaced.');
}

async function ratesLookup(ctx: CliContext, args: string[], country: string | undefined): Promise<void> {
  const input = args.join(' ');
  if (!input) throw new UsageError('Give a phone number, e.g. +44 20 7946 0000.');
  const parsed = parseDialInput(input, country?.toUpperCase(), ctx.lists.emergency);
  const stale = staleDays(await rateTable(ctx.db));
  if (stale !== null) ctx.out(`Warning: ${staleWarning(stale)}`);
  if (!parsed.ok) {
    ctx.out(
      parsed.reason === 'emergency'
        ? 'Emergency number: always refused.'
        : parsed.reason === 'blocked'
          ? 'Refused: premium-rate, shared-cost, personal, pager or similar number.'
          : 'Not a valid phone number.',
    );
    return;
  }
  const blockedBy = matchPrefix(parsed.digits, ctx.lists.blocked);
  if (blockedBy) {
    ctx.out(`Refused: matches blocked prefix +${blockedBy}.`);
    return;
  }
  const found = [...(await findRates(ctx.db, parsed.digits))].sort(([a], [b]) => a.localeCompare(b));
  if (found.length === 0) {
    ctx.out(`No rate for ${parsed.e164}: calls to it are refused.`);
    return;
  }
  for (const [origin, rate] of found) {
    const priced = priceRate(rate, ctx.config);
    const tenDollars = maxDurationSecs(
      10_000_000,
      priced.priceMicrosPerMin,
      priced.increments,
      Number.MAX_SAFE_INTEGER,
    );
    ctx.out(
      `${parsed.e164} → +${rate.prefix} ${rate.description} (${rate.country ?? 'no country'})${origin ? `, from your ${origin} numbers` : ''}`,
    );
    ctx.out(
      `  carrier cost ${formatUsd(rate.costMicrosPerMin, 4)}/min, sell price ${formatUsd(priced.priceMicrosPerMin, 4)}/min`,
    );
    if (rate.costMicrosPerMin > ctx.config.MAX_COST_PER_MIN_USD) {
      ctx.out(
        `  refused: costs more than MAX_COST_PER_MIN_USD (${formatUsd(ctx.config.MAX_COST_PER_MIN_USD, 4)})`,
      );
      continue;
    }
    ctx.out(
      `  billed ${priced.increments.minSecs}/${priced.increments.incrementSecs}; $10 buys up to ${Math.floor(tenDollars / 60)} min`,
    );
  }
}

async function showAccount(ctx: CliContext, id: string): Promise<void> {
  const [account] = await ctx.db.select().from(accounts).where(eq(accounts.id, id));
  if (!account) throw new UsageError('No such account.');
  const day = (date: Date | null) => date?.toISOString().slice(0, 10) ?? 'never';
  ctx.out(`Account ${account.id}`);
  ctx.out(
    `  status ${account.status}${account.statusReason ? ` (${account.statusReason})` : ''}, balance ${formatUsd(account.balanceMicros)}`,
  );
  ctx.out(
    `  created ${day(account.createdAt)}, first top-up ${day(account.firstTopupAt)}, last card top-up ${day(account.lastCardTopupAt)}`,
  );
}

async function adjust(ctx: CliContext, id: string, amount: number): Promise<void> {
  try {
    const balance = await ctx.db.transaction(async (tx) => {
      const next = await changeBalance(tx, {
        accountId: id,
        amountMicros: amount,
        revenue: [{ provider: 'admin', kind: 'admin_adjust', amountMicros: amount }],
      });
      // Credit added by hand counts as a top-up, so the account can call (days only, like payments).
      if (amount > 0) {
        await tx
          .update(accounts)
          .set({ firstTopupAt: sql`coalesce(${accounts.firstTopupAt}, date_trunc('day', now(), 'UTC'))` })
          .where(eq(accounts.id, id));
      }
      return next;
    });
    ctx.out(`Done. New balance ${formatUsd(balance)}.`);
  } catch (err) {
    if (err instanceof AccountNotFoundError) throw new UsageError('No such account.');
    if (err instanceof InsufficientBalanceError)
      throw new UsageError('That would take the balance below zero, so nothing was taken.');
    // Past 2^53 micro-USD (about $9 billion) a balance can't be stored exactly.
    if (err instanceof RangeError)
      throw new UsageError('That balance would be too large to keep exactly, so nothing was changed.');
    throw err;
  }
}

/**
 * A live call's credit is set aside only in the API's memory, and taking it from under the call
 * would leave the call unbilled. So pause the account first: the API ends and bills its calls,
 * then the credit is taken and the account is active again.
 */
async function debit(ctx: CliContext, id: string, amount: number): Promise<void> {
  const held = and(eq(accounts.status, 'flagged'), eq(accounts.statusReason, DEBIT_HOLD));
  // Every run on this account holds this lock until it ends (a run that is killed loses it with
  // its connection), so only the last run to end lifts the hold.
  const lock = sql`${BigInt.asIntN(64, BigInt(`0x${id.replace(/-/g, '').slice(0, 16)}`)).toString()}::bigint`;
  let paused = false;
  try {
    // Open for the whole run, but with no row locks: those would stop the API billing the call.
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock_shared(${lock})`);
      // Also takes over the hold of another run, still waiting or killed during its wait.
      const updated = await ctx.db
        .update(accounts)
        .set({ status: 'flagged', statusReason: DEBIT_HOLD })
        .where(and(eq(accounts.id, id), or(eq(accounts.status, 'active'), held)))
        .returning({ id: accounts.id });
      paused = updated.length > 0;
      if (!paused) {
        const [exists] = await ctx.db.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, id));
        if (!exists) throw new UsageError('No such account.');
      }
      ctx.out(`Pausing calls for ${SETTLE_SECS} s, so a call in progress is ended and billed first…`);
      await ctx.settle();
      await adjust(ctx, id, -amount);
    });
  } finally {
    if (paused) {
      await ctx.db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ last: boolean }>(
          sql`select pg_try_advisory_xact_lock(${lock}) as last`,
        );
        if (rows[0]?.last)
          await tx
            .update(accounts)
            .set({ status: 'active', statusReason: null })
            .where(and(eq(accounts.id, id), held));
      });
    }
  }
}

async function flagged(ctx: CliContext): Promise<void> {
  const rows = await ctx.db
    .select({
      id: accounts.id,
      reason: accounts.statusReason,
      balance: accounts.balanceMicros,
      created: accounts.createdAt,
    })
    .from(accounts)
    .where(eq(accounts.status, 'flagged'))
    .orderBy(accounts.createdAt);
  if (!rows.length) {
    ctx.out('No flagged accounts.');
    return;
  }
  const lines = table([
    ['account', 'reason', 'balance', 'created'],
    ...rows.map((r) => [r.id, r.reason ?? '', formatUsd(r.balance), r.created.toISOString().slice(0, 10)]),
  ]);
  for (const line of lines) ctx.out(line);
}

async function stats(ctx: CliContext): Promise<void> {
  const byStatus = await ctx.db
    .select({
      status: accounts.status,
      n: sql<string>`count(*)`,
      balance: sql<string>`coalesce(sum(${accounts.balanceMicros}), 0)`,
    })
    .from(accounts)
    .groupBy(accounts.status);
  const total = byStatus.reduce((sum, r) => sum + Number(r.n), 0);
  const balance = byStatus.reduce((sum, r) => sum + Number(r.balance), 0);
  ctx.out(
    `Accounts: ${total} (${byStatus.map((r) => `${r.status} ${r.n}`).join(', ') || 'none'}); credit held ${formatUsd(balance)}`,
  );
  const today = await ctx.db
    .select()
    .from(revenueDaily)
    .where(eq(revenueDaily.day, sql`(now() at time zone 'utc')::date`))
    .orderBy(revenueDaily.provider, revenueDaily.kind);
  ctx.out(
    `Today (UTC): ${today.map((r) => `${r.provider}/${r.kind} ${formatUsd(r.amountMicros)} ×${r.count}`).join(', ') || 'nothing yet'}`,
  );
  const stale = staleDays(await rateTable(ctx.db));
  if (stale !== null) ctx.out(`Warning: ${staleWarning(stale)}`);
}

async function revenue(
  ctx: CliContext,
  from: string | undefined,
  to: string | undefined,
  csv: boolean,
): Promise<void> {
  for (const day of [from, to]) {
    if (day !== undefined && !isDay(day)) throw new UsageError('Dates look like 2026-01-31.');
  }
  const where = and(
    from ? gte(revenueDaily.day, from) : undefined,
    to ? lte(revenueDaily.day, to) : undefined,
  );
  const rows = await ctx.db
    .select()
    .from(revenueDaily)
    .where(where)
    .orderBy(revenueDaily.day, revenueDaily.provider, revenueDaily.kind);
  if (csv) {
    ctx.out('day,provider,kind,amount_usd,count');
    for (const r of rows)
      ctx.out(`${r.day},${r.provider},${r.kind},${formatDecimal(r.amountMicros)},${r.count}`);
    return;
  }
  if (!rows.length) {
    ctx.out('No totals in that range.');
    return;
  }
  for (const line of table([
    ['day', 'provider', 'kind', 'amount', 'count'],
    ...rows.map((r) => [r.day, r.provider, r.kind, formatUsd(r.amountMicros), String(r.count)]),
  ])) {
    ctx.out(line);
  }
}

/** Runs one command. Returns the process exit code. */
export async function runCli(argv: string[], ctx: CliContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean' },
        force: { type: 'boolean' },
        country: { type: 'string' },
        reason: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        csv: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    ctx.out((err as Error).message);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;
  if (values.help) {
    ctx.out(HELP);
    return 0;
  }
  try {
    switch (command) {
      case 'rates:import':
        await ratesImport(ctx, args, values['dry-run'] ?? false, values.force ?? false);
        break;
      case 'rates:lookup':
        await ratesLookup(ctx, args, values.country);
        break;
      case 'account':
        await showAccount(ctx, accountId(args[0]));
        break;
      case 'credit':
        await adjust(ctx, accountId(args[0]), usdArg(args[1], values.force ?? false));
        break;
      case 'debit':
        await debit(ctx, accountId(args[0]), usdArg(args[1], values.force ?? false));
        break;
      case 'ban':
        if (
          !(await setAccountStatus(ctx.db, accountId(args[0]), 'banned', values.reason ?? 'banned by admin'))
        ) {
          throw new UsageError('No such account.');
        }
        ctx.out('Banned. A call in progress is ended within 15 s.');
        break;
      case 'unban':
        if (!(await setAccountStatus(ctx.db, accountId(args[0]), 'active', null)))
          throw new UsageError('No such account.');
        ctx.out('Active again.');
        break;
      case 'flagged':
        await flagged(ctx);
        break;
      case 'stats':
        await stats(ctx);
        break;
      case 'revenue':
        await revenue(ctx, values.from, values.to, values.csv ?? false);
        break;
      default:
        ctx.out(HELP);
        return command && command !== 'help' ? 2 : 0;
    }
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      ctx.out(err.message);
      return 1;
    }
    // The database may have committed the change before the connection dropped: running the
    // command again blindly could credit or debit twice.
    const lost = (command === 'credit' || command === 'debit') && connectionLost(err);
    if (lost) {
      ctx.out(
        `The connection to the database failed (${lost}), so the change may have been made. Check \`account ${args[0]}\` before you run it again.`,
      );
      return 1;
    }
    throw err;
  }
}

/** The connection error behind `err` (Drizzle wraps it), or null for any other error. */
function connectionLost(err: unknown): string | null {
  for (let e = err; e instanceof Error; e = e.cause) {
    const code = 'code' in e && typeof e.code === 'string' ? e.code : '';
    if (
      /^(08...|57P0[1-3]|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/.test(code) ||
      /connection terminated|connection error|timeout exceeded when trying to connect/i.test(e.message)
    ) {
      return e.message.split('\n')[0] || code;
    }
  }
  return null;
}

if (import.meta.main) {
  const config = loadConfig();
  const database = connectDatabase(config.DATABASE_URL, 2);
  try {
    const code = await runCli(process.argv.slice(2), {
      db: database.db,
      config,
      lists: loadNumberLists(config),
      callerNumbers: async () => (await telephonyProvider(config)?.callerNumbers()) ?? [],
      out: (line) => console.log(line),
      // Ctrl-C or a dropped session during the wait still lifts the hold, and takes nothing.
      settle: () =>
        new Promise<void>((resolve, reject) => {
          const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
          const done = (): void => {
            clearTimeout(timer);
            for (const signal of signals) process.off(signal, stop);
          };
          const stop = (): void => {
            done();
            reject(new UsageError('Stopped before anything was taken.'));
          };
          const timer = setTimeout(() => {
            done();
            resolve();
          }, SETTLE_SECS * 1000);
          for (const signal of signals) process.once(signal, stop);
        }),
    });
    process.exitCode = code;
  } finally {
    await database.pool.end();
  }
}
