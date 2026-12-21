import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { connectDatabase, type Database } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';

export interface TestDatabase extends Database {
  drop(): Promise<void>;
}

/**
 * Creates a fresh, migrated database for one test file and returns a handle to it. Needs
 * TEST_DATABASE_URL pointing at a Postgres server where that user may create databases.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) {
    throw new Error(
      'TEST_DATABASE_URL is not set. Start Postgres with `docker compose -f docker-compose.dev.yml up -d` and set ' +
        'TEST_DATABASE_URL=postgres://dev:dev@127.0.0.1:5432/postgres (see CONTRIBUTING.md).',
    );
  }
  const name = `test_${randomBytes(6).toString('hex')}`;
  const admin = async (run: (client: pg.Client) => Promise<unknown>): Promise<void> => {
    const client = new pg.Client({ connectionString: base });
    await client.connect();
    try {
      await run(client);
    } finally {
      await client.end();
    }
  };
  await admin((client) => client.query(`create database ${name}`));
  const url = new URL(base);
  url.pathname = `/${name}`;
  const database = connectDatabase(url.toString(), 40);
  await runMigrations(database);
  return {
    ...database,
    async drop() {
      await database.pool.end();
      await admin(async (client) => {
        // pool.end() resolves before every socket has closed. Wait for them, so the forced drop
        // doesn't kill a connection that is still shutting down (an uncaught error in pg).
        for (let i = 0; i < 100; i++) {
          const { rows } = await client.query<{ n: number }>(
            'select count(*)::int as n from pg_stat_activity where datname = $1',
            [name],
          );
          if (!rows[0]?.n) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await client.query(`drop database if exists ${name} with (force)`);
      });
    },
  };
}
