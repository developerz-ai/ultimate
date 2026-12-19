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
  // interpolation's inner \`}\` ended the outer one, and an unclosed quote or \`#{\` had no end. The
  // scan is synchronous, so a test timeout cannot fire inside it: a child runs it, killed at 10s.
  test.each([
    ['a nested interpolation', ".a { --s: #{t.role('c-#{$x}')}; }\n"],
    ['an unclosed quote', ".a { content: 'open; }\n"],
    ['an unclosed interpolation', '.a { --s: #{t.role(1);\n'],
  ])(
    '%s finishes',
    async (_label, scss) => {
      const fixture = JSON.stringify(`${import.meta.dir}/shipped-guard-fixture.ts`);
      const child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `const { shippedGuardReport } = await import(${fixture});
const r = await shippedGuardReport('state-colour', { [process.env.SHEET]: process.env.SCSS });
console.log(JSON.stringify([...r.findings, ...r.warnings]));`,
        ],
        {
          env: { ...process.env, SHEET, SCSS: scss },
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 10_000,
        },
      );
      const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect({ code, signal: child.signalCode }).toEqual({ code: 0, signal: null });
      expect(JSON.parse(out)).toEqual([]);
    },
    15_000,
  );

  test('an escaped quote ends no string, so the hover after it is still read', async () => {
    const report = await shippedGuardReport('state-colour', {
      [SHEET]:
        ".primary { content: 'it\\'s fine'; background: t.role('accent'); color: t.role('fg');\n" +
        "  &:hover { background: t.role('accent-strong'); } }\n",
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${SHEET}:2`]);
  });

  test('six levels of ten selectors finish, and the rule past the expansion bound says so', async () => {
    const level = (depth: number): string =>
      Array.from({ length: 10 }, (_, index) => `.l${String(depth)}-${String(index)}`).join(', ');
    const scss = `${[0, 1, 2, 3, 4, 5].map((depth) => `${level(depth)} {`).join('\n')}\n  color: red;\n${'}'.repeat(6)}\n`;
    const started = performance.now();
    const report = await shippedGuardReport('state-colour', { [SHEET]: scss });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${SHEET}:5`]);
    expect(report.warnings[0]?.cause).toContain('unchecked');
  });
});
