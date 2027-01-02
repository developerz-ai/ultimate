// Single responsibility: pins the BUILTIN SCALAR validators' accept/reject contract at the public
// `validate()` boundary. Split from `validators.test.ts`, which keeps the combinators
// (object/array/union/record/refine/nullable/optional) — the two halves answer different
// questions and together were over the 500-line ceiling.

import { describe, expect, test } from 'bun:test';
import { toJsonSchema } from './json-schema';
import { sampleInput } from './sample';
import { issueRuleFacts } from './schema-rules';
import { type StandardResult, validate } from './standard';
import { builtinT } from './validators';
import { toWireSchema } from './wire-schema';

/** The rule each issue names: a refusal for the wrong reason, or an empty `issues`, is a failure. */
const rulesOf = (result: StandardResult<unknown>): readonly (string | undefined)[] | undefined =>
  result.issues?.map((issue) => issueRuleFacts(issue).rule);

const UUID = '018f4a1c-1b2c-7d3e-8f90-abcdef012345';

describe('builtinT.string', () => {
  test('rejects an empty string by default', () => {
    expect(rulesOf(validate(builtinT.string, ''))).toEqual(['string.min']);
  });

  test('rejects non-strings', () => {
    expect(rulesOf(validate(builtinT.string, 123))).toEqual(['type']);
  });

  test('a pattern keeps its flags, in the check and in the message', () => {
    // The node held `regex.source` alone, so `new RegExp(node.pattern)` was a DIFFERENT regex:
    // `/^[a-z]+$/i` refused `ABC` and the error quoted the pattern that would have matched it.
    const insensitive = builtinT.string.pattern(/^[a-z]+$/i);
    expect(insensitive.node.patternFlags).toBe('i');
    expect(validate(insensitive, 'ABC').issues).toBeUndefined();
    expect(validate(insensitive, 'abc').issues).toBeUndefined();
    expect(rulesOf(validate(insensitive, 'A1'))).toEqual(['string.pattern']);
    expect(validate(insensitive, 'A1').issues?.[0]?.message).toContain('/^[a-z]+$/i');
    // An unflagged pattern carries no flags field and its message is unchanged.
    const plain = builtinT.string.pattern(/^[a-z]+$/);
    expect(plain.node.patternFlags).toBeUndefined();
    expect(rulesOf(validate(plain, 'ABC'))).toEqual(['string.pattern']);
  });

  test('min/max/pattern chain onto a new schema without mutating the original', () => {
    const withMin = builtinT.string.min(3);
    expect(withMin.node.minLength).toBe(3);
    expect(builtinT.string.node.minLength).toBe(1);

    const withMax = builtinT.string.max(5);
    expect(withMax.node.maxLength).toBe(5);
    expect(builtinT.string.node.maxLength).toBeUndefined();

    const withPattern = builtinT.string.pattern(/^[a-z]+$/);
    expect(withPattern.node.pattern).toBe('^[a-z]+$');
    expect(builtinT.string.node.pattern).toBeUndefined();
  });

  test('min/max count characters, the unit the emitted JSON Schema promises', () => {
    // JSON Schema defines `minLength`/`maxLength` over CODE POINTS, and the message already said
    // "chars" — but the check counted UTF-16 code units, so `t.string.max(1)` refused a value a
    // human, the published schema and Postgres' `char_length` all read as one character.
    expect(validate(builtinT.string.max(1), '👍').issues).toBeUndefined();
    expect(rulesOf(validate(builtinT.string.max(1), '👍👍'))).toEqual(['string.max']);
    expect(validate(builtinT.string.min(2), '👍👍').issues).toBeUndefined();
    expect(rulesOf(validate(builtinT.string.min(2), '👍'))).toEqual(['string.min']);
  });

  test('a global pattern gives the same verdict every time it is asked', () => {
    // The RegExp is compiled once per schema now; a `g` flag carries `lastIndex` between calls,
    // so the second `.test()` of an identical value would answer `false`.
    const global = builtinT.string.pattern(/[a-z]+/g);
    expect(validate(global, 'abc').issues).toBeUndefined();
    expect(validate(global, 'abc').issues).toBeUndefined();
    expect(validate(global, 'abc').issues).toBeUndefined();
  });

  test('enforces min/max/pattern once chained', () => {
    const schema = builtinT.string
      .min(3)
      .max(5)
      .pattern(/^[a-z]+$/);
    expect(rulesOf(validate(schema, 'ab'))).toEqual(['string.min']);
    expect(rulesOf(validate(schema, 'abcdef'))).toEqual(['string.max']);
    expect(rulesOf(validate(schema, 'ABC'))).toEqual(['string.pattern']);
    expect(validate(schema, 'abc').issues).toBeUndefined();
  });
});

