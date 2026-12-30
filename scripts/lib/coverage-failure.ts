// Bun's JUnit report frames test names independently of the console, which may have to be cut.

import { quoteArg } from '../../packages/cli/src/shell-quote';
import { redactedText } from '../../packages/cli/src/verify-stalled-redact';
import { singleLine } from '../../packages/core/src/error-render';
import { failedTests } from '../flake-hunt-parse';
import { unitOf } from './coverage-units';

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  quot: '"',
};

function nameOf(encoded: string): string | undefined {
  let valid = true;
  const decoded = encoded.replace(/&([^&;]*);|&/g, (_, entity: string | undefined) => {
    if (entity !== undefined && Object.hasOwn(ENTITIES, entity)) return ENTITIES[entity] ?? '';
    const value = /^#x[\da-f]+$/i.test(entity ?? '')
      ? Number.parseInt(entity?.slice(2) ?? '', 16)
      : /^#\d+$/.test(entity ?? '')
        ? Number(entity?.slice(1))
        : 0;
    if (
      value === 9 ||
      value === 10 ||
      value === 13 ||
      (value >= 32 && value <= 0xd7ff) ||
      (value >= 0xe000 && value <= 0xfffd) ||
      (value >= 0x10000 && value <= 0x10ffff)
    ) {
      return String.fromCodePoint(value);
    }
    valid = false;
    return '';
  });
  return valid ? singleLine(redactedText(decoded)) : undefined;
}

/** Only Bun's flat report grammar, not general XML. No recovery from broken framing. */
function junitFailureNames(xml: string): readonly string[] | undefined {
  const token =
    /[^<]+|<\?xml\s[^<>]*\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/(\w+)\s*>|<(\w+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/gy;
  const names: string[] = [];
  const stack: string[] = [];
  let rootSeen = false;
  let current: { name: string; failed: boolean } | undefined;
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    if (match === null) return undefined;
    const [text, close, open, attrs, empty] = match;
    const parent = stack.at(-1);
    const attributes = new Map<string, string>();
    for (const [, key, value] of (attrs ?? '').matchAll(/\s([\w:-]+)="([^"]*)"/g)) {
      if (key === undefined || value === undefined || attributes.has(key)) return undefined;
      attributes.set(key, value);
    }
    if (close !== undefined) {
      if (stack.pop() !== close) return undefined;
      if (close === 'testcase') {
        if (current?.failed) {
          const name = nameOf(current.name);
          if (name === undefined) return undefined;
          names.push(name);
        }
        current = undefined;
      }
    } else if (open === 'testsuites' && !rootSeen && parent === undefined) {
      rootSeen = true;
    } else if (open === 'testcase' && parent === 'testsuite') {
      const encoded = attributes.get('name');
      if (encoded === undefined) return undefined;
      if (empty !== '/') current = { name: encoded, failed: false };
    } else if (open === 'failure' && parent === 'testcase' && current !== undefined) {
      current.failed = true;
    } else if (open !== undefined) {
      if (
        !(
          (open === 'testsuite' && parent === 'testsuites') ||
          (open === 'properties' && (parent === 'testsuites' || parent === 'testsuite')) ||
          (open === 'property' && parent === 'properties') ||
          (['skipped', 'flakyFailure', 'rerunFailure'].includes(open) && parent === 'testcase')
        )
      ) {
        return undefined;
      }
    } else if (
      text.trim() !== '' &&
      !(text.startsWith('<?xml ') && match.index === 0) &&
      parent !== 'failure' &&
      parent !== 'flakyFailure' &&
      parent !== 'rerunFailure' &&
      parent !== 'skipped' &&
      parent !== 'property'
    ) {
      return undefined;
    }
    if (open !== undefined && empty !== '/') stack.push(open);
  }
  return rootSeen && stack.length === 0 && names.length > 0 ? names : undefined;
}

const UNNAMED_TAIL_LINES = 20;

/** The console is already redacted as a whole. Never promote a line from the raw console. */
export function suiteFailure(
  name: string,
  exitCode: number,
  shown: string,
  red: readonly string[] = failedTests(shown).map(({ file }) => file),
  junit?: string,
): { code: string; cause: string; fix: string } | undefined {
  if (exitCode === 0) return undefined;
  const unit = unitOf(name);
  const lines = shown.split('\n').map((line) => line.trim());
  const reported = junit === undefined ? undefined : junitFailureNames(junit);
  const named =
    reported?.map((title) => `(fail) ${title}`) ??
    [...new Set(lines.filter((line) => /^\(fail\)/.test(line)))].map(singleLine);
  const tests = named.slice(0, 12);
  const isDetail = /^error:|^::error\b|^(?!\((?:pass|fail)\)).*\btimed out\b/;
  const errors = new Set(
    lines.filter((line) => /^error:/.test(line)).map((line) => line.slice(6).trim()),
  );
  // Only exact repeats are redundant; an annotation can carry an unrelated runner failure.
  const consoleLines = reported
    ? lines.filter((line) => {
        const annotation = /^::error\b(.*?)::(.*)$/.exec(line);
        if (annotation === null) return true;
        const title = /(?:^|[ ,])title=([^,]*)/.exec(annotation[1] ?? '')?.[1];
        const body = annotation[2]?.trim() ?? '';
        return (
          !errors.has(body.replace(/^error:\s*/, '')) &&
          !reported.includes(title ?? '') &&
          !reported.includes(body)
        );
      })
    : lines;
  const details = [...new Set(consoleLines.filter((line) => isDetail.test(line)))].slice(0, 12);
  const files = [...new Set(red)].slice(0, 5).map(singleLine);
  // What an assertion received still matters when a name alone cannot explain a failure.
  const diff = lines.filter((line) => /^(?:[-+]\s|Expected:|Received:)/.test(line)).slice(0, 24);
  const cut = lines.some((line) => line.includes('[the rest is not shown:'));
  const tail =
    cut || (tests.length === 0 && details.length === 0 && diff.length === 0)
      ? consoleLines
          .filter((line) => line !== '' && !/^\(fail\)/.test(line))
          .slice(-UNNAMED_TAIL_LINES)
      : [];
  return {
    code: 'X_TEST_FAILED',
    cause: [
      `bun test ${unit.test} failed when run alone${files.length > 0 ? ` in ${files.join(', ')}` : ''}`,
      ...tests.map((title) => `      ${title}`),
      ...(named.length > tests.length
        ? [`      and ${String(named.length - tests.length)} more`]
        : []),
      ...(details.length > 0 ? [`      ${details.map(singleLine).join(' | ')}`] : []),
      ...(diff.length > 0
        ? [`      the assertion's diff: ${diff.map(singleLine).join(' | ')}`]
        : []),
      ...(tail.length > 0
        ? [`      exit ${String(exitCode)}, and the run ended: ${tail.map(singleLine).join(' | ')}`]
        : []),
    ].join('\n'),
    fix: `bun test ${quoteArg(unit.test)}   # fix what it reports; a suite green only beside other packages depends on something another package registered first`,
  };
}
