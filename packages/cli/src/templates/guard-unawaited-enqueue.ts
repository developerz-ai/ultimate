// The `unawaited-enqueue` guard: a job's `.enqueue()` is awaited. The scaffold's Biome rule
// (`noFloatingPromises`) reads only types declared in the app — a call through a package's type is
// invisible to it (measured on 2.6.10) — and every job handle's type is `@ultimat3/jobs`'.

import { PRIMITIVE_FACTORIES } from '@ultimat3/core';
import { guardCode } from './guard';
import { TS_BLANK_SOURCE } from './guard-raw-motion-ts-scan';
import { unawaitedEnqueueTest } from './guard-unawaited-enqueue-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'unawaited-enqueue';
const CODE = guardCode(NAME);

const JOB_FACTORIES = PRIMITIVE_FACTORIES.filter((entry) => entry.kind === 'job');
/** `job` and `task`, and every factory over `job`: written INTO the rule from core's own list. */
const factoryNames = ['job', 'task', ...JOB_FACTORIES.map((entry) => entry.factory)].sort();
const factoryPackages = [...new Set(JOB_FACTORIES.map((entry) => entry.pkg.split('/')[1]))].sort();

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
// test, when the handle is a job: made by \`job()\` or a factory over it, the app's own included,
// typed as a job handle, imported from the framework, or reached through \`.jobs.\`. Not read: any
// other \`enqueue()\` (a web stream's controller, a queue of the app's own), and a call returned,
// assigned, passed on, or an arrow's whole body — its promise has a holder. Admitted: \`void\`,
// which says it on the line, and a \`// why:\` on it or the line above.

import type { Finding, Guard } from '@ultimat3/cli';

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

