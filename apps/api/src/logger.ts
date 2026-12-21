// Logging that cannot leak: no IP addresses, phone numbers, passphrases or session tokens.
// Three layers: serializers that only keep safe fields, pino redaction for anything logged by
// hand, and a scrubber that rewrites every string in each finished log line before it is written.
import type { FastifyServerOptions } from 'fastify';
import type { Writable } from 'node:stream';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const BIP39_WORDS = new Set(wordlist);

// Runs of six or more words that may contain a BIP39 phrase, also when URL-encoded.
const SEP = String.raw`(?:\s|%20|%2C|%0A|%22|\+|,|_|-|\.|"|'|;|\/|\|)+`;
const WORD_RUN = new RegExp(String.raw`\b[a-z]{3,8}(?:${SEP}[a-z]{3,8}){5,}\b`, 'gi');
const SEPARATOR = new RegExp(`(${SEP})`, 'i');

// Digit groups such as "06 12 34 56 78" or "0161/496/0000": a number once they hold 8 digits or
// more, unless they start with a date.
const grouped = (match: string): string =>
  match.replace(/\D/g, '').length >= 8 && !/^\d{4}-\d{2}-\d{2}(?!\d)/.test(match) ? '[number]' : match;

const PATTERNS: Array<[RegExp, string | ((match: string) => string)]> = [
  // JSON Web Tokens
  [/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]'],
  // 32-byte random tokens in base64url (our session tokens)
  [/(?:(?<=%3D)|(?<![\w-]))[\w-]{43}(?![\w-])/gi, '[token]'],
  // SHA-256 hex digests
  [/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi, '[token]'],
  // IPv4
  [
    /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g,
    '[ip]',
  ],
  // IPv6, full form
  [/(?<![0-9a-f:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![0-9a-f:])/gi, '[ip]'],
  // IPv6, compressed form (contains "::")
  [
    /(?<![0-9a-f:])(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?(?![0-9a-f:])/gi,
    '[ip]',
  ],
  // IPv6, URL-encoded
  [/(?<![0-9a-f%])(?:[0-9a-f]{1,4})?(?:%3A[0-9a-f]{0,4}){2,7}(?![0-9a-f])/gi, '[ip]'],
  // Phone numbers: +-prefixed (possibly formatted, possibly URL-encoded), bare 8-15 digit runs,
  // and grouped national formats such as "07700 900123".
  [/(?:\+|%2B)\d(?:[\d\s()./+-]|%20){5,}\d/gi, '[number]'],
  [/(?<![\w.-])\d{8,15}(?![\w-]|\.\d)/g, '[number]'],
  [/(?<![\w.])\(?\d{2,5}\)?[\s.-]\d{3,4}[\s.-]?\d{3,4}(?![\w-]|\.\d)/g, '[number]'],
  [/(?<![\w./])\(?\d{1,5}\)?(?:(?:[\s./-]|%20)\(?\d{1,5}\)?){2,}(?![\w/-]|\.\d)/g, grouped],
];

const isWord = (word: string | undefined): boolean =>
  word !== undefined && BIP39_WORDS.has(word.toLowerCase());

// Replaces each streak of six or more BIP39 words with "[phrase]" and keeps the words around it.
function scrubPhrases(text: string): string {
  return text.replace(WORD_RUN, (run) => {
    const parts = run.split(SEPARATOR); // words at even indexes, separators at odd ones
    const words = parts.filter((_, index) => index % 2 === 0);
    let out = '';
    let i = 0;
    while (i < words.length) {
      let j = i;
      while (isWord(words[j])) j += 1;
      const end = j - i >= 6 ? j : i + 1;
      out += end === j && j - i >= 6 ? '[phrase]' : (words[i] ?? '');
      if (end < words.length) out += parts[2 * end - 1] ?? '';
      i = end;
    }
    return out;
  });
}

/** Rewrites anything that looks like personal data. Applied to every log line. */
export function scrub(text: string): string {
  let out = scrubPhrases(text);
  for (const [pattern, replacement] of PATTERNS) {
    out =
      typeof replacement === 'string' ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
  }
  return out;
}

// Drizzle puts query parameters into its error messages ("…\nparams: …"); never log them.
const stripParams = (text: string): string => text.replace(/\nparams:[\s\S]*$/, '\nparams: [omitted]');

function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') return scrub(stripParams(value));
  if (Array.isArray(value)) {
    // A phrase split into an array of words.
    const words = value.every((item) => typeof item === 'string') ? value.join(' ') : '';
    if (scrubPhrases(words) !== words) return ['[phrase]'];
    return value.map(scrubValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [scrub(key), scrubValue(inner)]));
  }
  return value;
}

/**
 * Scrubs a finished JSON log line string by string, after undoing the JSON escapes: in the raw
 * line a newline is the two characters "\n", which would hide a number or a phrase behind it.
 */
export function scrubLine(line: string): string {
  try {
    return JSON.stringify(scrubValue(JSON.parse(line))) + (line.endsWith('\n') ? '\n' : '');
  } catch {
    return scrub(line);
  }
}

/** An error and its causes as one line for the console, without query values or personal data. */
export function errorText(err: unknown): string {
  const parts: string[] = [];
  let current = err;
  for (let depth = 0; current !== undefined && depth < 4; depth += 1) {
    parts.push(
      stripParams(
        current instanceof Error
          ? current.message
          : typeof current === 'string'
            ? current
            : 'non-error thrown',
      ),
    );
    current = current instanceof Error ? current.cause : undefined;
  }
  return scrub(parts.join(': '));
}

interface ErrorLike extends Error {
  code?: unknown;
  statusCode?: unknown;
}

interface SafeError {
  [key: string]: unknown;
  type: string;
  message: string;
  stack: string;
}

function describeError(err: unknown, depth = 0): SafeError {
  if (!(err instanceof Error)) {
    return { type: 'NonError', message: typeof err === 'string' ? err : 'non-error thrown', stack: '' };
  }
  const e = err as ErrorLike;
  return {
    type: e.name,
    message: stripParams(e.message),
    stack: e.stack ? stripParams(e.stack) : '',
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    ...(typeof e.statusCode === 'number' ? { statusCode: e.statusCode } : {}),
    ...(e.cause !== undefined && depth < 2 ? { cause: describeError(e.cause, depth + 1) } : {}),
  };
}

interface RequestLike {
  method: string;
  id: string;
  routeOptions?: { url?: string };
}

/** Fastify logger options. Only the route pattern is logged, never the URL with its values. */
export function loggerOptions(level: string, stream?: Writable): FastifyServerOptions['logger'] {
  return {
    level,
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    base: null,
    serializers: {
      req: (req: RequestLike) => ({ method: req.method, route: req.routeOptions?.url ?? null, id: req.id }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      err: (err: unknown) => describeError(err),
    },
    redact: {
      paths: [
        'headers',
        'req.headers',
        'res.headers',
        'body',
        'cookie',
        'phrase',
        'token',
        '*.headers',
        '*.cookie',
        '*.authorization',
        '*.phrase',
        '*.passphrase',
        '*.token',
        '*.ip',
        '*.remoteAddress',
        // A Drizzle error logged under another key than err: its query values.
        '*.params',
      ],
      censor: '[redacted]',
    },
    hooks: { streamWrite: scrubLine },
    ...(stream ? { stream } : {}),
  };
}
