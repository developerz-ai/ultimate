// The test `x new` writes beside the `state-colour` guard: the rule's own cases, run in the app.
// Split from `guard-state-colour.ts` at the file target; the code is handed in.

export const stateColourTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { unstatedStateColours } from './state-colour';

const sheet = (scss: string) => [{ path: 'apps/web/site/chrome/marketing.module.scss', scss }];

// The production defect, in shape: a filled call to action lost its label on hover.
unitTest('a hover that swaps only the background of a coloured class is refused', () => {
  const scss = [
    '.primary {',
    "  background: tokens.role('accent');",
    "  color: tokens.role('accent-fg');",
    '',
    '  &:hover {',
    "    background: tokens.role('accent-strong');",
    '  }',
    '}',
  ].join('\\n');
  const findings = unstatedStateColours(sheet(scss));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.cause).toContain('marketing.module.scss:5');
  expect(findings[0]?.cause).toContain('.primary:hover');
  expect(findings[0]?.fix).toContain('color');
});

unitTest('the same hover with its colour restated passes', () => {
  const scss =
    ".primary { background: tokens.role('accent'); color: tokens.role('accent-fg');\\n" +
    "  &:hover { background: tokens.role('accent-strong'); color: tokens.role('accent-fg'); } }";
  expect(unstatedStateColours(sheet(scss))).toEqual([]);
});

unitTest(':active, :focus-visible and aria-current states are held to it too', () => {
  for (const state of [':active', ':focus-visible', "[aria-current='page']"]) {
    const scss = \`.tab { color: tokens.role('fg-muted'); &\${state} { background-color: tokens.role('accent'); } }\`;
    expect(unstatedStateColours(sheet(scss))).toHaveLength(1);
  }
});

unitTest('a :not(:disabled) narrowing still finds its base', () => {
  const scss =
    ".send { color: tokens.role('accent-fg'); }\\n" +
    ".send:hover:not(:disabled) { background: tokens.role('accent-strong'); }";
  expect(unstatedStateColours(sheet(scss))).toHaveLength(1);
});

unitTest('a hover inside a motion @media block is still the class it sits in', () => {
  const scss =
    ".chip { color: tokens.role('accent');\\n" +
    '  @media (prefers-reduced-motion: no-preference) { &:hover { background: tokens.role("bg-soft"); } } }';
  expect(unstatedStateColours(sheet(scss))).toHaveLength(1);
});

unitTest('a colour stated around an at-rule holds inside it, never the other way round', () => {
  const base = ".chip { color: tokens.role('accent'); &:hover { ";
  const around =
    base +
    "color: tokens.role('fg'); @media (hover: hover) { background: tokens.role('bg-soft'); } } }";
  expect(unstatedStateColours(sheet(around))).toEqual([]);
  const inside =
    base +
    "background: tokens.role('bg-soft'); @media (hover: hover) { color: tokens.role('fg'); } } }";
  expect(unstatedStateColours(sheet(inside))).toHaveLength(1);
});

unitTest('a base that never set a colour has nothing to lose', () => {
  const scss = ".row { padding: 0; &:hover { background: tokens.role('bg-soft'); } }";
  expect(unstatedStateColours(sheet(scss))).toEqual([]);
});

unitTest('a hover that changes only the border or a transform is not this rule', () => {
  const scss =
    ".card { color: tokens.role('fg'); &:hover { border-color: tokens.role('accent'); transform: scale(1.02); } }";
  expect(unstatedStateColours(sheet(scss))).toEqual([]);
});

// A status variant is a second base, not an interaction: no reset rule reaches \`[data-*]\`.
unitTest('a data-attribute variant is not a state', () => {
  const scss =
    ".banner { color: tokens.role('fg-strong'); &[data-status='degraded'] { background: tokens.role('warning-soft'); } }";
  expect(unstatedStateColours(sheet(scss))).toEqual([]);
});

unitTest('interpolation, strings and comments are not structure', () => {
  const scss = [
    '// .x:hover { background: red; }',
    ".x { color: tokens.role('fg'); content: '{'; --d: #{$distance}; }",
    '/* .x:hover { background: none; } */',
  ].join('\\n');
  expect(unstatedStateColours(sheet(scss))).toEqual([]);
});

unitTest('a mixin body is skipped: its & is whoever includes it', () => {
  const scss =
    "@mixin action { color: tokens.role('fg'); &:hover { background: tokens.role('bg-soft'); } }";
  expect(unstatedStateColours(sheet(scss))).toEqual([]);
});
`;
