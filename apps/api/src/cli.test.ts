import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testConfig } from '../test/config.ts';
import { createTestDatabase, type TestDatabase } from '../test/db.ts';
import { runCli, type CliContext } from './cli.ts';
import type { Db } from './db/client.ts';
import { accounts, rates } from './db/schema.ts';
import { loadNumberLists } from './modules/rates/lists.ts';
import { rateTable } from './modules/rates/rates.ts';

let t: TestDatabase;
let ctx: CliContext;
let output: string[];
/** Runs while `debit` waits for the API; tests look at the account there. */
let onSettle: () => Promise<void> = () => Promise.resolve();
const dir = mkdtempSync(join(tmpdir(), 'cli-test-'));

const run = async (...argv: string[]): Promise<{ code: number; text: string }> => {
  output = [];
  const code = await runCli(argv, ctx);
  return { code, text: output.join('\n') };
};

async function newAccount(): Promise<string> {
  const [row] = await t.db
    .insert(accounts)
    .values({ lookup: randomBytes(32) })
    .returning({ id: accounts.id });
  if (!row) throw new Error('insert failed');
  return row.id;
}

beforeAll(async () => {
  t = await createTestDatabase();
  const config = testConfig();
  ctx = {
    db: t.db,
    config,
    lists: loadNumberLists(config),
    callerNumbers: () => Promise.resolve(['+441632960000']),
    out: (line) => output.push(line),
    settle: () => onSettle(),
  };
});

afterAll(async () => {
  await t.drop();
});

beforeEach(() => {
  output = [];
  onSettle = () => Promise.resolve();
});

const statusOf = async (id: string) => (await t.db.select().from(accounts).where(eq(accounts.id, id)))[0];

