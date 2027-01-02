// Each test of a `bun test --reporter=junit --reporter-junit-suites=flat` report: who it is, how it
// ended and what its failure said. The report frames every test on its own, so what one of them
// printed can hide or end nothing of another, as it does in the console's text.

/** How a test ended. `retried`: it failed, and a retry of the same run passed. */
export type JUnitOutcome = 'passed' | 'failed' | 'skipped' | 'retried';

export interface JUnitCase {
  /** The file as Bun names it, from the root it ran in; absent when the report says none. */
  readonly file?: string;
  /** The whole name, its describes in front: `outer > inner > adds`. */
  readonly name: string;
  readonly outcome: JUnitOutcome;
  /** What each failure said, its message and stack; empty for a test that did not fail. */
  readonly text: string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  quot: '"',
};

const isXmlCharacter = (value: number): boolean =>
  value === 9 ||
  value === 10 ||
  value === 13 ||
  (value >= 32 && value <= 0xd7ff) ||
  (value >= 0xe000 && value <= 0xfffd) ||
  (value >= 0x10000 && value <= 0x10ffff);

/** `encoded` with its entities read; undefined when one of them is none XML has. */
function decoded(encoded: string): string | undefined {
  let valid = true;
  const text = encoded.replace(/&([^&;]*);|&/g, (_, entity: string | undefined) => {
    if (entity !== undefined && Object.hasOwn(ENTITIES, entity)) return ENTITIES[entity] ?? '';
    const value = /^#x[\da-f]+$/i.test(entity ?? '')
      ? Number.parseInt(entity?.slice(2) ?? '', 16)
      : /^#\d+$/.test(entity ?? '')
        ? Number(entity?.slice(1))
        : 0;
    if (isXmlCharacter(value)) return String.fromCodePoint(value);
    valid = false;
    return '';
  });
  return valid ? text : undefined;
}

const TOKEN =
  /[^<]+|<\?xml\s[^<>]*\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/(\w+)\s*>|<(\w+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/gy;
/** What a test's own element may hold, and what each says of how the test ended. */
const ENDINGS = new Map<string, JUnitOutcome>([
  ['failure', 'failed'],
  ['skipped', 'skipped'],
  ['flakyFailure', 'retried'],
  ['rerunFailure', 'retried'],
]);
/** A failure outranks the rest: a test that failed twice has a `rerunFailure` beside it. */
const worse = (one: JUnitOutcome, other: JUnitOutcome): JUnitOutcome =>
  one === 'failed' || other === 'passed' ? one : other;

/** The elements each one may stand in. */
const STANDS_IN = new Map<string, readonly string[]>([
  ['testsuite', ['testsuites']],
  ['testcase', ['testsuite']],
  ['properties', ['testsuites', 'testsuite']],
  ['property', ['properties']],
  ...[...ENDINGS.keys()].map((one): [string, readonly string[]] => [one, ['testcase']]),
]);
const HOLDS_TEXT = new Set([...ENDINGS.keys(), 'property']);

interface Reading {
  readonly name: string;
  readonly file?: string;
  outcome: JUnitOutcome;
  readonly said: string[];
}

function attributesOf(written: string): ReadonlyMap<string, string> | undefined {
  const attributes = new Map<string, string>();
  for (const [, key, value] of written.matchAll(/\s([\w:-]+)="([^"]*)"/g)) {
    const text = value === undefined ? undefined : decoded(value);
    if (key === undefined || text === undefined || attributes.has(key)) return undefined;
    attributes.set(key, text);
  }
  return attributes;
}

/**
 * The report's tests, in its order. Only Bun's flat report grammar, not general XML, and no recovery
 * from broken framing: a report that ends early or holds what Bun never writes is undefined, for a
 * test left out of it unseen would read as one that did not fail.
 */
export function junitCases(xml: string): readonly JUnitCase[] | undefined {
  const cases: JUnitCase[] = [];
  const stack: string[] = [];
  let rootSeen = false;
  let current: Reading | undefined;
  let body = '';
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < xml.length) {
    const match = TOKEN.exec(xml);
    if (match === null) return undefined;
    const [text, close, open, written, empty] = match;
    const parent = stack.at(-1);
    if (close !== undefined) {
      if (stack.pop() !== close) return undefined;
      if (ENDINGS.has(close) && body.trim() !== '') current?.said.splice(-1, 1, body.trimEnd());
      if (close === 'testcase' && current !== undefined) {
        cases.push(caseOf(current));
        current = undefined;
      }
      continue;
    }
    if (open === undefined) {
      if (text.startsWith('<?xml ') && match.index === 0) continue;
      if (parent !== undefined && HOLDS_TEXT.has(parent)) {
        const said = text.startsWith('<![CDATA[') ? text.slice(9, -3) : decoded(text);
        if (said === undefined) return undefined;
        body += said;
      } else if (text.trim() !== '') return undefined;
      continue;
    }
    const attributes = attributesOf(written ?? '');
    if (attributes === undefined) return undefined;
    if (open === 'testsuites') {
      if (rootSeen || parent !== undefined) return undefined;
      rootSeen = true;
    } else if (parent === undefined || STANDS_IN.get(open)?.includes(parent) !== true)
      return undefined;
    const ending = ENDINGS.get(open);
    if (open === 'testcase') {
      const [name, file] = [attributes.get('name'), attributes.get('file')];
      if (name === undefined) return undefined;
      current = { name, ...(file === undefined ? {} : { file }), outcome: 'passed', said: [] };
      if (empty === '/') {
        cases.push(caseOf(current));
        current = undefined;
      }
    } else if (ending !== undefined && current !== undefined) {
      current.outcome = worse(current.outcome, ending);
      const [type, message] = [attributes.get('type'), attributes.get('message')];
      current.said.push([type, message].filter((one) => one !== undefined).join(': '));
      body = '';
    }
    if (empty !== '/') stack.push(open);
  }
  return rootSeen && stack.length === 0 ? cases : undefined;
}

const caseOf = ({ name, file, outcome, said }: Reading): JUnitCase => ({
  name,
  ...(file === undefined ? {} : { file }),
  outcome,
  text: outcome === 'failed' ? said.filter((one) => one !== '').join('\n\n') : '',
});
