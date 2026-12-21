import { describe, expect, it } from 'vitest';
import { fakeTelnyx } from '../../../test/telnyx.ts';
import { createTelnyx } from './telnyx.ts';
import { WebhookClockError, WebhookSignatureError } from './types.ts';

const CALL_ID = '6f1c1a52-6a43-4b8e-9d2e-1f0c9a7b3e11';

function setup(now = Date.now) {
  const api = fakeTelnyx({ now });
  const telnyx = createTelnyx({
    apiKey: 'KEY_TEST',
    publicKey: api.publicKey,
    credentialConnectionId: 'conn-1',
    callControlAppId: 'app-1',
    fetch: api.fetch,
    now,
  });
  const parse = (hook: ReturnType<typeof api.webhook>) =>
    telnyx.parseWebhook(Buffer.from(hook.body), hook.headers);
  return { api, telnyx, parse };
}

describe('Telnyx webhooks', () => {
  it('accepts a signed event and maps it', () => {
    const { api, parse } = setup();
    const events = parse(
      api.webhook('call.hangup', {
        call_control_id: 'v3:a',
        client_state: `${CALL_ID}/destination`,
        hangup_cause: 'time_limit',
      }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        type: 'hangup',
        legId: 'v3:a',
        callId: CALL_ID,
        leg: 'destination',
        callback: false,
        cause: 'time_limit',
      }),
    ]);
  });

  it('refuses a tampered body, a wrong key and a stale timestamp', () => {
    const { api, parse } = setup();
    const hook = api.webhook('call.answered', { call_control_id: 'v3:a', client_state: CALL_ID });
    expect(() => parse({ ...hook, body: hook.body.replace('v3:a', 'v3:b') })).toThrow(WebhookSignatureError);
    expect(() => parse(setup().api.webhook('call.answered', { call_control_id: 'v3:a' }))).toThrow(
      WebhookSignatureError,
    );
    const stale = api.webhook(
      'call.answered',
      { call_control_id: 'v3:a' },
      { timestamp: Math.floor(Date.now() / 1000) - 600 },
    );
    expect(() => parse(stale)).toThrow(WebhookClockError);
    expect(() => parse(stale)).toThrow(expect.objectContaining({ offsetSecs: 600 }));
    // Only a real delivery can report the clock: a forged old one is just a bad signature.
    const forged = {
      ...stale,
      headers: { ...stale.headers, 'telnyx-signature-ed25519': hook.headers['telnyx-signature-ed25519'] },
    };
    expect(() => parse(forged)).toThrow(WebhookSignatureError);
    expect(() => parse(forged)).not.toThrow(WebhookClockError);
    const unsigned = { ...hook.headers, 'telnyx-signature-ed25519': '' };
    expect(() => parse({ ...hook, headers: unsigned })).toThrow(/Missing/);
  });

  it('marks incoming calls, our own new legs and callback legs, and ignores other events', () => {
    const { api, parse } = setup();
    expect(parse(api.webhook('call.initiated', { call_control_id: 'v3:in', direction: 'incoming' }))).toEqual(
      [expect.objectContaining({ type: 'incoming', callId: null, callback: false })],
    );
    expect(
      parse(
        api.webhook('call.initiated', {
          call_control_id: 'v3:a',
          client_state: `${CALL_ID}/destination`,
          direction: 'outgoing',
        }),
      ),
    ).toEqual([expect.objectContaining({ type: 'initiated', callId: CALL_ID, leg: 'destination' })]);
    expect(parse(api.webhook('call.initiated', { call_control_id: 'v3:a', direction: 'outgoing' }))).toEqual(
      [],
    );
    expect(
      parse(api.webhook('call.speak.ended', { call_control_id: 'v3:in', client_state: 'callback' })),
    ).toEqual([expect.objectContaining({ type: 'speak_ended', callback: true })]);
    expect(parse(api.webhook('call.bridged', { call_control_id: 'v3:a' }))).toEqual([]);
    expect(parse(api.webhook('call.dtmf.received', { call_control_id: 'v3:a', digit: '5' }))).toEqual([]);
  });
});

