// `packages` and its merge in ci.yml: every shard leaves a receipt, one that measured nothing says so
// on it, and the merge reads them all, whoever was re-run and when. Split from
// `ci-workflow-shape.test.ts` at its ceiling; the receipts themselves: `lib/coverage-receipts.test.ts`.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmod } from 'node:fs/promises'; // why: Bun has no chmod.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { type TempTree, tempTree } from '@ultimat3/testing';
import { expr, jobOf, readWorkflow, type Step, text } from './lib/ci-workflow-read';
import { PARTS_DIR } from './lib/coverage-parts';
import { writeReceipt } from './lib/coverage-receipt-write';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const ci = await readWorkflow('ci.yml');
const stepsOf = (name: string): readonly Step[] => jobOf(ci, name).steps ?? [];
const uploads = (name: string, artifact: string): readonly Step[] =>
  stepsOf(name).filter(
    (step) =>
      text(step.uses).startsWith('actions/upload-artifact@') &&
      text(step.with?.['name']).startsWith(artifact),
  );

/** A program of the tree's own, first on the `PATH` that `stubbed` hands out. */
const stub = async (tree: TempTree, name: string, body: string): Promise<void> => {
  const path = join(tree.path, 'bin', name);
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
};
const stubbed = (tree: TempTree) => ({
  ...Bun.env,
  PATH: `${join(tree.path, 'bin')}:${Bun.env['PATH'] ?? ''}`,
  RUNNER_TEMP: tree.path,
});

describe('unit · ci.yml · what a merge reads', () => {
  // Skipped on `changes`' answer, it left the parts of a shard that had answered otherwise unjudged.
  test('packages (merge) runs whenever the shards did, and asks nobody but them', () => {
    const merge = jobOf(ci, 'packages-merge');
    expect(merge.needs).toEqual(['tested', 'packages']);
    expect(merge.if).toBe(expr("!cancelled() && needs.tested.outputs.tested != 'true'"));
  });

  test('a shard leaves its receipt whether it measured or not', () => {
    const [kept, ...more] = uploads('packages', 'coverage-part-');
    expect(more).toEqual([]);
    expect(kept?.if).toBe(expr('!cancelled()'));
    expect(kept?.with?.['path']).toBe(`${PARTS_DIR}/`);
    expect(kept?.with?.['if-no-files-found']).toBe('error');
  });

  // What was uploaded says what was measured. That every shard ended is GitHub's to say: one that is
  // re-run and dies leaves the receipt and the parts of the attempt before, and they fold.
  test('green only where every shard is, after the fold and whatever it said', async () => {
    const merge = jobOf(ci, 'packages-merge');
    const steps = stepsOf('packages-merge');
    const fold = steps.findIndex((step) => text(step.run).includes('coverage-gate.ts --merge'));
    const [red, ...more] = steps.filter((step) => text(step.if).includes('needs.packages.result'));
    expect(more).toEqual([]);
    expect(steps.indexOf(red ?? {})).toBe(fold + 1);
    expect(red?.if).toBe(expr("!cancelled() && needs.packages.result != 'success'"));
    expect(red?.env?.['RESULT']).toBe(expr('needs.packages.result'));
    // Whose jobs it asks for, on the red path alone.
    expect(merge.permissions).toEqual({ contents: 'read', actions: 'read' });
    await using tree = tempTree('red-shard-');
    const says = async (gh: string) => {
      await stub(tree, 'gh', gh);
      const child = tree.spawn(['bash', '-e', '-c', text(red?.run)], {
        cwd: tree.path,
        env: {
          ...stubbed(tree),
          RESULT: 'failure',
          GITHUB_REPOSITORY: 'o/r',
          GITHUB_RUN_ID: '4711',
        },
      });
      const out = await new Response(child.stdout).text();
      expect(await child.exited).toBe(1);
      return out;
    };
    // The jobs as GitHub lists them, through the step's own filter: green shards and other red jobs too.
    const jobs = [
      ['packages (1/8)', 'success'],
      ['packages (3/8)', 'failure'],
      ['packages (5/8)', 'cancelled'],
      ['packages (merge)', null],
      ['windows', 'failure'],
    ].map(([name, conclusion]) => ({ name, conclusion }));
    await Bun.write(join(tree.path, 'jobs.json'), JSON.stringify({ jobs }));
    const named = await says(
      `case "$*" in *runs/4711/jobs*) while [ "$1" != --jq ]; do shift; done; jq -r "$2" jobs.json ;; esac`,
    );
    expect(named).not.toMatch(/1\/8|merge|windows/);
    expect(named).toContain('packages (3/8): failure, packages (5/8): cancelled');
    expect(named).toContain('fix: gh run rerun 4711 --failed');
    // GitHub does not answer: red all the same, without the name.
    expect(await says('exit 1')).toContain('packages ended failure');
  });

  // The required check itself: a part re-run that died before its upload left it the old green document.
  test('verify is green only where every gate part is, before it says that the tree was tested', async () => {
    const steps = stepsOf('verify');
    const merge = steps.findIndex((step) => text(step.run).includes('verify.ts merge'));
    const red = steps[merge + 1];
    expect(red?.if).toBe(expr("!cancelled() && needs.gate.result != 'success'"));
    expect(red?.env?.['RESULT']).toBe(expr('needs.gate.result'));
    expect(jobOf(ci, 'verify').needs).toContain('gate');
    // Those after it run on success alone, the record of the tree among them.
    const after = steps.slice(merge + 2);
    expect(after.some((step) => text(step.with?.['name']).includes('tree'))).toBe(true);
    for (const step of after) expect(text(step.if)).not.toMatch(/always|cancelled|failure/);
    await using tree = tempTree('red-part-');
    const child = tree.spawn(['bash', '-e', '-c', text(red?.run)], {
      cwd: tree.path,
      env: { RESULT: 'failure', GITHUB_RUN_ID: '4711' },
    });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(1);
    expect(out).toContain('gate ended failure');
    expect(out).toContain('fix: gh run rerun 4711 --failed');
  });

  // A failed shard can be re-run for 30 days, alone: the others' receipts and parts had expired after
  // one, and the merge named every unit of theirs.
  test('what is merged is kept for as long as one job of the run can be re-run', () => {
    for (const [name, artifact] of [
      ['packages', 'coverage-part-'],
      ['gate', 'verify-part-'],
    ] as const) {
      const kept = uploads(name, artifact);
      expect(kept, name).toHaveLength(1);
      expect(kept[0]?.with?.['retention-days'], name).toBeGreaterThan(30);
      expect(text(kept[0]?.with?.['name']), name).toEndWith(
        `-attempt-${expr('github.run_attempt')}`,
      );
    }
  });

  test('the line that says how to measure the weights anew is run as it is printed', async () => {
    const age = stepsOf('packages-merge').find((step) => text(step.run).includes('measuredAt'));
    await using tree = tempTree('weights-line-');
    const weights = join(tree.path, 'scripts/lib/ci/test-weights.json');
    await Bun.write(weights, JSON.stringify({ measuredAt: '2020-01-01T00:00:00Z' }));
    // Three green runs, the second of which reused a pull request's and has no parts.
    await stub(
      tree,
      'gh',
      `case "$2 $3" in
        list*) printf '11\n12\n13\n' ;;
        'download 12') echo 'no artifact matches any of the names or patterns provided' >&2; exit 1 ;;
        download*)
          case "$*" in *"-p verify-part-unit-* -p test-timings-* "*) ;; *) exit 2 ;; esac
          for dir; do :; done
          mkdir -p "$dir/verify-part-unit-1" ;;
      esac`,
    );
    await stub(tree, 'bun', 'echo "$@" >> "$RUNNER_TEMP/wrote"');
    const sh = async (script: string, ...flags: readonly string[]) => {
      const child = tree.spawn(['bash', ...flags, '-c', script], {
        cwd: tree.path,
        env: stubbed(tree),
      });
      const out = await new Response(child.stdout).text();
      return { code: await child.exited, out };
    };
    const { code, out } = await sh(text(age?.run), '-e');
    expect(code).toBe(1);
    const fix = /^::error .* fix: (.*)$/m.exec(out)?.[1] ?? '';
    expect((await sh(fix)).code).toBe(0);
    expect((await Bun.file(join(tree.path, 'wrote')).text()).trim()).toBe(
      'run scripts/test-weights.ts .x/ci-run/11 .x/ci-run/13',
    );
  });
});

