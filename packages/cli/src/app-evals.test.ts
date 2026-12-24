// Eval coverage and the gate step that enforces it, against a real app written to disk: the
// whole point is that the rule reads the app's own registries, so a fixture that only pretended
// to declare a prompt would prove nothing.

// Bun ships no `Bun.*` equivalent for either: `rm` tears the fixture tree down between runs, and
// `join` builds the host-separator paths it is written to and read from.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { RECORD_ENV, resetEvals, resetPrompts } from '@ultimat3/ai';
import { checkEvalBaselines, checkEvalCoverage, checkEvalRecording } from './app-evals';
import { resetAppLoad } from './app-load';
import { processRoot } from './process-root-fixture';
import type { VerifyContext } from './verify-step';
import { TEST_STEPS } from './verify-tests';

// Under `packages/cli/` so the fixture's `@ultimat3/*` imports resolve through the same tsconfig
// paths the framework's own sources use; a dot-prefixed name keeps it out of every workspace glob.
const BASES = {
  covered: processRoot(join(import.meta.dir, '..', '.eval-covered-fixture')),
  bare: processRoot(join(import.meta.dir, '..', '.eval-bare-fixture')),
  agent: processRoot(join(import.meta.dir, '..', '.eval-agent-fixture')),
};
// A fresh directory per pass: `bun test --rerun-each` re-runs this file but keeps the module cache,
// so a second pass over the same paths imported nothing, registered no prompt, and every coverage
// case read an empty app. Random, because a counter here restarts with the file.
let COVERED = '';
let BARE = '';
let AGENT = '';
/** The baseline the COVERED fixture's eval declares — written and removed by the tests below. */
let COVERED_BASELINE = '';

/** An `agent()` on an unevaluated prompt: its fix must name the agent arm, not the prompt arm. */
const agentModule = `import { t } from '@ultimat3/action';
import { agent, definePrompt } from '@ultimat3/ai';
import { allow } from '@ultimat3/policy';

const answerPrompt = definePrompt({ id: 'support.answer', version: '1', template: 'Answer {{q}}' });

export const supportAgent = agent({
  input: t.object({ q: t.string }),
  output: t.object({ a: t.string }),
  prompt: answerPrompt,
  vars: ({ input }) => ({ q: input.q }),
  tools: [],
  policy: allow(),
});
`;

const promptModule = (id: string): string => `import { definePrompt } from '@ultimat3/ai';

export const summarize = definePrompt({
  id: '${id}',
  version: '3',
  template: 'Summarise {{body}}',
});
`;

const evalModule = `import { defineEval, exact } from '@ultimat3/ai';
import { summarize } from './summarize';

export const summarizeEval = defineEval({
  name: 'summarize',
  prompt: summarize,
  baseline: import.meta.resolve('./summarize.baseline.json'),
  tolerance: 0.05,
  scorers: [exact],
  cases: [{ name: 'one', vars: { body: 'a post' }, expected: 'a post' }],
});
`;

const APP_CONFIG = "export const config = { name: 'fixture' };\n";

const fixtures = (): Readonly<Record<string, Readonly<Record<string, string>>>> => ({
  [COVERED]: {
    'app.config.ts': APP_CONFIG,
    'apps/web/app/posts/prompts/summarize.ts': promptModule('posts.summarize'),
    'apps/web/app/posts/prompts/summarize.evals.ts': evalModule,
  },
  [BARE]: {
    'app.config.ts': APP_CONFIG,
    'apps/web/app/posts/prompts/summarize.ts': promptModule('bare.summarize'),
  },
  [AGENT]: {
    'app.config.ts': APP_CONFIG,
    'apps/web/app/support/agent.ts': agentModule,
  },
});

const RECORDED = `${JSON.stringify(
  { eval: 'summarize', prompt: 'posts.summarize@3', promptHash: 'abc123', score: 1, cases: {} },
  null,
  2,
)}\n`;

const reset = (): void => {
  resetPrompts();
  resetEvals();
  resetAppLoad();
};

