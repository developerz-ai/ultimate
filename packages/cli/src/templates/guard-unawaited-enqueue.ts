// The `unawaited-enqueue` guard: a job's `.enqueue()` is awaited. The scaffold's Biome rule
// (`noFloatingPromises`) reads only types declared in the app — a call through a package's type is
// invisible to it (measured on 2.6.10) — and every job handle's type is `@ultimat3/jobs`'.

import { guardCode } from './guard';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'unawaited-enqueue';
const CODE = guardCode(NAME);

const source =
  (): string => `// unawaited-enqueue: a job's \`.enqueue()\` is awaited, or its promise is handed to something that is.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: \`sendReceipt.enqueue({ id });\` with no \`await\` answers the request before the job is
// written. A queue that refuses it — the key, the input, the database — rejects a promise nobody
// holds, and inside a transaction the enqueue lands after the commit it was meant to be part of.
// The caller is told it worked. Biome's \`noFloatingPromises\` cannot say so: it follows no type out
// of the app, and a job handle's is a package's.
// Read: a statement that IS a \`<handle>.enqueue(…)\` call, anywhere under apps/ and packages/ but a
// test. Not read: a call returned, assigned, passed on, or an arrow's whole body — its promise has
// a holder. Admitted: \`void\`, which says it on the line, and a \`// why:\` on it or the line above.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface SourceFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

/**
 * \`handle.enqueue(\` or \`api.jobs.handle.enqueue(\` where a statement can start. A \`)\` before it is
 * an \`if (…)\`'s, with the call its one statement.
 */
const STATEMENT = /(^|[;{})]|\\belse\\b)(\\s*)((?:[A-Za-z_$][\\w$]*\\s*\\??\\.\\s*)+)enqueue\\s*\\(/g;
const WHY = /\\/\\/\\s*why:/;

/** Comments and string bodies blanked IN PLACE, so a line number still points at the source. */
const blank = (text: string): string =>
  text
    .replaceAll(/\\/\\*[\\s\\S]*?\\*\\//g, (match) => match.replaceAll(/[^\\n]/g, ' '))
    .replaceAll(/(?<![:\\w])\\/\\/[^\\n]*/g, (match) => ' '.repeat(match.length))
    .replaceAll(/'(?:[^'\\\\\\n]|\\\\.)*'|"(?:[^"\\\\\\n]|\\\\.)*"|\`(?:[^\`\\\\]|\\\\.)*\`/g, (match) =>
      match.replaceAll(/[^\\n]/g, ' '),
    );

/** What follows the call's closing \`)\`: \`.then(…)\` or \`.catch(…)\` is a holder. */
const afterCall = (text: string, open: number): string => {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (depth === 0) return text.slice(index + 1, index + 40).trimStart();
  }
  return '';
};

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function unawaitedEnqueues(files: readonly SourceFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const lines = file.source.split('\\n');
    const text = blank(file.source);
    for (const match of text.matchAll(STATEMENT)) {
      if (/^\\??\\.\\s*(?:then|catch)\\b/.test(afterCall(text, match.index + match[0].length - 1))) {
        continue;
      }
      const handle = (match[3] ?? '').replaceAll(/\\s+/g, '').replace(/\\??\\.$/, '');
      // The super-call and a class's own method are not a job's.
      if (handle === 'super' || handle === 'this') continue;
      const start = match.index + (match[1] ?? '').length + (match[2] ?? '').length;
      const line = text.slice(0, start).split('\\n').length;
      if (WHY.test(lines[line - 1] ?? '') || WHY.test(lines[line - 2] ?? '')) continue;
      const at = \`\${file.path}:\${line}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} calls \${handle}.enqueue() and drops its promise — a refused enqueue is lost, and the caller answers as if the job were queued\`,
        fix: \`await \${handle}.enqueue(…) at \${at} — or void it there with a // why: naming what may be lost — then: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

/** Every source file but a test, where a dropped promise fails the test that dropped it. */
export const readsFile = (path: string): boolean => !/\\.test\\.tsx?$/.test(path);

export const guard: Guard = {
  summary: 'a job is enqueued with await, so a refused enqueue is never lost',
  // Report-only where an app predates the rule; \`x new\` writes the "error" row.
  severity: 'warning',
  async check(_root, sources) {
    // The run's ONE read of the source: every guard asking for this glob shares the walk.
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return unawaitedEnqueues(
      code
        .filter((file) => readsFile(file.path))
        .map((file) => ({ path: file.path, source: file.text })),
    );
  },
};
`;

const test =
  (): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { readsFile, unawaitedEnqueues } from './unawaited-enqueue';

const found = (source: string) =>
  unawaitedEnqueues([{ path: 'apps/web/app/order/service.ts', source }]);

unitTest('an enqueue nobody awaits is refused at its line, by its handle', () => {
  const findings = found('const id = one;\\n  sendReceipt.enqueue({ id });\\n');
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${CODE}');
  expect(findings[0]?.at).toBe('apps/web/app/order/service.ts:2');
  expect(findings[0]?.fix).toStartWith('await sendReceipt.enqueue(…)');
});

unitTest('a handle reached through a facade, an if and an else are the same statement', () => {
  expect(found('{ api.jobs.sendReceipt.enqueue({ id }); }')[0]?.cause).toContain('api.jobs');
  expect(found('if (paid) sendReceipt.enqueue({ id });')).toHaveLength(1);
  expect(found('if (paid) return; else sendReceipt.enqueue({ id });')).toHaveLength(1);
  expect(found('if (paid) {\\n  sendReceipt.enqueue({\\n    id,\\n  });\\n}')[0]?.at).toEndWith(':2');
});

unitTest('a promise something holds is not refused', () => {
  for (const held of [
    'await sendReceipt.enqueue({ id });',
    'const run = await sendReceipt.enqueue({ id });',
    'const run = sendReceipt.enqueue({ id });',
    'return sendReceipt.enqueue({ id });',
    'const later = () => sendReceipt.enqueue({ id });',
    'await Promise.all([sendReceipt.enqueue({ id }), ship.enqueue({ id })]);',
    'sendReceipt.enqueue({ id }).catch(report);',
  ]) {
    expect(found(held)).toEqual([]);
  }
});

unitTest('void and a why: are the two ways to say it is meant', () => {
  expect(found('void sendReceipt.enqueue({ id });')).toEqual([]);
  expect(found('// why: a lost ping is a lost ping\\nping.enqueue({ id });')).toEqual([]);
});

unitTest('a comment, a string and an unfinished file are not code', () => {
  expect(found('// sendReceipt.enqueue({ id });')).toEqual([]);
  expect(found("const s = 'x; sendReceipt.enqueue({ id });';")).toEqual([]);
  expect(found('sendReceipt.enqueue({ id: [')).toHaveLength(1);
});

unitTest('every source file is read but a test', () => {
  expect(readsFile('apps/web/app/order/service.ts')).toBe(true);
  expect(readsFile('apps/web/app/order/service.test.ts')).toBe(false);
});
`;

/** `guards/unawaited-enqueue.ts` and its test. */
export const unawaitedEnqueueGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: test() },
];
