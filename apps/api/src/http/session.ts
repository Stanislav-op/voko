import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/client.ts';
import { findSession, type Session } from '../modules/auth/sessions.ts';
import { HttpError } from './errors.ts';
import { ONION_HEADER } from './rate-limit.ts';

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
  }
}

/** The `__Host-` prefix makes browsers insist on Secure, Path=/ and no Domain. */
export const SESSION_COOKIE = '__Host-sid';
/**
 * The onion site is plain http, which Tor encrypts end to end. Some browsers (Brave's Tor windows)
 * refuse Secure cookies there, so its cookie isn't Secure. It's only read on the onion site.
 */
export const ONION_SESSION_COOKIE = 'sid';

function cookieFor(request: FastifyRequest) {
  const onion = request.headers[ONION_HEADER] === '1';
  return {
    name: onion ? ONION_SESSION_COOKIE : SESSION_COOKIE,
    options: { path: '/', httpOnly: true, secure: !onion, sameSite: 'strict' } as const,
  };
}

/** The session token this site's cookie carries, if any. */
export function sessionToken(request: FastifyRequest): string | undefined {
  return request.cookies[cookieFor(request).name];
}

export function setSessionCookie(reply: FastifyReply, token: string, ttlDays: number): void {
  const { name, options } = cookieFor(reply.request);
  void reply.setCookie(name, token, { ...options, maxAge: ttlDays * 24 * 60 * 60 });
}

export function clearSessionCookie(reply: FastifyReply): void {
  const { name, options } = cookieFor(reply.request);
  void reply.clearCookie(name, options);
}

/** preHandler that requires a valid session and attaches it to the request. */
export function requireSession(db: Db) {
  return async (request: FastifyRequest): Promise<void> => {
    const token = sessionToken(request);
    const session = token ? await findSession(db, token) : null;
    if (!session) throw new HttpError(401, 'not_logged_in', 'Log in with your passphrase to continue.');
    request.session = session;
  };
}

export function sessionOf(request: FastifyRequest): Session {
  if (!request.session) throw new HttpError(401, 'not_logged_in', 'Log in with your passphrase to continue.');
  return request.session;
}
