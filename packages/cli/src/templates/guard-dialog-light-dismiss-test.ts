// The test `x new` writes beside the `dialog-light-dismiss` guard: the rule's own cases, run in the app.
// Split from `guard-dialog-light-dismiss.ts` at the file target; the code is handed in.

export const dialogLightDismissTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { dialogsWithoutLightDismiss, paddingOf } from './dialog-light-dismiss';

const PATH = 'apps/web/app/film/film.tsx';
const SHEET = 'apps/web/app/film/film.module.scss';
const check = (source: string, scss?: string) =>
  dialogsWithoutLightDismiss({
    files: [{ path: PATH, source: \`import styles from './film.module.scss';\\n\${source}\` }],
    sheets: new Map(scss === undefined ? [] : [[SHEET, scss]]),
  });

unitTest('a <dialog> without closedby="any" is refused, at its line', () => {
  const findings = check('export const X = () => <dialog id="d">x</dialog>;');
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.at).toBe(\`\${PATH}:2\`);
  expect(findings[0]?.fix).toContain('closedby="any"');
  expect(check('const X = () => <dialog closedby="closerequest">x</dialog>;')).toHaveLength(1);
});

unitTest('an unexplained data-dismiss="explicit" and a padded box are refused', () => {
  const explicit = check('const X = () => <dialog data-dismiss="explicit">x</dialog>;');
  expect(explicit[0]?.cause).toContain('says nothing about why');
  const padded = check(
    'const X = () => <dialog closedby="any" class={styles.dialog}>x</dialog>;',
    '.dialog {\\n  padding: 1rem;\\n}\\n',
  );
  expect(padded.map((finding) => finding.at)).toEqual([\`\${SHEET}:2\`]);
});

unitTest('closedby="any", an explained opt-out and an unpadded box pass', () => {
  expect(
    check("const X = () => <dialog closedby={'any'} onClose={() => go()}>x</dialog>;"),
  ).toEqual([]);
  const explained = '// A destructive confirm: a stray click must not dismiss it.\\n';
  expect(check(\`\${explained}const X = () => <dialog data-dismiss="explicit">x</dialog>;\`)).toEqual(
    [],
  );
  const scss =
    '.dialog {\\n  padding: 0;\\n  .panel { padding: 1rem; }\\n}\\n.dialogue { padding: 1rem; }\\n';
  expect(
    check('const X = () => <dialog closedby="any" class={styles.dialog}>x</dialog>;', scss),
  ).toEqual([]);
  expect(check('// a native <dialog> opens it\\nconst X = () => <div>x</div>;')).toEqual([]);
  expect(paddingOf('padding: 0 0;')).toBeUndefined();
});
`;