describe('builtinT.number', () => {
  test('accepts finite numbers, rejects non-finite and non-numbers', () => {
    expect(validate(builtinT.number, 5).issues).toBeUndefined();
    expect(rulesOf(validate(builtinT.number, Number.POSITIVE_INFINITY))).toEqual(['type']);
    expect(rulesOf(validate(builtinT.number, Number.NaN))).toEqual(['type']);
    expect(rulesOf(validate(builtinT.number, '5'))).toEqual(['type']);
  });

  test('min/max/int chain onto a new schema without mutating the original', () => {
    const withMin = builtinT.number.min(5);
    expect(withMin.node.minimum).toBe(5);
    expect(builtinT.number.node.minimum).toBeUndefined();

    const withMax = builtinT.number.max(10);
    expect(withMax.node.maximum).toBe(10);
    expect(builtinT.number.node.maximum).toBeUndefined();

    const withInt = builtinT.number.int();
    expect(withInt.node.integer).toBe(true);
    expect(builtinT.number.node.integer).toBeUndefined();
  });

  test('enforces min/max/int once chained', () => {
    const schema = builtinT.number.min(1).max(10).int();
    expect(rulesOf(validate(schema, 0))).toEqual(['number.min']);
    expect(rulesOf(validate(schema, 11))).toEqual(['number.max']);
    expect(rulesOf(validate(schema, 5.5))).toEqual(['number.integer']);
    expect(validate(schema, 5).issues).toBeUndefined();
  });

  // The defect `money-value.ts` already carries the write-up for fixing one file over, in the
  // validator every `t.number.int()` field on every action goes through. 2^53 IS a whole number,
  // so `Number.isInteger` accepted it at the boundary, the policy gate and the handler ran, and
  // the row write refused it as a 500 — the same value refused twice, once with a field path and
  // once without.
  test('int() demands a SAFE integer, not merely a whole one', () => {
    const int = builtinT.number.int();
    expect(validate(int, Number.MAX_SAFE_INTEGER).issues).toBeUndefined();
    expect(validate(int, -Number.MAX_SAFE_INTEGER).issues).toBeUndefined();
    expect(rulesOf(validate(int, 2 ** 53))).toEqual(['number.integer']);
    expect(rulesOf(validate(int, -(2 ** 53)))).toEqual(['number.integer']);
    expect(rulesOf(validate(int, 2 ** 53 + 2))).toEqual(['number.integer']);
  });

  // The message states the rule that fired, because `expected an integer` is false about a value
  // that IS one — and it still names no part of the value, which is `describe-value.ts`'s rule.
  test('the refusal names the rule, and never the value', () => {
    const message = validate(builtinT.number.int(), 2 ** 53).issues?.[0]?.message;
    expect(message).toBe('expected a safe integer, received a number');
    expect(message).not.toContain('9007199254740992');
  });
});

describe('builtinT.boolean', () => {
  test('accepts booleans only', () => {
    expect(validate(builtinT.boolean, true).issues).toBeUndefined();
    expect(validate(builtinT.boolean, false).issues).toBeUndefined();
    expect(rulesOf(validate(builtinT.boolean, 'true'))).toEqual(['type']);
  });
});

