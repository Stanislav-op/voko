import { parseDialInput, matchPrefix } from '@app/shared/phone';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testConfig } from '../../../test/config.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { parseRateDeck } from './deck.ts';
import { loadNumberLists } from './lists.ts';
import {
  countryRanges,
  findRates,
  priceRate,
  rateTable,
  ratesForCountry,
  replaceRates,
  staleDays,
  STALE_DAYS,
} from './rates.ts';

describe('parseRateDeck', () => {
  it('reads the documented three columns without a header', () => {
    const { rows, errors } = parseRateDeck(
      '44,United Kingdom - Fixed,0.0040\n447,United Kingdom - Mobile,0.0090\n',
    );
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      {
        prefix: '44',
        description: 'United Kingdom - Fixed',
        country: 'GB',
        costMicrosPerMin: 4_000,
        minSecs: null,
        incrementSecs: null,
      },
      {
        prefix: '447',
        description: 'United Kingdom - Mobile',
        country: 'GB',
        costMicrosPerMin: 9_000,
        minSecs: null,
        incrementSecs: null,
      },
    ]);
  });

  it('maps common header names, quoted fields, increments and a BOM', () => {
    const csv =
      '﻿Dial Code,Destination,Rate per minute,Billing increment\n"+1876","Jamaica, Mobile",$0.1234567,60/60\n';
    const { rows, errors } = parseRateDeck(csv);
    expect(errors).toEqual([]);
    expect(rows[0]).toEqual({
      prefix: '1876',
      description: 'Jamaica, Mobile',
      country: 'JM',
      costMicrosPerMin: 123_457, // rounded up, never down
      minSecs: 60,
      incrementSecs: 60,
    });
  });

  it('reports every bad line instead of importing a partial deck', () => {
    const { errors } = parseRateDeck('0044,UK,0.01\n44,UK,abc\n45,,0.01\n33,France,0.01,0\n');
    expect(errors).toEqual([
      'Line 1: prefix "0044" must be 1-15 digits of an E.164 number (like 44, not 0044)',
      'Line 2: cost "abc" is not a USD amount',
      'Line 3: description is empty',
      'Line 4: minimum must be a positive whole number of seconds',
    ]);
  });

  it('expands X wildcards into every digit', () => {
    const { rows, errors } = parseRateDeck('1XXX311,US 311 services,0.05\n1XXXXX9999,Too wide,0.01\n');
    expect(errors).toEqual(['Line 2: prefix "1XXXXX9999" has too many X wildcards']);
    expect(rows).toHaveLength(1000);
    expect(rows.map((r) => r.prefix)).toEqual(expect.arrayContaining(['1000311', '1212311', '1999311']));
  });

  it('keeps the higher cost when a prefix appears twice', () => {
    const { rows, errors } = parseRateDeck('44,UK,0.01\n44,UK dearer,0.03\n44,UK cheaper,0.02\n');
    expect(errors).toEqual([]);
    expect(rows.map((r) => [r.prefix, r.description, r.costMicrosPerMin])).toEqual([
      ['44', 'UK dearer', 30_000],
    ]);
  });

  describe("Telnyx's deck", () => {
    const deck = [
      'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate,Price Per Call,Exact Match',
      'GB,"United Kingdom",,44,"Trunking Outbound Minute - United Kingdom",60,60,0.0045,,',
      'GB,"United Kingdom",,447,"Trunking Outbound Minute - United Kingdom - Mobile",60,60,0.02,,',
      'GB,"United Kingdom","244,7,4475090",44,"Trunking Outbound Minute - United Kingdom",60,60,0.4601,,',
      'FR,"France","44,1",33,"Trunking Outbound Minute - France",60,60,0.30,,',
      'FR,"France",,33,"Trunking Outbound Minute - France",60,60,0.01,,',
      'JM,"Jamaica",,"1876,1658","Trunking Outbound Minute - Jamaica",1,1,0.12,0.05,',
    ].join('\n');
    const summary = (rows: ReturnType<typeof parseRateDeck>['rows']) =>
      rows.map((r) => [r.prefix, r.description, r.costMicrosPerMin, r.minSecs, r.incrementSecs]);

    it('reads its columns and applies only the rows for our caller numbers', () => {
      const { rows, errors, skipped } = parseRateDeck(deck, ['441632960000']);
      expect(errors).toEqual([]);
      expect(skipped).toBe(1);
      expect(summary(rows)).toEqual([
        ['44', 'United Kingdom', 4_500, 60, 60],
        ['447', 'United Kingdom - Mobile', 20_000, 60, 60],
        ['33', 'France', 300_000, 60, 60], // our UK number is priced higher into France
        ['1876', 'Jamaica', 170_000, 60, 1], // per-call fee added, and at least a minute billed
        ['1658', 'Jamaica', 170_000, 60, 1],
      ]);
    });

    it("uses our numbers' price even when the general one is higher", () => {
      const { rows } = parseRateDeck(
        [
          'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate',
          'ES,"Spain",,34,"Spain",60,60,0.4001',
          'ES,"Spain","33",34,"Spain",60,60,0.0118',
        ].join('\n'),
        ['33140000000'],
      );
      expect(rows.map((r) => r.costMicrosPerMin)).toEqual([11_800]);
    });

    it("uses the carrier's local price for calls within our numbers' own country", () => {
      const local = [
        'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate',
        'GB,"United Kingdom",,447,"United Kingdom - Mobile",60,60,0.0201',
        'GB,"United Kingdom",local,4476,"United Kingdom - Paging - Local",60,60,0.55',
        'FR,"France",local,33,"France - Local",60,60,0.02',
      ].join('\n');
      const fromUk = parseRateDeck(local, ['442079460000']);
      expect(fromUk.rows.map((r) => [r.prefix, r.costMicrosPerMin])).toEqual([
        ['447', 20_100],
        ['4476', 550_000],
      ]);
      expect(fromUk.skipped).toBe(1);
      expect(parseRateDeck(local, ['12025550199']).rows.map((r) => r.prefix)).toEqual(['447']);
    });

    it('skips rows priced by the caller when no caller number is set', () => {
      const { rows, skipped } = parseRateDeck(deck);
      expect(skipped).toBe(2);
      expect(rows.find((r) => r.prefix === '33')?.costMicrosPerMin).toBe(10_000);
    });
  });

  it('explains a header it does not understand', () => {
    expect(parseRateDeck('foo,bar,baz\n1,2,3\n').errors[0]).toMatch(/No prefix column/);
  });

  it('refuses rows with more columns than the header, like a price with a decimal comma', () => {
    expect(parseRateDeck('prefix,description,rate\n53,Cuba,0,725\n').errors).toEqual([
      'Line 2: 4 columns where there should be 3; write decimals with a dot',
    ]);
    const telnyx = [
      'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate,Price Per Call,Exact Match',
      'CU,Cuba,,53,Cuba,60,60,0,725,,',
    ].join('\n');
    expect(parseRateDeck(telnyx).errors).toEqual([
      'Line 2: 11 columns where there should be 10; write decimals with a dot',
    ]);
    expect(parseRateDeck('53,Cuba,0,725,60,60\n').errors).toHaveLength(1);
  });

  it('splits prefix lists on commas and semicolons only', () => {
    const { rows, errors } = parseRateDeck('"44, 33;49",Somewhere,0.01\n"44 20",UK London,0.0043\n');
    expect(errors).toEqual([
      'Line 2: prefix "44 20" must be 1-15 digits of an E.164 number (like 44, not 0044)',
    ]);
    expect(rows.map((r) => r.prefix)).toEqual(['44', '33', '49']);
    const origins = parseRateDeck(
      'Destination Prefixes,Description,Rate,Origination Prefixes\n33,France,0.3,"44 1"\n',
      ['441632960000'],
    );
    expect(origins.errors).toEqual([
      'Line 2: origination prefixes "44 1" must be numbers separated by commas',
    ]);
  });

  describe('callers priced differently', () => {
    const H = 'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate';
    const A = '441632960000';
    const B = '447452012345'; // in a range Telnyx prices higher
    const deck = [
      H,
      'GB,UK,,44,UK,60,60,0.0043',
      'GB,UK,"4474520",447,UK Mobile from B,60,60,0.835',
      'GB,UK,"441632",4479,UK Mobile 79 from A,60,60,0.03',
    ].join('\n');
    const costs = (rows: ReturnType<typeof parseRateDeck>['rows']) =>
      Object.fromEntries(rows.map((r) => [r.prefix, r.costMicrosPerMin]));

    it('prices each number by its own longest match, then keeps the highest per prefix', () => {
      expect(costs(parseRateDeck(deck, [A]).rows)).toEqual({ '44': 4_300, '4479': 30_000 });
      expect(costs(parseRateDeck(deck, [B]).rows)).toEqual({ '44': 4_300, '447': 835_000 });
      // +4479… from B costs $0.835 (its 447 row), so A's longer, cheaper row must not win.
      expect(costs(parseRateDeck(deck, [A, B]).rows)).toEqual({
        '44': 4_300,
        '447': 835_000,
        '4479': 835_000,
      });
    });

    it('takes the dearer price when a longer general row beats the caller’s own', () => {
      const local = [
        H,
        'GB,UK,local,447,UK Mobile Other - Local,60,60,0.30',
        'GB,UK,,447924,UK Mobile Truphone,60,60,0.0176',
      ].join('\n');
      expect(costs(parseRateDeck(local, [A]).rows)).toEqual({ '447': 300_000, '447924': 300_000 });
      expect(costs(parseRateDeck(local).rows)).toEqual({ '447924': 17_600 });
    });
  });

  describe('Exact Match rows', () => {
    const H =
      'ISO,Country,Origination Prefixes,Destination Prefixes,Description,Interval 1,Interval N,Rate,Price Per Call,Exact Match';

    it('apply to one whole number, never to the numbers a short code starts', () => {
      const { rows, errors } = parseRateDeck(
        [
          H,
          'GB,UK,,44,UK,60,60,0.0043,,',
          'GB,UK,,44118118,UK - NGCS SC070,60,60,8.5418,4.6202,YES',
          'GB,UK,,442071234567,UK - One number,60,60,0.50,,YES',
          'GB,UK,,4420,UK - London,60,60,0.01,,',
          'GB,UK,,442071234568,UK - Cheap number,60,60,0.001,,YES',
        ].join('\n'),
      );
      expect(errors).toEqual([]);
      // The short code can't be dialed, so Reading numbers (+44 118 118 …) keep the UK price.
      expect(rows.map((r) => [r.prefix, r.costMicrosPerMin])).toEqual([
        ['44', 4_300],
        ['4420', 10_000],
        ['442071234567', 500_000],
        // Cheaper than the London row: a longer number starting with it costs the London price.
        ['442071234568', 10_000],
      ]);
    });

    it('refuses values other than YES or empty', () => {
      expect(parseRateDeck(`${H}\nGB,UK,,44,UK,60,60,0.0043,,maybe`).errors).toEqual([
        'Line 2: exact match "maybe" should be YES or empty',
      ]);
    });
  });
});

