// A module that does not parse, does not link or throws while it is imported: the finding names the
// file, the line and the column, shows the line, and prints a fix that works. Until 2026-12-23 it
// was `X_CLI_UNEXPECTED`, the parser's message with no line, and `x doctor --json`, which is green.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory API and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { childLoad } from './app-load-child-fixture';
import { syntaxErrorFinding } from './app-load-unresolved';
import { findingsFrom, parseLogLines } from './ci-log';
import { exec } from './exec';
import type { CommandResult, Finding } from './output';
import { findingFrom, renderHuman, renderJson } from './output';
import { collapseFindings } from './output-findings';

let root = '';

const load = (): Promise<readonly Finding[]> => childLoad(root);
const write = (path: string, text: string): Promise<number> => Bun.write(join(root, path), text);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'x-app-load-syntax-'));
  await write('app.config.ts', "export const config = { name: 'fixture' };\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Every app module of the test before is gone: one app per test, one directory for all. */
const fresh = (): void => rmSync(join(root, 'apps'), { recursive: true, force: true });

const BROKEN = 'export function Page() {\n  const x = ;\n  return x;\n}\n';

describe('the app load', () => {
  test('a module that does not parse: file, line, column, the line itself and a fix that names it', async () => {
    fresh();
    await write('apps/web/shared/vat.ts', BROKEN);
    expect(await load()).toEqual([
      {
        code: 'X_APP_MODULE_LOAD_FAILED',
        cause: 'apps/web/shared/vat.ts:2:13 does not parse: Unexpected ;',
        fix: 'edit apps/web/shared/vat.ts:2 — the parser stopped at column 13; then: bun build --no-bundle apps/web/shared/vat.ts > /dev/null',
        at: 'apps/web/shared/vat.ts:2:13',
        frame: ['> 2 |   const x = ;', '    |             ^'],
      },
    ]);
  });

  // Every page is a `.tsx`, compiled by the render package's own loader: it handed the runtime
  // generated text, so the parser's file was `input.tsx` and nobody could be sent anywhere.
  test('a page: the same, through the loader that compiles its JSX', async () => {
    fresh();
    const component = 'export const Price = () => {\n  const x = ;\n  return <b>{x}</b>;\n};\n';
    await write('apps/web/shared/price.tsx', component);
    await write(
      'apps/web/site/pricing/page.tsx',
      "import { Price } from '../../shared/price';\nexport const Page = () => <Price />;\n",
    );
    const findings = await load();
    expect(findings.map((one) => [one.at, one.meta?.['module']])).toEqual([
      ['apps/web/shared/price.tsx:2:13', undefined],
      ['apps/web/shared/price.tsx:2:13', 'apps/web/site/pricing/page.tsx'],
    ]);
  });

  test('the command after the edit fails while the module does not parse, and passes once it does', async () => {
    fresh();
    const module = 'apps/web/shared/vat.ts';
    await write(module, BROKEN);
    const [finding] = await load();
    const command = finding?.fix.split('; then: ')[1] ?? expect.unreachable('no command');
    const run = () => exec(['sh', '-c', command], { cwd: root });
    expect((await run()).ok).toBe(false);
    await write(module, BROKEN.replace('x = ;', 'x = 1;'));
    expect((await run()).ok).toBe(true);
    expect(await load()).toEqual([]);
  });

  test('a broken module two pages import is one line, at the module, naming both pages', async () => {
    fresh();
    await write('apps/web/shared/price.ts', 'export const price = {\n  a: 1,\n');
    const importer = "export { price } from '../../shared/price';\n";
    await write('apps/web/site/a/page.tsx', importer);
    await write('apps/web/site/b/page.tsx', importer);
    const [one, ...rest] = collapseFindings(await load());
    expect(rest).toEqual([]);
    expect(one?.at).toBe('apps/web/shared/price.ts:2:8');
    expect(one?.meta?.['count']).toBe(3);
    expect(one?.meta?.['reportedAt']).toEqual([
      'apps/web/shared/price.ts:2:8',
      'apps/web/site/a/page.tsx',
      'apps/web/site/b/page.tsx',
    ]);
  });

  test('a fault on the first line of a .tsx is at the author’s column, over the author’s text', async () => {
    fresh();
    // The `.tsx` loader writes its JSX import ahead of line 1, on that line: neither the column nor
    // the printed line may count it, or an editor opens past the end of what is there.
    const source = 'export function Card( {';
    await write('apps/web/app/card.tsx', source);
    await write('apps/web/app/card.ts', source);
    const [ts, tsx] = await load();
    // It stops at the last character there is.
    expect(ts?.at).toBe(`apps/web/app/card.ts:1:${String(source.length)}`);
    expect(tsx?.at).toBe(`apps/web/app/card.tsx:1:${String(source.length)}`);
    expect(tsx?.frame).toEqual(ts?.frame ?? []);
    expect(tsx?.frame?.[0]).toBe(`> 1 | ${source}`);
  });

  test('two errors in one module: the first is the finding, the second is in its cause', async () => {
    fresh();
    await write(
      'apps/web/app/two.ts',
      'const a = 1;\nconst a = 2;\nlet b: = 3;\nexport { a, b };\n',
    );
    const [finding, ...rest] = await load();
    expect(rest).toEqual([]);
    expect(finding?.at).toBe('apps/web/app/two.ts:2:7');
    expect(finding?.cause).toBe(
      'apps/web/app/two.ts:2:7 does not parse: "a" has already been declared; and at apps/web/app/two.ts:3:8: Unexpected =',
    );
  });

  test('a throw at module scope names the first line of the app that threw, not the importer', async () => {
    fresh();
    await write(
      'apps/web/shared/rates.ts',
      'const table = JSON.parse(\'{"a":1}\');\nexport const vat = table.vat.rate;\n',
    );
    await write('apps/web/app/rates/page.tsx', "export { vat } from '../../shared/rates';\n");
    const findings = await load();
    expect(findings.map((one) => [one.code, one.at])).toEqual([
      ['X_APP_MODULE_LOAD_FAILED', 'apps/web/shared/rates.ts:2:26'],
      ['X_APP_MODULE_LOAD_FAILED', 'apps/web/shared/rates.ts:2:26'],
    ]);
    expect(findings[0]?.cause).toStartWith(
      'apps/web/shared/rates.ts:2:26 threw while it was imported: TypeError: undefined is not an object',
    );
    expect(findings[0]?.fix).toStartWith('edit apps/web/shared/rates.ts:2 — ');
    expect(findings[0]?.frame?.[0]).toBe('> 2 | export const vat = table.vat.rate;');
    expect(findings[0]?.meta?.['module']).toBe('apps/web/app/rates/page.tsx');
  });

  test('a name the module does not export: the fix prints the import to edit', async () => {
    fresh();
    await write('apps/web/shared/leaf.ts', 'export const zz = 1;\n');
    await write(
      'apps/web/app/x/service.ts',
      "import { gone } from '../../shared/leaf';\nexport const y = gone;\n",
    );
    const [finding, ...rest] = await load();
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_APP_MODULE_LOAD_FAILED');
    expect(finding?.cause).toBe(
      'apps/web/app/x/service.ts does not load: apps/web/shared/leaf.ts exports no "gone", and a module it reaches imports that name',
    );
    const { stdout, ok } = await exec(['sh', '-c', finding?.fix ?? 'false'], { cwd: root });
    expect(ok).toBe(true);
    expect(stdout).toContain(
      "apps/web/app/x/service.ts:1:import { gone } from '../../shared/leaf';",
    );
  });
});

/** A `BuildMessage` as Bun hands it to a caught import: no `stack`, no `code`. */
const buildMessage = (message: string, position: Record<string, unknown>) => ({
  name: 'BuildMessage',
  message,
  position,
});

describe('the reading', () => {
  test('outside a scan, too: `app.config.ts` that does not parse is not X_CLI_UNEXPECTED', () => {
    const finding = findingFrom(
      buildMessage('Unexpected ;', {
        file: join(process.cwd(), 'app.config.ts'),
        line: 4,
        column: 9,
        lineText: 'name: = 1',
      }),
    );
    expect([finding.code, finding.at]).toEqual(['X_APP_MODULE_LOAD_FAILED', 'app.config.ts:4:9']);
  });

  test('a minified line is cut around the column, never printed whole', () => {
    const lineText = `${'a;'.repeat(20_000)}const = 1;${'b;'.repeat(20_000)}`;
    const finding = syntaxErrorFinding(
      buildMessage('Unexpected =', { file: '/app/v.js', line: 1, column: 40_007, lineText }),
      '/app',
    );
    const [line = '', caret = ''] = finding?.frame ?? [];
    expect(line.length).toBeLessThan(140);
    expect(line).toContain('const = 1;');
    expect(line[caret.indexOf('^')]).toBe('=');
  });

  test('a tab before the fault keeps the caret under it', () => {
    const finding = syntaxErrorFinding(
      buildMessage('Unexpected ;', {
        file: '/app/t.ts',
        line: 1,
        column: 12,
        lineText: '\tconst x = ;',
      }),
      '/app',
    );
    const [line = '', caret = ''] = finding?.frame ?? [];
    expect(line).not.toContain('\t');
    expect(line[caret.indexOf('^')]).toBe(';');
  });

  test.each([
    [undefined],
    ['BuildMessage: Unexpected ;'],
    [new TypeError('x')],
    [{ name: 'BuildMessage', message: 'no position' }],
    [{ name: 'AggregateError', errors: 'not a list' }],
  ])('anything else is not one: %p', (value) => {
    expect(syntaxErrorFinding(value, '/app')).toBeUndefined();
  });
});

describe('both renderers', () => {
  const result: CommandResult = {
    ok: false,
    command: 'dev',
    summary: 'dev ready',
    findings: [
      {
        code: 'X_APP_MODULE_LOAD_FAILED',
        cause: 'a.ts:2:13 does not parse: Unexpected ;',
        fix: 'edit a.ts:2 — Unexpected ;',
        at: 'a.ts:2:13',
        frame: ['> 2 |   const x = ;', '    |             ^'],
      },
    ],
  };

  test('the terminal prints the line and its caret under the finding', () => {
    expect(renderHuman(result)).toBe(
      [
        '  X_APP_MODULE_LOAD_FAILED (a.ts:2:13)',
        '    cause: a.ts:2:13 does not parse: Unexpected ;',
        '    fix:   edit a.ts:2 — Unexpected ;',
        '    > 2 |   const x = ;',
        '        |             ^',
        '✗ dev ready',
      ].join('\n'),
    );
  });

  test('--json carries the same lines', () => {
    const { findings } = JSON.parse(renderJson(result)) as { findings: Finding[] };
    expect(findings[0]?.frame).toEqual(['> 2 |   const x = ;', '    |             ^']);
  });

  test('x ci reads the finding back out of a log whole, and takes the frame for no finding', () => {
    const [found, ...rest] = findingsFrom(parseLogLines(renderHuman(result)));
    expect(rest).toEqual([]);
    expect(found?.at).toBe('a.ts:2:13');
    expect(found?.fix).toBe('edit a.ts:2 — Unexpected ;');
  });
});
