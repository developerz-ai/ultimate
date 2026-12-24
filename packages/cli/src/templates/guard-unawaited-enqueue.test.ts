// The `unawaited-enqueue` guard's rule, imported from the text it ships as: a JOB's enqueue whose
// promise nobody holds is refused at its line, one that is held is silent, another thing's
// `enqueue()` is not a job's, and a file still being typed ends the scan. Its own emitted suite says
// the same in the words an app reads.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; `node:fs/promises` is the only one.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import type { Finding } from '../output';
import { unawaitedEnqueueGuardFiles } from './guard-unawaited-enqueue';

const SERVICE = 'apps/web/app/order/service.ts';

interface GuardModule {
  readonly unawaitedEnqueues: (
    files: readonly { path: string; source: string }[],
  ) => readonly Finding[];
}

const isGuardModule = (value: object): value is GuardModule =>
  'unawaitedEnqueues' in value && typeof value.unawaitedEnqueues === 'function';

/** The rule as an app runs it: the emitted text, loaded as a module. */
async function shipped(): Promise<GuardModule> {
  const dir = await mkdtemp(join(tmpdir(), 'x-guard-unawaited-'));
  try {
    const path = join(dir, 'guard.ts');
    await Bun.write(path, String(unawaitedEnqueueGuardFiles()[0]?.contents));
    const loaded: object = await import(path);
    return isGuardModule(loaded) ? loaded : expect.unreachable('the guard exports no rule');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const { unawaitedEnqueues } = await shipped();

/** The app's jobs, in a module of their own: what makes `sendReceipt` a job in every case below. */
const JOBS = {
  path: 'apps/web/app/order/jobs/jobs.ts',
  source: [
    "import { cronJob, job } from '@ultimat3/jobs';",
    'export const sendReceipt = job({ input, run });',
    'export const ping = job<Ping>({ input, run });',
    'export const nightly = cronJob({ cron, run });',
    'export const a = job({ input, run });',
    'export const b = job({ input, run });',
    '',
  ].join('\n'),
};
const at = (source: string, ...others: { path: string; source: string }[]) =>
  unawaitedEnqueues([JOBS, ...others, { path: SERVICE, source }]).map((finding) => finding.at);

describe('unit · shipped guard · unawaited-enqueue', () => {
  test.each([
    ['a statement of its own', 'const a = 1;\nsendReceipt.enqueue({ id });\n', 2],
    ['the first line of a file', 'sendReceipt.enqueue({ id });', 1],
    ['inside a block', 'if (paid) {\n  sendReceipt.enqueue({ id });\n}', 2],
    ['an if’s one statement', 'if (paid)\n  sendReceipt.enqueue({ id });', 2],
    ['an else’s', 'if (paid) stop();\nelse sendReceipt.enqueue({ id });', 2],
    ['through the api facade', 'go();\napi.jobs.sendReceipt.enqueue({ id });', 2],
    ['after a block', 'function go() {}\nsendReceipt.enqueue({ id });', 2],
    ['on the request context', 'go();\nctx.jobs.enqueue(sendReceipt, { id });', 2],
    ['a cron job’s own task', 'go();\nnightly.schedule.enqueue();', 2],
  ])('%s is refused at its line', (_what, source, line) => {
    expect(at(source)).toEqual([`${SERVICE}:${line}`]);
  });

  test('the finding names the handle and the edit', () => {
    const [finding] = unawaitedEnqueues([
      JOBS,
      { path: SERVICE, source: 'go();\napi.jobs.sendReceipt.enqueue({ id });' },
    ]);
    expect(finding?.code).toBe('X_UNAWAITED_ENQUEUE');
    expect(finding?.fix).toStartWith(`await api.jobs.sendReceipt.enqueue(…) at ${SERVICE}:2`);
  });

  test.each([
    'await sendReceipt.enqueue({ id });',
    'const run = sendReceipt.enqueue({ id });',
    'return sendReceipt.enqueue({ id });',
    'const later = () => sendReceipt.enqueue({ id });',
    'await Promise.all([a.enqueue({ id }), b.enqueue({ id })]);',
    'await step.run("send", () =>\n  sendReceipt.enqueue({ id }),\n);',
    'sendReceipt.enqueue({ id: f(1) })\n  .catch(report);',
    'void sendReceipt.enqueue({ id });',
    '// why: a lost ping is a lost ping\nping.enqueue({ id });',
    '// sendReceipt.enqueue({ id });',
    "const s = '; sendReceipt.enqueue({ id })';",
  ])('%s has a holder, or says so', (source) => {
    expect(at(source)).toEqual([]);
  });

  // #1868: `enqueue` is a word others use too. A stream's controller answers nothing to await.
  test.each([
    [
      'a web stream’s controller',
      'new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(1)); controller.close(); } });',
    ],
    [
      'a transform stream’s, under another name',
      'new TransformStream({\n  transform(chunk, out) {\n    out.enqueue(chunk);\n  },\n});',
    ],
    [
      'a controller kept for later',
      'let sink: ReadableStreamDefaultController<string> | undefined;\nsink?.enqueue(line);',
    ],
    [
      'a queue of the app’s own',
      'const uploads = createUploads();\nuploads.enqueue(file);\nthis.waiting.enqueue(file);',
    ],
  ])('%s is no job', (_what, source) => {
    const own = {
      path: 'apps/web/app/order/uploads.ts',
      source: 'export function createUploads() {\n  return makeQueue({ onDone: refresh });\n}\n',
    };
    expect(at(source, own)).toEqual([]);
  });

  // A job is known by what made it, wherever in the app: never by its spelling at the call.
  test.each([
    [
      'made by a factory of the app’s own',
      "import { job } from '@ultimat3/jobs';\nexport const tenantJob = (def: Def) =>\n  job({ ...def, tenant });\n",
      "import { tenantJob } from './tenant-job';\nexport const ship = tenantJob({ run });\n",
      'ship.enqueue({ id });',
    ],
    [
      'made by a factory that is a function',
      "import { job as define } from '@ultimat3/jobs';\nexport function tenantJob(def: Def) {\n  return define({ ...def, tenant });\n}\n",
      'export const ship = tenantJob({ run });\n',
      'ship.enqueue({ id });',
    ],
    [
      'imported under another name',
      '',
      '',
      "import { sendReceipt as receipt } from './jobs/jobs';\nreceipt.enqueue({ id });",
    ],
    [
      'handed in, typed as a job',
      '',
      'export interface Deps { readonly receipt: JobHandle<{ id: string }> }\n',
      'deps.receipt.enqueue({ id });',
    ],
    [
      'one of a record of jobs',
      "import { agentJob } from '@ultimat3/ai';\nexport const receipts = {\n  send: agentJob({ run }),\n};\n",
      '',
      'receipts.send.enqueue({ id });',
    ],
    [
      'a framework package’s own',
      '',
      '',
      "import { sendMailJob } from '@ultimat3/mail';\nsendMailJob.enqueue(message);",
    ],
  ])('a job %s is still a job', (_what, one, two, source) => {
    const found = at(
      source,
      { path: 'packages/domain/src/one.ts', source: one },
      { path: 'packages/domain/src/two.ts', source: two },
    );
    expect(found).toHaveLength(1);
  });

  // Every spelling the 33.2.0 guard reported, because it reported every `enqueue()`: a handle this
  // one does not know for a job is a finding lost in silence.
  const FRAMEWORK = "import { job } from '@ultimat3/jobs';\n";
  const TENANT = `${FRAMEWORK}export const tenantJob = (def: Def) => job({ ...def, tenant });\n`;
  test.each([
    ['handed through a function', `${FRAMEWORK}export const ship = traced(job({ run }));`],
    ['registered on the way', `${FRAMEWORK}export const ship = register(job({ run }));`],
    ['a second argument', `${FRAMEWORK}export const ship = named(label, job({ run }));`],
    ['two functions deep', `${FRAMEWORK}export const ship = outer(inner(job({ run })));`],
    ['in parentheses', `${FRAMEWORK}export const ship = (job({ run }));`],
    [
      'the app’s factory, handed through',
      `${TENANT}export const ship = traced(tenantJob({ run }));`,
    ],
    ['the app’s factory, in parentheses', `${TENANT}export const ship = (tenantJob({ run }));`],
    [
      'a factory that hands it through',
      `${FRAMEWORK}export const make = (def: Def) => traced(job(def));\nexport const ship = make({ run });`,
    ],
    ['as const', `${FRAMEWORK}export const ship = job({ run }) as const;`],
    ['satisfies its type', `${FRAMEWORK}export const ship = job({ run }) satisfies JobHandle;`],
    ['cast to its type', 'export const ship = make() as JobHandle;'],
    ['cast to its type, with an argument', 'export const ship = make() as JobHandle<Input>;'],
    ['a nested type argument', `${FRAMEWORK}export const ship = job<Map<A, B<C>>>({ run });`],
    ['a line break before the call', `${FRAMEWORK}export const ship = job\n  ({ run });`],
    ['a comment before the call', `${FRAMEWORK}export const ship = job /* v2 */ ({ run });`],
    ['annotated', 'export const ship: JobHandle = make();'],
    ['annotated, with an argument', 'export const ship: JobHandle<Input> = make();'],
    ['a let', `${FRAMEWORK}export let ship = job({ run });`],
    ['the first arm of a choice', `${FRAMEWORK}export const ship = on ? job({ run }) : idle;`],
    ['the last arm of a choice', `${FRAMEWORK}export const ship = on ? idle(a) : job({ run });`],
    [
      'handed through in a choice',
      `${FRAMEWORK}export const ship = on ? traced(job({ run })) : idle;`,
    ],
    ['a fallback', `${FRAMEWORK}export const ship = given ?? job({ run });`],
    [
      'given more members',
      `${FRAMEWORK}export const ship = Object.assign(job({ run }), { label });`,
    ],
    [
      'a namespace import’s',
      "import * as queue from '@ultimat3/jobs';\nexport const ship = queue.job({ run });",
    ],
    ['typed by an alias', 'type Ship = JobHandle<Input>;\nexport interface Deps { ship: Ship }'],
    [
      'typed by its own interface',
      'interface Ship extends JobHandle {}\nlet ship: Ship | undefined;',
    ],
    ['set later', `${FRAMEWORK}let ship;\nfunction boot() {\n  ship = job({ run });\n}`],
    [
      'set when missing',
      `${FRAMEWORK}let ship;\nconst boot = () => {\n  ship ??= job({ run });\n};`,
    ],
    ['an optional member', 'export interface Deps { ship?: JobHandle }'],
    [
      'an alias of an alias of the factory’s own factory',
      `${TENANT}const mailJob = (def) => tenantJob(def);\nconst first = mailJob({ run });\nconst next = first;\nexport const ship = next;`,
    ],
  ])('a job %s is still a job', (_what, source) => {
    expect(at('ship.enqueue({ id });', { path: 'packages/domain/src/ship.ts', source })).toEqual([
      `${SERVICE}:1`,
    ]);
  });

  test.each([
    ['another name for it', 'const one = sendReceipt;\none.enqueue({ id });'],
    ['a local name', 'function go() {\n  const one = sendReceipt;\n  one.enqueue({ id });\n}'],
    ['a local choice', 'function go() {\n  const one = on ? a : b;\n  one.enqueue({ id });\n}'],
    [
      'a local through a function',
      'function go() {\n  const one = traced(a);\n  one.enqueue(x);\n}',
    ],
    ['a member of a record', 'const all = { send: sendReceipt };\nall.send.enqueue({ id });'],
    ['taken out under a name', 'const { sendReceipt: one } = deps;\none.enqueue({ id });'],
    ['each of a list', 'for (const one of [a, b]) {\n  one.enqueue({ id });\n}'],
    [
      'a parameter of its type',
      'function go(one: typeof sendReceipt) {\n  one.enqueue({ id });\n}',
    ],
    [
      'one of a typed list',
      'function go(all: JobHandle[]) {\n  for (const one of all) one.enqueue(x);\n}',
    ],
    [
      'what a method on it answers',
      'const one = sendReceipt.with({ queue });\none.enqueue({ id });',
    ],
    [
      'a class’s own',
      "import { job } from '@ultimat3/jobs';\nclass Desk {\n  private one = job({ run });\n  go() {\n    this.one.enqueue({ id });\n  }\n}",
    ],
    [
      'made by a factory the app passes on',
      "import { job } from '@app/kit';\nconst one = job({ run });\none.enqueue({ id });",
    ],
    [
      'what the app’s own method answers',
      'class Desk {\n  receipt() {\n    return sendReceipt;\n  }\n}\nconst one = desk.receipt();\none.enqueue({ id });',
    ],
    ['the driver by its type', 'function go(driver: JobDriver) {\n  driver.enqueue(request);\n}'],
    [
      'a driver the framework makes',
      "import { memoryJobDriver } from '@ultimat3/jobs';\nconst driver = memoryJobDriver();\ndriver.enqueue(request);",
    ],
    [
      'one taken from the deps and asked about first',
      'function go({ sendReceipt }) {\n  if (sendReceipt) {\n    sendReceipt.enqueue({ id });\n  }\n}',
    ],
    ['the queue, under its own name', 'jobs.enqueue(made, { id });'],
    ['a member of the queue', 'api.jobs.unheard.enqueue({ id });'],
  ])('%s is the job', (_what, source) => {
    const kit = {
      path: 'packages/kit/src/index.ts',
      source: "export { job } from '@ultimat3/jobs';",
    };
    expect(at(source, kit)).toHaveLength(1);
  });

  // The other half of #1868: reading more of a declaration must not make a job of what is near one.
  test.each([
    [
      'a stream in a module that makes a job',
      "import { job } from '@ultimat3/jobs';\nexport const ship = job({ run });\nexport function body() {\n  return new ReadableStream({ start(c) { c.enqueue(chunk); } });\n}",
    ],
    [
      'a queue handed a job to call',
      'const uploads = makeQueue({ onDone: sendReceipt });\nuploads.enqueue(file);',
    ],
    [
      'a queue whose maker enqueues one',
      'function createSync() {\n  const done = sendReceipt;\n  return makeQueue(() => done.name);\n}\nconst sync = createSync();\nsync.enqueue(file);',
    ],
    [
      'a queue whose maker is given one',
      'function createSync(done: JobHandle<Done>): Sync {\n  return makeQueue({ done });\n}\nconst sync = createSync(limits);\nsync.enqueue(file);',
    ],
    ['a queue by its type', 'function go(queue: UploadQueue) {\n  queue.enqueue(file);\n}'],
    ['a new one', 'const uploads = new UploadQueue();\nuploads.enqueue(file);'],
    [
      'a class that can answer a job',
      'class UploadQueue {\n  done() {\n    return sendReceipt;\n  }\n}\nfunction go(uploads: UploadQueue) {\n  uploads.enqueue(file);\n}',
    ],
    [
      'a queue whose callback answers one',
      'const uploads = makeQueue(() => sendReceipt);\nuploads.enqueue(file);',
    ],
    [
      'a queue whose callback returns one',
      'const uploads = makeQueue(() => {\n  return sendReceipt;\n});\nuploads.enqueue(file);',
    ],
    [
      'a queue with a computed member that answers one',
      'function createSync() {\n  return { [key]: () => {\n    return sendReceipt;\n  } };\n}\nconst sync = createSync();\nsync.enqueue(file);',
    ],
    [
      'a queue whose maker has one as a default',
      'function createSync(done = sendReceipt): Sync {\n  return makeQueue({ done });\n}\nconst sync = createSync();\nsync.enqueue(file);',
    ],
    [
      'a queue whose maker stands before a use of one',
      'function createSync() {\n  return queueOf(limits);\n}\nregister(sendReceipt);\nconst sync = createSync();\nsync.enqueue(file);',
    ],
    [
      'a parameter another file’s job is named like',
      'new Sink({\n  start(queue) {\n    queue.enqueue(chunk);\n  },\n});',
    ],
    [
      'another name for this file’s own queue',
      'const queue = createUploads();\nconst uploads = queue;\nuploads.enqueue(file);',
    ],
    ['a name another file gives a job', 'const queue = createUploads();\nqueue.enqueue(file);'],
  ])('%s is no job', (_what, source) => {
    const elsewhere = {
      path: 'apps/web/app/order/local.ts',
      source:
        'export interface Deps { queue: JobHandle }\nfunction one() {\n  const c = sendReceipt;\n}\n',
    };
    expect(at(source, elsewhere)).toEqual([]);
  });

  test('a job this file imports stays one beside a parameter of the same name', () => {
    const source =
      "import { sendReceipt } from './jobs/jobs';\nconst each = (sendReceipt) => sendReceipt.name;\nsendReceipt.enqueue({ id });";
    expect(at(source)).toEqual([`${SERVICE}:3`]);
  });

  // `enqueue(job, input)` is the queue's own: `ctx.jobs` under whatever name the app gave it.
  test.each([
    'const { jobs } = ctx;\njobs.enqueue(sendReceipt, { id });',
    'const queue = ctx.jobs;\nqueue.enqueue(sendReceipt, { id });',
    'function go(queue: JobsFacade) {\n  queue.enqueue(other, { id });\n}',
    'const queue = one(ctx);\nqueue.enqueue(all.receipt, { id });\nconst all = { receipt: sendReceipt };',
  ])('%s enqueues a job', (source) => {
    expect(at(source)).toHaveLength(1);
  });

  // What a job answers is not a job: `exported.id` coloured every `id` in the app.
  test('a property of a job, and what its enqueue answers, are no jobs', () => {
    const run = [
      'const exported = await sendReceipt.enqueue({ id });',
      'export const status = { queue: exported.id, title: sendReceipt.name };',
      'const later = exported.at;',
    ].join('\n');
    const elsewhere = { path: 'apps/web/app/order/run.ts', source: run };
    expect(
      at('({ queue, title }) => {\n  queue.enqueue(file);\n  title.enqueue(file);\n}', elsewhere),
    ).toEqual([]);
    expect(at(`${run}\nlater.enqueue(file);`)).toEqual([]);
    expect(at(`${run}\nexported.enqueue(file);`)).toEqual([]);
  });

  test('a job typed by a renamed import of its type, beside a parameter of its name', () => {
    const source = [
      "import type { JobHandle as Handle } from '@ultimat3/jobs';",
      'const each = (Handle) => Handle.name;',
      'let ship: Handle;',
      'ship.enqueue({ id });',
    ].join('\n');
    expect(at(source)).toEqual([`${SERVICE}:4`]);
  });

  test('two factories that name each other end the walk', () => {
    const cycle = {
      path: 'packages/domain/src/cycle.ts',
      source: 'export const one = () => two();\nexport const two = () => one();\n',
    };
    expect(at('one.enqueue({ id });', cycle)).toEqual([]);
  });

  // The scanner's own floor: an index that never reaches a close still ends (#1775).
  test('an unterminated call, string or comment ends the scan', () => {
    expect(at('a.enqueue({ id: [')).toEqual([`${SERVICE}:1`]);
    expect(at("a.enqueue('")).toEqual([`${SERVICE}:1`]);
    expect(at('a.enqueue(/*')).toEqual([`${SERVICE}:1`]);
    expect(at(`${'a.'.repeat(20_000)}b`)).toEqual([]);
  }, 5_000);

  test('a large file, none of it closed, is read in one pass', () => {
    expect(at('a.enqueue({ id: [;'.repeat(20_000))).toHaveLength(20_000);
    expect(at(`a.enqueue();${"'/*'; b['x/*'] = (\n".repeat(20_000)}`)).toHaveLength(1);
    expect(at(`a.enqueue();${'const x: Y < '.repeat(20_000)}`)).toHaveLength(1);
    // One per rule of the pass: brackets never closed, a chain of names, words with nothing between.
    for (const piece of [
      'x = f(',
      'const x = { y: ',
      'x ? ',
      '(z) => {',
      'a as b ',
      'let a = b; b = a; ',
      'return (',
      ') {',
    ]) {
      expect(at(`a.enqueue();${piece.repeat(20_000)}`)).toHaveLength(1);
    }
    const blanks = `import { a${' '.repeat(200_000)}b } from '@ultimat3/jobs';`;
    expect(at(`a.enqueue();${blanks}`)).toHaveLength(1);
    const chain = Array.from({ length: 20_000 }, (_, n) => `const n${n + 1} = n${n};`).join('\n');
    expect(at(`${chain}\nn20000.enqueue();\na.enqueue();`)).toEqual([`${SERVICE}:20002`]);
  }, 5_000);
});
