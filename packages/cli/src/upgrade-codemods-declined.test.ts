// A declined codemod is settled (#1771): a `codemodsDeclined` row in `x.verify.json` names the
// codemod, the file, the reason and the offer it declined. That exact offer is never written and
// never pending again; a different one — the template moved — is offered again.

import { describe, expect, test } from 'bun:test';
import type { Codemod } from './codemods/codemod';
import { memoryCodemodApp } from './codemods/codemod';
import { runCodemods } from './codemods/engine';
import {
  CODEMODS_DECLINED_FIELD,
  type DeclinedRow,
  declining,
  offersOf,
  readDeclined,
} from './upgrade-codemods-declined';
import { offerOf } from './upgrade-codemods-offer';

/** A template codemod: replaces `old` with `to` in `README.md`. */
const swap = (to: string): Codemod => ({
  id: 'readme-row',
  since: '1.0.0',
  summary: 'the README row',
  async run(app) {
    const text = await app.read('README.md');
    if (text === undefined || !text.includes('old')) return { changed: [], skipped: [] };
    await app.write('README.md', text.replace('old', to));
    return { changed: ['README.md'], skipped: [] };
  },
});

const README = '# app\n\n| a | old |\n\nUsage.\n\nLicense.\n';

const dryRun = (files: Record<string, string>, codemods: readonly Codemod[]) =>
  runCodemods({ app: memoryCodemodApp(files), codemods, from: '0.0.0', to: '1.0.0', dryRun: true });

const rowFor = (to: string, why = 'our README keeps its own row'): DeclinedRow => ({
  codemod: 'readme-row',
  path: 'README.md',
  offer: offerOf(README, README.replace('old', to)),
  why,
});

describe('unit · declining', () => {
  test('a declined offer is neither written nor pending: it is skipped, with the reason', async () => {
    const files = { 'README.md': README };
    const report = await runCodemods({
      app: memoryCodemodApp(files),
      codemods: declining([swap('new')], [rowFor('new')]),
      from: '0.0.0',
      to: '1.0.0',
      dryRun: false,
    });
    expect(files['README.md']).toBe(README);
    expect(report.applied[0]?.changed).toEqual([]);
    expect(report.applied[0]?.skipped[0]?.reason).toContain('our README keeps its own row');
  });

  test('the template moved: a different offer is written again, the row notwithstanding', async () => {
    const report = await dryRun(
      { 'README.md': README },
      declining([swap('newer')], [rowFor('new')]),
    );
    expect(report.applied[0]?.changed).toEqual(['README.md']);
  });

  test('an unrelated edit to the declined file keeps the decline', async () => {
    const edited = `${README}\nmore prose the app wrote\n`;
    const report = await dryRun({ 'README.md': edited }, declining([swap('new')], [rowFor('new')]));
    expect(report.applied[0]?.changed).toEqual([]);
  });

  // The anchors are the unchanged lines beside each hunk: an edit right beside the declined change
  // re-offers it. A spurious re-offer is a notice again; a wrong suppression would hide a change.
  test('an edit right beside the declined change offers it again', async () => {
    const edited = README.replace('| a | old |', '| a | old |\nbeside it');
    const report = await dryRun({ 'README.md': edited }, declining([swap('new')], [rowFor('new')]));
    expect(report.applied[0]?.changed).toEqual(['README.md']);
  });

  test('a formatter that only moved whitespace keeps the decline', async () => {
    const spaced = README.replace('| a | old |', '|  a  |  old  |');
    const report = await dryRun({ 'README.md': spaced }, declining([swap('new')], [rowFor('new')]));
    expect(report.applied[0]?.changed).toEqual([]);
  });

  test('a row for another codemod or another file declines nothing here', async () => {
    const other = { ...rowFor('new'), path: 'docs/README.md' };
    const report = await dryRun({ 'README.md': README }, declining([swap('new')], [other]));
    expect(report.applied[0]?.changed).toEqual(['README.md']);
  });
});

/** Like `testing-kits-out-of-app`: moves `kit.ts` to `kits/kit.ts` and repoints every importer. */
const move: Codemod = {
  id: 'kit-move',
  since: '1.0.0',
  summary: 'the kit moves',
  async run(app) {
    const kit = await app.read('kit.ts');
    if (kit === undefined) return { changed: [], skipped: [] };
    await app.write('kits/kit.ts', kit);
    await app.remove('kit.ts');
    const changed = ['kits/kit.ts', 'kit.ts'];
    for (const path of await app.glob('use-*.ts')) {
      const text = (await app.read(path)) ?? '';
      await app.write(path, text.replace("'./kit'", "'./kits/kit'"));
      changed.push(path);
    }
    return { changed, skipped: [] };
  },
};

