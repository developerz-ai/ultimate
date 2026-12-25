// The shell-side half of the dev host — `mcp-host.ts`'s `capabilities()` — driven through the
// real server against a fixture app root. `mcp-host.test.ts` covers the catalog and the pure
// readers with a fake `DevHost`; this file is the other direction: the REAL capability object,
// so a tool that shells out, reads a log or reads the manifest is exercised on the code path an
// agent actually reaches. The three capabilities that need a live Postgres (`db.query`,
// `db.migrate`, `queue.depth`) are deliberately absent — they belong in a `.live.` suite.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { action, resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import { resetPrompts } from '@ultimat3/ai';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import type { JsonRpcResponse, ToolArgs } from '@ultimat3/mcp';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { resetAppLoad } from './app-load';
import { VERIFY_STEPS } from './cmd-verify';
import type { ExecResult, Runner } from './exec';
import type { CliMcpServer } from './mcp-host';
import { createDevMcpServer } from './mcp-host';
import { processRoot } from './process-root-fixture';
import { routeRows } from './route-table';
import { filesIn } from './test-shards';

// Dot-prefixed and under `packages/cli/`, exactly as `cmd-mcp.test.ts`'s fixture: out of every
// workspace glob, and resolving `@ultimat3/*` through the same tsconfig paths.
const ROOT = processRoot(join(import.meta.dir, '..', '.mcp-host-fixture'));
const STATE = join(ROOT, '.x');

interface RunnerCall {
  readonly command: readonly string[];
  readonly cwd: string;
}

/** What the next `bun test` exits with; the reply table only ever answered 0 until it did not. */
let nextExit = 0;

function recordingRunner(stdoutFor: (command: readonly string[]) => string): {
  runner: Runner;
  calls: RunnerCall[];
} {
  const calls: RunnerCall[] = [];
  const runner: Runner = async (command, options) => {
    calls.push({ command, cwd: options.cwd });
    const code = nextExit;
    const result: ExecResult = {
      command,
      code,
      ok: code === 0,
      stdout: stdoutFor(command),
      stderr: '',
      durationMs: 7,
    };
    return result;
  };
  return { runner, calls };
}

const PASSING = `bun test v1.3.14 (0d9b296a)

 4 pass
 0 fail
 9 expect() calls
Ran 4 tests across 2 files. [12.00ms]`;

/** The stdout the runner answers with — `PASSING` unless a test says otherwise. */
let reply = PASSING;
let calls: RunnerCall[];
let host: CliMcpServer;

const call = (name: string, args: ToolArgs = {}): Promise<JsonRpcResponse | null> =>
  host.server.handle(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    host.caller,
  );

const resultOf = (
  response: JsonRpcResponse | null,
): { text: string; isError: boolean; json: unknown } => {
  const result = response?.result as
    | { content?: readonly { readonly text?: string }[]; isError?: boolean }
    | undefined;
  const text = result?.content?.[0]?.text ?? '';
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { text, isError: result?.isError === true, json };
};

/** The files `tests.run` discovers: a fixture holds them only while that describe runs. */
const removeTestFiles = async (): Promise<void> => {
  await rm(join(ROOT, 'probe.test.ts'), { force: true });
  await rm(join(ROOT, 'packages'), { recursive: true, force: true });
};

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(
    join(ROOT, 'package.json'),
    JSON.stringify({ name: 'mcp-host-fixture', version: '1.0.0' }),
  );
  await Bun.write(join(ROOT, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  resetAppLoad();
  // The fixture app has no prompt: one an earlier file on this worker registered would make the
  // eval step red for a reason this file never introduced.
  resetPrompts();
  const recording = recordingRunner(() => reply);
  calls = recording.calls;
  // Builds the REAL capability object: `databaseTarget` runs here, nothing else does.
  host = await createDevMcpServer({ root: ROOT, env: {}, runner: recording.runner });
  // `REPO_SCAN_TIMEOUT_MS`'s value, as a literal, for the reason `mcp-host.test.ts` and
  // `cmd-mcp.test.ts` both say so: `loadCodeFixes()` reads every installed package's source once,
  // and this is the call that awaits it.
}, 180_000);

afterAll(async () => {
  await host.close();
  await rm(ROOT, { recursive: true, force: true });
  resetAppLoad();
});

