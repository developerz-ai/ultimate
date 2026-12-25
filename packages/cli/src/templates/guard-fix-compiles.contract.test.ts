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

describe('contract · a shipped guard’s fix compiles as printed', () => {
  test('in the app it was printed for, every form of both guards', async () => {
    const scaffold = scaffoldFixture();
    const config = String(scaffold.find((file) => file.path === CONFIG)?.contents);

    const dates: string[] = [];
    let dateImport = '';
    for (const expression of UNZONED) {
      const source = `export const shown = (at: Date): string => ${expression};\n`;
      const { fix } = only(await shippedGuardFindings('unzoned-date', { [DATES]: source }));
      dateImport = importIn(fix);
      dates.push(zoned(expression, fix));
    }
    const fixedDates = `${dateImport};\n\nexport const shown = (at: Date): readonly string[] => [\n${dates
      .map((line) => `  ${line},\n`)
      .join('')}];\n`;

    const raw = 'export const key = process.env.ANALYTICS_KEY;\n';
    const { fix } = only(
      await shippedGuardFindings('undeclared-env', { [CONFIG]: config, [KEY]: raw }),
    );
    const [declaration = ''] = fix.split('   //');
    const fixedConfig = config.replace(
      'export const envSchema = {\n',
      (open) => `${open}  ${declaration}\n`,
    );
    expect(fixedConfig).not.toBe(config);
    const read = /read (env\.\w+)/.exec(fix)?.[1];
    const fixedKey = `${importIn(fix)};\n\nexport const key: string = ${read};\n`;

    // The guards that asked are answered…
    expect(await shippedGuardFindings('unzoned-date', { [DATES]: fixedDates })).toEqual([]);
    expect(
      await shippedGuardFindings('undeclared-env', { [CONFIG]: fixedConfig, [KEY]: fixedKey }),
    ).toEqual([]);
    // …and so is the compiler.
    const files = [
      ...scaffold.map((file) => (file.path === CONFIG ? { ...file, contents: fixedConfig } : file)),
      { path: DATES, contents: fixedDates },
      { path: KEY, contents: fixedKey },
    ];
    const { diagnostics } = await typecheckScaffold({ files });
    expect(formatDiagnostics(diagnostics)).toBe('');
  }, 300_000);
});
