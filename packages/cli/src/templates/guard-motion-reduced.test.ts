// The `motion-reduced` guard as `x new` emits it, run through the gate's own seam: a moved box, a
// keyframed transform and `@view-transition` outside a no-preference block are reported, REPORT
// ONLY; the same inside one, and a colour cross-fade anywhere, are not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardReport } from './shipped-guard-fixture';

const SHEET = 'apps/web/app/feed/card.module.scss';
const NO_PREF = '@media (prefers-reduced-motion: no-preference)';

describe('unit · shipped guard · motion-reduced', () => {
  test('motion outside a no-preference block is X_MOTION_REDUCED at its line, a warning', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes spin { to { transform: rotate(1turn); } }',
        '.card { transition: transform 120ms ease; }',
        '.spinner { animation: spin 1s linear infinite; }',
        '@view-transition { navigation: auto; }',
        '',
      ].join('\n'),
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_MOTION_REDUCED', `${SHEET}:4`],
      ['X_MOTION_REDUCED', `${SHEET}:2`],
      ['X_MOTION_REDUCED', `${SHEET}:3`],
    ]);
  });

  test('the same inside the query, a colour cross-fade and another sheet`s fade are silent', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes spin { to { transform: rotate(1turn); } }',
        `${NO_PREF} { .card { transition: transform 120ms ease; } .s { animation: spin 1s; } }`,
        '.link { transition: color 120ms ease, background-color 120ms ease; }',
        '.in { animation: fade 200ms ease both; }',
        '',
      ].join('\n'),
      'apps/web/shared/fade.scss': '@keyframes fade { from { opacity: 0; } }\n',
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });
});
