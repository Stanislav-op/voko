import { describe, expect, it } from 'vitest';
import { nextPath, withoutNumbers } from './login.ts';

describe('login helpers', () => {
  it('drop the numbers copied with the word list', () => {
    expect(withoutNumbers('1\nmagic\n2\ncement 3. wolf 4) zoo')).toBe('magic cement wolf zoo');
  });

  it('only go back to a path on this site', () => {
    expect(nextPath('next=%2Ftopup%2Freturn%3Fpayment%3Dabc')).toBe('/topup/return?payment=abc');
    expect(nextPath('')).toBe('/account');
    expect(nextPath('next=https%3A%2F%2Fevil.example')).toBe('/account');
    expect(nextPath('next=%2F%2Fevil.example')).toBe('/account');
    expect(nextPath('next=%2F%5Cevil.example')).toBe('/account');
  });
});
