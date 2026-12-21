import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { scrub } from '../logger.ts';
import * as schema from './schema.ts';

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Executor = Db | Tx;

export interface Database {
  db: Db;
  pool: pg.Pool;
}

/** `statementTimeoutMs` makes a stuck database fail fast. */
export function connectDatabase(url: string, max = 10, statementTimeoutMs = 0): Database {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    connectionTimeoutMillis: 5000,
    // Set at login, so they win over anything saved on the role: dates read the same everywhere,
    // and a failing statement's values are never written to the database's log.
    options: `-c DateStyle=ISO -c TimeZone=UTC -c log_parameter_max_length_on_error=0 -c statement_timeout=${statementTimeoutMs}`,
  });
  // Without a listener a dropped connection would crash Node and lose every live call. The pool
  // listens only on idle connections, so ones in use get their own.
  const lost = (err: Error): void => {
    console.error(scrub(`Database connection lost: ${err.message}`));
  };
  pool.on('error', lost);
  pool.on('connect', (client) => client.on('error', lost));
  return { db: drizzle(pool, { schema }), pool };
}
