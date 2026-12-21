// Telnyx: Call Control for the call legs, on-demand telephony credentials for the browser.
// Dial: https://developers.telnyx.com/api-reference/call-commands/dial
//   Each dialed leg sends `call.initiated` with our client_state, so a leg whose dial failed on our
//   side is still found: https://developers.telnyx.com/docs/voice/programmable-voice/receiving-webhooks
// Hang up, answer, reject, speak: https://developers.telnyx.com/api-reference/call-commands/
// Key presses need nothing from us: a bridge passes them to the other side by default (`mute_dtmf`
// is "none"), so sending them again would double every digit.
//   https://developers.telnyx.com/api-reference/call-commands/bridge-calls
// Call status: https://developers.telnyx.com/api-reference/call-information/retrieve-a-call-status
// Credentials: https://developers.telnyx.com/api-reference/credentials/create-a-credential
//   and https://developers.telnyx.com/api-reference/credentials/list-all-credentials
//   and https://developers.telnyx.com/docs/voice/webrtc/auth/telephony-credentials
// Credential connection settings:
//   https://developers.telnyx.com/api-reference/credential-connections/retrieve-a-credential-connection
// Numbers: https://developers.telnyx.com/api-reference/phone-number-configurations/list-phone-numbers
// Emergency calls can't be turned off at Telnyx
// (https://support.telnyx.com/en/articles/8712528-dialing-emergency-services). One from a browser
// login is refused only for want of a caller ID with emergency service (404 D8,
// https://support.telnyx.com/en/articles/4409457-telnyx-sip-response-codes), so no number on the
// account may have it, and the browsers' connection may not override the caller ID.
// Webhook signatures (Ed25519 over "timestamp|body"):
//   https://developers.telnyx.com/docs/development/api-fundamentals/webhooks/receiving-webhooks
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import {
  MAX_CLOCK_OFFSET_SECS,
  WebhookClockError,
  WebhookSignatureError,
  type Credential,
  type Headers,
  type TelephonyEvent,
  type TelephonyProvider,
} from './types.ts';

export interface TelnyxOptions {
  apiKey: string;
  /** The account's webhook public key from the portal, base64. */
  publicKey: string;
  /** The receive-only credential connection the browser logs in to. */
  credentialConnectionId: string;
  /** The Call Control application that dials every leg. */
  callControlAppId: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const API = 'https://api.telnyx.com/v2';
/** Webhooks older or newer than this are refused, so a captured one can't be replayed later. */
const MAX_SKEW_SECS = 300;
const CALLBACK_STATE = 'callback';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class TelnyxError extends Error {
  override name = 'TelnyxError';
  readonly status: number;
  readonly codes: string[];

  constructor(status: number, codes: string[]) {
    super(`Telnyx answered ${status}${codes.length ? ` (${codes.join(', ')})` : ''}`);
    this.status = status;
    this.codes = codes;
  }
}

/** Telnyx's error code for a command on a call that has already ended. */
const callEnded = (err: unknown): boolean =>
  err instanceof TelnyxError && (err.status === 404 || err.codes.includes('90018'));

const Envelope = z.looseObject({
  data: z.looseObject({
    id: z.string(),
    event_type: z.string(),
    occurred_at: z.string(),
    payload: z
      .looseObject({
        call_control_id: z.string().optional(),
        client_state: z.string().nullish(),
        direction: z.string().optional(),
        hangup_cause: z.string().optional(),
        digit: z.string().optional(),
      })
      .optional(),
  }),
});

export function ed25519Key(base64: string): KeyObject {
  const raw = Buffer.from(base64, 'base64');
  if (raw.length !== 32) throw new Error('A Telnyx public key is 32 bytes, base64 encoded');
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
    format: 'jwk',
  });
}

