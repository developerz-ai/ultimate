// The `unawaited-enqueue` guard's rule, imported from the text it ships as: an enqueue whose promise
// nobody holds is refused at its line, one that is held is silent, and a file still being typed
// ends the scan. Its own emitted suite says the same in the words an app reads.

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
const at = (source: string): readonly (string | undefined)[] =>
  unawaitedEnqueues([{ path: SERVICE, source }]).map((finding) => finding.at);

describe('unit · shipped guard · unawaited-enqueue', () => {
  test.each([
    ['a statement of its own', 'const a = 1;\nsendReceipt.enqueue({ id });\n', 2],
    ['the first line of a file', 'sendReceipt.enqueue({ id });', 1],
    ['inside a block', 'if (paid) {\n  sendReceipt.enqueue({ id });\n}', 2],
    ['an if’s one statement', 'if (paid)\n  sendReceipt.enqueue({ id });', 2],
    ['an else’s', 'if (paid) stop();\nelse sendReceipt.enqueue({ id });', 2],
    ['through the api facade', 'go();\napi.jobs.sendReceipt.enqueue({ id });', 2],
    ['after a block', 'function a() {}\nsendReceipt.enqueue({ id });', 2],
  ])('%s is refused at its line', (_what, source, line) => {
    expect(at(source)).toEqual([`${SERVICE}:${line}`]);
  });

  test('the finding names the handle and the edit', () => {
    const [finding] = unawaitedEnqueues([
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

  // The scanner's own floor: an index that never reaches a close still ends (#1775).
  test('an unterminated call, string or comment ends the scan', () => {
    expect(at('a.enqueue({ id: [')).toEqual([`${SERVICE}:1`]);
    expect(at("a.enqueue('")).toEqual([`${SERVICE}:1`]);
    expect(at('a.enqueue(/*')).toEqual([`${SERVICE}:1`]);
    expect(at(`${'a.'.repeat(20_000)}b`)).toEqual([]);
  }, 5_000);
});
