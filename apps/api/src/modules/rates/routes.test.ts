import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTestApp } from '../../../test/app.ts';
import { createTestDatabase, type TestDatabase } from '../../../test/db.ts';
import { parseRateDeck } from './deck.ts';
import { replaceRates } from './rates.ts';

let t: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  t = await createTestDatabase();
  await replaceRates(
    t.db,
    parseRateDeck('44,United Kingdom,0.004\n447,UK Mobile,0.02,1,1\n449,UK Premium,0.9\n33,France,0.006\n')
      .rows,
    [],
  );
  ({ app } = await buildTestApp(t.db, { config: { OPERATOR_NAME: 'Example Calls Ltd' } }));
});

afterAll(async () => {
  await app.close();
  await t.drop();
});

describe('public endpoints', () => {
  it('serve site settings with placeholders for unset operator fields', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/config' });
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    expect(response.json()).toMatchObject({
      operator: {
        name: 'Example Calls Ltd',
        contact: null,
        jurisdiction: null,
        hosting: null,
        refunds: null,
        liabilityPeriod: null,
        updated: null,
      },
      sourceUrl: null,
      onionUrl: null,
      billing: { minSecs: 60, incrementSecs: 60 },
      calls: { enabled: false },
    });
    const { calls } = response.json<{ calls: { emergencyNumbers: string[] } }>();
    expect(calls.emergencyNumbers).toEqual(expect.arrayContaining(['112', '911', '999']));
  });

  it('name the web and onion sites, if there are some', async () => {
    const { app: withOnion } = await buildTestApp(t.db, {
      config: { PUBLIC_ORIGINS: 'https://example.org,http://abcdefg.onion' },
    });
    const response = await withOnion.inject({ method: 'GET', url: '/api/config' });
    expect(response.json()).toMatchObject({
      webUrl: 'https://example.org',
      onionUrl: 'http://abcdefg.onion',
    });
    await withOnion.close();
  });

  it('serve the rate card with sell prices, without blocked destinations', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/rates?country=gb' });
    expect(response.json()).toEqual({
      country: 'GB',
      rates: [
        {
          prefix: '44',
          description: 'United Kingdom',
          priceMicrosPerMin: 20_000,
          minSecs: 60,
          incrementSecs: 60,
        },
        { prefix: '447', description: 'UK Mobile', priceMicrosPerMin: 39_000, minSecs: 1, incrementSecs: 1 },
      ],
    });
    expect((await app.inject({ method: 'GET', url: '/api/rates?country=GBR' })).statusCode).toBe(400);
  });

  it('summarize price ranges per country', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/rates/countries' });
    const countries = response.json<{ countries: unknown[] }>().countries;
    // The blocked UK premium range (449, $0.90) doesn't inflate the UK maximum.
    expect(countries).toContainEqual({
      country: 'GB',
      minPriceMicrosPerMin: 20_000,
      maxPriceMicrosPerMin: 39_000,
      from: [],
    });
    expect(countries).toContainEqual({
      country: 'FR',
      minPriceMicrosPerMin: 20_000,
      maxPriceMicrosPerMin: 20_000,
      from: [],
    });
    // Worked out once and shared: many requests don't each read the whole rate table.
    const again = await Promise.all(
      Array.from({ length: 5 }, () => app.inject({ method: 'GET', url: '/api/rates/countries' })),
    );
    for (const r of again) expect(r.json()).toEqual(response.json());
  });

  it('keep personal endpoints uncached', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/account' })).headers['cache-control']).toBe(
      'no-store',
    );
  });

  it('answer a malformed URL without echoing it', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/topups/%c0%ae%3Cscript%3E' });
    expect(response.statusCode).toBe(400);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).not.toContain('script');
    expect(response.json()).toEqual({ error: { code: 'bad_request', message: 'Bad request' } });
  });
});