export function createTelnyx(options: TelnyxOptions): TelephonyProvider {
  const http = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const publicKey = ed25519Key(options.publicKey);
  let clockOffsetSecs: number | null = null;

  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const started = now();
    const response = await http(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    // Telnyx's Date header against our clock halfway through the request. The header drops the
    // milliseconds, so its time was on average half a second later.
    const theirs = Date.parse(response.headers.get('date') ?? '');
    if (Number.isFinite(theirs)) clockOffsetSecs = Math.round(((started + now()) / 2 - theirs - 500) / 1000);
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // The token endpoint answers with the bare JWT.
    }
    if (!response.ok) {
      const errors = (parsed as { errors?: Array<{ code?: unknown }> } | null)?.errors;
      throw new TelnyxError(response.status, Array.isArray(errors) ? errors.map((e) => String(e.code)) : []);
    }
    return parsed;
  };
  const data = (result: unknown): Record<string, unknown> =>
    (result as { data?: Record<string, unknown> } | null)?.data ?? {};
  const action = (legId: string, name: string, body: object = {}): Promise<unknown> =>
    request('POST', `/calls/${encodeURIComponent(legId)}/actions/${name}`, body);

  /** Every item of a list, 250 (the most Telnyx allows) a page. */
  const all = async (path: string): Promise<Array<Record<string, unknown>>> => {
    const items: Array<Record<string, unknown>> = [];
    const join = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= 400; page += 1) {
      const result = (await request('GET', `${path}${join}page[size]=250&page[number]=${page}`)) as {
        data?: Array<Record<string, unknown>>;
        meta?: { total_pages?: number };
      } | null;
      items.push(...(result?.data ?? []));
      if (page >= (result?.meta?.total_pages ?? 1)) break;
    }
    return items;
  };
  /** Every number on the account. */
  // https://developers.telnyx.com/api-reference/phone-number-configurations/list-phone-numbers
  const allNumbers = () => all('/phone_numbers');
  /** The active numbers assigned to the Call Control application. */
  const callerNumbers = (numbers: Array<Record<string, unknown>>): string[] =>
    numbers
      .filter((n) => n.connection_id === options.callControlAppId && n.status === 'active')
      .map((n) => String(n.phone_number));

  const deleteCredential = async (id: string): Promise<void> => {
    try {
      await request('DELETE', `/telephony_credentials/${encodeURIComponent(id)}`);
    } catch (err) {
      if (!(err instanceof TelnyxError && err.status === 404)) throw err;
    }
  };

  return {
    async checkSetup() {
      const connection = data(
        await request('GET', `/credential_connections/${encodeURIComponent(options.credentialConnectionId)}`),
      );
      const outbound = (connection.outbound ?? {}) as Record<string, unknown>;
      const problems: string[] = [];
      if (outbound.outbound_voice_profile_id) {
        problems.push('has an outbound voice profile; remove it, or browsers could place calls themselves');
      }
      if (outbound.call_parking_enabled) problems.push('has outbound call parking on; turn it off');
      if (outbound.ani_override) {
        problems.push(
          'overrides the caller ID; clear it, or a number with emergency service could let browsers call emergency numbers',
        );
      }
      if (connection.sip_uri_calling_preference !== 'internal') {
        problems.push(
          `has SIP URI calling set to "${String(connection.sip_uri_calling_preference)}"; set it to internal`,
        );
      }
      const numbers = await allNumbers();
      const onConnection = numbers.filter((n) => n.connection_id === options.credentialConnectionId).length;
      if (onConnection) {
        problems.push(
          `has ${onConnection} phone number(s) assigned; assign them to the Call Control application instead`,
        );
      }
      const all = problems.map((problem) => `The Telnyx credential connection ${problem}.`);
      const emergency = numbers.filter(
        (n) =>
          n.emergency_enabled === true ||
          ['active', 'provisioning', 'deprovisioning'].includes(String(n.emergency_status)),
      ).length;
      if (emergency) {
        all.push(
          `${emergency} of the Telnyx account's numbers have emergency service (E911) on; turn it off on every number. Telnyx can't block emergency calls: without it, it refuses them from browser logins.`,
        );
      }
      if (callerNumbers(numbers).length === 0) {
        all.push(
          'No active phone number is assigned to the Telnyx Call Control application; assign at least one.',
        );
      }
      // Webhooks more than 5 minutes off are refused, and calls are timed and billed on both clocks.
      if (clockOffsetSecs !== null && Math.abs(clockOffsetSecs) > MAX_CLOCK_OFFSET_SECS) {
        all.push(
          `The server’s clock is ${Math.abs(clockOffsetSecs)} s ${clockOffsetSecs > 0 ? 'ahead of' : 'behind'} Telnyx’s; turn on time sync (systemd-timesyncd or chrony).`,
        );
      }
      return all;
    },

    callerNumbers: async () => callerNumbers(await allNumbers()),

    async createCredential(name, ttlSecs): Promise<Credential> {
      const expiresAt = new Date(now() + ttlSecs * 1000);
      const created = data(
        await request('POST', '/telephony_credentials', {
          connection_id: options.credentialConnectionId,
          // Only our random id: nothing that points to an account.
          name,
          tag: name,
          expires_at: expiresAt.toISOString(),
        }),
      );
      const id = String(created.id);
      try {
        const token = await request('POST', `/telephony_credentials/${encodeURIComponent(id)}/token`);
        return { id, sipUsername: String(created.sip_username), token: String(token).trim(), expiresAt };
      } catch (err) {
        await deleteCredential(id).catch(() => undefined);
        throw err;
      }
    },

    deleteCredential,

    async deleteExpiredCredentials(): Promise<number> {
      const connection = encodeURIComponent(`connection:${options.credentialConnectionId}`);
      // Every page is read before deleting: deleting first would move later ones up a page.
      const expired = (await all(`/telephony_credentials?filter[resource_id]=${connection}`)).filter(
        (credential) =>
          credential.expired === true ||
          (typeof credential.expires_at === 'string' && Date.parse(credential.expires_at) <= now()),
      );
      for (const credential of expired) await deleteCredential(String(credential.id));
      return expired.length;
    },

    async dial(dial) {
      const result = data(
        await request('POST', '/calls', {
          connection_id: options.callControlAppId,
          to: dial.leg === 'browser' ? `sip:${dial.to}@sip.telnyx.com` : dial.to,
          from: dial.from,
          timeout_secs: dial.ringTimeoutSecs,
          time_limit_secs: dial.timeLimitSecs,
          client_state: Buffer.from(`${dial.callId}/${dial.leg}`).toString('base64'),
          command_id: `${dial.callId}-${dial.leg}`,
          ...(dial.linkTo ? { link_to: dial.linkTo, bridge_on_answer: true } : {}),
          ...(dial.answerCode ? { custom_headers: [{ name: 'X-Answer-Code', value: dial.answerCode }] } : {}),
          ...(dial.withheld ? { privacy: 'id' } : {}),
        }),
      );
      return { legId: String(result.call_control_id) };
    },

    async hangup(legId) {
      try {
        await action(legId, 'hangup');
      } catch (err) {
        if (!callEnded(err)) throw err;
      }
    },

    async answerIncoming(legId) {
      try {
        await action(legId, 'answer', { client_state: Buffer.from(CALLBACK_STATE).toString('base64') });
      } catch (err) {
        if (!callEnded(err)) throw err;
      }
    },

    async rejectIncoming(legId) {
      try {
        await action(legId, 'reject', { cause: 'CALL_REJECTED' });
      } catch (err) {
        if (!callEnded(err)) throw err;
      }
    },

    async speak(legId, text) {
      try {
        await action(legId, 'speak', {
          payload: text,
          voice: 'female',
          language: 'en-US',
          service_level: 'basic',
        });
      } catch (err) {
        if (!callEnded(err)) throw err;
      }
    },

    async isAlive(legId) {
      try {
        return data(await request('GET', `/calls/${encodeURIComponent(legId)}`)).is_alive === true;
      } catch (err) {
        if (callEnded(err)) return false;
        throw err;
      }
    },

    parseWebhook(rawBody, headers: Headers): TelephonyEvent[] {
      const signature = headers['telnyx-signature-ed25519'];
      const timestamp = headers['telnyx-timestamp'];
      if (
        typeof signature !== 'string' ||
        !signature ||
        typeof timestamp !== 'string' ||
        !/^\d{1,12}$/.test(timestamp)
      ) {
        throw new WebhookSignatureError('Missing Telnyx signature headers');
      }
      const signed = Buffer.concat([Buffer.from(`${timestamp}|`), rawBody]);
      if (!verify(null, signed, publicKey, Buffer.from(signature, 'base64'))) {
        throw new WebhookSignatureError('Bad Telnyx signature');
      }
      // After the signature, so only a real delivery can say that our clock is off.
      const offset = now() / 1000 - Number(timestamp);
      if (Math.abs(offset) > MAX_SKEW_SECS) throw new WebhookClockError(Math.trunc(offset));

      let body: unknown;
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return [];
      }
      const parsed = Envelope.safeParse(body);
      if (!parsed.success) return [];
      const { id, event_type: type, occurred_at: occurredAt, payload } = parsed.data.data;
      const legId = payload?.call_control_id;
      if (!legId) return [];
      const state = payload.client_state ? Buffer.from(payload.client_state, 'base64').toString('utf8') : '';
      const [callId = '', tail] = state.split('/');
      const leg: 'browser' | 'destination' | null =
        tail === 'browser' || tail === 'destination' ? tail : null;
      const ours = UUID.test(callId) && leg !== null;
      const base = {
        id,
        legId,
        callId: ours ? callId : null,
        leg: ours ? leg : null,
        callback: state === CALLBACK_STATE,
        at: new Date(occurredAt),
      };
      switch (type) {
        case 'call.initiated':
          if (payload.direction === 'incoming') return [{ ...base, type: 'incoming' }];
          return ours ? [{ ...base, type: 'initiated' }] : [];
        case 'call.answered':
          return [{ ...base, type: 'answered' }];
        case 'call.hangup':
          return [{ ...base, type: 'hangup', cause: payload.hangup_cause ?? 'unspecified' }];
        case 'call.speak.ended':
          return [{ ...base, type: 'speak_ended' }];
        default:
          return [];
      }
    },
  };
}
