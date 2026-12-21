// Telephony providers turn their APIs and webhooks into these few operations and events; the calls
// module drives them. Adding a carrier means implementing this interface.

export type Headers = Record<string, string | string[] | undefined>;

export class WebhookSignatureError extends Error {
  override name = 'WebhookSignatureError';
}

/** Beyond this the server's clock is wrong enough to time and bill calls badly. */
export const MAX_CLOCK_OFFSET_SECS = 30;

/** A correctly signed webhook stamped too far from our time: usually the server's clock is off. */
export class WebhookClockError extends WebhookSignatureError {
  override name = 'WebhookClockError';
  /** Our clock minus the webhook's, in seconds. */
  readonly offsetSecs: number;

  constructor(offsetSecs: number) {
    super(`The webhook's time is ${offsetSecs} s from ours`);
    this.offsetSecs = offsetSecs;
  }
}

/** A short-lived browser login that can only receive calls. */
export interface Credential {
  id: string;
  sipUsername: string;
  /** What the browser SDK logs in with. */
  token: string;
  expiresAt: Date;
}

export interface DialRequest {
  /** Our call id. The provider echoes it back with every event of the leg. */
  callId: string;
  leg: 'browser' | 'destination';
  /** E.164 number, or the credential's SIP username for the browser leg. */
  to: string;
  /** Caller ID, E.164. */
  from: string;
  ringTimeoutSecs: number;
  timeLimitSecs: number;
  /** The browser leg, when dialing the destination: bridged as soon as it answers. */
  linkTo?: string;
  /** Sent to the browser with the call; it answers only a call that carries its own code. */
  answerCode?: string;
  /** Hide the caller ID from the called party. */
  withheld?: boolean;
}

interface EventBase {
  /** Unique per event, for dedupe. */
  id: string;
  /** The provider's id for the leg. */
  legId: string;
  /** Our call id and which of its legs this is, when the leg is one we dialed. */
  callId: string | null;
  leg: 'browser' | 'destination' | null;
  /** The leg is an incoming call we answered to play the callback message. */
  callback: boolean;
  at: Date;
}

export type TelephonyEvent =
  /** The carrier made one of our legs; sent even when its dial failed on our side. */
  | (EventBase & { type: 'initiated' })
  | (EventBase & { type: 'answered' })
  | (EventBase & { type: 'hangup'; cause: string })
  /** Someone is calling one of our caller-ID numbers. */
  | (EventBase & { type: 'incoming' })
  | (EventBase & { type: 'speak_ended' });

export interface TelephonyProvider {
  /**
   * What is wrong with the carrier account's setup, if anything; empty when it's safe. Every
   * browser gets a login, so one that could place calls itself would skip every limit and charge.
   */
  checkSetup(): Promise<string[]>;
  /** The numbers calls go out from (E.164): the account's active numbers assigned to our calls. */
  callerNumbers(): Promise<string[]>;
  createCredential(name: string, ttlSecs: number): Promise<Credential>;
  /** Succeeds when the credential is already gone. */
  deleteCredential(id: string): Promise<void>;
  /** Deletes every expired credential the provider still holds for us; returns how many. */
  deleteExpiredCredentials(): Promise<number>;
  dial(request: DialRequest): Promise<{ legId: string }>;
  /** Succeeds when the leg has already ended. */
  hangup(legId: string): Promise<void>;
  /** Answers an incoming call; its events then have `callback: true`. */
  answerIncoming(legId: string): Promise<void>;
  rejectIncoming(legId: string): Promise<void>;
  /** Reads `text` aloud on an answered leg; a `speak_ended` event follows. */
  speak(legId: string, text: string): Promise<void>;
  isAlive(legId: string): Promise<boolean>;
  /** Checks the signature on the raw body, then says what happened. Unrelated events give []. */
  parseWebhook(rawBody: Buffer, headers: Headers): TelephonyEvent[];
}
