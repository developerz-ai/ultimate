// The hop report's `bun.manual` is what is owed AFTER the codemods (#1814): a digest-pinned FROM the
// floor edit listed, and `runtime-pin` moved in the same run, is never handed to a human to move.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { fixture, recording, removeFixtures, run } from './cmd-upgrade-fixture';
import { SCAFFOLD_BUN_IMAGE } from './templates/bun-image';

afterEach(removeFixtures);

const MOVED = `FROM oven/bun:1.3-alpine AS deps\nFROM ${SCAFFOLD_BUN_IMAGE.ref} AS runtime\n`;

describe('unit · x upgrade, bun.manual after the codemods', () => {
  test('a FROM the codemods moved in the same run is not owed', async () => {
    const dir = await fixture();
    const { runner } = recording({ codemodsWrite: { 'docker/Dockerfile': MOVED } });
    const { output, lines } = await run(dir, runner);
    expect(await Bun.file(join(dir, 'docker/Dockerfile')).text()).toBe(MOVED);
    expect(output.data?.bun.manual).toEqual([]);
    expect(lines.join('\n')).not.toContain('bun floor, by hand');
  });

  test('a FROM no codemod moved is still owed, at its line', async () => {
    const dir = await fixture();
    const { output } = await run(dir, recording().runner);
    expect(output.data?.bun.manual).toMatchObject([{ path: 'docker/Dockerfile', line: 2 }]);
  });
});
