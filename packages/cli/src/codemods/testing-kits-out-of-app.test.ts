// A per-domain app testing kit moves out of the boot graph to testing/<domain>/, every importer
// follows it, and a destination conflict leaves the kit and all its importers untouched.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './testing-kits-out-of-app';

const KIT = 'app/board/testing/board.fixture.ts';
const MOVED = 'testing/board/board.fixture.ts';

describe('codemod · testing-kits-out-of-app', () => {
  test('is a codemod of the 32.0.0 hop', () => {
    expect(codemod.id).toBe('testing-kits-out-of-app');
    expect(codemod.since).toBe('32.0.0');
  });

  test('moves the kit and repoints absolute and relative importers, once', async () => {
    const kit = "import '@ultimat3/testing';\nexport const board = () => 1;\n";
    const app = memoryCodemodApp({
      [KIT]: kit,
      'app/board/board.ts': "import { board } from 'app/board/testing/board.fixture';\n",
      'app/other/other.ts': "import { board } from '/app/board/testing/board.fixture';\n",
      'app/notes/readme.ts': "import { board } from 'app/board/testing/board.fixture';\n",
    });
    const result = await codemod.run(app);
    expect(result.skipped).toEqual([]);
    expect(result.changed).toContain(KIT);
    expect(result.changed).toContain(MOVED);
    expect(app.files[KIT]).toBeUndefined();
    expect(app.files[MOVED]).toBe(kit);
    expect(app.files['app/board/board.ts']).toBe(
      "import { board } from 'testing/board/board.fixture';\n",
    );
    expect(app.files['app/other/other.ts']).toBe(
      "import { board } from 'testing/board/board.fixture';\n",
    );
    expect(app.files['app/notes/readme.ts']).toBe(
      "import { board } from 'testing/board/board.fixture';\n",
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a conflicting destination skips the kit, with no partial write', async () => {
    const importer = "import { board } from '../../web/app/board/testing/board.fixture';\n";
    const files = {
      [KIT]: 'export const board = 1;\n',
      [MOVED]: 'export const board = 2; // the author’s own\n',
      'app/other/other.ts': importer,
    };
    const app = memoryCodemodApp({ ...files });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual([KIT]);
    expect(result.skipped[0]?.reason).toContain('occupied');
    expect(app.files).toEqual(files);
  });

  test('an unrewritable importer destination skips the kit with no source move', async () => {
    const files = {
      [KIT]: 'export const board = 1;\n',
      'app/board/board.ts': "import { board } from './testing/board.fixture';\n",
      'testing/board/board.fixture.ts': 'export const board = 2;\n',
    };
    const app = memoryCodemodApp({ ...files });
    expect((await codemod.run(app)).changed).toEqual([]);
    expect(app.files).toEqual(files);
  });

  test('no kit means no change', async () => {
    const app = memoryCodemodApp({
      'testing/board/board.fixture.ts': 'export const board = 1;\n',
    });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });
});
