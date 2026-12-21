import { createHmac } from 'node:crypto';

/** The account identifier: HMAC-SHA256(SERVER_PEPPER, normalized phrase). The phrase itself is never stored. */
export function phraseLookup(pepper: Buffer, normalizedPhrase: string): Buffer {
  return createHmac('sha256', pepper).update(normalizedPhrase, 'utf8').digest();
}
