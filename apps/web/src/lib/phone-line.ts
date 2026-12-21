// The browser end of a call, on Telnyx's WebRTC SDK. The browser never places a call: it logs in
// with a one-off credential that can only receive, and answers only the call carrying our code.
// SDK: https://developers.telnyx.com/docs/voice/webrtc/js-sdk/
// Options: https://developers.telnyx.com/docs/development/webrtc/js-sdk/reference/iclientoptions
// STUN and TURN servers:
//   https://developers.telnyx.com/docs/development/webrtc/js-sdk/how-to/configure-network-firewall
import { TELNYX_ICE_SERVERS, TelnyxRTC, type Call, type INotification } from '@telnyx/webrtc';

/**
 * Telnyx's TURN relays as the SDK ships them: UDP and TCP on port 3478, and TLS on 443 for networks
 * that block 3478. Calls only use the relay, so a STUN server would only add requests. (The SDK's
 * default list also has Google's STUN server.)
 */
const ICE_SERVERS: RTCIceServer[] = [
  TELNYX_ICE_SERVERS.TELNYX_TURN_UDP_3478,
  TELNYX_ICE_SERVERS.TELNYX_TURN_TCP_3478,
  TELNYX_ICE_SERVERS.TELNYX_TURNS_TCP_443,
];

const LOGIN_ATTEMPTS = 6;
const LOGIN_TIMEOUT_MS = 8_000;
/** Call states after which there is nothing left to hang up. */
const OVER = new Set(['hangup', 'destroy', 'purge']);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Settles once the last closed line's socket is shut. The SDK sends its hang-ups and waits for the
 * replies before closing, and those replies store ids again: the next line logs in only after.
 */
let lastClosed: Promise<unknown> = Promise.resolve();

/**
 * The SDK keeps reconnect ids in session storage, which would let the carrier link one call to
 * the next from the same tab. Each login attempt starts without them, and each line ends without
 * them.
 */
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
 * Audio only ever goes through Telnyx's relay, so the call setup lists none of the device's
 * addresses. The SDK asks for that on the calls we answer, but answers a call the carrier reattaches
 * by itself without it, so every peer connection on the page is made relay-only. The browser still
 * reaches the relay from each network interface: a VPN that doesn't carry all traffic can leave the
 * real address visible to Telnyx.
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

/**
 * Where the SDK would note the microphone's and camera's names, which it then sends with every
 * answer. They often carry the owner's name ("Anna's AirPods"): anything written here is dropped.
 */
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

/** The browser blocks this site's storage, which the SDK can't run without. */
export class StorageBlockedError extends LoginError {
  override name = 'StorageBlockedError';
}

export interface PhoneLine {
  /** Settles once logged in. A new credential takes a few seconds to work, so it retries. */
  readonly ready: Promise<void>;
  /** Answers the call carrying `code` when it rings; settles once it's answered. */
  expect(code: string): Promise<void>;
  dtmf(digit: string): void;
  setMuted(muted: boolean): void;
  hangup(): void;
  /** Called once our call has ended on the browser's side. */
  onEnded(handler: () => void): void;
  close(): void;
}

/** Logs in with `token`. Call audio plays through the <audio> element with id `audioId`. */
export function openLine(token: string, audioId: string): PhoneLine {
  relayOnly();
  let client: TelnyxRTC | null = null;
  let closed = false;
  /** Ends the login attempt under way. */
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
        // Not our call, in whatever state (the SDK answers some by itself): never let it go on.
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

  /** One login on the line's client; a failed one is disconnected again. */
  const attempt = async (rtc: TelnyxRTC): Promise<boolean> => {
    // Each attempt starts without ids an earlier one was given.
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
  // Callers who never wait on `ready` shouldn't see an unhandled rejection.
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
      // Also stops a login still under way, so it can't leave its ids behind for the next line.
      settle?.(false);
      const done = client?.disconnect().catch(() => undefined);
      client = null;
      forgetCarrierState();
      lastClosed = Promise.all([lastClosed, done]).then(forgetCarrierState);
    },
  };
}
