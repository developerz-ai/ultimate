// The services a run's test files declare, read from their `needs: [...]` literals, or no answer:
// a declaration this cannot read is never guessed at, so the verdict keeps naming every service.

import { describe, expect, test } from 'bun:test';
import { declaredNeeds } from './test-verdict-needs';

describe('unit · declaredNeeds', () => {
  test('every literal in every file, once each, in first-seen order', () => {
    const a =
      "liveTest('a', fn, { needs: ['smtp'] });\nliveTest('b', fn, { needs: [\"postgres\", 'smtp'] });";
    const b = "const OPTIONS = { needs: ['nats'], timeoutMs: 30_000 } as const;";
    expect(declaredNeeds([a, b])).toEqual(['smtp', 'postgres', 'nats']);
  });

  test('a list spread over lines, with a trailing comma, is read', () => {
    expect(declaredNeeds(["{ needs: [\n  'redis',\n  'nats',\n] }"])).toEqual(['redis', 'nats']);
  });

  test('a needs: that is not a literal list of known services is no answer', () => {
    expect(declaredNeeds(["liveTest('a', fn, { needs: NEEDS });"])).toBeUndefined();
    expect(declaredNeeds(["{ needs: ['postgres', service] }"])).toBeUndefined();
    expect(declaredNeeds(["{ needs: ['mysql'] }"])).toBeUndefined();
    expect(declaredNeeds(["{ needs: ['postgres'"])).toBeUndefined();
  });

  test('a file declaring nothing may take its options from another module: no answer', () => {
    expect(declaredNeeds(["{ needs: ['smtp'] }", "liveTest('a', fn, SHARED);"])).toBeUndefined();
  });

  test('no file is no answer', () => {
    expect(declaredNeeds([])).toBeUndefined();
  });

  test('a longer name ending in needs is not a declaration', () => {
    expect(declaredNeeds(["{ needs: ['redis'], reneeds: x }"])).toEqual(['redis']);
  });
});
