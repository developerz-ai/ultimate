// The test `x new` writes beside the `motion-reduced` guard: the rule's own cases, run in the app.
// Split from `guard-motion-reduced.ts` at the file target; the code is handed in.

export const motionReducedTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { unguardedMotion } from './motion-reduced';

const sheet = (scss: string) => [{ path: 'apps/web/site/ui/card.module.scss', scss }];
const NO_PREF = '@media (prefers-reduced-motion: no-preference)';

unitTest('a transform transition outside a reduced-motion block is refused, with its line', () => {
  const findings = unguardedMotion(
    sheet(".card {\\n  transition: transform tokens.duration('fast') tokens.easing('out');\\n}"),
  );
  expect(findings).toHaveLength(1);
  expect(findings[0]?.code).toBe('${code}');
  expect(findings[0]?.cause).toContain('card.module.scss:2');
  expect(findings[0]?.cause).toContain('transform');
  expect(findings[0]?.fix).toContain('prefers-reduced-motion: no-preference');
});

unitTest(
  'the same transition passes nested in the query, or with the query around the rule',
  () => {
    const nested = \`.card { \${NO_PREF} { transition: transform 120ms ease; } }\`;
    const outer = \`\${NO_PREF} { .card { &:hover { transition: scale 120ms ease; } } }\`;
    const mixin = '.card { @include motion.enabled { transition: translate 1s linear; } }';
    expect(unguardedMotion(sheet(nested))).toHaveLength(0);
    expect(unguardedMotion(sheet(outer))).toHaveLength(0);
    expect(unguardedMotion(sheet(mixin))).toHaveLength(0);
  },
);

unitTest('a keyframed transform is refused; opacity-only keyframes are not motion', () => {
  const spin =
    '@keyframes spin { to { transform: rotate(1turn); } }\\n.s { animation: spin 1s linear infinite; }';
  const pulse =
    '@keyframes pulse { 50% { opacity: 0.35; } }\\n.p { animation: pulse 2s ease-in-out infinite; }';
  const spun = unguardedMotion(sheet(spin));
  expect(spun).toHaveLength(1);
  expect(spun[0]?.cause).toContain('spin');
  expect(spun[0]?.cause).toContain(':2');
  expect(unguardedMotion(sheet(pulse))).toHaveLength(0);
  // Defining keyframes is inert; applying them inside the query is fine.
  expect(
    unguardedMotion(
      sheet(
        \`@keyframes spin { to { transform: rotate(1turn); } }\\n\${NO_PREF} { .s { animation: spin 1s; } }\`,
      ),
    ),
  ).toHaveLength(0);
});

unitTest('keyframes the scan cannot see are assumed to move; another file’s are read', () => {
  expect(unguardedMotion(sheet('.x { animation-name: somewhere-else; }'))).toHaveLength(1);
  const files = [
    { path: 'apps/web/shared/global.scss', scss: '@keyframes fade { from { opacity: 0; } }' },
    {
      path: 'apps/web/site/a.module.scss',
      scss: '.x { animation: fade 200ms var(--easing-out) both; }',
    },
  ];
  expect(unguardedMotion(files)).toHaveLength(0);
});

unitTest('a scroll-driven animation is refused even when it only fades', () => {
  const scss =
    '@keyframes fade { from { opacity: 0; } }\\n.r { animation: fade linear both; animation-timeline: view(); }';
  const findings = unguardedMotion(sheet(scss));
  expect(findings).toHaveLength(1);
  expect(findings[0]?.cause).toContain('scroll');
  const guarded = \`\${NO_PREF} { @supports (animation-timeline: view()) { .r { animation: fade linear both; animation-timeline: view(); } } }\`;
  expect(unguardedMotion(sheet(guarded))).toHaveLength(0);
});

unitTest('@view-transition is refused outside the query and passes inside', () => {
  expect(unguardedMotion(sheet('@view-transition { navigation: auto; }'))).toHaveLength(1);
  expect(
    unguardedMotion(sheet(\`\${NO_PREF} { @view-transition { navigation: auto; } }\`)),
  ).toHaveLength(0);
});

unitTest('the reduce branch is not the aware one: motion there is refused, \`none\` never is', () => {
  const reduce = '@media (prefers-reduced-motion: reduce) { .x { transition: transform 1s; } }';
  expect(unguardedMotion(sheet(reduce))).toHaveLength(1);
  const off = '.x { animation: none; transition: none; animation-timeline: auto; }';
  expect(unguardedMotion(sheet(off))).toHaveLength(0);
});

// The false positives this rule must not raise: colour cross-fades (the reset shortens them and
// nothing moves), selectors and custom properties spelled like the property, braces inside
// interpolation, strings and comments, and \`transition: all\`, which is the layout guard's.
unitTest(
  'colour transitions, selectors, custom properties, interpolation and comments pass',
  () => {
    const scss = [
      ".a { transition: background-color tokens.duration('fast') tokens.easing('out'), color 120ms; }",
      '.transition:hover { color: red; }',
      ':root { --duration-#{$name}: #{$value}; --transition: transform 1s; }',
      ".b::after { content: '{'; }",
      '// .c { transition: transform 1s; }',
      '/* .d { animation: spin 1s; } */',
      '.e { transition: all 1s; }',
      '.f { transition: opacity 200ms, transform 200ms; }',
    ].join('\\n');
    const findings = unguardedMotion(sheet(scss));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toContain(':8');
  },
);
`;
