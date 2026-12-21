// A stand-in for the Telnyx REST API and its signed webhooks.
import { generateKeyPairSync, sign } from 'node:crypto';

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** Ids are unique across every fake in a test run, like Telnyx's are. */
let sequence = 0;

export function fakeTelnyx(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const keys = generateKeyPairSync('ed25519');
  const jwk = keys.publicKey.export({ format: 'jwk' });
  const publicKey = Buffer.from(jwk.x ?? '', 'base64url').toString('base64');

  const requests: RecordedRequest[] = [];
  const dials: Array<{ legId: string; body: Record<string, unknown> }> = [];
  const alive = new Set<string>();
  let credentials: Array<{ id: string; expired: boolean; expires_at: string }> = [];
  /** Paths (method + path prefix) that should fail, with the status and Telnyx error code. */
  const failures = new Map<string, { status: number; code?: string }>();
  /** Paths (method + path prefix) whose next request waits for the promise, then is answered. */
  const holds = new Map<string, Promise<unknown>>();
  /** The credential connection's settings, receive-only unless a test changes them. */
  const connection: Record<string, unknown> = {
    sip_uri_calling_preference: 'internal',
    outbound: {
      outbound_voice_profile_id: null,
      call_parking_enabled: false,
      ani_override: '',
      ani_override_type: 'always',
    },
  };
  /** The account's numbers: by default one, on the Call Control app, without emergency service. */
  const numbers: Array<Record<string, unknown>> = [
    {
      phone_number: '+442079460000',
      connection_id: 'app-1',
      status: 'active',
      emergency_enabled: false,
      emergency_address_id: null,
      emergency_status: 'disabled',
    },
  ];

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', date: new Date(now()).toUTCString() },
    });

  /** One page of `items` as the request asks for it, with Telnyx's paging details. */
  const paged = (url: URL, items: unknown[]): Response => {
    const size = Number(url.searchParams.get('page[size]') ?? 20);
    const number = Number(url.searchParams.get('page[number]') ?? 1);
    return json(200, {
      data: items.slice((number - 1) * size, number * size),
      meta: {
        total_pages: Math.max(1, Math.ceil(items.length / size)),
        total_results: items.length,
        page_number: number,
        page_size: size,
      },
    });
  };

  const respond = (url: URL, init?: RequestInit): Response => {
    const path = `${url.pathname.replace(/^\/v2/, '')}${url.search}`;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    requests.push({ method, path, body });
    for (const [key, failure] of failures) {
      if (`${method} ${path}`.startsWith(key)) {
        return json(failure.status, { errors: failure.code ? [{ code: failure.code }] : [] });
      }
    }
    if (method === 'GET' && path.startsWith('/credential_connections/')) {
      return json(200, { data: { id: path.split('/')[2], ...connection } });
    }
    if (method === 'GET' && path.startsWith('/phone_numbers?')) return paged(url, numbers);
    if (method === 'POST' && path === '/telephony_credentials') {
      sequence += 1;
      const id = `cred-${sequence}`;
      credentials.push({ id, expired: false, expires_at: String(body?.expires_at) });
      return json(201, { data: { id, sip_username: `gencred${sequence}`, expires_at: body?.expires_at } });
    }
    if (method === 'POST' && /^\/telephony_credentials\/[^/]+\/token$/.test(path)) {
      return new Response(`jwt-${path.split('/')[2]}`, { status: 201 });
    }
    if (method === 'DELETE' && path.startsWith('/telephony_credentials/')) {
      const id = decodeURIComponent(path.split('/')[2] ?? '');
      const before = credentials.length;
      credentials = credentials.filter((c) => c.id !== id);
      return before === credentials.length ? json(404, { errors: [{ code: '10005' }] }) : json(200, {});
    }
    if (method === 'GET' && path.startsWith('/telephony_credentials?')) return paged(url, credentials);
    if (method === 'POST' && path === '/calls') {
      sequence += 1;
      const id = `v3:leg-${sequence}`;
      alive.add(id);
      dials.push({ legId: id, body: body ?? {} });
      return json(200, { data: { call_control_id: id, is_alive: false } });
    }
    const leg = /^\/calls\/([^/]+)(\/actions\/(\w+))?$/.exec(path);
    if (leg) {
      const id = decodeURIComponent(leg[1] ?? '');
      if (method === 'GET') return alive.has(id) ? json(200, { data: { is_alive: true } }) : json(404, {});
      if (!alive.has(id)) return json(422, { errors: [{ code: '90018' }] });
      if (leg[3] === 'hangup' || leg[3] === 'reject') alive.delete(id);
      return json(200, { data: { result: 'ok' } });
    }
    return json(404, {});
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${init?.method ?? 'GET'} ${url.pathname.replace(/^\/v2/, '')}${url.search}`;
    for (const [prefix, hold] of holds) {
      if (!key.startsWith(prefix)) continue;
      holds.delete(prefix);
      await hold;
      break;
    }
    return respond(url, init);
  }) as typeof fetch;

  /** A signed Telnyx webhook for `payload` (client_state given as plain text is encoded). */
  const webhook = (
    eventType: string,
    payload: Record<string, unknown>,
    extra: { id?: string; occurredAt?: Date; timestamp?: number } = {},
  ) => {
    const { client_state: state, ...rest } = payload;
    const body = JSON.stringify({
      data: {
        record_type: 'event',
        id: extra.id ?? crypto.randomUUID(),
        event_type: eventType,
        occurred_at: (extra.occurredAt ?? new Date(now())).toISOString(),
        payload: {
          ...rest,
          ...(typeof state === 'string' ? { client_state: Buffer.from(state).toString('base64') } : {}),
        },
      },
      meta: { attempt: 1, delivered_to: 'https://example.org/api/webhooks/telnyx' },
    });
    const timestamp = String(extra.timestamp ?? Math.floor(now() / 1000));
    const signature = sign(null, Buffer.from(`${timestamp}|${body}`), keys.privateKey).toString('base64');
    return {
      body,
      headers: {
        'content-type': 'application/json',
        'telnyx-signature-ed25519': signature,
        'telnyx-timestamp': timestamp,
      },
    };
  };

  return {
    publicKey,
    fetch: fetchImpl,
    requests,
    dials,
    alive,
    failures,
    holds,
    connection,
    numbers,
    webhook,
    /** Marks stored credentials as expired. */
    expireCredentials: () => {
      credentials = credentials.map((c) => ({ ...c, expired: true }));
    },
    credentialIds: () => credentials.map((c) => c.id),
    /** Requests matching a method and path prefix. */
    sent: (method: string, prefix: string) =>
      requests.filter((r) => r.method === method && r.path.startsWith(prefix)),
    /** Credential creations (not token requests). */
    created: () => requests.filter((r) => r.method === 'POST' && r.path === '/telephony_credentials'),
    /** Commands sent to a leg, e.g. "hangup" or "speak". */
    commands: (legId: string, name: string) =>
      requests.filter(
        (r) => r.method === 'POST' && r.path === `/calls/${encodeURIComponent(legId)}/actions/${name}`,
      ),
  };
}
