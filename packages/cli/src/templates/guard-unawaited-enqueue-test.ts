// The test `x new` writes beside the `unawaited-enqueue` guard: the rule's own cases, run in the app.
// Split from `guard-unawaited-enqueue.ts` at the file target; the code is handed in.

export const unawaitedEnqueueTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { readsFile, unawaitedEnqueues } from './unawaited-enqueue';

/** The module the jobs come from: what makes \`sendReceipt\` a job in every case below. */
const JOBS = {
  path: 'apps/web/app/order/jobs.ts',
  source: [
    "import { job } from '@ultimat3/jobs';",
    'export const sendReceipt = job({ run });',
    'export const ship = job({ run });',
    'export const ping = job({ run });',
  ].join('\\n'),
};
const found = (source: string) =>
  unawaitedEnqueues([JOBS, { path: 'apps/web/app/order/service.ts', source }]);

unitTest('an enqueue nobody awaits is refused at its line, by its handle', () => {
  const findings = found('const id = one;\\n  sendReceipt.enqueue({ id });\\n');
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.at).toBe('apps/web/app/order/service.ts:2');
  expect(findings[0]?.fix).toStartWith('await sendReceipt.enqueue(…)');
});

unitTest('a handle reached through a facade, an if and an else are the same statement', () => {
  expect(found('{ api.jobs.sendReceipt.enqueue({ id }); }')[0]?.cause).toContain('api.jobs');
  expect(found('if (paid) sendReceipt.enqueue({ id });')).toHaveLength(1);
  expect(found('if (paid) return; else sendReceipt.enqueue({ id });')).toHaveLength(1);
  expect(found('if (paid) {\\n  sendReceipt.enqueue({\\n    id,\\n  });\\n}')[0]?.at).toEndWith(':2');
});

unitTest('an enqueue that is no job’s is not refused', () => {
  for (const other of [
    'new ReadableStream({ pull(controller) { controller.enqueue(chunk); controller.close(); } });',
    'const uploads = createUploads(); uploads.enqueue(file);',
  ]) {
    expect(found(other)).toEqual([]);
  }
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
