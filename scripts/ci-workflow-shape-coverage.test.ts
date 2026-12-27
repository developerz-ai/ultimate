// `packages` and its merge in ci.yml: every shard leaves a receipt, one that measured nothing says so
// on it, and the merge reads them all, whoever was re-run and when. Split from
// `ci-workflow-shape.test.ts` at its ceiling; the receipts themselves: `lib/coverage-receipts.test.ts`.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTree } from '@ultimat3/testing';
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

  test('the line that says how to measure the weights anew can be pasted', async () => {
    const age = stepsOf('packages-merge').find((step) => text(step.run).includes('measuredAt'));
    await using tree = tempTree('weights-line-');
    const weights = join(tree.path, 'scripts/lib/ci/test-weights.json');
    await Bun.write(weights, JSON.stringify({ measuredAt: '2020-01-01T00:00:00Z' }));
    const sh = async (script: string, flag: string) => {
      const child = tree.spawn(['bash', flag, '-c', script], { cwd: tree.path, stdout: 'pipe' });
      const out = await new Response(child.stdout).text();
      return { code: await child.exited, out };
    };
    const { code, out } = await sh(text(age?.run), '-e');
    expect(code).toBe(1);
    const fix = /^::error .* fix: (.*)$/m.exec(out)?.[1] ?? '';
    expect(fix).toContain('gh run download "$run" -R developerz-ai/ultimate -p');
    expect(fix).toContain('bun run scripts/test-weights.ts .x/ci-run/*');
    // No word to fill in (`<run-id>` opens a file), and all of it is shell or behind a `#`.
    expect(fix).not.toMatch(/<[a-z]/);
    expect((await sh(fix, '-n')).code).toBe(0);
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