describe('rates commands', () => {
  it('imports a deck, with a dry run first', async () => {
    const file = join(dir, 'deck.csv');
    writeFileSync(
      file,
      'prefix,description,cost_per_min\n44,United Kingdom,0.004\n447,UK Mobile,0.009\n1900,US premium,0.5\n',
    );
    const dry = await run('rates:import', file, '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.text).toContain('3 rates for 2 countries');
    expect(dry.text).toContain('1 of them fall under blocked prefixes');
    expect(dry.text).toContain('nothing imported');
    expect((await run('rates:lookup', '+447400123456')).text).toContain('No rate');

    expect((await run('rates:import', file)).text).toContain('Imported.');
    const lookup = await run('rates:lookup', '07400', '123456', '--country', 'gb');
    expect(lookup.text).toContain('+447 UK Mobile');
    expect(lookup.text).toContain('sell price $0.0225/min');
    expect(lookup.text).toContain('billed 60/60');
    // The API calls only from the numbers the rates were priced for.
    expect((await rateTable(t.db)).callerNumbers).toEqual(new Set(['+441632960000']));
  });

  it('refuses a deck that leaves no rates', async () => {
    const file = join(dir, 'empty.csv');
    writeFileSync(file, 'prefix,description,cost_per_min\n');
    expect(await run('rates:import', file)).toEqual({
      code: 1,
      text: 'The file has no rates for calls from your numbers in GB, so nothing was imported.',
    });
    // Only rows for other callers' numbers.
    writeFileSync(
      file,
      'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate\nFR,France,"1",33,France,60,60,0.3\n',
    );
    expect(await run('rates:import', file)).toEqual({
      code: 1,
      text: 'The file has no rates for calls from your numbers in GB, so nothing was imported.',
    });
    expect((await rateTable(t.db)).rows).toBe(3);
  });

  it('needs --force to replace the rates with under half as many', async () => {
    const file = join(dir, 'small.csv');
    writeFileSync(file, 'prefix,description,cost_per_min\n44,United Kingdom,0.004\n');
    const refused = await run('rates:import', file);
    expect(refused.code).toBe(1);
    expect(refused.text).toContain("That's 1 rates, under half of the 3 in use now");
    expect((await rateTable(t.db)).rows).toBe(3);
    expect((await run('rates:import', file, '--force')).text).toContain('Imported.');
    expect((await rateTable(t.db)).rows).toBe(1);
  });

  it('warns when the rates are old, and shows destinations above the cost cap as refused', async () => {
    const file = join(dir, 'dear.csv');
    writeFileSync(
      file,
      'prefix,description,cost_per_min\n44,United Kingdom,0.004\n33,France Globalstar,2.61\n',
    );
    expect((await run('rates:import', file)).code).toBe(0);
    expect((await run('rates:lookup', '+33 6 12 34 56 78')).text).toContain(
      'refused: costs more than MAX_COST_PER_MIN_USD ($1.0000)',
    );
    expect((await run('rates:lookup', '+44 20 7123 4567')).text).not.toContain('Warning');
    await t.db.update(rates).set({ importedAt: new Date(Date.now() - 40 * 86_400_000) });
    expect((await run('rates:lookup', '+44 20 7123 4567')).text).toContain(
      'Warning: The rates were imported 40 days ago',
    );
    expect((await run('stats')).text).toContain('Warning: The rates were imported 40 days ago');
    await t.db.update(rates).set({ importedAt: new Date() });
  });

  it('uses only the rows priced for our numbers', async () => {
    const file = join(dir, 'telnyx.csv');
    writeFileSync(
      file,
      [
        'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate,Price Per Call,Exact Match',
        'FR,"France","44,1",33,"France",60,60,0.30,,',
        'FR,"France","7",33,"France",60,60,0.90,,',
        'FR,"France",,33,"France",60,60,0.01,,',
      ].join('\n'),
    );
    const dry = await run('rates:import', file, '--dry-run');
    expect(dry.text).toContain('Priced for calls from your numbers in GB.');
    expect(dry.text).toContain('$0.459'); // (0.30 + 0.006) × 1.5: the UK number's price
  });

  it('keeps the highest price when numbers in one country are priced differently', async () => {
    const before = ctx;
    ctx = { ...ctx, callerNumbers: () => Promise.resolve(['+441632960000', '+447700900000']) };
    try {
      const file = join(dir, 'two-numbers.csv');
      writeFileSync(
        file,
        [
          'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate,Price Per Call,Exact Match',
          'FR,"France","441632",33,"France",60,60,0.30,,',
          'FR,"France","447700",33,"France",60,60,0.50,,',
          'FR,"France",,33,"France",60,60,0.01,,',
        ].join('\n'),
      );
      expect((await run('rates:import', file, '--dry-run')).text).toContain('$0.759'); // (0.50 + 0.006) × 1.5
    } finally {
      ctx = before;
    }
  });

  it('won’t import without numbers when Telnyx is set up', async () => {
    const before = ctx;
    ctx = {
      ...ctx,
      config: { ...ctx.config, TELEPHONY_PROVIDER: 'telnyx' },
      callerNumbers: () => Promise.resolve([]),
    };
    try {
      const file = join(dir, 'plain.csv');
      writeFileSync(file, 'prefix,description,cost_per_min\n44,United Kingdom,0.004\n');
      const result = await run('rates:import', file);
      expect(result.code).toBe(1);
      expect(result.text).toContain('assign your numbers to it');
    } finally {
      ctx = before;
    }
  });

  it('says plainly when the file is missing', async () => {
    const result = await run('rates:import', join(dir, 'nope.csv'));
    expect(result.code).toBe(1);
    expect(result.text).toMatch(/^Can't read .*nope\.csv\. Check the file's name/);
  });

  it('refuses a broken deck and imports nothing', async () => {
    const file = join(dir, 'bad.csv');
    writeFileSync(file, '0044,United Kingdom,0.004\n');
    const result = await run('rates:import', file);
    expect(result.code).toBe(1);
    expect(result.text).toContain('nothing was imported');
  });

  it('explains emergency, blocked and invalid numbers', async () => {
    expect((await run('rates:lookup', '999', '--country', 'GB')).text).toBe(
      'Emergency number: always refused.',
    );
    expect((await run('rates:lookup', '+674 555 1234')).text).toContain('blocked prefix +674');
    expect((await run('rates:lookup', '+45 90 12 34 56')).text).toContain('Refused: premium-rate');
    expect((await run('rates:lookup', '12345')).text).toBe('Not a valid phone number.');
  });
});

describe('account commands', () => {
  it('credits, debits, bans and unbans', async () => {
    const id = await newAccount();
    expect((await run('credit', id, '12.50')).text).toBe('Done. New balance $12.50.');
    expect((await run('debit', id, '20')).text).toContain(
      'That would take the balance below zero, so nothing was taken.',
    );
    expect((await run('debit', id, '0.50')).text).toContain('Done. New balance $12.00.');
    expect((await run('credit', id, '0.50')).text).toBe('Done. New balance $12.50.');
    expect((await run('debit', id, '12.50')).text).toContain('Done. New balance $0.00.');

    expect((await run('ban', id, '--reason', 'chargebacks')).text).toBe(
      'Banned. A call in progress is ended within 15 s.',
    );
    const [banned] = await t.db.select().from(accounts).where(eq(accounts.id, id));
    expect(banned).toMatchObject({ status: 'banned', statusReason: 'chargebacks' });
    expect((await run('unban', id)).text).toBe('Active again.');

    const shown = await run('account', id);
    expect(shown.text).toContain('status active, balance $0.00');
    // Days, never times; credit added by hand counts as the first top-up, so the account can call.
    expect(shown.text).toMatch(/created \d{4}-\d{2}-\d{2}, first top-up \d{4}-\d{2}-\d{2},/);
  });

  it('pauses the account while it takes credit back, so the API bills a live call first', async () => {
    const id = await newAccount();
    await run('credit', id, '10');
    let during: Awaited<ReturnType<typeof statusOf>>;
    onSettle = async () => {
      during = await statusOf(id);
    };
    const result = await run('debit', id, '4');
    expect(result.code).toBe(0);
    expect(result.text).toContain('Pausing calls for 60 s');
    expect(during).toMatchObject({ status: 'flagged', statusReason: 'paused while credit is taken back' });
    expect(await statusOf(id)).toMatchObject({
      status: 'active',
      statusReason: null,
      balanceMicros: 6_000_000,
    });

    // Refused: nothing taken, and active again all the same.
    expect((await run('debit', id, '7')).code).toBe(1);
    expect(await statusOf(id)).toMatchObject({ status: 'active', balanceMicros: 6_000_000 });

    // An account that was already flagged stays flagged.
    await t.db.update(accounts).set({ status: 'flagged', statusReason: 'review' }).where(eq(accounts.id, id));
    expect((await run('debit', id, '1')).code).toBe(0);
    expect(await statusOf(id)).toMatchObject({
      status: 'flagged',
      statusReason: 'review',
      balanceMicros: 5_000_000,
    });
    expect((await run('unban', id)).code).toBe(0);
  });

  it('lifts the hold of a `debit` that was cut short, and of one that stops, taking nothing', async () => {
    const id = await newAccount();
    await run('credit', id, '10');
    // A run killed during its wait left this behind.
    await t.db
      .update(accounts)
      .set({ status: 'flagged', statusReason: 'paused while credit is taken back' })
      .where(eq(accounts.id, id));
    expect((await run('debit', id, '1')).code).toBe(0);
    expect(await statusOf(id)).toMatchObject({
      status: 'active',
      statusReason: null,
      balanceMicros: 9_000_000,
    });

    onSettle = () => Promise.reject(new Error('stopped'));
    await expect(run('debit', id, '1')).rejects.toThrow('stopped');
    expect(await statusOf(id)).toMatchObject({
      status: 'active',
      statusReason: null,
      balanceMicros: 9_000_000,
    });
  });

  it('keeps the account paused until the last of two overlapping debits ends', async () => {
    const id = await newAccount();
    await run('credit', id, '10');
    const waiting: Array<{ go: () => void; stop: () => void }> = [];
    onSettle = () =>
      new Promise<void>((go, stop) => waiting.push({ go, stop: () => stop(new Error('stopped')) }));
    const overlap = async (first: 0 | 1, ends: (w: (typeof waiting)[number]) => void) => {
      waiting.length = 0;
      const runs = [runCli(['debit', id, '1'], ctx).catch(() => 1)];
      await vi.waitFor(() => expect(waiting).toHaveLength(1));
      runs.push(runCli(['debit', id, '1'], ctx).catch(() => 1));
      await vi.waitFor(() => expect(waiting).toHaveLength(2));
      const [firstWaiting, otherWaiting] = first === 0 ? waiting : [...waiting].reverse();
      if (firstWaiting) ends(firstWaiting);
      await runs[first];
      // The other run is still waiting for the API to bill a call: calls must stay paused.
      expect((await statusOf(id))?.status).toBe('flagged');
      otherWaiting?.go();
      await Promise.all(runs);
      expect(await statusOf(id)).toMatchObject({ status: 'active', statusReason: null });
    };
    await overlap(0, (w) => w.go());
    // The later run stopped with Ctrl-C while the earlier one still waits.
    await overlap(1, (w) => w.stop());
    expect((await statusOf(id))?.balanceMicros).toBe(7_000_000);
  });

  it('leaves an account alone that was banned or unbanned while `debit` waited', async () => {
    const id = await newAccount();
    await run('credit', id, '10');
    onSettle = async () => {
      expect((await run('ban', id, '--reason', 'fraud')).code).toBe(0);
    };
    expect(await runCli(['debit', id, '1'], ctx)).toBe(0);
    expect(await statusOf(id)).toMatchObject({ status: 'banned', statusReason: 'fraud' });

    await run('unban', id);
    onSettle = async () => {
      await run('unban', id);
      await run('ban', id, '--reason', 'later');
    };
    expect(await runCli(['debit', id, '1'], ctx)).toBe(0);
    expect(await statusOf(id)).toMatchObject({
      status: 'banned',
      statusReason: 'later',
      balanceMicros: 8_000_000,
    });
  });

  it('asks for --force above $1,000 and never stores an inexact balance', async () => {
    const id = await newAccount();
    for (const command of ['credit', 'debit']) {
      expect(await run(command, id, '1000.01')).toEqual({
        code: 1,
        text: 'That is more than $1,000.00. Check the amount, and add --force if it is right.',
      });
    }
    expect((await run('credit', id, '1000.01', '--force')).text).toBe('Done. New balance $1,000.01.');
    expect((await run('credit', id, '9007199254.740991', '--force')).text).toBe(
      'That balance would be too large to keep exactly, so nothing was changed.',
    );
    expect((await statusOf(id))?.balanceMicros).toBe(1_000_010_000);
  });

  it('says a change may have been made when the database connection drops', async () => {
    const id = await newAccount();
    const lost = new Error('Failed query: commit', {
      cause: new Error('Connection terminated unexpectedly'),
    });
    const before = ctx;
    ctx = { ...ctx, db: { ...ctx.db, transaction: () => Promise.reject(lost) } as unknown as Db };
    try {
      expect(await run('credit', id, '5')).toEqual({
        code: 1,
        text: `The connection to the database failed (Connection terminated unexpectedly), so the change may have been made. Check \`account ${id}\` before you run it again.`,
      });
    } finally {
      ctx = before;
    }
  });

  it('lists flagged accounts', async () => {
    const id = await newAccount();
    expect((await run('flagged')).text).toBe('No flagged accounts.');
    await t.db
      .update(accounts)
      .set({ status: 'flagged', statusReason: 'short_calls' })
      .where(eq(accounts.id, id));
    expect((await run('flagged')).text).toContain(`${id}  short_calls`);
  });

  it('rejects malformed ids and amounts, and unknown accounts', async () => {
    const id = await newAccount();
    await run('credit', id, '1');
    expect((await run('credit', 'not-an-id', '5')).code).toBe(1);
    expect((await run('credit', id, 'five')).text).toBe('"five" is not a USD amount.');
    // A minus sign after "--" must not turn a debit into a credit, or the other way round.
    for (const command of ['credit', 'debit']) {
      expect(await run(command, id, '--', '-5')).toEqual({
        code: 1,
        text: 'Give an amount more than zero, e.g. 5 or 2.50.',
      });
    }
    expect((await statusOf(id))?.balanceMicros).toBe(1_000_000);
    const nobody = '00000000-0000-0000-0000-000000000000';
    expect((await run('ban', nobody)).text).toBe('No such account.');
    expect(await run('credit', nobody, '5')).toEqual({ code: 1, text: 'No such account.' });
    expect(await run('debit', nobody, '5')).toEqual({ code: 1, text: 'No such account.' });
  });

  it('only shows the help when asked for it, whatever the command', async () => {
    const id = await newAccount();
    for (const argv of [
      ['ban', id, '-h'],
      ['debit', id, '5', '--help'],
    ]) {
      const result = await run(...argv);
      expect(result.code).toBe(0);
      expect(result.text).toContain('Usage: cli');
    }
    expect(await statusOf(id)).toMatchObject({ status: 'active', balanceMicros: 0 });
  });
});

describe('reports', () => {
  it('prints stats and exports anonymous daily totals as CSV', async () => {
    expect((await run('stats')).text).toMatch(/^Accounts: \d+/);
    const csv = await run('revenue', '--csv');
    expect(csv.text.split('\n')[0]).toBe('day,provider,kind,amount_usd,count');
    expect(csv.text).toMatch(/\n\d{4}-\d{2}-\d{2},admin,admin_adjust,\d+\.\d{2},\d+$/);
    expect(csv.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/); // no account ids
    expect((await run('revenue', '--from', 'yesterday')).code).toBe(1);
    for (const day of ['2026-02-31', '2025-02-29', '2026-13-01', '0000-01-01']) {
      expect(await run('revenue', '--from', day)).toEqual({ code: 1, text: 'Dates look like 2026-01-31.' });
    }
    expect((await run('revenue', '--from', '2024-02-29', '--to', '2026-12-31')).code).toBe(0);
  });

  it('shows help for unknown commands', async () => {
    expect((await run('nope')).code).toBe(2);
    expect((await run('help')).text).toContain('rates:import');
  });
});