describe('tests.run is x test, in the app root', () => {
  // Two files for `x test` to discover: `tests.run` is that command, never a bare `bun test`.
  beforeEach(async () => {
    await Bun.write(join(ROOT, 'probe.test.ts'), '');
    await Bun.write(join(ROOT, 'packages/seo/src/seo.test.ts'), '');
  });

  afterEach(removeTestFiles);

  const bunTests = (): readonly RunnerCall[] =>
    calls.filter((entry) => entry.command[0] === 'bun' && entry.command[1] === 'test');

  test('no filter runs every discovered file, and the parsed counts come back', async () => {
    calls.length = 0;
    const { json, isError } = resultOf(await call('tests.run'));
    expect(bunTests().map((entry) => [entry.cwd, ...filesIn(entry.command)])).toEqual([
      [ROOT, 'packages/seo/src/seo.test.ts', 'probe.test.ts'],
    ]);
    expect(isError).toBe(false);
    expect(json).toEqual({
      passed: 4,
      failed: 0,
      skipped: 0,
      durationMs: expect.any(Number),
      failures: [],
    });
  });

  // `0 fail` is not a green run: bun counts an error OUTSIDE any test (a file that threw at load)
  // on its own `1 error` line, and exits non-zero. `test.run` read only pass/fail, and answered
  // `failed: 0` for a suite whose file never got as far as declaring a test.
  test('an error outside any test, and a non-zero exit, are failures in the answer', async () => {
    reply = 'bun test v1.4.0\n\n 0 pass\n 0 fail\n 1 error\nRan 0 tests across 1 file. [5.00ms]';
    nextExit = 1;
    try {
      const { json } = resultOf(await call('tests.run'));
      expect((json as { failed: number }).failed).toBeGreaterThan(0);
    } finally {
      reply = PASSING;
      nextExit = 0;
    }
  });

  test('a filter narrows discovery as x test --filter does: bun test gets file paths only', async () => {
    calls.length = 0;
    await call('tests.run', { filter: 'packages/seo' });
    expect(bunTests().map((entry) => filesIn(entry.command))).toEqual([
      ['packages/seo/src/seo.test.ts'],
    ]);
  });
});

describe('logs.tail reads the dev log off disk', () => {
  const removeLogs = async (): Promise<void> => {
    await rm(join(STATE, 'dev.log'), { force: true });
    await rm(join(STATE, 'logs'), { recursive: true, force: true });
  };

  beforeEach(async () => {
    await removeLogs();
    await Bun.write(join(STATE, 'dev.log'), 'one\ntwo\nthree\nfour\n');
  });

  afterEach(removeLogs);

  test('a missing log is refused with a command that creates one, not an empty array', async () => {
    await removeLogs();
    const { text, isError } = resultOf(await call('logs.tail'));
    expect(isError).toBe(true);
    expect(text).toContain('X_DEV_LOG_ABSENT');
    // `x dev` writes `dev.log` itself now (`dev-log.ts`): a redirect would race its own tee.
    expect(text).toMatch(/fix:\s+x dev$/m);
  });

  test('a per-role tail with no log at all is refused with the command that writes one', async () => {
    await removeLogs();
    const { text, isError } = resultOf(await call('logs.tail', { role: 'worker' }));
    expect(isError).toBe(true);
    expect(text).toContain('X_DEV_LOG_ABSENT');
    expect(text).toContain(join(STATE, 'dev.log'));
    // `x dev` writes the log a role filter reads; a hand redirect races its own tee.
    expect(text).toMatch(/fix:\s+x dev$/m);
  });

  test('the tail is the LAST n lines, and the trailing newline is not one of them', async () => {
    expect(resultOf(await call('logs.tail', { lines: 2 })).text).toBe('three\nfour');
    // The default is 100, so a four-line log comes back whole rather than truncated.
    expect(resultOf(await call('logs.tail')).text).toBe('one\ntwo\nthree\nfour');
  });

  // `x dev` runs every role in one process and one log: each line written inside a request or a
  // job carries its context's `role` (`context.ts`), so a role's tail is dev.log's lines of it.
  test('with no logs/<role>.log, a role’s tail is the dev log’s lines tagged with that role', async () => {
    const lines = [
      { msg: 'boot' },
      { msg: 'job one', role: 'worker' },
      { msg: 'GET /', role: 'web' },
      'not json',
      { msg: 'job two', role: 'worker' },
      { msg: 'odd', role: 7 },
    ].map((line) => (typeof line === 'string' ? line : JSON.stringify(line)));
    await Bun.write(join(STATE, 'dev.log'), `${lines.join('\n')}\n`);
    const worker = resultOf(await call('logs.tail', { role: 'worker' }));
    expect(worker.isError).toBe(false);
    expect(worker.text.split('\n').map((line) => JSON.parse(line).msg)).toEqual([
      'job one',
      'job two',
    ]);
    expect(resultOf(await call('logs.tail', { role: 'worker', lines: 1 })).text).toContain(
      'job two',
    );
    // A role that wrote nothing is an empty tail, never another role's lines.
    expect(resultOf(await call('logs.tail', { role: 'scheduler' })).text).toBe('');
  });

  test('a role’s log is read from logs/<role>.log, never from dev.log', async () => {
    await Bun.write(join(STATE, 'logs', 'worker.log'), 'worker line\n');
    expect(resultOf(await call('logs.tail', { role: 'worker' })).text).toBe('worker line');
    // dev.log still holds its own four lines — the two paths are not the same file.
    expect(resultOf(await call('logs.tail')).text).toBe('one\ntwo\nthree\nfour');
  });
});

