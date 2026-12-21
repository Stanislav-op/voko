import { and, eq, gt, lt } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import type { Executor } from '../../db/client.ts';
import { sessions } from '../../db/schema.ts';

export interface Session {
  accountId: string;
  tokenHash: Buffer;
}

const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest();

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Creates a session and returns its token. Only the token's SHA-256 is stored, with the day it
 * expires: midnight UTC at least `ttlDays` from now, so the time of the login isn't kept.
 */
export async function createSession(executor: Executor, accountId: string, ttlDays: number): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await executor.insert(sessions).values({
    tokenHash: hashToken(token),
    accountId,
    expiresAt: new Date((Math.floor(Date.now() / DAY_MS) + ttlDays + 1) * DAY_MS),
  });
  return token;
}

export async function findSession(executor: Executor, token: string): Promise<Session | null> {
  if (!/^[\w-]{43}$/.test(token)) return null;
  const tokenHash = hashToken(token);
  const [row] = await executor
    .select({ accountId: sessions.accountId })
    .from(sessions)
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())));
  return row ? { accountId: row.accountId, tokenHash } : null;
}

export async function deleteSession(executor: Executor, tokenHash: Buffer): Promise<void> {
  await executor.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

/** "Log out everywhere": removes every session of the account. */
export async function deleteAccountSessions(executor: Executor, accountId: string): Promise<number> {
  const deleted = await executor
    .delete(sessions)
    .where(eq(sessions.accountId, accountId))
    .returning({ id: sessions.accountId });
  return deleted.length;
}

export async function purgeExpiredSessions(executor: Executor): Promise<number> {
  const deleted = await executor
    .delete(sessions)
    .where(lt(sessions.expiresAt, new Date()))
    .returning({ id: sessions.accountId });
  return deleted.length;
}
