// The query-ref rider in the `manifest` step: a client ref naming no declared query is said on the
// step as a warning, and never fails it (the refusal waits for `next`, `X_BREAKING_ON_MAIN`).

import { describe, expect, test } from 'bun:test';
// why: Bun ships no mkdtemp and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { VERIFY_STEPS } from './cmd-verify';
import { exec } from './exec';
import type { StepOutcome } from './verify-step';

const ISLAND = 'apps/web/app/feed/feed.island.tsx';
const step = VERIFY_STEPS.find((candidate) => candidate.name === 'manifest');

/** The step over a root holding one island whose ref names a query nothing declares. */
async function manifestStep(files: Readonly<Record<string, string>>): Promise<StepOutcome> {
  const root = await mkdtemp(join(tmpdir(), 'x-query-ref-step-'));
  try {
    const island = [
      "import { useQuery } from '@ultimat3/realtime';",
      "useQuery({ name: 'noSuchFeed', live: true }, {});",
    ].join('\n');
    for (const [path, text] of Object.entries({ [ISLAND]: island, ...files })) {
      await Bun.write(join(root, path), text);
    }
    const outcome = await step?.run({ root, runner: exec });
    return outcome ?? expect.unreachable('the gate has no manifest step');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const drift = (lines: readonly string[] | undefined): readonly string[] =>
  (lines ?? []).filter((line) => line.startsWith('X_QUERY_REF_DRIFT'));

describe('unit · the manifest step and the client query refs', () => {
  test('a drifted ref is one warning naming its file, line and fix, and no finding', async () => {
    const outcome = await manifestStep({
      'app.config.ts': "export const config = { name: 'refapp' };\n",
      'package.json': '{"name":"refapp"}\n',
    });
    const [line, ...more] = drift(outcome.warnings);
    expect(line).toContain(`${ISLAND}:2`);
    expect(line).toContain('"noSuchFeed"');
    expect(line).toContain('— fix: ');
    expect(more).toEqual([]);
    expect(outcome.findings.map((finding) => finding.code)).not.toContain('X_QUERY_REF_DRIFT');
  });

  test('a root that is no app declares no queries: its refs are not judged', async () => {
    expect(drift((await manifestStep({ 'package.json': '{"name":"repo"}\n' })).warnings)).toEqual(
      [],
    );
  });
});
