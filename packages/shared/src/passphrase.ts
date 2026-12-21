// The 12-word passphrase (BIP39, 128 bits), made in the browser. The server never stores or logs it.
import { generateMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

export const PHRASE_WORDS = 12;

const WORDS = new Set(wordlist);

/** NFKD, lowercase, trimmed, single spaces: the exact form the lookup is computed from. */
export function normalizePhrase(input: string): string {
  return input.normalize('NFKD').toLowerCase().trim().split(/\s+/).filter(Boolean).join(' ');
}

export type PhraseProblem =
  { kind: 'word_count'; count: number } | { kind: 'unknown_words'; words: string[] } | { kind: 'checksum' };

/** Why a normalized phrase isn't a valid account phrase, or null when it is. */
export function phraseProblem(normalized: string): PhraseProblem | null {
  const words = normalized ? normalized.split(' ') : [];
  if (words.length !== PHRASE_WORDS) return { kind: 'word_count', count: words.length };
  const unknown = words.filter((word) => !WORDS.has(word));
  if (unknown.length) return { kind: 'unknown_words', words: unknown };
  if (!validateMnemonic(normalized, wordlist)) return { kind: 'checksum' };
  return null;
}

export function isValidPhrase(normalized: string): boolean {
  return phraseProblem(normalized) === null;
}

/** Uses the platform's cryptographic random generator. */
export function generatePhrase(): string {
  return generateMnemonic(wordlist, 128);
}

export const PHRASE_WORDLIST: readonly string[] = wordlist;
