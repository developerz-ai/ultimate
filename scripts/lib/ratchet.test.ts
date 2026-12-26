import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent — `mkdtemp`/`rm` own each fixture pins file's directory.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { parseScriptArgs } from './args';
import type { RatchetGap, RatchetSpec } from './ratchet';
import {
  applyUnpin,
  packageOf,
  pinnedFor,
  ratchetGaps,
  ratchetResult,
  siteCounts,
} from './ratchet';
import { ScriptError } from './script-error';

const FILE = 'pins.ts';
const site = (path: string) => ({ path, line: 1 });

async function withPins(text: string, body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-ratchet-'));
  try {
    await Bun.write(join(dir, FILE), text);
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('unit · the per-package ratchet', () => {
  test('over, stale and clean, sorted by package, with the first site of an over', () => {
    const sites = [
      site('packages/ui/src/a.ts'),
      site('packages/ui/src/b.ts'),
      site('scripts/c.ts'),
    ];
    const gaps = ratchetGaps(sites, { ui: 1, scripts: 1, core: 2 }, true);
    expect(gaps.map((gap) => [gap.kind, gap.pkg, gap.found, gap.pinned])).toEqual([
      ['stale', 'core', 0, 2],
      ['over', 'ui', 2, 1],
    ]);
    expect(gaps[1]?.first).toEqual(site('packages/ui/src/a.ts'));
    // Every site, not only the first: the one that took the package over is not knowable here.
    expect(gaps[1]?.sites).toEqual([site('packages/ui/src/a.ts'), site('packages/ui/src/b.ts')]);
    expect(gaps[0]?.sites).toBeUndefined();
  });

  test('a corpus that read nothing is UNSCANNED, never a clean tree', () => {
    expect(ratchetGaps([], {}, false).map((gap) => gap.kind)).toEqual(['unscanned']);
  });

  test('a blank reason is reported AND its count is not honoured', () => {
    const pins = { ui: { count: 3, reason: '  ' } };
    expect(pinnedFor('ui', pins)).toBe(0);
    const kinds = ratchetGaps([site('packages/ui/src/a.ts')], pins, true).map((gap) => gap.kind);
    expect(kinds).toEqual(['unexplained', 'over']);
    expect(pinnedFor('ui', { ui: { count: 3, reason: 'a sentence' } })).toBe(3);
  });

  test('a prototype member is never a pin', () => {
    expect(pinnedFor('constructor', {})).toBe(0);
    expect(pinnedFor('toString', { ui: 1 })).toBe(0);
  });

  test('packageOf and siteCounts group by package, and by top directory outside packages/', () => {
    expect(packageOf('packages/cli/src/x.ts')).toBe('cli');
    expect(packageOf('scripts/lib/x.ts')).toBe('scripts');
    expect(siteCounts([site('packages/ui/src/a.ts'), site('packages/ui/src/b.ts')])).toEqual({
      ui: 2,
    });
  });
});

describe('unit · --unpin edits the pins file', () => {
  test('lowers a flat row, deletes one at zero, and refuses to raise one', async () => {
    const pins = { realtime: 3, ui: 2 };
    await withPins('export const P = {\n  realtime: 3,\n  ui: 2,\n};\n', async (dir) => {
      expect(await applyUnpin(dir, FILE, ['realtime'], { realtime: 3 }, pins)).toEqual([]);
      expect(await applyUnpin(dir, FILE, ['realtime'], { realtime: 1 }, pins)).toEqual([
        'realtime -> 1',
      ]);
      expect(await applyUnpin(dir, FILE, ['ui'], {}, pins)).toEqual(['ui -> 0']);
      expect(await Bun.file(join(dir, FILE)).text()).toBe(
        'export const P = {\n  realtime: 1,\n};\n',
      );
    });
  });

  test('a flat row carrying a trailing why: comment is lowered, and the comment kept', async () => {
    // `pin-raises` accepts `db: 34, // why: …` on the row itself, and the flat pattern wanted the
    // newline straight after the comma: --unpin answered "nothing to lower" for a stale pin.
    const text = 'export const P = {\n  db: 34, // why: 24 -> 34, stubs\n  ui: 2, // why: x\n};\n';
    await withPins(text, async (dir) => {
      expect(await applyUnpin(dir, FILE, ['db', 'ui'], { db: 32 }, { db: 34, ui: 2 })).toEqual([
        'db -> 32',
        'ui -> 0',
      ]);
      expect(await Bun.file(join(dir, FILE)).text()).toBe(
        'export const P = {\n  db: 32, // why: 24 -> 34, stubs\n};\n',
      );
    });
  });

  test('a key with a metacharacter lowers its own quoted row, never a neighbour it matches', async () => {
    await withPins('export const P = {\n  axb: 4,\n  "a.b": 3,\n};\n', async (dir) => {
      expect(await applyUnpin(dir, FILE, ['a.b'], { 'a.b': 1 }, { axb: 4, 'a.b': 3 })).toEqual([
        'a.b -> 1',
      ]);
      const after = await Bun.file(join(dir, FILE)).text();
      expect(after).toContain('"a.b": 1');
      expect(after).toContain('axb: 4');
    });
  });

  test('a quoted key at zero loses its whole row', async () => {
    const pins = { 'create-ultimate': 2, ui: 1 };
    await withPins("export const P = {\n  'create-ultimate': 2,\n  ui: 1,\n};\n", async (dir) => {
      expect(await applyUnpin(dir, FILE, ['create-ultimate'], {}, pins)).toEqual([
        'create-ultimate -> 0',
      ]);
      const after = await Bun.file(join(dir, FILE)).text();
      expect(after).not.toContain('create-ultimate');
      expect(after).toContain('ui: 1');
    });
  });

  test('a row whose count sits under a why: comment is lowered too — pin-raises puts one there', async () => {
    // `pin-raises` asks for `// why:` on a raised row, and "inside it" is a place it accepts. The
    // unpin then matched no row at all and reported "nothing to lower" for a pin that was stale.
    const text = [
      'export const P = {',
      '  cli: {',
      '    // why: the sixteenth is a content hash that is already the public URL',
      '    // and a second line of it',
      '    count: 16,',
      "    reason: 'r',",
      '  },',
      '};',
      '',
    ].join('\n');
    const pins = { cli: { count: 16, reason: 'r' } };
    await withPins(text, async (dir) => {
      expect(await applyUnpin(dir, FILE, ['cli'], { cli: 12 }, pins)).toEqual(['cli -> 12']);
      const after = await Bun.file(join(dir, FILE)).text();
      expect(after).toContain('    count: 12,');
      expect(after).toContain('// why: the sixteenth');
    });
  });

  test('a row with a reason: count lowered in place; the whole entry deleted at zero', async () => {
    const text = [
      'export const P = {',
      '  jobs: {',
      '    count: 5,',
      "    reason: 'a fixture, with a }, inside',",
      '  },',
      "  time: { count: 1, reason: 'one line' },",
      '};',
      '',
    ].join('\n');
    const pins = { jobs: { count: 5, reason: 'r' }, time: { count: 1, reason: 'r' } };
    await withPins(text, async (dir) => {
      expect(await applyUnpin(dir, FILE, ['jobs'], { jobs: 2 }, pins)).toEqual(['jobs -> 2']);
      expect(await Bun.file(join(dir, FILE)).text()).toContain('    count: 2,');
      expect(await applyUnpin(dir, FILE, ['time', 'jobs'], {}, pins)).toEqual([
        'time -> 0',
        'jobs -> 0',
      ]);
      expect(await Bun.file(join(dir, FILE)).text()).toBe('export const P = {\n};\n');
    });
  });
});

describe('unit · the command every ratchet runs', () => {
  type Site = { readonly path: string; readonly line: number };
  const specOf = (sites: () => Promise<readonly Site[]>): RatchetSpec<Site> => ({
    script: 'demo',
    pinsFile: FILE,
    pins: { ui: 1 },
    sites,
    findingFor: (gap: RatchetGap<Site>) => ({ code: 'X_DEMO', cause: gap.kind, fix: gap.pkg }),
    clean: 'every package at its pin',
  });
  const twoUi = async () => [site('packages/ui/src/a.ts'), site('packages/ui/src/b.ts')];

  test('a tree over its pin is not ok, one finding per package, sites only under --explain', async () => {
    const plain = await ratchetResult(specOf(twoUi), parseScriptArgs([]), '/nowhere');
    expect(plain.ok).toBe(false);
    expect(plain.summary).toBe('1 package(s) off the demo ratchet');
    expect(plain.findings).toEqual([{ code: 'X_DEMO', cause: 'over', fix: 'ui' }]);
    expect(plain.data).toEqual({ counts: { ui: 2 } });
    const explained = await ratchetResult(
      specOf(twoUi),
      parseScriptArgs(['--explain']),
      '/nowhere',
    );
    expect(explained.data).toEqual({ counts: { ui: 2 }, sites: await twoUi() });
  });

  test('a tree at its pins answers the clean sentence', async () => {
    const one = async () => [site('packages/ui/src/a.ts')];
    const result = await ratchetResult(specOf(one), parseScriptArgs([]), '/nowhere');
    expect(result).toMatchObject({ ok: true, summary: 'every package at its pin', findings: [] });
  });

  test("a scan's coded refusal is reported, never thrown and never ok", async () => {
    const refused = new ScriptError({ code: 'X_CORPUS_UNSCANNED', cause: 'read 0', fix: 'bun i' });
    const result = await ratchetResult(
      specOf(async () => {
        throw refused;
      }),
      parseScriptArgs([]),
      '/nowhere',
    );
    expect(result).toEqual({
      ok: false,
      script: 'demo',
      summary: 'refused',
      findings: [refused.toFinding()],
    });
  });

  test('--unpin lowers the named rows in the pins file and says so', async () => {
    await withPins('export const P = {\n  ui: 1,\n};\n', async (dir) => {
      const none = async () => [];
      const result = await ratchetResult(specOf(none), parseScriptArgs(['--unpin', 'ui']), dir);
      expect(result.summary).toBe('lowered 1 pin(s): ui -> 0');
      expect(await Bun.file(join(dir, FILE)).text()).toBe('export const P = {\n};\n');
      const again = await ratchetResult(
        { ...specOf(none), pins: {} },
        parseScriptArgs(['--unpin', 'ui']),
        dir,
      );
      expect(again.summary).toContain('nothing to lower');
    });
  });

  test('--unpin of a name that holds no pin says so, never that it is at its count', async () => {
    await withPins('export const P = {\n  ui: 1,\n};\n', async (dir) => {
      const one = async () => [site('packages/ui/src/a.ts')];
      const asked = parseScriptArgs(['--unpin', 'ui,uii']);
      const result = await ratchetResult(specOf(one), asked, dir);
      expect(result.summary).toBe(`nothing to lower — ${FILE} holds no pin named uii`);
      const held = await ratchetResult(specOf(one), parseScriptArgs(['--unpin', 'ui']), dir);
      expect(held.summary).toContain('already at what this tree measures');
      // A row lowered beside it does not make the other name a row.
      const none = async () => [];
      const both = await ratchetResult(specOf(none), asked, dir);
      expect(both.summary).toBe(`lowered 1 pin(s): ui -> 0; ${FILE} holds no pin named uii`);
    });
  });
});
