import { eq } from 'drizzle-orm';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db } from '../../db/client.ts';
import { accounts, appMeta } from '../../db/schema.ts';

const KEY = 'pepper_fingerprint';

export class PepperMismatchError extends Error {
  override name = 'PepperMismatchError';
}

const fingerprint = (pepper: Buffer): string =>
  createHmac('sha256', pepper).update('pepper-check').digest('hex');

/**
 * Makes sure SERVER_PEPPER is the one this database was created with. A different pepper would
 * silently lock every user out of their account, so starting with one is refused.
 */
export async function verifyPepper(db: Db, pepper: Buffer): Promise<void> {
  const expected = fingerprint(pepper);
  // Only a new database takes the pepper it is given; one with accounts but no record is refused.
  const [anyAccount] = await db.select({ id: accounts.id }).from(accounts).limit(1);
  if (!anyAccount) await db.insert(appMeta).values({ key: KEY, value: expected }).onConflictDoNothing();
  const [row] = await db.select({ value: appMeta.value }).from(appMeta).where(eq(appMeta.key, KEY));
  const stored = Buffer.from(row?.value ?? '', 'hex');
  if (stored.length !== 32 || !timingSafeEqual(stored, Buffer.from(expected, 'hex'))) {
    throw new PepperMismatchError(
      'SERVER_PEPPER does not match this database. Every account would be locked out, so the server will not start. ' +
        'Restore the pepper this database was created with (see the backup section of SELF_HOSTING.md).',
    );
  }
}
