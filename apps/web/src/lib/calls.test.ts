import { describe, expect, it } from 'vitest';
import { costSoFar, flag, lengthWords, microphoneText, refusalText } from './calls.ts';
import { keyTones } from './tones.ts';

describe('call helpers', () => {
  it('turns country codes into flags', () => {
    expect(flag('GB')).toBe('🇬🇧');
    expect(flag('us')).toBe('🇺🇸');
  });

  it('says how long a call can last', () => {
    expect(lengthWords(45)).toBe('45 s');
    expect(lengthWords(1500)).toBe('25 min');
    expect(lengthWords(7500)).toBe('2 h 5 min');
    expect(lengthWords(14_400)).toBe('4 h');
  });

  it('counts the cost like the server: the first step at once, then whole steps', () => {
    const call = { priceMicrosPerMin: 39_000, minSecs: 60, incrementSecs: 60 };
    expect(costSoFar(0, call)).toBe(0);
    expect(costSoFar(1, call)).toBe(39_000);
    expect(costSoFar(61, call)).toBe(78_000);
  });

  it('explains refusals and microphone errors', () => {
    expect(refusalText('no_topup').action?.href).toBe('/topup');
    expect(refusalText('something_new').text).toMatch(/can’t be called/);
    expect(microphoneText(new DOMException('no', 'NotAllowedError'))).toMatch(/blocking the microphone/);
    expect(microphoneText(new Error('?'))).toMatch(/couldn’t be started/);
  });
});

describe('key tones', () => {
  it('gives each key its two phone frequencies', () => {
    expect(keyTones('1')).toEqual([697, 1209]);
    expect(keyTones('5')).toEqual([770, 1336]);
    expect(keyTones('0')).toEqual([941, 1336]);
    expect(keyTones('#')).toEqual([941, 1477]);
    expect(keyTones('x')).toBeNull();
  });
});