describe('rate lookup and pricing', () => {
  let t: TestDatabase;
  const config = testConfig();

  beforeAll(async () => {
    t = await createTestDatabase();
    const { rows } = parseRateDeck(
      [
        '1,USA & Canada,0.0050',
        '1876,Jamaica,0.1200,60,60',
        '44,United Kingdom,0.0040',
        '447,United Kingdom Mobile,0.0090,1,1',
        '4474,United Kingdom Mobile (Vodafone),0.0080',
        '33,France,0.0060',
      ].join('\n'),
    );
    await replaceRates(t.db, rows, []);
  });

  afterAll(async () => {
    await t.drop();
  });

  const findRate = async (digits: string, origin = '') => (await findRates(t.db, digits)).get(origin) ?? null;

  it('uses the longest matching prefix', async () => {
    expect((await findRate('447400123456'))?.prefix).toBe('4474');
    expect((await findRate('447911123456'))?.prefix).toBe('447');
    expect((await findRate('442071234567'))?.prefix).toBe('44');
    expect((await findRate('18765550123'))?.prefix).toBe('1876');
    expect((await findRate('12125550100'))?.prefix).toBe('1');
    expect(await findRate('4915112345678')).toBeNull();
  });

  it('prices with markup, fixed cost and the minimum, and carries increments', async () => {
    const jamaica = await findRate('18765550123');
    const us = await findRate('12125550100');
    const ukMobile = await findRate('447911123456');
    if (!jamaica || !us || !ukMobile) throw new Error('missing rates');
    // (0.12 + 0.006) × 1.5 = 0.189
    expect(priceRate(jamaica, config)).toMatchObject({
      priceMicrosPerMin: 189_000,
      increments: { minSecs: 60, incrementSecs: 60 },
    });
    // (0.005 + 0.006) × 1.5 = 0.0165, below the 0.02 minimum
    expect(priceRate(us, config)).toMatchObject({
      priceMicrosPerMin: 20_000,
      increments: { minSecs: 60, incrementSecs: 60 },
    });
    // per-prefix carrier increments win over the defaults
    expect(priceRate(ukMobile, config).increments).toEqual({ minSecs: 1, incrementSecs: 1 });
    // By default prices round up to whole cents: 0.189 → 0.19.
    expect(priceRate(jamaica, testConfig({ PRICE_STEP_USD: '0.01' })).priceMicrosPerMin).toBe(190_000);
  });

  it('groups rates by country for the rates page', async () => {
    expect((await ratesForCountry(t.db, 'GB')).map((r) => r.prefix)).toEqual(['44', '447', '4474']);
    expect(await countryRanges(t.db)).toContainEqual(
      expect.objectContaining({ country: 'GB', minCost: 4_000, maxCost: 9_000 }),
    );
  });

  it('keeps a price per country we call from, with the numbers it was priced for', async () => {
    const { rows } = parseRateDeck('44,United Kingdom,0.0040\n447,United Kingdom Mobile,0.0090\n');
    const mobile = rows[1];
    if (!mobile) throw new Error('missing row');
    await replaceRates(
      t.db,
      [
        ...rows,
        { ...mobile, origin: 'US', costMicrosPerMin: 200_000 },
        { ...mobile, origin: 'GB', costMicrosPerMin: 3_000 },
      ],
      ['+442079460000', '+12025550199'],
    );
    const found = await findRates(t.db, '447911123456');
    expect([...found].map(([origin, r]) => [origin, r.costMicrosPerMin]).sort()).toEqual([
      ['', 9_000],
      ['GB', 3_000],
      ['US', 200_000],
    ]);
    expect((await findRate('447911123456', 'US'))?.costMicrosPerMin).toBe(200_000);
    expect(await findRate('447911123456', 'FR')).toBeNull();
    const table = await rateTable(t.db);
    expect(table).toMatchObject({ rows: 4, origins: new Set(['', 'GB', 'US']) });
    expect(table.callerNumbers).toEqual(new Set(['+12025550199', '+442079460000']));
    // The rates page shows the cheapest.
    expect((await ratesForCountry(t.db, 'GB')).map((r) => [r.prefix, r.costMicrosPerMin])).toEqual([
      ['44', 4_000],
      ['447', 3_000],
    ]);
  });

  it('gives each country’s price range from each country we call from', async () => {
    const { rows } = parseRateDeck('44,United Kingdom,0.0040\n447,United Kingdom Mobile,0.0090\n');
    const from = (origin: string, mobileCost: number) =>
      rows.map((r) => ({ ...r, origin, ...(r.prefix === '447' ? { costMicrosPerMin: mobileCost } : {}) }));
    await replaceRates(t.db, [...from('GB', 3_000), ...from('US', 200_000)], []);
    expect((await countryRanges(t.db)).find((c) => c.country === 'GB')).toEqual({
      country: 'GB',
      minCost: 3_000,
      maxCost: 4_000,
      origins: [
        { origin: 'GB', minCost: 3_000, maxCost: 4_000 },
        { origin: 'US', minCost: 4_000, maxCost: 200_000 },
      ],
    });
    // Above the cost cap a destination isn't offered.
    expect((await countryRanges(t.db, [], 100_000)).find((c) => c.country === 'GB')?.origins).toEqual([
      { origin: 'GB', minCost: 3_000, maxCost: 4_000 },
      { origin: 'US', minCost: 4_000, maxCost: 4_000 },
    ]);
  });

  it('replaces the whole table on re-import', async () => {
    const { rows } = parseRateDeck('49,Germany,0.0030\n');
    await replaceRates(t.db, rows, []);
    expect(await findRate('447400123456')).toBeNull();
    expect((await findRate('4930123456'))?.prefix).toBe('49');
    expect((await rateTable(t.db)).callerNumbers).toEqual(new Set());
  });

  it('says when the rates are old', async () => {
    const table = await rateTable(t.db);
    expect(table.importedAt).toBeInstanceOf(Date);
    const day = 86_400_000;
    const at = table.importedAt?.getTime() ?? 0;
    expect(staleDays(table, at + STALE_DAYS * day)).toBeNull();
    expect(staleDays(table, at + (STALE_DAYS + 2) * day)).toBe(STALE_DAYS + 2);
  });
});