beforeAll(async () => {
  const pass = `pass-${crypto.randomUUID().slice(0, 8)}`;
  COVERED = join(BASES.covered, pass);
  BARE = join(BASES.bare, pass);
  AGENT = join(BASES.agent, pass);
  COVERED_BASELINE = join(COVERED, 'apps/web/app/posts/prompts/summarize.baseline.json');
  for (const [root, files] of Object.entries(fixtures())) {
    await rm(root, { recursive: true, force: true });
    for (const [path, contents] of Object.entries(files)) {
      await Bun.write(join(root, path), contents);
    }
  }
  reset();
});

afterAll(async () => {
  for (const root of Object.values(BASES)) await rm(root, { recursive: true, force: true });
  reset();
});

const ctxFor = (root: string): VerifyContext => ({
  root,
  runner: async () => ({
    command: ['bun', 'test'],
    code: 0,
    ok: true,
    stdout: '',
    stderr: '',
    durationMs: 0,
  }),
});

const evalStep = TEST_STEPS.find((step) => step.name === 'eval');

const causes = (findings: readonly { readonly cause: string }[]): string =>
  findings.map((finding) => finding.cause).join(' | ');

// The prompt registry is process-global — one app per `x verify`, and a module imported once per
// process — so these tests never reset it between loads: they assert on which prompts are named,
// not on how many, and both fixtures stay loaded for the whole file.
describe('unit · a prompt with no eval fails the gate', () => {
  test('a prompt an eval names is covered', async () => {
    expect(causes(await checkEvalCoverage(COVERED))).not.toContain('posts.summarize');
  });

  test('coverage names the prompt and the declaration that would fix it', async () => {
    const findings = (await checkEvalCoverage(BARE)).filter((finding) =>
      finding.cause.includes('bare.summarize'),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('X_EVAL_MISSING');
    expect(findings[0]?.cause).toContain('bare.summarize@3');
    expect(findings[0]?.fix).toContain('defineEval(');
    expect(findings[0]?.at).toBe('bare.summarize@3');
  });

  test("an agent's unevaluated prompt names the agent arm in its fix", async () => {
    const findings = (await checkEvalCoverage(AGENT)).filter(
      (finding) => finding.at === 'support.answer@1',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toContain('agent supportAgent');
    expect(findings[0]?.fix).toContain('agent: supportAgent, cases, tools');
  });

  test('the step applies with no eval suite at all, and fails on the missing eval', async () => {
    // Without this the step would skip — and a skipped step reads as a green gate over a prompt
    // nothing evaluates, which is exactly the hole the rule exists to close.
    expect(await evalStep?.applies?.(ctxFor(BARE))).toBe(true);
    const outcome = await evalStep?.run(ctxFor(BARE));
    expect(outcome?.ok).toBe(false);
    expect(outcome?.findings.map((finding) => finding.code)).toContain('X_EVAL_MISSING');
  });

  test('a green suite does not rescue an uncovered prompt', async () => {
    await Bun.write(join(BARE, 'apps/web/app/posts/prompts/other.eval.test.ts'), 'export {};\n');
    try {
      const outcome = await evalStep?.run(ctxFor(BARE));
      // The runner in `ctxFor` reports every suite as passing; the coverage finding still fails
      // the step, because the two rules are independent halves of one gate.
      expect(outcome?.ok).toBe(false);
      expect(outcome?.findings.map((finding) => finding.code)).toContain('X_EVAL_MISSING');
    } finally {
      await rm(join(BARE, 'apps/web/app/posts/prompts/other.eval.test.ts'), { force: true });
    }
  });

  test('outside an app with no eval suite the step is skipped, never silently passed', async () => {
    expect(await evalStep?.applies?.(ctxFor(import.meta.dir))).toBe(false);
  });
});

/** The COVERED fixture's own findings: the registries are process-wide, the other fixtures' too. */
const forCovered = (findings: readonly { readonly at?: string }[]) =>
  findings.filter((finding) => finding.at === 'summarize');

// A `defineEval` proves a prompt is named, never that anything measured it. The COVERED fixture
// declares one and records nothing, which is exactly the state the gate has to call red.
describe('unit · an eval with no baseline gates on nothing', () => {
  const forSummarize = (findings: readonly { readonly at?: string }[]) =>
    findings.filter((finding) => finding.at === 'summarize');

  test('a declared eval whose baseline was never recorded fails the gate', async () => {
    const findings = forSummarize(await checkEvalBaselines(COVERED));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: 'X_EVAL_BASELINE_MISSING' });
  });

  test('a recorded baseline satisfies it', async () => {
    await Bun.write(COVERED_BASELINE, RECORDED);
    try {
      expect(forSummarize(await checkEvalBaselines(COVERED))).toEqual([]);
    } finally {
      await rm(COVERED_BASELINE, { force: true });
    }
  });

  test('a baseline that cannot be read is not treated as absent', async () => {
    await Bun.write(COVERED_BASELINE, '{ "eval": "summarize" }\n');
    try {
      const findings = forSummarize(await checkEvalBaselines(COVERED));
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ code: 'X_EVAL_BASELINE_INVALID' });
    } finally {
      await rm(COVERED_BASELINE, { force: true });
    }
  });
});

