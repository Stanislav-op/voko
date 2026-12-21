import type { FastifyBaseLogger } from 'fastify';

/**
 * Says, at most once a minute, that a provider refused to trust our time: its webhooks are only
 * accepted within 5 minutes of our clock, and every refused one is lost.
 */
export function clockWarning(provider: string, now: () => number = Date.now) {
  let last = Number.NEGATIVE_INFINITY;
  return (log: FastifyBaseLogger, offsetSecs: number): void => {
    if (now() - last < 60_000) return;
    last = now();
    log.warn(
      { provider, offsetSecs },
      'a correctly signed webhook was refused for its time: check the server clock (turn on time sync)',
    );
  };
}
