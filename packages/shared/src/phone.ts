// Phone number parsing and the emergency-number check, shared by the dialer and the API so both
// reach the same verdict. The API always re-checks; the dialer only gives early feedback.
import {
  AsYouType,
  getCountryCallingCode,
  parsePhoneNumberFromString,
  type CountryCode,
} from 'libphonenumber-js/max';
import metadata from 'libphonenumber-js/metadata.max.json';

export type DialResult =
  | { ok: true; e164: string; digits: string; country: string | null }
  | { ok: false; reason: 'emergency' | 'invalid' | 'blocked' };

const nonDigits = /\D/g;

/** Parses one line-per-number list (text after "#" is a comment) into a set of digit strings. */
export function parseNumberList(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (!/^\+?\d{1,15}$/.test(line)) throw new RangeError(`Not a number or prefix: "${line}"`);
    out.add(line.replace('+', ''));
  }
  return out;
}

/**
 * True when the input is an emergency number: the digits as typed (also after a North American
 * "1" or a star code like "*67"), or the national part of the number once parsed (so "+44 999",
 * "0044 999" and "999" with GB selected all match).
 */
export function isEmergencyNumber(
  input: string,
  defaultCountry: string | undefined,
  emergency: Set<string>,
): boolean {
  const digits = input.replace(nonDigits, '');
  const afterCode = input.replace(/^\s*[*#]+\d*[*#]*/, '').replace(nonDigits, '');
  if ([digits, digits.replace(/^1/, ''), afterCode].some((d) => emergency.has(d))) return true;
  const parsed = parsePhoneNumberFromString(input, defaultCountry as CountryCode | undefined);
  return parsed !== undefined && emergency.has(parsed.nationalNumber);
}

/**
 * Number types that cost far more than an ordinary call, or that pass part of their cost to the
 * caller: carriers price them in rows a rate deck may lack, and they are what call fraud dials.
 */
const COSTLY_TYPES = new Set(['PREMIUM_RATE', 'SHARED_COST', 'PERSONAL_NUMBER', 'PAGER', 'UAN', 'VOICEMAIL']);

/** Validates what the user typed and returns the number in E.164, or why it can't be dialed. */
export function parseDialInput(
  input: string,
  defaultCountry: string | undefined,
  emergency: Set<string>,
): DialResult {
  if (isEmergencyNumber(input, defaultCountry, emergency)) return { ok: false, reason: 'emergency' };
  const parsed = parsePhoneNumberFromString(input, defaultCountry as CountryCode | undefined);
  if (!parsed?.isValid()) return { ok: false, reason: 'invalid' };
  const type = parsed.getType();
  // UK 03 numbers are "UAN" to libphonenumber, but cost what a call to a geographic number does.
  if (type && COSTLY_TYPES.has(type) && !(type === 'UAN' && parsed.number.startsWith('+443')))
    return { ok: false, reason: 'blocked' };
  return { ok: true, e164: parsed.number, digits: parsed.number.slice(1), country: parsed.country ?? null };
}

/** Formats a number while it is being typed ("07400123456" with GB → "07400 123456"). */
export const formatTyping = (input: string, defaultCountry: string | undefined): string =>
  new AsYouType(defaultCountry as CountryCode | undefined).input(input);

/** "+44" for "GB", or null for a country the library doesn't know. */
export function callingCode(country: string): string | null {
  try {
    return `+${getCountryCallingCode(country as CountryCode)}`;
  } catch {
    return null;
  }
}

/** "+44 7400 123456" for an E.164 number. */
export const formatInternational = (e164: string): string =>
  parsePhoneNumberFromString(e164)?.formatInternational() ?? e164;

/** The first prefix from `prefixes` that `digits` (E.164 without "+") starts with, if any. */
export function matchPrefix(digits: string, prefixes: Set<string>): string | null {
  for (let length = Math.min(digits.length, 15); length > 0; length -= 1) {
    const candidate = digits.slice(0, length);
    if (prefixes.has(candidate)) return candidate;
  }
  return null;
}

/** All prefixes of `digits`, longest first, for longest-prefix rate lookups. */
export function prefixesOf(digits: string): string[] {
  const out: string[] = [];
  for (let length = Math.min(digits.length, 15); length > 0; length -= 1) out.push(digits.slice(0, length));
  return out;
}

const callingCodes = metadata.country_calling_codes as Record<string, string[]>;

/**
 * Best guess at the country a rate-deck prefix belongs to, for grouping the rates page:
 * libphonenumber's reading of the leading digits, else the main country of the calling code.
 */
export function countryForPrefix(prefix: string): string | null {
  const typing = new AsYouType();
  typing.input(`+${prefix}`);
  const detected = typing.getCountry();
  if (detected) return detected;
  for (let length = Math.min(3, prefix.length); length > 0; length -= 1) {
    const main = callingCodes[prefix.slice(0, length)]?.[0];
    if (main && main !== '001') return main;
  }
  return null;
}
