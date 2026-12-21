import { describe, expect, it } from 'vitest';
import {
  callingCode,
  countryForPrefix,
  isEmergencyNumber,
  matchPrefix,
  parseDialInput,
  parseNumberList,
  prefixesOf,
} from './phone.ts';

const EMERGENCY = parseNumberList('112\n911\n999 # UK\n000\n110\n119\n15\n17\n18\n10111\n933');

describe('parseNumberList', () => {
  it('reads one entry per line and ignores comments and blanks', () => {
    expect([...parseNumberList('# header\n\n+44 \n1900  # premium\n')]).toEqual(['44', '1900']);
  });

  it('rejects junk', () => {
    expect(() => parseNumberList('44a')).toThrow(RangeError);
  });
});

describe('isEmergencyNumber', () => {
  it('catches emergency numbers however they are typed', () => {
    for (const [input, country] of [
      ['999', 'GB'],
      ['+44 999', undefined],
      ['0044999', 'GB'],
      ['112', 'DE'],
      ['+1 911', undefined],
      ['911', 'US'],
      ['1-1-2', 'FR'],
      ['000', 'AU'],
      ['+61 000', undefined],
      ['17', 'FR'],
      ['10111', 'ZA'],
      ['933', 'US'],
      ['1-911', 'US'],
      ['1 112', 'US'],
      ['*67 911', 'US'],
      ['#31#112', 'DE'],
    ] as const) {
      expect(isEmergencyNumber(input, country, EMERGENCY), `${input} (${country ?? '-'})`).toBe(true);
    }
  });

  it('lets ordinary numbers through', () => {
    expect(isEmergencyNumber('+44 7400 123456', undefined, EMERGENCY)).toBe(false);
    expect(isEmergencyNumber('+1 212 555 0100', undefined, EMERGENCY)).toBe(false);
    expect(isEmergencyNumber('+33 6 12 34 56 78', undefined, EMERGENCY)).toBe(false);
  });
});

describe('parseDialInput', () => {
  it('returns E.164 for valid numbers', () => {
    expect(parseDialInput('07400 123456', 'GB', EMERGENCY)).toEqual({
      ok: true,
      e164: '+447400123456',
      digits: '447400123456',
      country: 'GB',
    });
    expect(parseDialInput('+1 (212) 555-0100', undefined, EMERGENCY)).toMatchObject({
      ok: true,
      country: 'US',
    });
  });

  it('reports emergency numbers before anything else', () => {
    expect(parseDialInput('999', 'GB', EMERGENCY)).toEqual({ ok: false, reason: 'emergency' });
  });

  it('rejects invalid and reserved numbers', () => {
    expect(parseDialInput('12345', 'GB', EMERGENCY)).toEqual({ ok: false, reason: 'invalid' });
    // 07700 900xxx is reserved by Ofcom for drama, never assigned.
    expect(parseDialInput('+447700900123', undefined, EMERGENCY)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseDialInput('not a number', 'GB', EMERGENCY)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses premium-rate and other costly number types', () => {
    for (const number of [
      '+4590123456', // Denmark premium rate
      '+81990123456', // Japan premium rate
      '+4918012345678', // Germany shared cost
      '+34901123456', // Spain shared cost
      '+15002345678', // North America personal number
      '+4970012345678', // Germany personal number
      '+447640123456', // UK pager
      '+445512345678', // UK corporate (UAN)
    ]) {
      expect(parseDialInput(number, undefined, EMERGENCY), number).toEqual({ ok: false, reason: 'blocked' });
    }
    // UK 03 numbers cost the same as a geographic call.
    expect(parseDialInput('0300 123 4567', 'GB', EMERGENCY)).toMatchObject({
      ok: true,
      e164: '+443001234567',
    });
    expect(parseDialInput('+447911123456', undefined, EMERGENCY)).toMatchObject({ ok: true });
  });
});

describe('prefix helpers', () => {
  it('finds the longest matching prefix', () => {
    const prefixes = new Set(['44', '447', '4470', '1900']);
    expect(matchPrefix('447012345678', prefixes)).toBe('4470');
    expect(matchPrefix('447400123456', prefixes)).toBe('447');
    expect(matchPrefix('12125550100', prefixes)).toBeNull();
    expect(prefixesOf('4474')).toEqual(['4474', '447', '44', '4']);
  });
});

describe('countryForPrefix', () => {
  it('reads countries from leading digits, falling back to the main country of the code', () => {
    expect(countryForPrefix('1876')).toBe('JM');
    expect(countryForPrefix('1212')).toBe('US');
    expect(countryForPrefix('1')).toBe('US');
    expect(countryForPrefix('44')).toBe('GB');
    expect(countryForPrefix('447')).toBe('GB');
    expect(countryForPrefix('33')).toBe('FR');
    expect(countryForPrefix('77')).toBe('KZ');
    expect(countryForPrefix('7')).toBe('RU');
    expect(countryForPrefix('882')).toBeNull();
  });
});

describe('callingCode', () => {
  it('gives the calling code of a country', () => {
    expect(callingCode('GB')).toBe('+44');
    expect(callingCode('US')).toBe('+1');
    expect(callingCode('JM')).toBe('+1');
    expect(callingCode('ZZ')).toBeNull();
  });
});
