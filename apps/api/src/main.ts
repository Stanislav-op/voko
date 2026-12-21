import { buildApp } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { connectDatabase } from './db/client.ts';
import { extraRights } from './db/role.ts';
import { errorText } from './logger.ts';
import { startJobs } from './jobs/scheduler.ts';
import { verifyPepper } from './modules/auth/pepper.ts';
import { loadNumberLists } from './modules/rates/lists.ts';
import { telephonyProvider } from './providers/telephony/index.ts';

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

// Fail fast: a broken blocked-prefix or emergency list must stop the boot, not allow calls.
const lists = loadNumberLists(config);

// Migrations run before this, as another login (src/db/migrate.ts).
// A request waits at most this long for the database, then fails instead of hanging.
const database = connectDatabase(config.DATABASE_URL, 10, 10_000);
try {
  // In production the API's login may only read and write rows.
  const rights = config.NODE_ENV === 'production' ? await extraRights(database.db) : [];
  if (rights.length) {
    throw new Error(
      `The API's database login ${rights.join(', ')}. Give the API a login that can only read and write rows, and run migrations with another (see docker-compose.yml).`,
    );
  }
  await verifyPepper(database.db, config.SERVER_PEPPER);
} catch (err) {
  console.error(errorText(err));
  await database.pool.end();
  process.exit(1);
}

// Every browser gets a carrier login: refuse to start if one could place calls itself.
const telephony = telephonyProvider(config);
if (telephony) {
  const problems = await telephony
    .checkSetup()
    .catch((err: unknown) => [`Could not check the Telnyx setup: ${errorText(err)}`]);
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    await database.pool.end();
    process.exit(1);
  }
}

const app = await buildApp({ config, db: database.db, lists, telephony }).catch(async (err: unknown) => {
  console.error(`Could not start: ${errorText(err)}`);
  await database.pool.end();
  process.exit(1);
});
await app.listen({ host: config.API_HOST, port: config.API_PORT });
for (const problem of await app.calls.ratesProblems()) app.log[problem.level](problem.message);
const stopJobs = startJobs(database.db, app.log, app.calls, app.payments, {
  check: app.vpn,
  lists: config.VPN_LISTS.length,
});

let stopping = false;
const shutdown = (code: number): void => {
  if (stopping) return;
  stopping = true;
  stopJobs();
  // Live calls exist only in memory: end and bill them before the process goes.
  app.calls
    .shutdown()
    .then(() => app.close())
    .then(() => database.pool.end())
    .then(
      () => process.exit(code),
      () => process.exit(1),
    );
};
process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));
// Through the scrubbing logger rather than Node's raw report, then the same orderly stop.
const crash = (err: unknown): void => {
  app.log.fatal({ err }, 'unexpected error; stopping');
  shutdown(1);
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
