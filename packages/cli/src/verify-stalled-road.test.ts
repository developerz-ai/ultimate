// One credential, in every shape a child prints one, sent down every road a stopped step's output
// takes: the findings, their `meta`, the shown output, the terminal, the kept file CI uploads. The
// real gate stops the step, by its deadline and by its idle limit, over runs that end with the kill
// and runs that never do. Nothing here may say LEAK.

import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import type { ExecResult, Runner } from './exec';
import type { CommandResult } from './output';
import { renderHuman, renderJson } from './output';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import { runVerify } from './verify-run';
import { keepStoppedOutput } from './verify-stalled-output';
import type { VerifyStep } from './verify-step';

const trees = tempTrees();
afterAll(() => trees.dispose());

const ENV = {
  PROBE_API_TOKEN: 'LEAK-env-value',
  PROBE_PRIVATE_KEY: 'LEAK-env-first-line\nLEAK-env-second-line\n',
} as const;
beforeEach(() => void Object.assign(process.env, ENV));
afterEach(() => {
  for (const name of Object.keys(ENV)) delete process.env[name];
});

/** In no env of the gate's own: a step hands it to the one child it starts with it. */
const HANDED = { PROBE_CHILD_TOKEN: 'LEAK-handed-value' } as const;

const many = (what: string): string =>
  Array.from({ length: 400 }, (_, at) => `LEAK-${what}-${String(at)}`).join('\n');

const SHAPES = [
  `using ${ENV.PROBE_API_TOKEN} now`,
  // One line of a key the parent holds, and the whole of it as JSON writes it.
  `12 | LEAK-env-second-line`,
  JSON.stringify({ note: ENV.PROBE_PRIVATE_KEY }),
  '{"user":"ada","password": "LEAK json","n":1}',
  'headers: { "set-cookie": ["LEAK-a", "LEAK-b"], authorization: "Bearer LEAK-c" }',
  'dial postgres://u:LEAK-url@db/x --token LEAK-flag',
  '\u001b[0m{ clientSecret: \u001b[0m\u001b[32m"LEAK-coloured"\u001b[0m }',
  `-----BEGIN PRIVATE KEY-----\n${many('pem')}\n-----END PRIVATE KEY-----`,
  // Lines bun could have printed itself, each with a credential in it.
  `\nsrc/${ENV.PROBE_API_TOKEN}.test.ts:`,
  `✗ ${ENV.PROBE_API_TOKEN}.test.ts (worker crashed: SIGKILL)`,
].join('\n');

/** One that is not closed on its line: nothing more of the run that printed it is shown. */
const OPENED = [
  JSON.stringify({ log: JSON.stringify({ api_key: 'LEAK-"nested"-key', n: 1 }) }),
  // Longer than the shown tail, so a cut lands in it wherever the tail begins.
  `password="${many('quoted')}"`,
  'password="LEAK-one\n(pass) LEAK-two [1ms]\nsrc/LEAK-three.test.ts:\nLEAK-four"',
].join('\n');

/** What a printer lays out over several lines, a name above and its values below. */
const LAID_OUT = JSON.stringify(
  { n: 1, headers: { cookie: ['LEAK-d', { v: 'LEAK-e' }] } },
  null,
  2,
);

/** Killed in the middle of printing it: no end of it ever comes. */
const CUT_SHORT = `-----BEGIN RSA PRIVATE KEY-----\n${many('open')}`;

const RED = {
  command: ['bun', 'test', './a.test.ts', './b.test.ts'],
  stdout: `handed ${HANDED.PROBE_CHILD_TOKEN} aloud\n${SHAPES}`,
  stderr: `\na.test.ts:\n(pass) one [1ms]\n\nb.test.ts:\n(fail) signs in with token=LEAK-name [1ms]\n(fail) signs out [1ms]\n${SHAPES}\n\n 1 pass\n 2 fail\nRan 3 tests across 2 files. [9.00ms]`,
};
/** A value that begins on one stream and goes on on the other. */
const SPLIT = {
  command: ['bun', 'test', './d.test.ts'],
  stdout: 'then password="LEAK-split',
  stderr:
    '\nd.test.ts:\nLEAK-below"\n(fail) LEAK-behind [1ms]\n\n 1 fail\nRan 1 test across 1 file. [9.00ms]',
};
const HUNG = {
  command: [
    'bun',
    'test',
    '--api-key=LEAK-option',
    '--define=API_TOKEN=LEAK-option',
    `--note=${HANDED.PROBE_CHILD_TOKEN}`,
    './c.test.ts',
  ],
  stdout: SHAPES,
  stderr: `\nc.test.ts:\n(fail) opens with secret: "LEAK-name" [1ms]\n(fail) as ${HANDED.PROBE_CHILD_TOKEN} [1ms]\n${CUT_SHORT}`,
};
const TOOL = {
  command: ['tool', '--token', 'LEAK-argv'],
  // What it was started with, and nothing around it that says so.
  stdout: `LEAK-argv is not accepted\n${SHAPES}\n${LAID_OUT}\n${OPENED}`,
  stderr: 'LEAK-four"',
};
/** Its value is spelled otherwise there than it is printed. */
const SHELL = {
  command: ['sh', '-c', 'tool --password LEAK\\ in\\ text'],
  stdout: 'LEAK in text\n',
  stderr: 'LEAK in text',
};