describe('Telnyx API', () => {
  it('accepts a receive-only credential connection and names everything that would let browsers dial', async () => {
    const { api, telnyx } = setup();
    expect(await telnyx.checkSetup()).toEqual([]);
    expect(api.sent('GET', '/credential_connections/conn-1')).toHaveLength(1);

    Object.assign(api.connection, {
      sip_uri_calling_preference: 'unrestricted',
      outbound: { outbound_voice_profile_id: '1293384261075731499', call_parking_enabled: true },
    });
    const problems = await telnyx.checkSetup();
    expect(problems).toHaveLength(3);
    expect(problems.join(' ')).toMatch(/outbound voice profile.*call parking.*"unrestricted"/);
  });

  it('calls from the active numbers on the Call Control app, and needs at least one', async () => {
    const { api, telnyx } = setup();
    api.numbers.push(
      { phone_number: '+12025550100', connection_id: 'app-1', status: 'active' },
      { phone_number: '+12025550101', connection_id: 'app-1', status: 'port-pending' },
      { phone_number: '+12025550102', connection_id: 'other-app', status: 'active' },
    );
    expect(await telnyx.callerNumbers()).toEqual(['+442079460000', '+12025550100']);
    api.numbers.length = 0;
    expect(await telnyx.checkSetup()).toEqual([
      'No active phone number is assigned to the Telnyx Call Control application; assign at least one.',
    ]);
  });

  it('refuses a setup where a browser login could reach emergency services', async () => {
    const { api, telnyx } = setup();
    // Telnyx can't block emergency calls; it refuses them only for want of an emergency-enabled
    // caller ID. Two pages of numbers, one of them with emergency service, one on the wrong connection.
    for (let i = 0; i < 300; i += 1) {
      api.numbers.push({ phone_number: `+4420794${String(i).padStart(5, '0')}`, connection_id: 'app-1' });
    }
    api.numbers.push(
      {
        phone_number: '+12025550100',
        connection_id: 'app-1',
        emergency_enabled: true,
        emergency_status: 'active',
      },
      { phone_number: '+12025550101', connection_id: 'conn-1', emergency_status: 'provisioning' },
    );
    Object.assign(api.connection, {
      outbound: { ani_override: '+12025550100', ani_override_type: 'emergency' },
    });
    const problems = await telnyx.checkSetup();
    expect(api.sent('GET', '/phone_numbers?')).toHaveLength(2);
    expect(problems).toEqual([
      expect.stringMatching(/credential connection overrides the caller ID/),
      expect.stringMatching(/credential connection has 1 phone number\(s\) assigned/),
      expect.stringMatching(/^2 of the Telnyx account's numbers have emergency service \(E911\) on/),
    ]);
    // Phone numbers never appear in what is printed.
    expect(problems.join(' ')).not.toMatch(/\d{7,}/);
  });

  it('refuses to start when the server clock is far from Telnyx’s', async () => {
    // Telnyx's Date header keeps real time; our clock is off by `offsetMs`.
    const off = (offsetMs: number) => {
      const api = fakeTelnyx();
      return createTelnyx({
        apiKey: 'KEY_TEST',
        publicKey: api.publicKey,
        credentialConnectionId: 'conn-1',
        callControlAppId: 'app-1',
        fetch: api.fetch,
        now: () => Date.now() + offsetMs,
      });
    };
    const ahead = off(120_000);
    expect(await ahead.checkSetup()).toEqual([
      'The server’s clock is 120 s ahead of Telnyx’s; turn on time sync (systemd-timesyncd or chrony).',
    ]);
    expect(await off(-90_000).checkSetup()).toEqual([expect.stringMatching(/clock is 9\d s behind/)]);
    // A few seconds off is fine.
    expect(await off(5_000).checkSetup()).toEqual([]);
  });

  it('creates a credential named only with the random id, then mints its token', async () => {
    const { api, telnyx } = setup();
    const credential = await telnyx.createCredential(CALL_ID, 300);
    expect(credential.id).toMatch(/^cred-\d+$/);
    expect(credential.sipUsername).toMatch(/^gencred\d+$/);
    expect(credential.token).toBe(`jwt-${credential.id}`);
    expect(api.sent('POST', '/telephony_credentials')[0]?.body).toEqual({
      connection_id: 'conn-1',
      name: CALL_ID,
      tag: CALL_ID,
      expires_at: credential.expiresAt.toISOString(),
    });
  });

  it('deletes the credential again when the token cannot be made', async () => {
    const { api, telnyx } = setup();
    api.failures.set('POST /telephony_credentials/cred-', { status: 500 });
    await expect(telnyx.createCredential(CALL_ID, 300)).rejects.toThrow('Telnyx answered 500');
    expect(api.credentialIds()).toEqual([]);
  });

  it('dials the browser by SIP username with the answer code, and the destination bridged and withheld', async () => {
    const { api, telnyx } = setup();
    const browser = await telnyx.dial({
      callId: CALL_ID,
      leg: 'browser',
      to: 'gencred1',
      from: '+441632960000',
      ringTimeoutSecs: 20,
      timeLimitSecs: 400,
      answerCode: 'code',
    });
    await telnyx.dial({
      callId: CALL_ID,
      leg: 'destination',
      to: '+447700900123',
      from: '+441632960000',
      ringTimeoutSecs: 45,
      timeLimitSecs: 297,
      linkTo: browser.legId,
      withheld: true,
    });
    const [a, b] = api.sent('POST', '/calls').map((r) => r.body);
    expect(a).toEqual({
      connection_id: 'app-1',
      to: 'sip:gencred1@sip.telnyx.com',
      from: '+441632960000',
      timeout_secs: 20,
      time_limit_secs: 400,
      client_state: Buffer.from(`${CALL_ID}/browser`).toString('base64'),
      command_id: `${CALL_ID}-browser`,
      custom_headers: [{ name: 'X-Answer-Code', value: 'code' }],
    });
    expect(b).toMatchObject({
      to: '+447700900123',
      link_to: browser.legId,
      bridge_on_answer: true,
      privacy: 'id',
      time_limit_secs: 297,
      command_id: `${CALL_ID}-destination`,
    });
  });

  it('treats commands on an ended call as done, and reports other errors', async () => {
    const { api, telnyx } = setup();
    await expect(telnyx.hangup('v3:gone')).resolves.toBeUndefined();
    await expect(telnyx.isAlive('v3:gone')).resolves.toBe(false);
    await expect(telnyx.deleteCredential('cred-unknown')).resolves.toBeUndefined();
    api.failures.set('POST /calls/v3%3Abroken/actions/hangup', { status: 500 });
    await expect(telnyx.hangup('v3:broken')).rejects.toThrow('500');
  });

  it('deletes only expired credentials in the cleanup, on every page', async () => {
    const { api, telnyx } = setup();
    await telnyx.createCredential(CALL_ID, 300);
    expect(await telnyx.deleteExpiredCredentials()).toBe(0);
    api.expireCredentials();
    expect(await telnyx.deleteExpiredCredentials()).toBe(1);
    expect(api.credentialIds()).toEqual([]);

    for (let i = 0; i < 260; i += 1) await telnyx.createCredential(CALL_ID, 300);
    api.expireCredentials();
    const before = api.sent('GET', '/telephony_credentials?').length;
    expect(await telnyx.deleteExpiredCredentials()).toBe(260);
    expect(api.sent('GET', '/telephony_credentials?').length - before).toBe(2);
    expect(api.credentialIds()).toEqual([]);
  });
});
