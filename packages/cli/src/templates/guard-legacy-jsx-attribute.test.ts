// The `legacy-jsx-attribute` guard as `x new` emits it, run through the gate's own seam: a legacy
// camelCase DOM attribute on a native tag is refused at its line; a component prop, a lowercase
// attribute, a comment, a test and an island are not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardFindings } from './shipped-guard-support';

const PAGE = 'apps/web/app/form/page.tsx';

describe('unit · shipped guard · legacy-jsx-attribute', () => {
  test('minLength and maxLength on a native tag are X_LEGACY_JSX_ATTRIBUTE at their line', async () => {
    const findings = await shippedGuardFindings('legacy-jsx-attribute', {
      [PAGE]: [
        'export function Form() {',
        '  return <input minLength={3} maxLength={12} />;',
        '}',
        '',
      ].join('\n'),
    });
    expect(findings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_LEGACY_JSX_ATTRIBUTE', `${PAGE}:2`],
      ['X_LEGACY_JSX_ATTRIBUTE', `${PAGE}:2`],
    ]);
    expect(findings[0]?.cause).toContain('minLength');
    expect(findings[0]?.fix).toContain('solid-2-attribute-case');
  });

  test('a component prop, lowercase spellings, comments, a test and an island are silent', async () => {
    const findings = await shippedGuardFindings('legacy-jsx-attribute', {
      [PAGE]: [
        'export function Form() {',
        '  return (',
        '    <>',
        '      <TextInput minLength={3} tabIndex={0} />;',
        '      <input minlength={3} maxlength={12} class="x" />;',
        '      <div role="option" tabIndex={-1} />;',
        '      {/* <input minLength={3} /> */}',
        '      // <input readOnly /> is the old spelling',
        '    </>',
        '  );',
        '}',
        '',
      ].join('\n'),
    });
    // The only lowercase native tag here is the <div> carrying tabIndex, on line 6.
    expect(findings.map((finding) => finding.at)).toEqual([`${PAGE}:6`]);
    expect(
      await shippedGuardFindings('legacy-jsx-attribute', {
        'apps/web/app/form/page.test.tsx': 'const x = <input minLength={3} />;',
        'apps/web/app/form/form.island.tsx': 'const x = <input maxLength={3} />;',
      }),
    ).toEqual([]);
  });

  test('a legacy spelling inside a string is not a finding', async () => {
    expect(
      await shippedGuardFindings('legacy-jsx-attribute', {
        [PAGE]: "export const label = 'minLength={3}';",
      }),
    ).toEqual([]);
  });
});
