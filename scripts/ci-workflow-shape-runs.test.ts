// How a `ci.yml` run supersedes another and what it leaves on its summary page — split from
// `ci-workflow-shape.test.ts` at its ceiling. Reads the REAL workflow: a rerun that cancels the
// branch's newest run, or a summary GitHub refuses to upload, is otherwise only seen on a red day.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTree } from '@ultimat3/testing';
import { scriptCalls } from './lib/ci-parts';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface Step {
  readonly id?: string;
  readonly name?: string;
  readonly run?: string;
}

interface Workflow {
  readonly concurrency?: { readonly group?: string; readonly 'cancel-in-progress'?: unknown };
  readonly jobs?: Readonly<Record<string, { readonly steps?: readonly Step[] }>>;
}

const ci = Bun.YAML.parse(
  await Bun.file(`${repoRoot()}/.github/workflows/ci.yml`).text(),
) as Workflow;

/** `${{ body }}`, spelled so the source holds no `${` — a workflow expression is not a template. */
const expr = (body: string): string => ['$', '{{ ', body, ' }}'].join('');

const runsOf = (job: string): string =>
  (ci.jobs?.[job]?.steps ?? []).map((step) => step.run ?? '').join('\n');

const windowsCheck = ci.jobs?.['windows']?.steps?.find((step) => step.id === 'check')?.run ?? '';
const pwsh = Bun.which('pwsh') ?? undefined;

test('Windows scaffold verify bounds diagnostics and preserves its exit code', () => {
  const run = windowsCheck;
  expect(run).toMatch(/bun run verify --json > \$doc\s+\$status = \$LASTEXITCODE/);
  expect(run).toContain('if (-not $step.ok -and -not $step.skipped -and $step.output)');
  expect(run).toContain('Select-Object -Last 40');
  expect(run).toContain('[Math]::Min($line.Length, 400)');
  expect(run.trimEnd().endsWith('exit $status')).toBe(true);
});

