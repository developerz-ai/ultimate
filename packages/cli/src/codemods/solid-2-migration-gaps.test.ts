// One 32.0.0 hop over an app that carries all three gaps: the native attribute is lowercased, the
// component prop stays, the safe effect splits, and the testing kit lands outside the boot graph
// with its importer resolved. A second hop is a no-op.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { runCodemods } from './engine';
import { CODEMODS } from './index';

const PAGE = 'apps/web/app/search/search.tsx';
const KIT = 'apps/web/app/search/testing/search.fixture.ts';
const MOVED = 'testing/search/search.fixture.ts';

describe('integration · 32.0.0 migration gaps', () => {
  test('the hop lands all three changes, and re-application is a no-op', async () => {
    const app = memoryCodemodApp({
      [PAGE]: [
        "import { Field } from '@ultimat3/ui';",
        "import { suggest } from 'app/search/testing/search.fixture';",
        'export function Search() {',
        '  createEffect(() => paint(query()));',
        '  return <><input minLength={2} /><Field minLength={2} /></>;',
        '}',
        '',
      ].join('\n'),
      [KIT]: "import '@ultimat3/testing';\nexport const suggest = () => 1;\n",
      'package.json': '{"name":"gaps","dependencies":{"solid-js":"1.9.20"}}\n',
    });
    const hop = (from: string, to: string) =>
      runCodemods({ app, codemods: CODEMODS, from, to, dryRun: false });
    const report = await hop('31.63.2', '32.0.0');
    const ran = report.applied.map((outcome) => outcome.id);
    for (const id of [
      'solid-2-attribute-case',
      'solid-2-effect-split',
      'testing-kits-out-of-app',
    ]) {
      expect(ran).toContain(id);
    }
    expect(app.files[PAGE]).toContain('<input minlength={2} />');
    expect(app.files[PAGE]).toContain('<Field minLength={2} />');
    expect(app.files[PAGE]).toContain('createEffect(() => query(), (value) => paint(value));');
    expect(app.files[KIT]).toBeUndefined();
    expect(app.files[MOVED]).toContain('@ultimat3/testing');
    expect(app.files[PAGE]).toContain('testing/search/search.fixture');
    const second = await hop('32.0.0', '32.0.0');
    expect(second.applied).toEqual([]);
    const before = { ...app.files };
    await hop('31.99.0', '32.0.0');
    expect(app.files).toEqual(before);
  });
});
