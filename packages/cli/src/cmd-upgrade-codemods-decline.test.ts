// `x upgrade codemods --decline`, through the parser: a kept 13,120 B `agentsMdMaxBytes` (#1806) is
// declined once, and `x upgrade codemods` neither writes it nor lists it as changed again (#1771).

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { fixture, removeFixtures, run } from './cmd-upgrade-fixture';
import { AGENTS_MD_BUDGET_31_53 } from './codemods/agents-md-budget';
import { pendingCodemodFindings } from './codemods/pending';
import type { Runner } from './exec';
import { CODEMODS_DECLINED_FIELD, declinedCodemods } from './upgrade-codemods-declined';

afterEach(removeFixtures);

const ID = 'agents-md-budget-promoted';

const never: Runner = async () => expect.unreachable('x upgrade codemods spawns nothing here');

const floor = `${JSON.stringify({ steps: ['unit'], agentsMdMaxBytes: AGENTS_MD_BUDGET_31_53 }, null, 2)}\n`;

/** A brief the kept budget holds, and does not once the promoted rows are in: the raise is owed. */
const brief = [
  '| Rule | Detail | Refused by |',
  '|---|---|---|',
  '| Island mounts | m | `island-mount-clears` |',
  '',
  'x'.repeat(12_800),
  '',
].join('\n');
const app = { 'x.verify.json': floor, 'CLAUDE.md': brief };

const changedBy = (output: { readonly data?: unknown }): readonly string[] => {
  const applied = (output.data as { codemods: { applied: { id: string; changed: string[] }[] } })
    .codemods.applied;
  return applied.find((one) => one.id === ID)?.changed ?? [];
};

describe('unit · x upgrade codemods --decline', () => {
  test('a declined budget stays the author’s: never written, never changed again', async () => {
    const dir = await fixture(app);
    // From 0.0.0, as `x doctor` reads it: this fixture still owes older codemods that edit
    // x.verify.json beside the budget, and an offer is anchored on the lines beside it — so the
    // decline holds in the context it was made in (a context that differs re-offers: a notice).
    const span = ['codemods', '--from', '0.0.0', '--to', '32.1.0', '--dry-run'];
    expect(changedBy((await run(dir, never, span)).output)).toEqual(['x.verify.json']);

    const declined = await run(dir, never, [
      'codemods',
      '--decline',
      ID,
      '--why',
      'ours: 12,434 B',
    ]);
    expect(declined.code).toBe(0);
    const written = await Bun.file(join(dir, 'x.verify.json')).json();
    expect(written.agentsMdMaxBytes).toBe(AGENTS_MD_BUDGET_31_53);
    expect(written[CODEMODS_DECLINED_FIELD]).toMatchObject([
      { codemod: ID, path: 'x.verify.json', why: 'ours: 12,434 B' },
    ]);

    expect(changedBy((await run(dir, never, span)).output)).toEqual([]);
    const applied = await run(
      dir,
      never,
      span.filter((arg) => arg !== '--dry-run'),
    );
    expect(changedBy(applied.output)).toEqual([]);
    expect((await Bun.file(join(dir, 'x.verify.json')).json()).agentsMdMaxBytes).toBe(
      AGENTS_MD_BUDGET_31_53,
    );
  });

  test('--dry-run with --decline previews the rows and writes nothing', async () => {
    const dir = await fixture(app);
    const args = ['codemods', '--dry-run', '--decline', ID, '--why', 'ours'];
    const { code, output } = await run(dir, never, args);
    expect(code).toBe(0);
    expect(await Bun.file(join(dir, 'x.verify.json')).text()).toBe(floor);
    const data = output.data as unknown as { readonly dryRun: boolean; readonly declined: unknown };
    expect(data.dryRun).toBe(true);
    expect(data.declined).toMatchObject([{ codemod: ID, path: 'x.verify.json', why: 'ours' }]);
  });

  test('--why is required', async () => {
    const dir = await fixture(app);
    const { code, output } = await run(dir, never, ['codemods', '--decline', ID]);
    expect(code).not.toBe(0);
    expect(output.findings?.[0]?.code).toBe('X_CLI_BAD_FLAG');
  });
});

describe('unit · x doctor, a declined codemod', () => {
  test('owes nothing once declined: pendingCodemodFindings over declinedCodemods', async () => {
    const dir = await fixture(app);
    const owed = async () =>
      (await pendingCodemodFindings(dir, '32.1.0', await declinedCodemods(dir))).flatMap(
        (finding) => (finding.cause.includes(ID) ? [finding.code] : []),
      );
    expect(await owed()).toEqual(['X_UPGRADE_CODEMODS_PENDING']);
    await run(dir, never, ['codemods', '--decline', ID, '--why', 'ours']);
    expect(await owed()).toEqual([]);
  });
});
