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
  }, 5_000);
});