const STOPS = [
  { by: 'its deadline', ends: true, limits: { stepTimeoutMs: { unit: 300 } } },
  { by: 'its deadline', ends: false, limits: { stepTimeoutMs: { unit: 300 } } },
  { by: 'its idle limit', ends: true, limits: { idleTimeoutMs: { unit: 200 } } },
  { by: 'its idle limit', ends: false, limits: { idleTimeoutMs: { unit: 200 } } },
];

// The idle limit needs a platform that reads a child's CPU: never Windows.
test.skipIf(process.platform === 'win32').each(STOPS)(
  'a step stopped by $by, its runs ending with it: $ends',
  async ({ by, ends, limits }) => {
    const root = trees.make('x-road-');
    for (const file of ['a', 'b', 'c', 'd']) await Bun.write(join(root, `${file}.test.ts`), '');
    await Bun.write(join(root, VERIFY_FLOOR_FILE), JSON.stringify({ steps: [], ...limits }));
    const unit: VerifyStep = {
      name: 'unit',
      summary: 'two red runs, then three that hang',
      run: async (ctx) => {
        const given = { cwd: root, env: HANDED };
        await ctx.runner(RED.command, given);
        await ctx.runner(SPLIT.command, given);
        await Promise.all([SHELL, TOOL, HUNG].map((one) => ctx.runner(one.command, given)));
        return { ok: true, findings: [] };
      },
    };
    const runner: Runner = async (command, options): Promise<ExecResult> => {
      const one = [RED, SPLIT, HUNG, TOOL, SHELL].find((run) => run.command === command) ?? RED;
      const { stdout, stderr } = one;
      options.onOutput?.('stdout', stdout);
      options.onOutput?.('stderr', stderr);
      if (one !== RED && one !== SPLIT) {
        // real-clock: outlasts the stop, and settles inside the kill's own wait or never
        await (ends ? Bun.sleep(1_200) : new Promise<never>(() => undefined));
      }
      return { command, code: 1, ok: false, stdout, stderr, durationMs: 1 };
    };
    const result = await runVerify([unit], { root, runner });

    const json = renderJson(result);
    const [step] = (JSON.parse(json) as CommandResult).steps ?? [];
    const [stop, red] = step?.findings ?? [];
    const kept = await Bun.file(join(root, String(stop?.meta?.['outputFile']))).text();
    for (const [road, text] of Object.entries({ json, human: renderHuman(result), kept })) {
      expect([road, text.match(/.{0,60}LEAK.{0,20}/g)]).toEqual([road, null]);
    }

    // Cut, and still told: what failed and where, and the words around each credential.
    expect(stop?.code).toBe(
      by === 'its deadline' ? 'X_VERIFY_STEP_TIMEOUT' : 'X_VERIFY_STEP_STALLED',
    );
    expect(red).toMatchObject({
      code: 'X_TEST_FAILED',
      at: 'b.test.ts',
      meta: {
        failed: [
          // Both of them, below a stdout with a key of 402 lines cut from it.
          '(fail) signs in with token=[redacted]',
          '(fail) signs out [1ms]',
          // Counted, and no word of it: it may be what the other stream had left open.
          '[redacted]',
          // What a run that never ended had said is no less true.
          '(fail) opens with secret: [redacted]',
          '(fail) as [redacted] [1ms]',
        ],
      },
    });
    expect(kept).toContain('{"user":"ada","password": [redacted]\n');
    expect(kept).toContain('dial postgres://u:[redacted]@db/x --token [redacted]');
    expect(kept).toContain('$ bun test ./a.test.ts ./b.test.ts   # exit 1 after 0.0 s');
    // The hung ones, whether or not they ended.
    expect(kept).toContain('$ sh -c tool --password [redacted]   # stopped after ');
    expect(kept.match(/^\[not shown: .*$/gm)).toHaveLength(1);
    // Of `SPLIT` what is on stderr, of `TOOL` and of `HUNG`, a key with no end, all of the other stream
    // and the rest of the one it is on.
    expect(kept.match(/^\[the rest is not shown: .*$/gm)).toHaveLength(5);
    expect(kept).toContain('\nthen password=[redacted]\n[the rest ');
    expect(kept).not.toMatch(/\n{4}/);
    expect(kept).toContain('\n[redacted] is not accepted\n');
    expect(kept).toContain('\nc.test.ts:\n(fail) opens with ');
    expect(stop?.cause).toContain(
      ends ? '; everything it printed: ' : 'for one run gave no result: ',
    );
    if (by === 'its deadline') return;
    // It is one of the key with no end.
    expect(stop?.cause).toContain('; the last line printed is not shown: it may be part of a ');
    expect(Object.keys(stop?.meta ?? {})).not.toContain('lastLine');
  },
  30_000,
);

test('output handed in raw, as the coverage gate has it, is cut before it is kept', async () => {
  const root = trees.make('x-road-');
  const runs = [
    { command: TOOL.command, ended: 'stopped', text: `${SHAPES}\n${CUT_SHORT}\n${OPENED}` },
  ];
  const kept = await keepStoppedOutput({ root, step: 'coverage', runId: '0a1b2c3d', runs });
  if (kept === undefined || !('path' in kept)) return expect.unreachable('nothing was kept');
  const text = await Bun.file(join(root, kept.path)).text();
  expect(text.match(/.{0,60}LEAK.{0,20}/g)).toBeNull();
  expect(text).toStartWith('$ tool --token [redacted]   # stopped\nusing [redacted] now\n');
});
