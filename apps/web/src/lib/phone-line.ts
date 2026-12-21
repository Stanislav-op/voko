// The browser end of a call. It never places one: it logs in with a receive-only credential and
// answers only the call carrying our code.
// https://developers.telnyx.com/docs/voice/webrtc/js-sdk/
// https://developers.telnyx.com/docs/development/webrtc/js-sdk/reference/iclientoptions
// https://developers.telnyx.com/docs/development/webrtc/js-sdk/how-to/configure-network-firewall
import { TELNYX_ICE_SERVERS, TelnyxRTC, type Call, type INotification } from '@telnyx/webrtc';

/** Telnyx's TURN relays (3478 UDP and TCP, 443 TLS). Calls use only the relay, so no STUN. */
const ICE_SERVERS: RTCIceServer[] = [
  TELNYX_ICE_SERVERS.TELNYX_TURN_UDP_3478,
  TELNYX_ICE_SERVERS.TELNYX_TURN_TCP_3478,
  TELNYX_ICE_SERVERS.TELNYX_TURNS_TCP_443,
];

const LOGIN_ATTEMPTS = 6;
const LOGIN_TIMEOUT_MS = 8_000;
const OVER = new Set(['hangup', 'destroy', 'purge']);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The SDK stores ids again while closing, so the next line waits for the last one to shut. */
let lastClosed: Promise<unknown> = Promise.resolve();

/** The SDK's reconnect ids would let the carrier link calls from the same tab. */
export function forgetCarrierState(): void {
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith('telnyx')) sessionStorage.removeItem(key);
  } catch {
    // Storage can be off; then there's nothing to forget.
  }
}

let relayForced = false;
/**
 * Relay only, so call setup never lists the device's addresses. The SDK skips that on calls the
 * carrier reattaches, so every peer connection on the page is forced relay-only. A split-tunnel VPN
 * can still leave the real address visible to Telnyx.
 */
function relayOnly(): void {
  const Native = window.RTCPeerConnection as typeof RTCPeerConnection | undefined;
  if (relayForced || !Native) return;
  relayForced = true;
  window.RTCPeerConnection = class extends Native {
    constructor(config?: RTCConfiguration) {
      super({ ...config, iceTransportPolicy: 'relay' });
    }
    override setConfiguration(config?: RTCConfiguration): void {
      super.setConfiguration({ ...config, iceTransportPolicy: 'relay' });
    }
  };
}

/** The SDK would send device names ("Anna's AirPods") with every answer: drop them. */
const NO_DEVICE_NAMES = Object.defineProperties(
  {},
  {
    microphoneLabel: { set() {}, get: () => undefined },
    cameraLabel: { set() {}, get: () => undefined },
  },
);

const carriesCode = (call: Call, code: string): boolean =>
  (call.options.customHeaders ?? []).some(
    (header) => header.name.toLowerCase() === 'x-answer-code' && header.value === code,
  );

const storageWorks = (): boolean => {
  try {
    sessionStorage.getItem('telnyx');
    return true;
  } catch {
    return false;
  }
};

export class LoginError extends Error {
  override name = 'LoginError';
}

export class StorageBlockedError extends LoginError {
  override name = 'StorageBlockedError';
}

export interface PhoneLine {
  /** A new credential takes a few seconds to work, so login retries. */
  readonly ready: Promise<void>;
  expect(code: string): Promise<void>;
  dtmf(digit: string): void;
  setMuted(muted: boolean): void;
  hangup(): void;
  onEnded(handler: () => void): void;
  close(): void;
}

export function openLine(token: string, audioId: string): PhoneLine {
  relayOnly();
  let client: TelnyxRTC | null = null;
  let closed = false;
  let settle: ((ok: boolean) => void) | null = null;
  let call: Call | null = null;
  let expected: { code: string; answered: () => void; failed: (err: Error) => void } | null = null;
  let ended: (() => void) | null = null;

  const onNotification = (notification: INotification): void => {
    const incoming = notification.call;
    if (notification.type !== 'callUpdate' || !incoming) return;
    if (call && incoming.id === call.id) {
      // After a dropped connection the SDK retires our call and picks it up again as a new object.
      const retired = call.state === 'recovering' || OVER.has(call.state);
      if (incoming !== call && retired && !OVER.has(incoming.state)) call = incoming;
      if (incoming !== call) return;
    } else {
      // A call is announced as new before it rings: wait for its next state.
      if (incoming.state === 'new' || OVER.has(incoming.state)) return;
      if (
        expected &&
        !call &&
        String(incoming.direction) === 'inbound' &&
        incoming.state === 'ringing' &&
        carriesCode(incoming, expected.code)
      ) {
        call = incoming;
        incoming.answer({ audio: true, video: false }).catch((err: unknown) => {
          expected?.failed(err instanceof Error ? err : new Error('Could not answer'));
        });
      } else {
        // Not our call (the SDK answers some by itself): hang up.
        void incoming.hangup().catch(() => undefined);
      }
      return;
    }
    if (incoming.state === 'active') expected?.answered();
    if (OVER.has(incoming.state)) {
      const handler = ended;
      ended = null;
      handler?.();
    }
  };

  const attempt = async (rtc: TelnyxRTC): Promise<boolean> => {
    forgetCarrierState();
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => settle?.(false), LOGIN_TIMEOUT_MS);
      settle = (result) => {
        clearTimeout(timer);
        settle = null;
        resolve(result);
      };
      rtc.connect().catch(() => settle?.(false));
    });
    if (!ok) await rtc.disconnect().catch(() => undefined);
    return ok && !closed;
  };

  const ready = (async () => {
    if (!storageWorks()) throw new StorageBlockedError('Site data is blocked');
    await lastClosed;
    if (closed) throw new LoginError('Closed');
    // One client for the line: each one the SDK makes stays in memory until the tab closes.
    const rtc = new TelnyxRTC({
      login_token: token,
      enableCallReports: false,
      iceServers: ICE_SERVERS,
      forceRelayCandidate: true,
      hangupOnBeforeUnload: true,
      userVariables: NO_DEVICE_NAMES,
    } as ConstructorParameters<typeof TelnyxRTC>[0]);
    client = rtc;
    rtc.remoteElement = audioId;
    rtc.on('telnyx.notification', onNotification);
    rtc.on('telnyx.ready', () => settle?.(true));
    rtc.on('telnyx.error', () => settle?.(false));
    for (let n = 1; n <= LOGIN_ATTEMPTS && !closed; n += 1) {
      if (await attempt(rtc)) return;
      if (n < LOGIN_ATTEMPTS && !closed) await sleep(n * 1000);
    }
    throw new LoginError(closed ? 'Closed' : 'Could not log in to the phone network');
  })();
  // No unhandled rejection when nobody awaits it.
  ready.catch(() => undefined);

  return {
    ready,
    expect(code) {
      return new Promise((resolve, reject) => {
        expected = { code, answered: resolve, failed: reject };
      });
    },
    dtmf(digit) {
      call?.dtmf(digit);
    },
    setMuted(muted) {
      if (muted) call?.muteAudio();
      else call?.unmuteAudio();
    },
    hangup() {
      void call?.hangup().catch(() => undefined);
    },
    onEnded(handler) {
      ended = handler;
    },
    close() {
      closed = true;
      void call?.hangup().catch(() => undefined);
      // Also stops a login under way, so it can't leave ids for the next line.
      settle?.(false);
      const done = client?.disconnect().catch(() => undefined);
      client = null;
      forgetCarrierState();
      lastClosed = Promise.all([lastClosed, done]).then(forgetCarrierState);
    },
  };
}
