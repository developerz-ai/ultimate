// The `frozen-clock-limit` guard's own test, as text: what stands beside the rule where an app holds
// it as a file. `x new` writes neither, the rule runs from the installed CLI. The code is handed in.

export const frozenClockLimitTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { frozenClockLimits } from './frozen-clock-limit';

const check = (source: string) => frozenClockLimits([{ path: 'apps/web/app/a.test.ts', source }]);
const START = 'const started = Date.now();\\nawait work();\\n';

unitTest('an upper limit on a frozen difference is refused, at its line', () => {
  const [finding, ...rest] = check(\`\${START}expect(Date.now() - started).toBeLessThan(2_000);\`);
  expect(rest).toEqual([]);
  expect(finding?.code).toBe('${code}');
  expect(finding?.at).toBe('apps/web/app/a.test.ts:3');
  expect(finding?.fix).toContain('performance.now()');
});

unitTest('so is the difference put into an error message', () => {
  const message = "throw new SlowError('took ' + (Date.now() - started) + ' ms');";
  expect(check(START + message)).toHaveLength(1);
});

unitTest('a test that moves the clock itself may limit what it moved', () => {
  const expired = 'if (Date.now() - started > 5) expired = true;';
  expect(check(START + expired)).toHaveLength(1);
  expect(check(\`\${START}advanceClock(10);\\n\${expired}\`)).toEqual([]);
});

unitTest('an exact value, a date in the past and a test on the real clock are right', () => {
  expect(check(\`\${START}expect(Date.now() - started).toBe(4000);\`)).toEqual([]);
  expect(check('const yesterday = new Date(Date.now() - DAY_MS);')).toEqual([]);
  const limit = 'expect(Date.now() - started).toBeLessThan(2_000);';
  const real = \`test('a', () => {\\nusing _real = realClock();\\n\${START}\${limit}\\n});\\n\`;
  expect(check(real)).toEqual([]);
  // And only there: the next test is on the frozen clock again.
  expect(check(\`\${real}test('b', () => {\\n\${START}\${limit}\\n});\`)).toHaveLength(1);
});
`;
