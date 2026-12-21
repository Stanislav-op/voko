import { createHmac } from 'node:crypto';

/** HMAC-SHA256(SERVER_PEPPER, normalized passphrase); the passphrase is never stored. */
export function phraseLookup(pepper: Buffer, normalizedPhrase: string): Buffer {
  return createHmac('sha256', pepper).update(normalizedPhrase, 'utf8').digest();
}
