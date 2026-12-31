// The `hardcoded-secret` guard's own test, as text: what stands beside the rule where an app holds
// it as a file. `x new` writes neither, the rule runs from the installed CLI. The code is handed in.

export const hardcodedSecretTest = (
  code: string,
): string => `// The rule, driven directly. Failure case first: a guard whose rule silently stopped matching is
// a green gate over the convention it was written to enforce.

import { expect, unitTest } from '@ultimat3/testing';
import { hardcodedSecrets } from './hardcoded-secret';

const check = (source: string) => hardcodedSecrets([{ path: 'apps/web/app/pay.ts', source }]);
/** Put together here: written whole, it would be a finding of every scanner that reads this file. */
const KEY = ['sk', 'live', '9fQ2xLr7Vb4TnZ0kWc8HsYpD'].join('_');

unitTest('a live key is refused at its line, and is not repeated', () => {
  const [finding, ...rest] = check(\`// pay\\nconst key = '\${KEY}';\\n\`);
  expect(rest).toEqual([]);
  expect(finding?.code).toBe('${code}');
  expect(finding?.at).toBe('apps/web/app/pay.ts:2');
  expect(\`\${finding?.cause}\${finding?.fix}\`).not.toContain(KEY);
  expect(finding?.fix).toStartWith('x secrets set STRIPE_SECRET_KEY');
});

unitTest('in a comment it is as public', () => {
  expect(check(\`// old key: \${KEY}\`)).toHaveLength(1);
});

unitTest('a test key, a made-up one and a prefix alone are right', () => {
  expect(check(KEY.replace('live', 'test'))).toEqual([]);
  expect(check(\`\${KEY.slice(0, 8)}EXAMPLEEXAMPLEEXAMPLE\`)).toEqual([]);
  expect(check(\`\${KEY.slice(0, 8)}\${'x'.repeat(24)}\`)).toEqual([]);
  expect(check("if (key.startsWith('sk_live_')) refuse();")).toEqual([]);
});
`;
