// The `dialog-light-dismiss` guard as `x new` emits it, run through the gate's own seam: a raw
// `<dialog>` without `closedby="any"` and a padded dialog box are reported, REPORT ONLY; an
// explained opt-out and an unpadded box are not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardReport } from './shipped-guard-fixture';

const FILE = 'apps/web/app/film/film.tsx';
const SHEET = 'apps/web/app/film/film.module.scss';
const IMPORT = "import styles from './film.module.scss';\n";

describe('unit · shipped guard · dialog-light-dismiss', () => {
  test('no closedby and a padded box are X_DIALOG_LIGHT_DISMISS, warnings', async () => {
    const report = await shippedGuardReport('dialog-light-dismiss', {
      [FILE]: `${IMPORT}export const A = () => <dialog class={styles.box}>x</dialog>;\n`,
      [SHEET]: '.box {\n  padding: 1rem;\n}\n',
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_DIALOG_LIGHT_DISMISS', `${FILE}:2`],
      ['X_DIALOG_LIGHT_DISMISS', `${SHEET}:2`],
    ]);
  });

  test('a URL is no reason; the padding finding names its declaration line', async () => {
    const report = await shippedGuardReport('dialog-light-dismiss', {
      [FILE]: [
        IMPORT,
        'export const B = () => (',
        '  <dialog data-dismiss="explicit" data-help="https://example.com" class={styles.box}>',
        '    x',
        '  </dialog>',
        ');',
        '',
      ].join('\n'),
      [SHEET]: '.box {\n  color: red;\n  .panel { padding: 0; }\n  padding: 1rem; // inset\n}\n',
    });
    expect(report.warnings.map((finding) => [finding.at, finding.cause])).toEqual([
      [`${FILE}:4`, expect.stringContaining('says nothing about why')],
      [`${SHEET}:4`, expect.stringContaining('`padding: 1rem`')],
    ]);
  });

  test('closedby="any" on an unpadded box and an explained opt-out are silent', async () => {
    const report = await shippedGuardReport('dialog-light-dismiss', {
      [FILE]: [
        IMPORT,
        'export const A = () => <dialog closedby="any" class={styles.box}>x</dialog>;',
        '// A destructive confirm: a stray click must not dismiss it.',
        'export const B = () => <dialog data-dismiss="explicit">x</dialog>;',
        '',
      ].join('\n'),
      [SHEET]: '.box {\n  padding: 0;\n  .panel { padding: 1rem; }\n}\n',
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });
});
