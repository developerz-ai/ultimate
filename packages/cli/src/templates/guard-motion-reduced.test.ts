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

  test('a query list is aware only when every alternative is; navigation: none opts out', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@media (prefers-reduced-motion: no-preference), (min-width: 60rem) {',
        '  .wide { transition: transform 120ms ease; }',
        '}',
        `${NO_PREF}, not (prefers-reduced-motion: reduce) { .both { translate: 0; transition: translate 1s; } }`,
        '@view-transition { navigation: none; }',
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${SHEET}:2`]);
  });

  test('a quoted keyframe name is still the keyframes it plays', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes spin { to { transform: rotate(1turn); } }',
        '.a { animation: "spin" 1s; }',
        ".b { animation-name: 'fade'; }",
        '@keyframes fade { from { opacity: 0; } }',
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => [finding.at, finding.cause])).toEqual([
      [`${SHEET}:2`, expect.stringContaining('plays @keyframes spin')],
    ]);
  });

  test('a quoted argument of a call in the value is never a keyframe name', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes pulse { 50% { opacity: 0.35; } }',
        ".dot { animation: pulse calc(#{tokens.duration('slower')} * 4) tokens.easing('in-out') infinite; }",
        '',
      ].join('\n'),
    });
    expect(report.warnings).toEqual([]);
  });

  test('calls nested past any fixed depth are masked whole', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes pulse { 50% { opacity: 0.35; } }',
        ".dot { animation: pulse 1s pick('in-out', calc(min(max(clamp(0, 1, 2), 1), 2))); }",
        '',
      ].join('\n'),
    });
    expect(report.warnings).toEqual([]);
  });

  test('a quoted name after a masked call is still read at its own offset', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes pulse { 50% { opacity: 0.35; } }',
        '@keyframes spin { to { transform: rotate(1turn); } }',
        `.calm { animation: tokens.duration('slower') "pulse"; }`,
        `.busy { animation: tokens.duration('slower') "spin"; }`,
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => [finding.at, finding.cause])).toEqual([
      [`${SHEET}:4`, expect.stringContaining('plays @keyframes spin')],
    ]);
  });

  test('an or condition is not understood, so its block is not aware', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@media (prefers-reduced-motion: no-preference) or (min-width: 60rem) {',
        '  .wide { transition: transform 120ms ease; }',
        '}',
        '',
      ].join('\n'),
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${SHEET}:2`]);
  });

  test('a quoted keyframes definition is read like a quoted use', async () => {
    const report = await shippedGuardReport('motion-reduced', {
      [SHEET]: [
        '@keyframes "fade" { from { opacity: 0; } }',
        '.a { animation: "fade" 1s; }',
        '',
      ].join('\n'),
    });
    expect(report.warnings).toEqual([]);
  });

  test('50,000 flat rules each with a transition finish inside the gate', async () => {
    const rule = (index: number): string =>
      `.r${String(index)} { transition: color 1s; }${index % 2 === 0 ? '' : ' .m { transition: transform 1s; }'}`;
    const scss = `${Array.from({ length: 50_000 }, (_, index) => rule(index)).join('\n')}\n`;
    const started = performance.now();
    const report = await shippedGuardReport('motion-reduced', { [SHEET]: scss });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(report.warnings).toHaveLength(25_000);
    expect(report.warnings.at(-1)?.at).toBe(`${SHEET}:50000`);
  }, 60_000);
});