describe('shipped number lists', () => {
  const { blocked, emergency } = loadNumberLists(testConfig());

  it('block premium-rate, satellite and high-risk destinations', () => {
    expect(matchPrefix('19005550100', blocked)).toBe('1900');
    expect(matchPrefix('449098765432', blocked)).toBe('449');
    expect(matchPrefix('881612345678', blocked)).toBe('881');
    expect(matchPrefix('6741234567', blocked)).toBe('674');
    expect(matchPrefix('878101234567890', blocked)).toBe('878');
    expect(matchPrefix('447400123456', blocked)).toBeNull();
    expect(matchPrefix('12125550100', blocked)).toBeNull();
  });

  it('refuse emergency numbers in every common form', () => {
    for (const [input, country] of [
      ['999', 'GB'],
      ['112', 'DE'],
      ['+1 911', undefined],
      ['000', 'AU'],
      ['+44 999', undefined],
      ['15', 'FR'],
      ['144', 'CH'],
      ['1-911', 'US'],
      ['*67 911', 'US'],
    ] as const) {
      expect(parseDialInput(input, country, emergency), input).toEqual({ ok: false, reason: 'emergency' });
    }
  });

  it('refuse to load an empty emergency list', () => {
    expect(() =>
      loadNumberLists({ BLOCKED_PREFIXES_FILE: '/dev/null', EMERGENCY_NUMBERS_FILE: '/dev/null' }),
    ).toThrow(/empty/);
  });

  it('add a private .local.txt list next to the blocked list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lists-'));
    writeFileSync(join(dir, 'blocked.txt'), '1900\n');
    writeFileSync(join(dir, 'blocked.local.txt'), '447700900123 # harassed\n');
    const lists = loadNumberLists({
      BLOCKED_PREFIXES_FILE: join(dir, 'blocked.txt'),
      EMERGENCY_NUMBERS_FILE: testConfig().EMERGENCY_NUMBERS_FILE,
    });
    expect([...lists.blocked].sort()).toEqual(['1900', '447700900123']);
  });
});
