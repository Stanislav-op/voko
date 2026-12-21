import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../test/db.ts';
import { connectDatabase, type Database } from './client.ts';
import { extraRights } from './role.ts';

let t: TestDatabase;
const role = `test_api_${randomBytes(4).toString('hex')}`;
const password = randomBytes(12).toString('hex');
let asApi: Database;

beforeAll(async () => {
  t = await createTestDatabase();
  await t.pool.query(`create role ${role} login password '${password}'`);
  await t.pool.query(`grant select, insert, update, delete on all tables in schema public to ${role}`);
  const url = new URL(process.env.TEST_DATABASE_URL ?? '');
  const name = (await t.pool.query<{ db: string }>('select current_database() as db')).rows[0]?.db ?? '';
  Object.assign(url, { username: role, password, pathname: `/${name}` });
  asApi = connectDatabase(url.toString(), 2);
});

afterAll(async () => {
  await asApi.pool.end();
  await t.drop();
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`drop role if exists ${role}`);
  await admin.end();
});

describe('the API’s database login', () => {
  it('names every right beyond reading and writing rows', async () => {
    // The test login created the tables and is usually a superuser too.
    expect(await extraRights(t.db)).toContain('owns tables');
  });

  it('finds none for a login that can only read and write rows, which can’t add a trigger', async () => {
    expect(await extraRights(asApi.db)).toEqual([]);
    await expect(asApi.pool.query('select count(*) from accounts')).resolves.toBeDefined();
    await expect(
      asApi.pool.query(
        'create function pg_temp.f() returns trigger language plpgsql as $$ begin return new; end $$',
      ),
    ).resolves.toBeDefined();
    await expect(
      asApi.pool.query(
        'create trigger copy after insert on sessions for each row execute function pg_temp.f()',
      ),
    ).rejects.toThrow(/permission denied|must be owner/);
    await expect(asApi.pool.query('create table public.copy (x int)')).rejects.toThrow(/permission denied/);
  });

  it('catches a login that may create schemas, which would shadow the real tables', async () => {
    const name = (await t.pool.query<{ db: string }>('select current_database() as db')).rows[0]?.db ?? '';
    await t.pool.query(`grant create on database ${name} to ${role}`);
    try {
      expect(await extraRights(asApi.db)).toEqual(['can create schemas or objects in them']);
    } finally {
      await t.pool.query(`revoke create on database ${name} from ${role}`);
    }
  });

  it('catches saved session settings, role memberships and table rights', async () => {
    const cases: [string, string, string][] = [
      [
        `alter role ${role} set datestyle = 'SQL, DMY'`,
        `alter role ${role} reset all`,
        'saved session settings',
      ],
      [`grant pg_read_all_data to ${role}`, `revoke pg_read_all_data from ${role}`, 'member of another role'],
      [`grant truncate on sessions to ${role}`, `revoke truncate on sessions from ${role}`, 'truncate'],
      [`alter role ${role} createrole`, `alter role ${role} nocreaterole`, 'create roles'],
    ];
    for (const [grant, revoke, named] of cases) {
      await t.pool.query(grant);
      try {
        expect((await extraRights(asApi.db)).join()).toContain(named);
      } finally {
        await t.pool.query(revoke);
      }
    }
    expect(await extraRights(asApi.db)).toEqual([]);
  });

  it('reads dates the same whatever is saved on the role', async () => {
    await t.pool.query(`alter role ${role} set datestyle = 'SQL, DMY'`);
    const fresh = connectDatabase(asApi.pool.options.connectionString ?? '', 1);
    try {
      const { rows } = await fresh.pool.query<{ d: string }>(`select '2026-11-25'::date::text as d`);
      expect(rows[0]?.d).toBe('2026-11-25');
    } finally {
      await fresh.pool.end();
      await t.pool.query(`alter role ${role} reset all`);
    }
  });
});
