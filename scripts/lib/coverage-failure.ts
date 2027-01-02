// What a red suite says: the tests its JUnit report names, for the console may have to be cut, and
// what the console had beside them.

import { quoteArg } from '../../packages/cli/src/shell-quote';
import { redactedText } from '../../packages/cli/src/verify-stalled-redact';
import { singleLine } from '../../packages/core/src/error-render';
import { failedTests } from '../flake-hunt-parse';
import { unitOf } from './coverage-units';
import { junitCases } from './junit-report';

/** The names of the tests the report says failed; undefined when it says none, or cannot be read. */
function junitFailureNames(xml: string): readonly string[] | undefined {
  const failed = junitCases(xml)?.filter(({ outcome }) => outcome === 'failed') ?? [];
  return failed.length === 0 ? undefined : failed.map(({ name }) => singleLine(redactedText(name)));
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
  // A repeated title says nothing about the body, which may hold the only assertion message.
  const consoleLines = reported
    ? lines.filter((line) => {
        const annotation = /^::error\b(.*?)::(.*)$/.exec(line);
        if (annotation === null) return true;
        const body = annotation[2]?.trim() ?? '';
        return !errors.has(body.replace(/^error:\s*/, '')) && !reported.includes(body);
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
