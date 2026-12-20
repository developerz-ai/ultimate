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

  // Review #1811: a `prop:` binding is Solid's own, and a TS generic in a .tsx is no tag.
  test('a prop: binding and a generic are silent; a tag after return still reads', async () => {
    const findings = await shippedGuardFindings(GUARD, {
      [PAGE]: [
        'export const a = () => <input prop:readOnly={true} />;',
        'export const f = <t extends readOnly>(x: t) => x;',
        'type Box<t extends readOnly> = t;',
        'export const g = <t,>(x: t) => x;',
        'type U = Array<string | readOnly>;',
        'export function H() {',
        '  return <input readOnly />;',
        '}',
        '',
      ].join('\n'),
    });
    expect(findings.map((finding) => finding.at)).toEqual([`${PAGE}:7`]);
  });

  test('a .jsx file is read, and its tests are not', async () => {
    const findings = await shippedGuardFindings(GUARD, {
      'apps/web/app/form/view.jsx': 'export const V = () => <input tabIndex={0} />;\n',
      'apps/web/app/form/view.test.jsx': 'export const V = () => <input tabIndex={0} />;\n',
    });
    expect(findings.map((finding) => finding.at)).toEqual(['apps/web/app/form/view.jsx:1']);
  });

  test('deep nesting and many findings stay linear', async () => {
    const deep = `${'<Panel fallback={'.repeat(4000)}<input readOnly />${'} />'.repeat(4000)}`;
    const flat = Array.from({ length: 20_000 }, () => '<input tabIndex={0} />').join('\n');
    const started = performance.now();
    const findings = await shippedGuardFindings(GUARD, {
      [PAGE]: `export const D = () => ${deep};\nexport const F = () => <>\n${flat}\n</>;\n`,
    });
    expect(findings).toHaveLength(20_001);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  test('an unterminated tag ends the scan instead of hanging it', async () => {
    const findings = await shippedGuardFindings(GUARD, {
      [PAGE]: 'export const F = () => <input readOnly onInput={(e) => {',
    });
    expect(findings.map((finding) => finding.at)).toEqual([`${PAGE}:1`]);
  });
});