describe('unit · declining, a codemod that changes several files', () => {
  const declineAll = async (files: Record<string, string>): Promise<readonly DeclinedRow[]> =>
    (await offersOf(memoryCodemodApp({ ...files }), [move], 'kit-move', '1.0.0')).map((one) => ({
      codemod: 'kit-move',
      ...one,
      why: 'the kit stays',
    }));

  test('declined whole: no file of it is written', async () => {
    const files = { 'kit.ts': 'export {};\n', 'use-a.ts': "import './kit';\n" };
    const rows = await declineAll(files);
    const report = await dryRun({ ...files }, declining([move], rows));
    expect(report.applied[0]?.changed).toEqual([]);
  });

  test('a file the decline never saw offers the whole codemod again, so no import dangles', async () => {
    const files = { 'kit.ts': 'export {};\n', 'use-a.ts': "import './kit';\n" };
    const rows = await declineAll(files);
    const grown = { ...files, 'use-b.ts': "import './kit';\n" };
    const app = memoryCodemodApp(grown);
    await runCodemods({
      app,
      codemods: declining([move], rows),
      from: '0.0.0',
      to: '1.0.0',
      dryRun: false,
    });
    expect(app.files['use-b.ts']).toBe("import './kits/kit';\n");
    expect(app.files['kits/kit.ts']).toBe('export {};\n');
  });
});

describe('unit · offerOf, order', () => {
  // The trade-off of anchored hunks: an unchanged line put between two declined edits re-offers
  // them — a notice again, never a hidden change.
  test('an unchanged line the app put between two declined edits offers them again', () => {
    expect(offerOf('a\nx\nb\n', 'A\nx\nB\n')).not.toBe(offerOf('a\nb\n', 'A\nB\n'));
  });

  test('a change placed differently around an unchanged line is a different offer', () => {
    expect(offerOf('a\nx\nb\n', 'A\nx\nB\n')).not.toBe(offerOf('a\nx\nb\n', 'A\nB\nx\n'));
    const before = 'old();\nflush();\n';
    expect(offerOf(before, 'newer();\nflush();\n')).not.toBe(
      offerOf(before, 'flush();\nnewer();\n'),
    );
  });

  test('the same declined change, the file otherwise as it was, stays declined, unwritten', async () => {
    const upper: Codemod = {
      id: 'upper',
      since: '1.0.0',
      summary: 'a and b upper-cased',
      async run(app) {
        const text = (await app.read('c.txt')) ?? '';
        await app.write('c.txt', text.replace('a', 'A').replace('b', 'B'));
        return { changed: ['c.txt'], skipped: [] };
      },
    };
    const before = 'a\nx\nb\n';
    const row = {
      codemod: 'upper',
      path: 'c.txt',
      offer: offerOf(before, 'A\nx\nB\n'),
      why: 'ours',
    };
    const files = { 'c.txt': before };
    await runCodemods({
      app: memoryCodemodApp(files),
      codemods: declining([upper], [row]),
      from: '0.0.0',
      to: '1.0.0',
      dryRun: false,
    });
    expect(files['c.txt']).toBe(before);
  });

  // Each hunk carries its occurrence among the places its anchored text stands in the file, so a
  // decline stays tied to its block; blocks that move re-offer, the harmless way round.
  test('the same edit in two identical blocks is two offers', () => {
    const before = 'a\nold\nz\na\nold\nz\n';
    expect(offerOf(before, 'a\nnew\nz\na\nold\nz\n')).not.toBe(
      offerOf(before, 'a\nold\nz\na\nnew\nz\n'),
    );
  });

  test('two different reorderings of the same lines are two offers', () => {
    const before = 'a\nb\nc\n';
    expect(offerOf(before, 'b\na\nc\n')).not.toBe(offerOf(before, 'a\nc\nb\n'));
  });
});

describe('unit · offersOf', () => {
  test('names each file a codemod would change, with the offer a row declines', async () => {
    const files = { 'README.md': README };
    const offers = await offersOf(memoryCodemodApp(files), [swap('new')], 'readme-row', '1.0.0');
    expect(offers).toEqual([{ path: 'README.md', offer: rowFor('new').offer }]);
    expect(files['README.md']).toBe(README);
  });
});

describe('unit · readDeclined', () => {
  test('reads the rows, and refuses one with no reason, as a problem', () => {
    const good = rowFor('new');
    const { rows, problems } = readDeclined(
      JSON.stringify({ [CODEMODS_DECLINED_FIELD]: [good, { ...good, why: ' ' }, 'x'] }),
    );
    expect(rows).toEqual([good]);
    expect(problems).toHaveLength(2);
  });

  test('a dotfile is a path; an absolute path or a .. segment is not', () => {
    const row = (path: string) => ({ ...rowFor('new'), path });
    const { rows, problems } = readDeclined(
      JSON.stringify({
        [CODEMODS_DECLINED_FIELD]: [row('.bun-version'), row('/etc/x'), row('a/../b'), row('..')],
      }),
    );
    expect(rows.map((one) => one.path)).toEqual(['.bun-version']);
    expect(problems).toHaveLength(3);
  });

  test('no file, no field, or a file that does not parse: no rows', () => {
    expect(readDeclined(undefined).rows).toEqual([]);
    expect(readDeclined('{}').rows).toEqual([]);
    expect(readDeclined('{').rows).toEqual([]);
  });
});
