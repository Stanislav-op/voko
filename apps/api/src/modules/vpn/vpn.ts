import type { FastifyInstance } from 'fastify';
import { BlockList, isIP } from 'node:net';
import type { Db } from '../../db/client.ts';
import { ONION_HEADER } from '../../http/rate-limit.ts';
import { requireSession } from '../../http/session.ts';

const RANGE = /^([0-9a-f:.]+)(?:\/(\d{1,3}))?$/i;
const MAX_LIST_CHARS = 20_000_000;

/** A valid address or CIDR range, or null. Ranges wider than /8 (IPv4) or /16 (IPv6) are ignored. */
function toRange(text: string): { address: string; prefix: number; type: 'ipv4' | 'ipv6' } | null {
  const match = RANGE.exec(text.trim());
  if (!match?.[1]) return null;
  const version = isIP(match[1]);
  if (!version) return null;
  const max = version === 4 ? 32 : 128;
  const prefix = match[2] === undefined ? max : Number(match[2]);
  if (prefix > max || prefix < (version === 4 ? 8 : 16)) return null;
  return { address: match[1], prefix, type: version === 4 ? 'ipv4' : 'ipv6' };
}

/**
 * Every address or range in a list: one per line (text after # or ; is a comment), or any string
 * value in a JSON document, such as a VPN provider's server list.
 */
export function parseRanges(text: string): string[] {
  const found: string[] = [];
  const add = (value: string): void => {
    if (toRange(value)) found.push(value.trim());
  };
  const trimmed = text.trimStart();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const walk = (value: unknown): void => {
      if (typeof value === 'string') add(value);
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') Object.values(value).forEach(walk);
    };
    try {
      walk(JSON.parse(trimmed));
    } catch {
      return [];
    }
    return found;
  }
  for (const line of text.split('\n')) add(line.split(/[#;]/)[0] ?? '');
  return found;
}

/**
 * Whether an address belongs to a known VPN or data centre, from public lists downloaded by the
 * server. Visitors' addresses are only compared in memory: never stored, logged or sent anywhere.
 */
export function createVpnCheck(urls: readonly string[], fetcher: typeof fetch = fetch) {
  let list: BlockList | null = null;
  return {
    /** Downloads the lists again; keeps the old ones if none could be read. */
    async refresh(): Promise<{ ranges: number; failed: number }> {
      const results = await Promise.allSettled(
        urls.map(async (url) => {
          const response = await fetcher(url, { signal: AbortSignal.timeout(60_000) });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const text = await response.text();
          if (text.length > MAX_LIST_CHARS) throw new Error('list too large');
          return parseRanges(text);
        }),
      );
      const ranges = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
      const failed = results.filter((result) => result.status === 'rejected').length;
      if (ranges.length) {
        const next = new BlockList();
        for (const text of ranges) {
          const range = toRange(text);
          if (range) next.addSubnet(range.address, range.prefix, range.type);
        }
        list = next;
      }
      return { ranges: ranges.length, failed };
    },
    /** True or false, or null before any list has loaded. */
    isVpn(ip: string): boolean | null {
      if (!list) return null;
      const address = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
      const version = isIP(address);
      if (!version) return null;
      return list.check(address, version === 4 ? 'ipv4' : 'ipv6');
    },
  };
}

export type VpnCheck = ReturnType<typeof createVpnCheck>;

export function registerVpnRoutes(app: FastifyInstance, { db, vpn }: { db: Db; vpn: VpnCheck }): void {
  // Logged-in visitors only, so it isn't a free "am I on a VPN?" service. Onion visitors all
  // arrive from the Tor daemon: there's nothing to check.
  app.get('/api/vpn', { preHandler: requireSession(db) }, (request, reply) =>
    reply.send({ vpn: request.headers[ONION_HEADER] === '1' ? null : vpn.isVpn(request.ip) }),
  );
}