describe('graph.query answers from the app graph x impact reads', () => {
  test('a name that is no node is X_GRAPH_NODE_UNKNOWN, with the command that lists them', async () => {
    const { text, isError } = resultOf(await call('graph.query', { node: 'noSuchPrimitive' }));
    expect(isError).toBe(true);
    expect(text).toContain('X_GRAPH_NODE_UNKNOWN');
    expect(text).toContain('x graph --json');
  });

  test('a path between two names that are no nodes refuses the same way', async () => {
    const { text } = resultOf(await call('graph.query', { from: 'nowhere', to: 'nothing' }));
    expect(text).toContain('X_GRAPH_NODE_UNKNOWN');
  });
});

describe('manifest.read prefers the committed file', () => {
  afterEach(async () => {
    await rm(join(ROOT, MANIFEST_FILENAME), { force: true });
  });

  test('the generated file on disk is handed back verbatim', async () => {
    const committed = '{\n  "buildId": "committed-by-x-manifest"\n}';
    await Bun.write(join(ROOT, MANIFEST_FILENAME), committed);
    expect(resultOf(await call('manifest.read')).text).toBe(committed);
  });

  test('an app that never ran x manifest still gets a manifest, not a failure', async () => {
    await rm(join(ROOT, MANIFEST_FILENAME), { force: true });
    const { text, isError } = resultOf(await call('manifest.read'));
    expect(isError).toBe(false);
    const manifest = JSON.parse(text) as { buildId?: string; version?: unknown };
    expect(manifest.buildId).toBeString();
    expect(manifest.buildId).not.toBe('committed-by-x-manifest');
  }, 30_000);
});

describe('verify.run is the gate, run through the injected runner', () => {
  interface VerifyPayload {
    readonly ok: boolean;
    readonly steps: readonly { readonly name: string; readonly ok: boolean; detail?: string }[];
  }

  // Removed here rather than left to whichever test ran last: a fixture with no committed
  // manifest fails exactly the `manifest` step, which is what makes `ok: false` a fact of this
  // describe and not of the file's ordering. No test file is left here either (`tests.run` removes
  // its own): a unit step with tests to run asks for a coverage floor this fixture does not state.
  beforeEach(async () => {
    await rm(join(ROOT, MANIFEST_FILENAME), { force: true });
    // Strict is the default: each step this fixture has nothing for says why, so `manifest` stays
    // the one red step.
    const why = 'the fixture app ships none of it';
    await Bun.write(
      join(ROOT, 'x.verify.json'),
      JSON.stringify({
        skip: Object.fromEntries(
          ['package-shape', 'contract', 'live', 'job', 'e2e', 'contract-diff', 'roadmap'].map(
            (step) => [step, why],
          ),
        ),
      }),
    );
  });

  test('a failing step makes the whole answer an error, and carries its cause as detail', async () => {
    calls.length = 0;
    const { json, isError } = resultOf(await call('verify.run'));
    const report = json as VerifyPayload;
    expect(report.steps.map((step) => step.name)).toEqual(VERIFY_STEPS.map((step) => step.name));
    expect(report.ok).toBe(false);
    expect(isError).toBe(true);

    const failed = report.steps.filter((step) => !step.ok);
    // Any other red step prints its own detail: on a shared worker the cause is process state.
    expect(failed.map((step) => (step.name === 'manifest' ? step.name : step))).toEqual([
      'manifest',
    ]);
    // The step's OWN finding, not a generic sentence: this is the only text the agent gets back
    // for a red step, so it has to name a file the manifest step could not read. The fixture
    // deletes `x.manifest.json` above and ships no `AGENTS.md`, and both are findings of this one
    // step — the absent manifest leads, because it is the fact the drift half depends on.
    expect(failed[0]?.detail).toContain(`${MANIFEST_FILENAME} does not exist`);
    // A step that passed carries no detail — the gate's per-step text is a failure channel.
    expect(report.steps.filter((step) => step.ok && step.detail !== undefined)).toEqual([]);

    // The one autofix `x verify --fix` has, and it must not run on a plain call.
    expect(calls.some((entry) => entry.command.includes('--write'))).toBe(false);
  }, 60_000);

  test('fix: true runs biome --write FIRST, before any step is judged', async () => {
    calls.length = 0;
    await call('verify.run', { fix: true });
    expect(calls[0]).toEqual({
      command: ['bunx', '--no-install', 'biome', 'check', '--write', '.'],
      cwd: ROOT,
    });
  }, 60_000);
});

// One route table (owner decision 2, #648): `routes.list` answered `describePages()` while
// `x routes` lists the API too, so an agent asking the tool saw no action URL at all.
describe('routes.list answers the table x routes prints', () => {
  test('an action is a row, the same row x routes --json carries', async () => {
    resetActions();
    registerAction(
      'publishPost',
      action({
        input: t.object({ id: t.uuid }),
        output: t.object({ ok: t.boolean }),
        policy: allow(),
        handle: () => ({ ok: true }),
      }),
    );
    try {
      const { json, isError } = resultOf(await call('routes.list'));
      expect(isError).toBe(false);
      expect(json).toEqual(routeRows().map((row) => row.json));
      expect(json).toContainEqual(
        expect.objectContaining({ path: '/api/posts/publish', primitive: 'action' }),
      );
    } finally {
      resetActions();
    }
  });
});