// A scorer that always answers 0 beside a baseline of 0.95 was `✓ eval`: with no `*.eval.test.ts`
// there is no suite to run, and a recorded baseline is a file, never a measurement.
describe('unit · an eval no test file scores', () => {
  test('is a warning naming it, on a step that stays green', async () => {
    await Bun.write(COVERED_BASELINE, RECORDED);
    try {
      await checkEvalBaselines(COVERED);
      const step = TEST_STEPS.find((candidate) => candidate.name === 'eval');
      const runner = async () => expect.unreachable('there is no eval suite to spawn');
      const outcome = await step?.run({ root: COVERED, runner });
      const about = (outcome?.warnings ?? []).filter((line) => line.includes('"summarize"'));
      expect(about).toHaveLength(1);
      expect(about[0]).toContain('no *.eval.test.ts');
      expect(about[0]).toContain('x test eval');
      expect(forCovered(outcome?.findings ?? [])).toEqual([]);
    } finally {
      await rm(COVERED_BASELINE, { force: true });
    }
  });
});

// Recording is the one flag that makes every eval pass by definition. A gate run that inherited
// it would be green over numbers it wrote itself — and would leave the rewritten baselines behind.
describe('unit · the gate refuses to run while recording', () => {
  const recordingCtx = (): { ctx: VerifyContext; ran: string[][] } => {
    const ran: string[][] = [];
    return {
      ran,
      ctx: {
        root: COVERED,
        runner: async (command) => {
          ran.push([...command]);
          return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 0 };
        },
      },
    };
  };

  const whileRecording = async <T>(run: () => Promise<T>): Promise<T> => {
    // Restore, never delete: the variable is process-global, so a helper that clears a value the
    // caller set would silently disarm recording for every test that runs after this one.
    const previous = Bun.env[RECORD_ENV];
    Bun.env[RECORD_ENV] = '1';
    try {
      return await run();
    } finally {
      if (previous === undefined) delete Bun.env[RECORD_ENV];
      else Bun.env[RECORD_ENV] = previous;
    }
  };

  test('recording off is not a finding', () => {
    expect(checkEvalRecording()).toEqual([]);
  });

  test('recording names the variable and the command that gates instead', async () => {
    const findings = await whileRecording(async () => checkEvalRecording());
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('X_EVAL_RECORDING');
    expect(findings[0]?.cause).toContain(RECORD_ENV);
    expect(findings[0]?.fix).toBe(`env -u ${RECORD_ENV} x verify --only eval`);
  });

  test('the step fails and never runs the suite, so no baseline is rewritten', async () => {
    const { ctx, ran } = recordingCtx();
    const outcome = await whileRecording(async () => evalStep?.run(ctx));
    expect(outcome?.ok).toBe(false);
    expect(outcome?.findings.map((finding) => finding.code)).toEqual(['X_EVAL_RECORDING']);
    // The rewrite is the half a red step would not undo, so the refusal has to come first.
    expect(ran).toEqual([]);
  });
});