test.skipIf(pwsh === undefined)(
  'Windows scaffold verdict renderer preserves diagnostics and status',
  async () => {
    await using tree = tempTree('windows-verdict-');
    const script = join(tree.path, 'check.ps1');
    // Run the actual workflow body, substituting only what the native verify invocation returns.
    await Bun.write(
      script,
      `$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
function bun {
  & $env:FIXTURE_BUN -e 'process.stdout.write(process.env.FIXTURE_VERDICT); process.exit(Number(process.env.FIXTURE_STATUS))'
}
${windowsCheck}`,
    );
    const render = async (verdict: string, status: number) => {
      const child = tree.spawn([pwsh ?? 'pwsh', '-NoProfile', '-File', script], {
        cwd: tree.path,
        env: {
          ...Bun.env,
          RUNNER_TEMP: tree.path,
          FIXTURE_BUN: process.execPath,
          FIXTURE_VERDICT: verdict,
          FIXTURE_STATUS: String(status),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, err).toBe(status);
      return out;
    };

    const output = [
      'omitted preamble',
      ...Array<string>(15).fill('preamble'),
      '\x1b[31massertion detail from the MCP contract\x1b[0m',
      '(fail) exposes actions as tools',
      ...Array<string>(60).fill('middle noise'),
      `${'x'.repeat(600)} omitted line suffix`,
      'suite tail',
    ].join('\r\n');
    const contract = { name: 'contract', durationMs: 221158, output };
    const red = await render(JSON.stringify({ steps: [{ ...contract, ok: false }] }), 7);
    expect(red).toContain('FAIL contract');
    expect(red).toContain('assertion detail from the MCP contract');
    expect(red).toContain('(fail) exposes actions as tools');
    expect(red).toContain('suite tail');
    expect(red).not.toContain('\x1b');
    expect(red).not.toContain('omitted');
    expect(red.match(/middle noise/g)?.length).toBeLessThan(40);

    const markers = ['# Unhandled error in hook', 'worker crashed: fixture', 'test timed out'];
    const markedOutput = [
      ...markers.flatMap((marker) => [marker, ...Array<string>(20).fill('marker spacing')]),
      ...Array<string>(60).fill('marker tail'),
    ].join('\n');
    const marked = await render(
      JSON.stringify({ steps: [{ ...contract, ok: false, output: markedOutput }] }),
      7,
    );
    for (const marker of markers) expect(marked).toContain(marker);

    const cappedOutput = [
      ...Array.from({ length: 6 }, (_, i) => [
        `(fail) capped block ${i + 1}`,
        ...Array<string>(20).fill('block spacing'),
      ]).flat(),
      ...Array<string>(60).fill('cap tail'),
    ].join('\n');
    const capped = await render(
      JSON.stringify({ steps: [{ ...contract, ok: false, output: cappedOutput }] }),
      7,
    );
    for (let i = 1; i <= 5; i += 1) expect(capped).toContain(`(fail) capped block ${i}`);
    expect(capped).not.toContain('(fail) capped block 6');
    expect(capped).toContain('cap tail');

    const green = await render(JSON.stringify({ steps: [{ ...contract, ok: true }] }), 0);
    expect(green).toContain('ok contract');
    expect(green).not.toContain('suite tail');
    const invalid = await render('not JSON: do not dump this payload', 9);
    expect(invalid).toContain('could not render Windows scaffold verdict');
    expect(invalid).not.toContain('do not dump this payload');
  },
);

describe('unit · ci.yml · which run supersedes which', () => {
  // Every workflow's group is held to this one in `ci-workflow-main-only.test.ts`.
  test('a pull request supersedes itself, and any other run is in a group of its own', () => {
    expect(ci.concurrency?.group).toBe(
      `ci-${expr('github.workflow')}-${expr("github.event_name == 'pull_request' && github.run_attempt == 1 && github.ref || github.run_id")}`,
    );
  });

  // `gh run rerun` of an older run joins the PR's group as its newest member: with an
  // unconditional cancel it cancelled the run of the commit at the head of the branch.
  test('only a first attempt cancels: a new push supersedes, a rerun never cancels anything', () => {
    expect(ci.concurrency?.['cancel-in-progress']).toBe(
      expr("github.event_name == 'pull_request' && github.run_attempt == 1"),
    );
  });
});

// As `done < <(jq …)` the reader's failure was a list of nothing: no test ran, and the job was green.
describe.skipIf(process.platform === 'win32')('live process · the changed files run again', () => {
  const step = (ci.jobs?.['flaky']?.steps ?? []).find((one) =>
    one.run?.includes('bun test --parallel --rerun-each'),
  );

  test('a plan that cannot be read is red, and none of its files is passed over', async () => {
    await using tree = tempTree('rerun-plan-');
    const plan = join(tree.path, 'rerun.json');
    await Bun.write(join(tree.path, 'bin/bun'), '#!/bin/sh\necho "$@" >> "$RUNNER_TEMP/ran"\n');
    await chmod(join(tree.path, 'bin/bun'), 0o755);
    const ran = async (groups: string) => {
      await Bun.write(plan, groups);
      await Bun.write(join(tree.path, 'ran'), '');
      const child = tree.spawn(['bash', '-e', '-c', step?.run ?? 'exit 9'], {
        cwd: tree.path,
        env: {
          ...Bun.env,
          PATH: `${join(tree.path, 'bin')}:${Bun.env['PATH'] ?? ''}`,
          RUNNER_TEMP: tree.path,
        },
      });
      const code = await child.exited;
      return [code === 0, (await Bun.file(join(tree.path, 'ran')).text()).trim()];
    };
    const group = '{"times":2,"paths":["./a.test.ts"]}';
    expect(await ran(`{"data":{"groups":[${group}]}}`)).toEqual([
      true,
      'test --parallel --rerun-each 2 ./a.test.ts',
    ]);
    for (const broken of ['{"data":{"groups":[', '{"data":{}}', '{"data":{"groups":[]}}'])
      expect(await ran(broken), broken).toEqual([false, '']);
    // The paths of one group are read on their own.
    expect(await ran('{"data":{"groups":[{"times":2}]}}')).toEqual([false, '']);
  });
});

/** Every line of a job's steps that appends to the step summary, continuation lines joined. */
const summaryWrites = (job: string): readonly string[] =>
  runsOf(job)
    .replace(/\s*\\\n\s*/g, ' ')
    .split('\n')
    .filter((line) => line.includes('GITHUB_STEP_SUMMARY'));

describe('unit · ci.yml · the verdict`s summary page', () => {
  // A part's summary is bounded too: a red part's findings and output ran past the same limit.
  test('every write to a step summary is a title line or the bounded render, in both jobs', () => {
    for (const job of ['gate', 'verify']) {
      const writes = summaryWrites(job);
      expect(writes.length).toBe(2);
      expect(writes[0]).toMatch(/^\s*echo "### [^"]*" >> "\$GITHUB_STEP_SUMMARY"$/);
      expect(writes[1]).toMatch(
        /^\s*bun run scripts\/verify-summary\.ts "(?:[^"]+\.json|\$doc)" "[^"]*\{shown\}[^"]*\{total\}[^"]*" >> "\$GITHUB_STEP_SUMMARY" \|\| echo "[^"]*"$/,
      );
    }
    // The part's own document, named by attempt (spelled without a `${` the linter would read as
    // a template).
    expect(summaryWrites('gate')[1]).toContain('verify-summary.ts "$doc"');
    expect(runsOf('gate')).toContain(
      ['doc="$parts/$', '{PART}.attempt-$', '{GITHUB_RUN_ATTEMPT}.json"'].join(''),
    );
  });

  // GitHub refuses a step summary over 1024 KiB, and the whole human verdict of a red run is
  // larger: the summary was lost on exactly the runs that needed one.
  test('verify writes the bounded summary of its merge, never the whole verdict', () => {
    const run = runsOf('verify');
    const summaryLines = run.split('\n').filter((line) => line.includes('GITHUB_STEP_SUMMARY'));
    expect(summaryLines.join('\n')).not.toContain('verdict.txt');
    expect(run).toContain(['merge "$', '{docs[@]}" --json > "$RUNNER_TEMP/verdict.json"'].join(''));
    expect(scriptCalls(run, 'scripts/verify-summary.ts')).toEqual([{ flags: [] }]);
    expect(run).toMatch(
      /scripts\/verify-summary\.ts "\$RUNNER_TEMP\/verdict\.json" \\\n\s+"[^"]*\{shown\}[^"]*\{total\}[^"]*"/,
    );
    expect(run).toMatch(/>> "\$GITHUB_STEP_SUMMARY" \|\| echo /);
    // The merge's own step, whatever follows it: what a red one leaves unsaid is a green job.
    const merge = (ci.jobs?.['verify']?.steps ?? [])
      .map((step) => step.run ?? '')
      .filter((one) => one.includes('scripts/verify.ts merge'));
    expect(merge.map((one) => one.trimEnd().split('\n').at(-1)?.trim())).toEqual([
      'exit "$status"',
    ]);
  });
});
