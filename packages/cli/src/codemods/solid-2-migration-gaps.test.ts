// One 32.0.0 hop over an app carrying all three gaps, through the engine and the real list: the
// native attribute is lowercased and the component prop kept, the effect splits, and the kit lands
// outside the boot scan with its importer repointed. A second hop changes nothing.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { runCodemods } from './engine';
import { CODEMODS } from './index';

const PAGE = 'apps/web/app/search/search.tsx';
const TEST = 'apps/web/app/search/search.test.ts';
const KIT = 'apps/web/app/search/testing/search.fixture.ts';
const MOVED = 'apps/web/testing/search/search.fixture.ts';
const GAPS = ['solid-2-attribute-case', 'solid-2-effect-split', 'testing-kits-out-of-app'];

describe('integration · 32.0.0 migration gaps', () => {
  test('the hop lands all three changes, and re-application is a no-op', async () => {
    const app = memoryCodemodApp({
      'biome.json': '{"formatter":{"indentStyle":"space","indentWidth":2,"lineWidth":100}}',
      [PAGE]: [
        "import { createEffect, createSignal } from 'solid-js';",
        "import { Field } from '@ultimat3/ui';",
        'const paint = (text: string) => text.length;',
        'export function Search() {',
        "  const [query] = createSignal('');",
        '  createEffect(() => paint(query()));',
        '  return <><input minLength={2} /><Field minLength={2} /></>;',
        '}',
        '',
      ].join('\n'),
      [TEST]: "import { suggest } from './testing/search.fixture';\n",
      [KIT]: "import '@ultimat3/testing';\nexport const suggest = () => 1;\n",
    });
    const hop = (from: string, to: string) =>
      runCodemods({ app, codemods: CODEMODS, from, to, dryRun: false });
    const report = await hop('31.63.2', '32.0.0');
    const ran = report.applied.map((outcome) => outcome.id);
    for (const id of GAPS) expect(ran).toContain(id);
    expect(app.files[PAGE]).toContain('<input minlength={2} />');
    expect(app.files[PAGE]).toContain('<Field minLength={2} />');
    expect(app.files[PAGE]).toContain(
      '  createEffect(\n    () => query(),\n    (value) => {\n      paint(value);\n    },\n  );\n',
    );
    expect(app.files[KIT]).toBeUndefined();
    expect(app.files[MOVED]).toContain('@ultimat3/testing');
    expect(app.files[TEST]).toBe(
      "import { suggest } from '../../testing/search/search.fixture';\n",
    );
    const before = { ...app.files };
    await hop('31.99.0', '32.0.0');
    expect(app.files).toEqual(before);
  });
});
