// The `focus-visible` guard as the gate runs it: a removed ring is refused at its line, and a ring
// painted back beside it satisfies the rule.

import { describe, expect, test } from 'bun:test';
import { shippedGuardFindings } from './shipped-guard-fixture';

const SHEET = 'apps/web/site/a.module.scss';
const findingsFor = (scss: string) => shippedGuardFindings('focus-visible', { [SHEET]: scss });

describe('unit · shipped guard · focus-visible', () => {
  test('outline: none is a removal, anchored at its line so an allow row can match it', async () => {
    const findings = await findingsFor('.a {\n  color: inherit;\n  outline: none;\n}\n');
    expect(findings.map((finding) => finding.code)).toEqual(['X_FOCUS_VISIBLE']);
    expect(findings[0]?.at).toBe(`${SHEET}:3`);
  });

  test('a ring painted back satisfies it', async () => {
    const findings = await findingsFor(
      '.a {\n  outline: none;\n}\n.a:focus-visible {\n  box-shadow: 0 0 0 2px blue;\n}\n',
    );
    expect(findings).toEqual([]);
  });

  // Parked for next (scripts/lib/next-breaks-list.ts): `!important` is not yet read as a removal.
  test('outline: none !important is not reported on main', async () => {
    expect(await findingsFor('.a {\n  outline: none !important;\n}\n')).toEqual([]);
  });
});
