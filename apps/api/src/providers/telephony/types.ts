// What a telephony provider implements; the calls module drives it.

export type Headers = Record<string, string | string[] | undefined>;

export class WebhookSignatureError extends Error {
  override name = 'WebhookSignatureError';
}

export const MAX_CLOCK_OFFSET_SECS = 30;

/** Correctly signed but stamped too far from our time: usually our clock is off. */
export class WebhookClockError extends WebhookSignatureError {
  override name = 'WebhookClockError';
  readonly offsetSecs: number;

  constructor(offsetSecs: number) {
    super(`The webhook's time is ${offsetSecs} s from ours`);
    this.offsetSecs = offsetSecs;
  }
}

export interface Credential {
  id: string;
  sipUsername: string;
  token: string;
  expiresAt: Date;
}

export interface DialRequest {
  /** Echoed back with every event of the leg. */
  callId: string;
  leg: 'browser' | 'destination';
  /** E.164, or the browser credential's SIP username. */
  to: string;
  from: string;
  ringTimeoutSecs: number;
  timeLimitSecs: number;
  /** Bridged to this leg as soon as it answers. */
  linkTo?: string;
  /** The browser answers only a call carrying its own code. */
  answerCode?: string;
  withheld?: boolean;
}

interface EventBase {
  id: string;
  legId: string;
  /** Null for legs we didn't dial. */
  callId: string | null;
  leg: 'browser' | 'destination' | null;
  /** An incoming call answered to play the callback message. */
  callback: boolean;
  at: Date;
}

export type TelephonyEvent =
  /** Sent even when the dial failed on our side. */
  | (EventBase & { type: 'initiated' })
  | (EventBase & { type: 'answered' })
  | (EventBase & { type: 'hangup'; cause: string })
  | (EventBase & { type: 'incoming' })
  | (EventBase & { type: 'speak_ended' });

export interface TelephonyProvider {
  /**
   * Problems with the account setup; empty when safe. A browser login that can place calls itself
   * would skip every limit and charge.
   */
  checkSetup(): Promise<string[]>;
  callerNumbers(): Promise<string[]>;
  createCredential(name: string, ttlSecs: number): Promise<Credential>;
  /** Succeeds when the credential is already gone. */
  deleteCredential(id: string): Promise<void>;
  deleteExpiredCredentials(): Promise<number>;
  dial(request: DialRequest): Promise<{ legId: string }>;
  /** Succeeds when the leg has already ended. */
  hangup(legId: string): Promise<void>;
  /** Its events then have `callback: true`. */
  answerIncoming(legId: string): Promise<void>;
  rejectIncoming(legId: string): Promise<void>;
  /** A `speak_ended` event follows. */
  speak(legId: string, text: string): Promise<void>;
  isAlive(legId: string): Promise<boolean>;
  /** Verifies the signature first. Unrelated events give []. */
  parseWebhook(rawBody: Buffer, headers: Headers): TelephonyEvent[];
}
