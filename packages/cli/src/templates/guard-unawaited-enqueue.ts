// The `unawaited-enqueue` guard: a job's `.enqueue()` is awaited. The scaffold's Biome rule
// (`noFloatingPromises`) reads only types declared in the app — a call through a package's type is
// invisible to it (measured on 2.6.10) — and every job handle's type is `@ultimat3/jobs`'.

import { guardCode } from './guard';
import { TS_BLANK_SOURCE } from './guard-raw-motion-ts-scan';
import { jobIndexSource } from './guard-unawaited-enqueue-jobs';
import { unawaitedEnqueueTest } from './guard-unawaited-enqueue-test';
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
// test, when the handle is a job: its value is made with \`job()\` or a factory over it, the app's
// own included, or handed one, or typed as one; it is imported from the framework; it is \`jobs\`
// or reached through it; or the call is handed the job, then its input. Not read: a handle nothing
// in the app says is a job (a web stream's controller, a queue of the app's own, an untyped
// callback's parameter, a default import), and a call returned, assigned, passed on, or an arrow's
// whole body — its promise has a holder. Admitted: \`void\`, which says it on the line, and a
// \`// why:\` on it or the line above.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface SourceFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

${TS_BLANK_SOURCE}
/**
 * \`handle.enqueue(\` or \`api.jobs.handle.enqueue(\` where a statement can start. A \`)\` before it is
 * an \`if (…)\`'s, with the call its one statement.
 */
const STATEMENT = /(^|[;{})]|\\belse\\b)(\\s*)((?:[A-Za-z_$][\\w$]*\\s*\\??\\.\\s*)+)enqueue\\s*\\(/g;
const WHY = /\\/\\/\\s*why:/;
/** The first argument of a call that has another. */
const FIRST = /\\s*([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)\\s*,/y;

const FRAMEWORK_IMPORT = /\\bimport\\s*\\{([^{}]*)\\}\\s*from\\s*['"]@ultimat3\\//g;

${jobIndexSource()}
/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function unawaitedEnqueues(
  files: readonly SourceFile[],
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const findings: Finding[] = [];
  // Read off the whole app, and only once a statement asks: most apps drop no enqueue at all.
  let index: JobIndex | undefined;
  for (const [at, file] of files.entries()) {
    if (!file.source.includes('enqueue')) continue;
    const text = blankScriptCode(file.source, memo);
    // Each line asked once: a minified file is one long line, and every call in it asks about it.
    const admitted = file.source.split('\\n').map((one) => WHY.test(one));
    const framework = new Set(
      [...file.source.matchAll(FRAMEWORK_IMPORT)].flatMap(([, clause]) =>
        namesIn(clause).map(({ local }) => local),
      ),
    );
    let closers: ReadonlyMap<number, number> | undefined;
    let line = 1;
    let counted = 0;
    for (const match of text.matchAll(STATEMENT)) {
      const handle = (match[3] ?? '').replaceAll(/\\s+/g, '').replace(/\\??\\.$/, '');
      const names = handle.split(/\\??\\./);
      const job =
        framework.has(names[0] ?? '') ||
        // \`ctx.jobs\`, \`api.jobs.sendReceipt\`, \`jobs.sendReceipt\`, and the queue itself, \`jobs\`.
        names.includes('jobs');
      if (!job) {
        index ??= jobIndex(files, memo);
        // \`queue.enqueue(sendReceipt, input)\`: a call that is handed the job, then its input.
        FIRST.lastIndex = match.index + match[0].length;
        const handed = FIRST.exec(text)?.[1]?.split('.') ?? [];
        if (!index(at, names) && !index(at, handed)) continue;
      }
      closers ??= closersOf(text);
      // \`.then(…)\` or \`.catch(…)\` after the call's closing \`)\` is a holder.
      const close = closers.get(match.index + match[0].length - 1);
      const after = close === undefined ? '' : text.slice(close + 1, close + 40).trimStart();
      if (/^\\??\\.\\s*(?:then|catch)\\b/.test(after)) continue;
      // The matches come in file order, so the lines are counted once, forwards.
      const start = match.index + (match[1] ?? '').length + (match[2] ?? '').length;
      for (; counted < start; counted += 1) if (text[counted] === '\\n') line += 1;
      if (admitted[line - 1] === true || admitted[line - 2] === true) continue;
      const where = \`\${file.path}:\${line}\`;
      findings.push({
        code: CODE,
        cause: \`\${where} calls \${handle}.enqueue() and drops its promise — a refused enqueue is lost, and the caller answers as if the job were queued\`,
        fix: \`await \${handle}.enqueue(…) at \${where} — or void it there with a // why: naming what may be lost — then: x verify --only boundaries\`,
        at: where,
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
      sources.memoBlank,
    );
  },
};
`;

/** `guards/unawaited-enqueue.ts` and its test. */
export const unawaitedEnqueueGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: unawaitedEnqueueTest(CODE) },
];