describe.skipIf(process.platform === 'win32')('live process · a shard with prose alone', () => {
  const says = stepsOf('packages').find(
    (step) => step.if === "steps.changes.outputs.heavy == 'false'",
  );
  const merged = async (dir: string) => {
    const child = Bun.spawn(['bun', 'run', 'scripts/coverage-gate.ts', '--merge', dir, '--json'], {
      cwd: repoRoot(),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: REPO_SCAN_TIMEOUT_MS,
    });
    const out = await new Response(child.stdout).text();
    expect(await child.exited).toBe(JSON.parse(out).ok === true ? 0 : 1);
    return JSON.parse(out) as { ok: boolean; summary: string; findings: { cause: string }[] };
  };

  test('says so on its receipt, installs nothing for it, and eight of them are a green merge', async () => {
    await using tree = tempTree('prose-shards-');
    // The one module it loads and nothing beside it: no package is installed where it runs, and there
    // an import of the workspace is `Cannot find module '@ultimat3/schema'`.
    const writer = 'scripts/lib/coverage-receipt-write.ts';
    await Bun.write(join(tree.path, writer), Bun.file(join(repoRoot(), writer)));
    expect(text(says?.run)).toContain('bun --no-install');
    for (let shard = 1; shard <= 8; shard += 1) {
      const child = tree.spawn(['bash', '-e', '-c', text(says?.run)], {
        cwd: tree.path,
        env: {
          ...Bun.env,
          SHARD: `${String(shard)}/8`,
          GITHUB_STEP_SUMMARY: join(tree.path, 'summary.md'),
        },
      });
      expect(await child.exited).toBe(0);
    }
    const all = await merged(join(tree.path, PARTS_DIR));
    expect(all.findings).toEqual([]);
    expect([all.ok, all.summary]).toEqual([true, expect.stringContaining('prose')]);
    // One that could not read the diff ran: what the others did not run is on nobody's receipt.
    await writeReceipt(join(tree.path, PARTS_DIR), '3/8', ['time']);
    const mixed = await merged(join(tree.path, PARTS_DIR));
    expect(mixed.ok).toBe(false);
    const named = mixed.findings.find(({ cause }) => cause.includes('on no shard`s receipt'));
    expect(named?.cause).toContain('core');
    expect(named?.cause).toContain('7 of 8 shards say the diff is prose');
  });
});