/** What makes a job, and the packages it is imported from. */
const FACTORIES: ReadonlySet<string> = new Set([
${factoryNames.map((name) => `  '${name}',`).join('\n')}
]);
const FACTORY_IMPORT =
  /\\bimport\\s*\\{([^{}]*)\\}\\s*from\\s*['"]@ultimat3\\/(?:${factoryPackages.join('|')})['"]/g;
const FRAMEWORK_IMPORT = /\\bimport\\s*\\{([^{}]*)\\}\\s*from\\s*['"]@ultimat3\\//g;

/** \`{ a, b as c }\`: each imported name and the one this file calls it by. */
const importsOf = (source: string, clause: RegExp): readonly { name: string; local: string }[] =>
  [...source.matchAll(clause)].flatMap((match) =>
    (match[1] ?? '').split(',').flatMap((entry) => {
      const [name = '', local = name] = entry.trim().split(/\\s+as\\s+/);
      return name === '' ? [] : [{ name, local }];
    }),
  );

/** The types a job's handle is written as. */
const HANDLES: ReadonlySet<string> = new Set([
  'AnyJobHandle',
  'ConsumerHandle',
  'CronJob',
  'JobHandle',
  'TaskHandle',
]);

/**
 * In file order: a top-level declaration, a call or a type a value of it is written with, any
 * other name with its type, and a name given another (\`a as b\`).
 */
const PART =
  /^(?:export\\s+)?(?:async\\s+)?(?:const|function)\\s+(?<declared>[\\w$]+)|(?:=>?|\\breturn|:)\\s*(?<call>[\\w$]+)\\s*[<(]|(?<![\\w$])(?<typed>[\\w$]+)\\??\\s*:\\s*(?<type>[A-Z][\\w$]*)|(?<![\\w$])(?<from>[\\w$]+)\\s+as\\s+(?<alias>[\\w$]+)\\s*[,}]/gm;

/** The index's own word for "a job": no name in a source file is spelled so. */
const JOB = 'a job';
/** How far a name is followed: the app's factory, that one's own, an alias. Bounded, so it ends. */
const HOPS = 4;

/** What each name in the app is made from: a job, or the names its declaration calls. */
function originsOf(files: readonly SourceFile[]): ReadonlyMap<string, ReadonlySet<string>> {
  const origins = new Map<string, Set<string>>();
  const add = (name: string, origin: string): void => {
    const known = origins.get(name);
    if (known === undefined) origins.set(name, new Set([origin]));
    else known.add(origin);
  };
  for (const file of files) {
    const factories = new Set(
      importsOf(file.source, FACTORY_IMPORT)
        .filter(({ name }) => FACTORIES.has(name))
        .map(({ local }) => local),
    );
    let declared: string | undefined;
    for (const { groups = {} } of blankScript(file.source, true).matchAll(PART)) {
      const { declared: top, call, typed, type = '', from, alias } = groups;
      if (top !== undefined) declared = top;
      else if (typed !== undefined) {
        if (HANDLES.has(type)) add(typed, JOB);
      } else if (from !== undefined && alias !== undefined) add(alias, from);
      else if (call !== undefined && declared !== undefined) {
        add(declared, factories.has(call) || HANDLES.has(call) ? JOB : call);
      }
    }
  }
  return origins;
}

/** Whether \`name\` is a job, or is made from one within \`HOPS\` names. */
function isJob(name: string, origins: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  const seen = new Set([name]);
  let level: readonly string[] = [name];
  for (let hop = 0; hop < HOPS && level.length > 0; hop += 1) {
    const next = new Set(level.flatMap((one) => [...(origins.get(one) ?? [])]));
    if (next.has(JOB)) return true;
    level = [...next].filter((one) => !seen.has(one));
    for (const one of level) seen.add(one);
  }
  return false;
}

/** Where each bracket closes, in ONE pass: a scan per call reads an unclosed file once per call. */
function closersOf(text: string): ReadonlyMap<number, number> {
  const open: number[] = [];
  const closers = new Map<number, number>();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '[' || char === '{') open.push(index);
    else if (char === ')' || char === ']' || char === '}') {
      const from = open.pop();
      if (from !== undefined) closers.set(from, index);
    }
  }
  return closers;
}

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function unawaitedEnqueues(files: readonly SourceFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  // Read off the whole app, and only once a statement asks: most apps drop no enqueue at all.
  let origins: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  const judged = new Map<string, boolean>();
  const jobNamed = (name: string): boolean => {
    let verdict = judged.get(name);
    if (verdict === undefined) {
      origins ??= originsOf(files);
      verdict = isJob(name, origins);
      judged.set(name, verdict);
    }
    return verdict;
  };
  for (const file of files) {
    if (!file.source.includes('enqueue')) continue;
    const text = blankScript(file.source, true);
    // Each line asked once: a minified file is one long line, and every call in it asks about it.
    const admitted = file.source.split('\\n').map((one) => WHY.test(one));
    const framework = new Set(importsOf(file.source, FRAMEWORK_IMPORT).map(({ local }) => local));
    let closers: ReadonlyMap<number, number> | undefined;
    let line = 1;
    let counted = 0;
    for (const match of text.matchAll(STATEMENT)) {
      const handle = (match[3] ?? '').replaceAll(/\\s+/g, '').replace(/\\??\\.$/, '');
      const names = handle.split(/\\??\\./);
      const job =
        framework.has(names[0] ?? '') ||
        // \`ctx.jobs\`, \`api.jobs.sendReceipt\`, \`jobs.sendReceipt\`; a lone \`jobs\` is any array's name.
        (names.length > 1 && names.includes('jobs')) ||
        names.some(jobNamed);
      if (!job) continue;
      closers ??= closersOf(text);
      // \`.then(…)\` or \`.catch(…)\` after the call's closing \`)\` is a holder.
      const close = closers.get(match.index + match[0].length - 1);
      const after = close === undefined ? '' : text.slice(close + 1, close + 40).trimStart();
      if (/^\\??\\.\\s*(?:then|catch)\\b/.test(after)) continue;
      // The matches come in file order, so the lines are counted once, forwards.
      const start = match.index + (match[1] ?? '').length + (match[2] ?? '').length;
      for (; counted < start; counted += 1) if (text[counted] === '\\n') line += 1;
      if (admitted[line - 1] === true || admitted[line - 2] === true) continue;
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

/** `guards/unawaited-enqueue.ts` and its test. */
export const unawaitedEnqueueGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: unawaitedEnqueueTest(CODE) },
];
