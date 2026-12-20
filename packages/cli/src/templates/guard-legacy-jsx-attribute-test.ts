// The companion test of the shipped `legacy-jsx-attribute` rule, as a template: what a vendored
// `guards/` copy carries beside it (`x new` writes neither; the rule runs built in). Split from
// `guard-legacy-jsx-attribute.ts` at the file target; the code is handed in.

export const legacyJsxAttributeTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { legacyAttributes } from './legacy-jsx-attribute';

const PATH = 'apps/web/app/form/form.tsx';
const check = (source: string) => legacyAttributes([{ path: PATH, source }]);

unitTest('a camelCase DOM attribute on a native tag is reported, at its line', () => {
  const findings = check('export const F = () => (\\n  <input minLength={2} readOnly />\\n);');
  expect(findings.map((finding) => finding.at)).toEqual([\`\${PATH}:2\`, \`\${PATH}:2\`]);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.fix).toContain('rename minLength to minlength');
});

unitTest('an arrow in an earlier attribute does not end the tag', () => {
  expect(check('const F = () => <input onInput={(e) => go(e)} tabIndex={0} />;')).toHaveLength(1);
});

unitTest('component props, lowercase spellings, strings and comments are silent', () => {
  expect(check('const F = () => <Field minLength={2} tabIndex={0} />;')).toEqual([]);
  expect(check('const F = () => <ui.Input readOnly />;')).toEqual([]);
  expect(check('const F = () => <input minlength={2} style={{ tabIndex }} />;')).toEqual([]);
  expect(check('const F = () => <input prop:readOnly={true} />;')).toEqual([]);
  expect(check("const s = '<input readOnly />'; // <input tabIndex={0} />")).toEqual([]);
});
`;
