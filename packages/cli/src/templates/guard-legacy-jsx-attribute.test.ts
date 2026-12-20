// The `legacy-jsx-attribute` guard as `x new` emits it, run through the gate's own seam: a Solid 1
// camelCase DOM attribute on a native tag is reported, REPORT ONLY, at its line; a component prop,
// a lowercase spelling, a string, a comment and a test are not. Islands are read.

import { describe, expect, test } from 'bun:test';
import { LEGACY_DOM_ATTRIBUTES } from './guard-legacy-jsx-attribute';
import { shippedGuardFindings, shippedGuardReport } from './shipped-guard-fixture';

const PAGE = 'apps/web/app/form/page.tsx';
const GUARD = 'legacy-jsx-attribute';

describe('unit · shipped guard · legacy-jsx-attribute', () => {
  test('minLength and maxLength on a native tag are X_LEGACY_JSX_ATTRIBUTE warnings', async () => {
    const report = await shippedGuardReport(GUARD, {
      [PAGE]: 'export function Form() {\n  return <input minLength={3} maxLength={12} />;\n}\n',
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_LEGACY_JSX_ATTRIBUTE', `${PAGE}:2`],
      ['X_LEGACY_JSX_ATTRIBUTE', `${PAGE}:2`],
    ]);
    expect(report.warnings[0]?.fix).toBe(
      `rename minLength to minlength on the <input> at ${PAGE}:2 — then: x verify --only boundaries`,
    );
  });

  test('every spelling in the table is read, after an arrow and inside an island', async () => {
    const attrs = Object.keys(LEGACY_DOM_ATTRIBUTES).join(' ');
    const findings = await shippedGuardFindings(GUARD, {
      'apps/web/app/form/form.island.tsx': `export const F = () => (\n  <div onClick={() => go()}\n    ${attrs}\n  />\n);\n`,
    });
    expect(findings.map((finding) => finding.at)).toEqual(
      Object.keys(LEGACY_DOM_ATTRIBUTES).map(() => 'apps/web/app/form/form.island.tsx:3'),
    );
  });

  test('component props, lowercase spellings, strings, comments and tests are silent', async () => {
    const findings = await shippedGuardFindings(GUARD, {
      [PAGE]: [
        'export function Form() {',
        '  return (',
        '    <>',
        '      <TextInput minLength={3} tabIndex={0} />',
        '      <input minlength={3} maxlength={12} class="x" style={{ tabIndex }} />',
        '      {/* <input minLength={3} /> */}',
        '      <p title="tabIndex readOnly">{label}</p>',
        '      <div role="option" tabIndex={-1} />',
        '    </>',
        '  );',
        '}',
        '',
      ].join('\n'),
      'apps/web/app/form/page.test.tsx': 'const x = <input minLength={3} />;\n',
    });
    expect(findings.map((finding) => finding.at)).toEqual([`${PAGE}:8`]);
  });

  test('an unterminated tag ends the scan instead of hanging it', async () => {
    const findings = await shippedGuardFindings(GUARD, {
      [PAGE]: 'export const F = () => <input readOnly onInput={(e) => {',
    });
    expect(findings.map((finding) => finding.at)).toEqual([`${PAGE}:1`]);
  });
});
