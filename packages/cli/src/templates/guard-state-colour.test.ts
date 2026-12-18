// The `state-colour` guard as `x new` emits it, run through the gate's own seam: a state that
// repaints a coloured base's background without its text is reported at its line, REPORT ONLY;
// the same state stating its colour is not.

import { describe, expect, test } from 'bun:test';
import { shippedGuardReport } from './shipped-guard-fixture';

const SHEET = 'apps/web/site/home/page.module.scss';

describe('unit · shipped guard · state-colour', () => {
  test('a hover that swaps only the background is X_STATE_COLOUR at its line, a warning', async () => {
    const report = await shippedGuardReport('state-colour', {
      [SHEET]: [
        '.primary {',
        "  background: t.role('accent');",
        "  color: t.role('accent-fg');",
        '  &:hover {',
        "    background: t.role('accent-strong');",
        '  }',
        '}',
        '',
      ].join('\n'),
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_STATE_COLOUR', `${SHEET}:4`],
    ]);
  });

  test('the hover that restates its colour is silent', async () => {
    const report = await shippedGuardReport('state-colour', {
      [SHEET]:
        ".primary { background: t.role('accent'); color: t.role('accent-fg');\n" +
        "  &:hover { background: t.role('accent-strong'); color: t.role('accent-fg'); } }\n",
    });
    expect([...report.findings, ...report.warnings]).toEqual([]);
  });

  // Each of these looped forever (the cursor reset to -1 and re-read the file): a nested
  // interpolation's inner `}` ended the outer one, and an unclosed quote or `#{` had no end.
  test.each([
    ['a nested interpolation', ".a { --s: #{t.role('c-#{$x}')}; }\n"],
    ['an unclosed quote', ".a { content: 'open; }\n"],
    ['an unclosed interpolation', '.a { --s: #{t.role(1); }\n'],
  ])(
    '%s finishes',
    async (_label, scss) => {
      const report = await shippedGuardReport('state-colour', { [SHEET]: scss });
      expect([...report.findings, ...report.warnings]).toEqual([]);
    },
    5_000,
  );
});
