import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import { connectDatabase, type Database } from './client.ts';

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));
const LOCK_KEY = 861_204_117; // arbitrary, shared by every process that migrates this database

/** Applies pending migrations. An advisory lock keeps two processes from migrating at once. */
export async function runMigrations({ db, pool }: Database): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    await migrate(db, { migrationsFolder: MIGRATIONS });
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

/** Waits up to 30 s for a database that is still starting (after a reboot, or `docker compose up`). */
async function reachable({ pool }: Database, where: string): Promise<boolean> {
  for (let second = 0; second <= 30; second += 1) {
    try {
      await pool.query('select 1');
      return true;
    } catch (err) {
      if (second === 30) {
        console.error(
          `Can't reach the database at ${where} (${(err as Error).message}). Is it running? For development: docker compose -f docker-compose.dev.yml up -d`,
        );
      } else {
        if (second === 0) console.log(`Waiting for the database at ${where}…`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
  return false;
}

// `node src/db/migrate.ts`, before the API starts, with a login that may change the schema. The
// API's own login can only read and write rows.
if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('Set DATABASE_URL to the login that owns the tables.');
    process.exit(1);
  }
  // Node's own report of a bad URL would print it, password and all.
  const host = URL.parse(url)?.host;
  if (!host) {
    console.error('DATABASE_URL is not a valid URL (percent-encode special characters in the password).');
    process.exit(1);
  }
  // Two connections: one holds the lock while the other migrates.
  const database = connectDatabase(url, 2);
  try {
    if (await reachable(database, host)) {
      await runMigrations(database);
      console.log('The database is up to date.');
    } else {
      process.exitCode = 1;
    }
  } finally {
    await database.pool.end();
  }
}
