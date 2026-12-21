import { describe, expect, it } from 'vitest';
import { generatePhrase, isValidPhrase, normalizePhrase, phraseProblem } from './passphrase.ts';

// A valid BIP39 test vector (all-zero entropy).
const VECTOR =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('normalizePhrase', () => {
  it('lowercases, trims and collapses whitespace', () => {
    expect(
      normalizePhrase(
        '  Abandon  ABANDON\tabandon\n abandon abandon abandon abandon abandon abandon abandon abandon About  ',
      ),
    ).toBe(VECTOR);
  });

  it('applies NFKD so look-alike forms give the same lookup', () => {
    // Full-width letters decompose to plain ASCII under NFKD.
    const fullWidth = VECTOR.replace('about', 'ａｂｏｕｔ');
    expect(normalizePhrase(fullWidth)).toBe(VECTOR);
    expect(normalizePhrase('café')).toBe(normalizePhrase('café'));
  });

  it('returns an empty string for blank input', () => {
    expect(normalizePhrase('   \n ')).toBe('');
  });
});

describe('phraseProblem', () => {
  it('accepts a valid 12-word phrase', () => {
    expect(phraseProblem(VECTOR)).toBeNull();
    expect(isValidPhrase(VECTOR)).toBe(true);
  });

  it('explains what is wrong', () => {
    expect(phraseProblem('')).toEqual({ kind: 'word_count', count: 0 });
    expect(phraseProblem(VECTOR.split(' ').slice(0, 11).join(' '))).toEqual({
      kind: 'word_count',
      count: 11,
    });
    expect(phraseProblem(VECTOR.replace('about', 'aboot'))).toEqual({
      kind: 'unknown_words',
      words: ['aboot'],
    });
    expect(phraseProblem(VECTOR.replace('about', 'abandon'))).toEqual({ kind: 'checksum' });
  });

  it('rejects 24-word phrases even though BIP39 allows them', () => {
    const words24 = `${VECTOR} ${VECTOR}`;
    expect(phraseProblem(words24)).toEqual({ kind: 'word_count', count: 24 });
  });
});

describe('generatePhrase', () => {
  it('makes distinct, valid 12-word phrases', () => {
    const phrases = new Set(Array.from({ length: 50 }, generatePhrase));
    expect(phrases.size).toBe(50);
    for (const phrase of phrases) {
      expect(phrase.split(' ')).toHaveLength(12);
      expect(isValidPhrase(phrase)).toBe(true);
      expect(normalizePhrase(phrase)).toBe(phrase);
    }
  });
});
