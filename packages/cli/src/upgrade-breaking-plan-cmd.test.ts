// `x upgrade --plan --json` through `dispatch`: a real git fixture, the wiki this checkout ships and
// this CLI's codemod list. The plan is the dry run plus `data.plan`, and it writes nothing.

import { afterEach, describe, expect, test } from 'bun:test';
import { fixture, git, recording, removeFixtures, run } from './cmd-upgrade-fixture';

afterEach(removeFixtures);

const PINNED_31 = `${JSON.stringify(
  { name: 'app', dependencies: { '@ultimat3/cli': '31.49.0', '@ultimat3/core': '31.49.0' } },
  null,
  2,
)}\n`;

const VERSIONS = ['31.49.0', '32.0.0', '32.1.1'];

interface PlanEntry {
  readonly entry: number;
  readonly carriedBy: string;
  readonly codemods: readonly string[];
  readonly files: readonly string[] | null;
}
interface Plan {
  readonly section: { readonly title: string } | null;
  readonly entries: readonly PlanEntry[] | null;
  readonly manual: number;
  readonly codemod: number;
  readonly unread: { readonly reason: string; readonly fix: string } | null;
}
const planOf = (data: unknown): Plan => (data as { readonly plan: Plan }).plan;

describe('x upgrade --plan', () => {
  test('31.49 → 32: every 32.0.0 entry once, in order, marked and tied to the app files', async () => {
    const dir = await fixture({
      'package.json': PINNED_31,
      'apps/web/package.json': '{ "name": "web" }\n',
      'apps/web/api/posts.ts': 'await db.posts.updateWhere({ id }, { title });\n',
    });
    const before = await git(dir, 'status', '--porcelain');
    const { code, output } = await run(dir, recording({ versions: VERSIONS }).runner, ['--plan']);
    expect(code).toBe(0);
    expect(output.data?.dryRun).toBe(true);
    const plan = planOf(output.data);
    expect(plan.unread).toBeNull();
    expect(plan.section?.title).toBe('31.x → 32.0.0, entry by entry');
    const entries = plan.entries ?? [];
    expect(entries.map((entry) => entry.entry)).toEqual(
      Array.from({ length: 27 }, (_, i) => i + 1),
    );
    // Entry 27 names its codemods; entry 5 names none, so it is the hand step its row says.
    expect(entries.find((entry) => entry.entry === 27)?.codemods).toContain('solid-2-pins');
    expect(entries.find((entry) => entry.entry === 27)?.carriedBy).toBe('codemod');
    expect(entries.find((entry) => entry.entry === 5)?.files).toEqual(['apps/web/api/posts.ts']);
    expect(entries.find((entry) => entry.entry === 1)?.files).toEqual([]);
    expect(plan.manual + plan.codemod).toBe(27);
    expect(output.summary).toContain(`${String(plan.manual)} by hand`);
    expect(await git(dir, 'status', '--porcelain')).toBe(before);
  });

  test('a walkthrough with no numbered table is unread, and says how to read it', async () => {
    const dir = await fixture();
    const { code, output } = await run(dir, recording().runner, ['--plan']);
    expect(code).toBe(0);
    const plan = planOf(output.data);
    expect(plan.entries).toBeNull();
    expect(plan.unread?.fix).toStartWith('x docs ');
  });

  test('without --plan, a dry run carries no plan', async () => {
    const dir = await fixture({ 'package.json': PINNED_31 });
    const { output } = await run(dir, recording({ versions: VERSIONS }).runner, ['--dry-run']);
    expect(output.data !== undefined && 'plan' in output.data).toBe(false);
  });

  test('--no-plan is refused, so an allowlisted --plan never becomes a hop', async () => {
    const dir = await fixture({ 'package.json': PINNED_31 });
    const { code, output } = await run(dir, recording({ versions: VERSIONS }).runner, [
      '--plan',
      '--no-plan',
    ]);
    expect(code).not.toBe(0);
    expect(output.findings?.[0]?.code).toBe('X_CLI_BAD_FLAG');
  });
});
