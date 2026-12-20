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
  offerOf,
  offersOf,
  readDeclined,
} from './upgrade-codemods-declined';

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

const README = '# app\n\n| a | old |\n';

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

  test('no file, no field, or a file that does not parse: no rows', () => {
    expect(readDeclined(undefined).rows).toEqual([]);
    expect(readDeclined('{}').rows).toEqual([]);
    expect(readDeclined('{').rows).toEqual([]);
  });
});
