// The line two shipped guards print, applied and COMPILED in a scaffolded app: `X_UNZONED_DATE` told
// its reader to pass `locale` and `X_UNDECLARED_ENV` to read `env.X`, and pasted into the file each
// was `TS2304: Cannot find name`. The finding is read as its reader reads it: the call or the name it
// spells, under the import it names.

import { describe, expect, test } from 'bun:test';
import type { Finding } from '../output';
import { scaffoldFixture } from '../scaffold-fixture';
import { formatDiagnostics, typecheckScaffold } from '../scaffold-typecheck-fixture';
import { shippedGuardFindings } from './shipped-guard-fixture';

const CONFIG = 'app.config.ts';
const DATES = 'apps/web/app/post/when.ts';
const KEY = 'packages/domain/src/analytics/key.ts';

/** Every form the date guard refuses, each an expression over `at` (a date) or `count`. */
const UNZONED = [
  'at.toLocaleDateString()',
  'at.toLocaleTimeString()',
  'at.toLocaleString()',
  'at.toDateString()',
  'at.toTimeString()',
  'new Intl.DateTimeFormat().format(at)',
] as const;

/** With arguments of its own, which the fix adds the zone to. */
const HALF_ZONED = [
  "at.toLocaleTimeString('en', { hour12: false })",
  "at.toLocaleDateString('en')",
  "at.toLocaleDateString('en', undefined)",
  "at.toLocaleString('en', { dateStyle: 'short' })",
  "at.toLocaleString('en', options)",
  "at.toLocaleString('en', at.getTime() > 0 ? options : undefined)",
  "new Intl.DateTimeFormat('en', { timeZoneName: 'short' }).format(at)",
] as const;

const RECORD = 'packages/domain/src/analytics/record.ts';

const importIn = (fix: string): string =>
  /import \{ \w+ \} from '[^']+'/.exec(fix)?.[0] ?? expect.unreachable(`no import in: ${fix}`);

const only = (findings: readonly Finding[]): Finding =>
  findings.length === 1 && findings[0] !== undefined
    ? findings[0]
    : expect.unreachable(`${findings.length} findings`);

/** `broken` with its formatter replaced by the one the fix spells. */
const zoned = (broken: string, fix: string): string => {
  const call = /([\w.]+)(\(currentLocale\(\), \{ timeZone: 'UTC' \}\))/.exec(fix);
  if (call === null) return expect.unreachable(`no call in: ${fix}`);
  return broken.replace(/(?:to\w+String|Intl\.DateTimeFormat)\(\)/, `${call[1]}${call[2]}`);
};

/** The code a fix opens with, put where its comment says. */
const withZone = (broken: string, fix: string): string => {
  const [code = '', where = ''] = fix.split('   // ');
  if (where.startsWith('into the options')) return broken.replace('{ ', () => `{ ${code} `);
  return where.startsWith('in place of the options')
    ? broken.replace(/'en', .*\)$/, () => `'en', ${code})`)
    : broken.replace("'en'", () => `'en', ${code}`);
};

const shown = (expression: string): string =>
  `export const shown = (at: Date, options?: Intl.DateTimeFormatOptions): readonly unknown[] => [${expression}, options];\n`;

describe('contract · a shipped guard’s fix compiles as printed', () => {
  test('in the app it was printed for, every form of both guards', async () => {
    const scaffold = scaffoldFixture();
    const config = String(scaffold.find((file) => file.path === CONFIG)?.contents);

    // A file per form, under the import its own fix names.
    const dates: Record<string, string> = {};
    for (const [at, expression] of [...UNZONED, ...HALF_ZONED].entries()) {
      const { fix } = only(
        await shippedGuardFindings('unzoned-date', { [DATES]: shown(expression) }),
      );
      const fixed =
        at < UNZONED.length
          ? `${importIn(fix)};\n\n${shown(zoned(expression, fix))}`
          : shown(withZone(expression, fix));
      dates[DATES.replace('.ts', `-${String(at)}.ts`)] = fixed;
    }

    const raw = 'export const key = process.env.ANALYTICS_KEY;\n';
    const { fix } = only(
      await shippedGuardFindings('undeclared-env', { [CONFIG]: config, [KEY]: raw }),
    );
    const [declaration = ''] = fix.split('   //');
    const read = /read (env\.\w+)/.exec(fix)?.[1];
    const fixedKey = `${importIn(fix)};\n\nexport const key: string = ${read};\n`;

    // A name and a type of its own: what the first fix declared is no help to this one.
    const own = "ANALYTICS_ON: { type: 'boolean' }";
    const record = `import { defineEnv } from '@ultimat3/core';\n\nexport const own = defineEnv({ ${own} });\n`;
    const { fix: keyed } = only(
      await shippedGuardFindings('undeclared-env', { [CONFIG]: config, [RECORD]: record }),
    );
    const [entry = ''] = keyed.split('   //');
    const fixedRecord = `${importIn(keyed)};\n${record.replace(own, () => entry)}export const on: boolean = own.ANALYTICS_ON;\n`;
    const fixedConfig = config.replace(
      'export const envSchema = {\n',
      (open) => `${open}  ${declaration}\n  ${own},\n`,
    );
    expect(fixedConfig).not.toBe(config);

    // The guards that asked are answered…
    expect(await shippedGuardFindings('unzoned-date', dates)).toEqual([]);
    expect(
      await shippedGuardFindings('undeclared-env', {
        [CONFIG]: fixedConfig,
        [KEY]: fixedKey,
        [RECORD]: fixedRecord,
      }),
    ).toEqual([]);
    // …and so is the compiler.
    const files = [
      ...scaffold.map((file) => (file.path === CONFIG ? { ...file, contents: fixedConfig } : file)),
      ...Object.entries(dates).map(([path, contents]) => ({ path, contents })),
      { path: KEY, contents: fixedKey },
      { path: RECORD, contents: fixedRecord },
    ];
    const { diagnostics } = await typecheckScaffold({ files });
    expect(formatDiagnostics(diagnostics)).toBe('');
  }, 300_000);
});