describe('builtinT.uuid', () => {
  test('accepts a valid uuid', () => {
    expect(validate(builtinT.uuid, UUID).issues).toBeUndefined();
  });

  test('rejects a malformed uuid', () => {
    expect(rulesOf(validate(builtinT.uuid, 'not-a-uuid'))).toEqual(['string.format']);
    expect(rulesOf(validate(builtinT.uuid, '018f4a1c-1b2c-7d3e-8f90-abcdef01234'))).toEqual([
      'string.format',
    ]);
  });
});

describe('builtinT.email', () => {
  test('accepts a valid email address', () => {
    expect(validate(builtinT.email, 'dev@example.com').issues).toBeUndefined();
  });

  test('rejects a malformed email address', () => {
    expect(rulesOf(validate(builtinT.email, 'not-an-email'))).toEqual(['string.format']);
    expect(rulesOf(validate(builtinT.email, 'missing-domain@'))).toEqual(['string.format']);
  });

  // A mail program reads `me@a.com` out of each, so one inbox counts as any number of people.
  const MANY_WAYS = [
    'x<me@a.com>',
    'x,me@a.com',
    'me@a.com;x',
    'x:me@a.com',
    '(x)me@a.com',
    'me@a.com(x)',
    '"me"@a.com',
    'm\\e@a.com',
  ];

  test('takes one inbox written many ways on 33.x, which 34.0.0 refuses', () => {
    for (const written of MANY_WAYS) {
      expect(validate(builtinT.email, written).issues).toBeUndefined();
    }
  });

  test('refuses them with the pattern the README gives a form, which is published', () => {
    const typed = builtinT.email.pattern(/^[^()<>[\]:;,\\"]+$/);
    for (const written of MANY_WAYS) {
      expect(rulesOf(validate(typed, written))).toEqual(['string.pattern']);
    }
    for (const plain of ["o'brien+news=1/2@mail.example.co.uk", 'jürgen@münchen.example']) {
      expect(validate(typed, plain).issues).toBeUndefined();
    }
    // In what a generated client reads, and in what an agent does, which is told no format.
    const signUp = builtinT.object({ email: typed });
    const pattern = '^[^()<>[\\]:;,\\\\"]+$';
    expect(toJsonSchema(signUp).properties?.['email']).toEqual({
      type: 'string',
      format: 'email',
      pattern,
    });
    expect(toWireSchema(signUp).properties?.['email']).toEqual({ type: 'string', pattern });
    expect(validate(typed, sampleInput(typed)).issues).toBeUndefined();
  });
});

describe('builtinT.url', () => {
  test('accepts a valid absolute URL', () => {
    expect(validate(builtinT.url, 'https://example.com/path').issues).toBeUndefined();
  });

  test('rejects a relative path', () => {
    expect(rulesOf(validate(builtinT.url, '/path/to/thing'))).toEqual(['string.format']);
  });
});

describe('builtinT.date', () => {
  test('accepts a Date, an ISO string and a timestamp number', () => {
    expect(validate(builtinT.date, new Date('2024-01-01')).issues).toBeUndefined();
    expect(validate(builtinT.date, '2024-01-01T00:00:00.000Z').issues).toBeUndefined();
    expect(validate(builtinT.date, Date.now()).issues).toBeUndefined();
  });

  test('an invalid Date instance fails gracefully instead of throwing', () => {
    // `expected()` -> `describeValue()` used to call `.toISOString()` unconditionally, which
    // throws a RangeError for an invalid Date — this asserts the fixed, graceful behavior.
    const result = validate(builtinT.date, new Date('not-a-date'));
    expect(rulesOf(result)).toEqual(['type']);
    expect(result.issues?.[0]?.message).toContain('invalid Date');
  });

  test('rejects a string that produces NaN when parsed', () => {
    expect(rulesOf(validate(builtinT.date, 'definitely not a date'))).toEqual(['string.format']);
  });

  test('rejects other types entirely', () => {
    expect(rulesOf(validate(builtinT.date, true))).toEqual(['type']);
    expect(rulesOf(validate(builtinT.date, null))).toEqual(['type']);
  });

  test('refuses a zone-less date-time: one wire value must not be two instants', () => {
    // `new Date('2026-08-19T10:00')` resolves through the HOST process's zone — 14:00Z on a
    // TZ=America/New_York pod, 10:00Z on a TZ=UTC one, from the identical request.
    for (const zoneless of ['2026-08-19T10:00', '2026-08-19T10:00:00.500', '2026-08-19 10:00:00']) {
      const result = validate(builtinT.date, zoneless);
      expect(result.issues?.[0]?.message).toContain('an offset or Z');
    }
  });

  test('a date-only form still passes — no clock time, and UTC by specification', () => {
    const result = validate(builtinT.date, '2026-08-19');
    expect(result.issues).toBeUndefined();
    if (result.issues === undefined) {
      expect(result.value.toISOString()).toBe('2026-08-19T00:00:00.000Z');
    }
  });

  test('an offset or Z names its own instant, so both are accepted', () => {
    expect(validate(builtinT.date, '2026-08-19T10:00:00Z').issues).toBeUndefined();
    expect(validate(builtinT.date, '2026-08-19T10:00:00-04:00').issues).toBeUndefined();
    expect(validate(builtinT.date, '2026-08-19T10:00-04:00').issues).toBeUndefined();
  });
});

/**
 * **A MIRROR of `isValidTimeZone`'s corpus in `packages/time/src/zones.test.ts`, name for name, and
 * it must move with it.**
 *
 * There is no longer a third statement to mirror: `@ultimat3/core` re-exports THIS predicate over
 * the declared `core -> schema` edge `As of 2026-08-27`, so the config validator and `t.timezone`
 * are one function and `timezone-validator-pin.test.ts` is deleted. `@ultimat3/time`'s
 * `canonicalTimeZone` remains its own, because it answers the canonical SPELLING with a memo a
 * request header can hit — a different question with a different cost.
 *
 * This is the local half of that comparison, and the reason it is not merely a pin: this predicate
 * is the one that judges **caller input** — `t.timezone` is a field on a request body, so a name
 * accepted here reaches a `format` call that refuses it.
 */
describe('builtinT.timezone', () => {
  test('accepts a valid IANA time zone', () => {
    expect(validate(builtinT.timezone, 'America/New_York').issues).toBeUndefined();
  });

  test('rejects an unknown time zone', () => {
    expect(rulesOf(validate(builtinT.timezone, 'Not/AZone'))).toEqual(['string.format']);
  });

  // ICU 78 (Bun 1.4) RESOLVES every one of these where ICU 75 threw, which is how the bare `Intl`
  // probe this replaced started accepting them. One case per name, named, so a later ICU bump that
  // reopens one fails with the name in the report.
  const ABBREVIATIONS = [
    'CET',
    'EET',
    'MET',
    'WET',
    'EST',
    'MST',
    'HST',
    'GMT',
    'GMT0',
    'UCT',
    'Zulu',
    'EST5EDT',
    'CST6CDT',
    'MST7MDT',
    'PST8PDT',
  ];

  test.each(ABBREVIATIONS)('refuses %s — an abbreviation carries no DST rule', (zone) => {
    expect(rulesOf(validate(builtinT.timezone, zone))).toEqual(['string.format']);
    // Every casing, because `Intl` accepts every casing of every name it accepts at all.
    expect(rulesOf(validate(builtinT.timezone, zone.toLowerCase()))).toEqual(['string.format']);
  });

  // Single-label `backward` links name real zones, and refusing them is deliberate rather than ICU
  // drift: no structural rule keeps `CET` out and lets `Japan` in, both being one label.
  test.each(['Japan', 'GB', 'Eire', 'W-SU', 'PRC', 'ROK', 'Singapore', 'Israel', 'Universal'])(
    'refuses the single-label legacy link %s',
    (zone) => {
      expect(rulesOf(validate(builtinT.timezone, zone))).toEqual(['string.format']);
    },
  );

  // A fixed offset has no DST rules, and ES2024 `Intl` accepted these long before ICU 78 — so this
  // class has been reaching `t.timezone` off the wire under every runtime this framework has
  // shipped on, which is what makes this the worst of the three sites.
  test.each(['+01:00', '-05:00', '+0100', '-08'])('refuses the bare offset %s', (zone) => {
    expect(rulesOf(validate(builtinT.timezone, zone))).toEqual(['string.format']);
  });

  test.each(['Europe/Berlin', 'UTC', 'utc', 'US/Eastern', 'Asia/Calcutta', 'Etc/GMT+2'])(
    'still accepts %s',
    (zone) => {
      expect(validate(builtinT.timezone, zone).issues).toBeUndefined();
    },
  );

  test.each(['', ' ', 'Mars/Olympus', 'Europe/Berlin ', 'Not a zone'])(
    'refuses %p, which is not a zone at all',
    (zone) => {
      expect(rulesOf(validate(builtinT.timezone, zone))).toEqual(['string.format']);
    },
  );

  /**
   * The other direction, and the reason it is not just a longer hardcoded list: the rule must be
   * exactly as wide as the runtime's own canonical set, and nothing in the corpus above would
   * notice a rule that narrowed — `/^[A-Za-z_]+\/[A-Za-z_]+$/` refuses
   * `America/Argentina/Buenos_Aires` and `Etc/GMT+2` while passing every case above it.
   */
  test('accepts every zone the runtime itself lists, three-part and signed names included', () => {
    const listed = Intl.supportedValuesOf('timeZone');
    expect(listed.length).toBeGreaterThan(100);
    expect(listed.filter((zone) => validate(builtinT.timezone, zone).issues !== undefined)).toEqual(
      [],
    );
    expect(listed).toContain('America/Argentina/Buenos_Aires');
  });
});

describe('builtinT.locale', () => {
  test('accepts a valid BCP-47 locale', () => {
    expect(validate(builtinT.locale, 'es-419').issues).toBeUndefined();
  });

  test('rejects a malformed locale tag', () => {
    expect(rulesOf(validate(builtinT.locale, '!!!not-a-locale!!!'))).toEqual(['string.format']);
  });
});

describe('builtinT.slug', () => {
  test('accepts a lowercase-hyphenated slug', () => {
    expect(validate(builtinT.slug, 'hello-world').issues).toBeUndefined();
  });

  test('rejects spaces, uppercase and leading/trailing hyphens', () => {
    expect(rulesOf(validate(builtinT.slug, 'Hello World'))).toEqual(['string.pattern']);
    expect(rulesOf(validate(builtinT.slug, '-hello'))).toEqual(['string.pattern']);
    expect(rulesOf(validate(builtinT.slug, 'hello--world'))).toEqual(['string.pattern']);
  });
});

describe('builtinT.cursor', () => {
  test('accepts a base64url-ish opaque cursor', () => {
    expect(validate(builtinT.cursor, 'abc123_-XYZ').issues).toBeUndefined();
  });

  test('rejects characters outside the base64url alphabet', () => {
    expect(rulesOf(validate(builtinT.cursor, 'abc 123'))).toEqual(['string.pattern']);
    expect(rulesOf(validate(builtinT.cursor, 'abc+123'))).toEqual(['string.pattern']);
  });
});

describe('builtinT.url takes only what the URL parser reads as written', () => {
  // `URL.canParse` strips these in silence, so the string that validated and was stored is not the
  // URL that was validated: `' https://a.b'` in an `href` is a relative path.
  test.each([
    ' https://example.com',
    'https://example.com ',
    '\thttps://example.com',
    'https://example.com\n',
    'https://exa\nmple.com/path',
    'https://example.com/pa\tth',
    'https://example.com/\r',
    '\u0000https://example.com',
  ])('refuses %j', (value) => {
    // A NUL is refused before the parser runs, as no string may carry one.
    const rule = value.includes('\u0000') ? 'type' : 'string.format';
    expect(rulesOf(validate(builtinT.url, value))).toEqual([rule]);
  });

  test.each([
    'https://example.com',
    'https://example.com/path?q=a%20b#frag',
    'HTTPS://Example.com/Path',
    'https://example.com/a b',
    'mailto:someone@example.com',
  ])('still accepts %j, returned as written', (value) => {
    expect(validate(builtinT.url, value)).toEqual({ value });
  });
});
