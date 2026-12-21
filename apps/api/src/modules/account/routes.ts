import { dailyCap } from '@app/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { Db } from '../../db/client.ts';
import { accounts } from '../../db/schema.ts';
import { HttpError, parseWith } from '../../http/errors.ts';
import { clearSessionCookie, requireSession, sessionOf, sessionToken } from '../../http/session.ts';
import { findSession } from '../auth/sessions.ts';
import type { CallService } from '../calls/service.ts';
import { deleteAccountData } from './accounts.ts';
import { capRules } from './caps.ts';

export function registerAccountRoutes(
  app: FastifyInstance,
  { db, config, calls: callService }: { db: Db; config: Config; calls: CallService },
): void {
  const guard = { preHandler: requireSession(db) };
  const rules = capRules(config);

  const loadAccount = async (accountId: string) => {
    const [account] = await db
      .select({
        id: accounts.id,
        balanceMicros: accounts.balanceMicros,
        status: accounts.status,
        createdAt: accounts.createdAt,
        firstTopupAt: accounts.firstTopupAt,
        lastCardTopupAt: accounts.lastCardTopupAt,
      })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    return account ? { ...account, dailyCap: dailyCap(account, rules) } : null;
  };

  app.get('/api/account', guard, async (request) => {
    const account = await loadAccount(sessionOf(request).accountId);
    if (!account) throw new HttpError(401, 'not_logged_in', 'Log in with your passphrase to continue.');
    return account;
  });

  // For the web app's start-up check: 200 either way, so logged-out visitors see no errors.
  app.get('/api/me', async (request) => {
    const token = sessionToken(request);
    const session = token ? await findSession(db, token) : null;
    return { account: session ? await loadAccount(session.accountId) : null };
  });

  app.delete('/api/account', guard, async (request, reply) => {
    parseWith(z.object({ confirm: z.literal(true) }), request.body);
    const accountId = sessionOf(request).accountId;
    await callService.endAllFor(accountId);
    await deleteAccountData(db, accountId);
    // Again: a call started while the account was being deleted is never billed, so it must end.
    await callService.endAllFor(accountId);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });
}
