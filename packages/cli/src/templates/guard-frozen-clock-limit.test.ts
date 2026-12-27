// The `frozen-clock-limit` guard as `x new` emits it, run through the gate's own seam, then its
// scanner alone: the limits a frozen clock cannot trip, what is right beside them, and input that
// closes nothing, which must end the scan and never hold it.

import { describe, expect, test } from 'bun:test';
import { guardSources } from '../guard-sources';
import { codeOf, frozenElapsed } from './guard-frozen-clock-limit-scan';
import { shippedGuardReport } from './shipped-guard-fixture';

const FILE = 'apps/web/app/offline.test.ts';
const REPO = Bun.fileURLToPath(new URL('../../../..', import.meta.url));

/** What the scan finds, as `use text`, over a body after `const started = Date.now();`. */
const found = (body: string, before = 'const started = Date.now();\n'): readonly string[] =>
  frozenElapsed(`${before}${body}`).map((one) => `${one.use} ${one.text}`);

const LIMIT = ['limit Date.now() - started'];
const MESSAGE = ['message Date.now() - started'];

describe('unit · shipped guard · frozen-clock-limit', () => {
  test('the reported assertion is X_FROZEN_CLOCK_LIMIT at its line, a warning', async () => {
    const report = await shippedGuardReport('frozen-clock-limit', {
      [FILE]:
        'const started = Date.now();\nawait quick();\nexpect(Date.now() - started).toBeLessThan(2_000);\n',
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_FROZEN_CLOCK_LIMIT', `${FILE}:3`],
    ]);
    expect(report.warnings[0]?.cause).toContain('Date.now() - started');
    expect(report.warnings[0]?.fix).toContain('performance.now()');
    expect(report.warnings[0]?.fix).toContain('advanceClock(');
  });

  test('a limit and the message beside it on one line are one finding', async () => {
    const report = await shippedGuardReport('frozen-clock-limit', {
      [FILE]: `const t = Date.now();\nif (Date.now() - t > 50) expect.unreachable(\`\${Date.now() - t} ms\`);\n`,
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual([`${FILE}:2`]);
  });

  test('a file that calls realClock() or advanceClock(), and one that is no test, are left alone', async () => {
    const body = 'const t = Date.now();\nexpect(Date.now() - t).toBeLessThan(5);\n';
    const report = await shippedGuardReport('frozen-clock-limit', {
      'apps/web/app/a.live.test.ts': `using _real = realClock();\n${body}`,
      'apps/web/app/b.live.test.ts': `restoreDeterminism();\n${body}`,
      'apps/web/app/moved.test.ts': `advanceClock(10);\n${body}`,
      'apps/web/app/retry.ts': body,
      // Named in a comment, or imported and never called: the clock is still frozen.
      'packages/db/src/c.test.ts': `import { realClock } from '@ultimat3/testing'; // realClock()\n${body}`,
    });
    expect(report.warnings.map((finding) => finding.at)).toEqual(['packages/db/src/c.test.ts:3']);
  });

  // The root preload freezes the clock here too, so the rule holds for this repository's tests.
  test("the framework's own tests put no limit on a frozen clock", async () => {
    const files = await guardSources(REPO).files('{packages,scripts}/**/*.test.{ts,tsx}');
    expect(files.length).toBeGreaterThan(1_000);
    const held = files.flatMap((file) =>
      frozenElapsed(file.text).map((one) => `${file.path}: ${one.text}`),
    );
    expect(held).toEqual([]);
  }, 30_000);
});

describe('unit · frozen-clock-limit · what is a finding', () => {
  test('every upper limit on the difference', () => {
    expect(found('expect(Date.now() - started).toBeLessThan(5);')).toEqual(LIMIT);
    expect(found('expect(Date.now() - started)\n  .toBeLessThanOrEqual(5);')).toEqual(LIMIT);
    expect(found('expect(Date.now() - started, "slow").toBeLessThan(5);')).toEqual(LIMIT);
    expect(found('expect(Math.round((Date.now() - started) / 1000)).toBeLessThan(5);')).toEqual(
      LIMIT,
    );
    expect(found('expect(Date.now() - started).not.toBeGreaterThan(5);')).toEqual(LIMIT);
    expect(found('expect(Date.now() - started < 5).toBe(true);')).toEqual(LIMIT);
    expect(found('expect((Date.now() - started) / 1000 <= 5).toBe(true);')).toEqual(LIMIT);
    expect(found('while (!done && Date.now() - started < 5) await tick();')).toEqual(LIMIT);
    expect(found('if (Date.now() - started > 5) stop();')).toEqual(LIMIT);
  });

  // `expect` takes the message of a failure second: the limit is on what stands first.
  test('the limit is on the first argument of expect, never on its message', () => {
    for (const message of [
      'String(Date.now() - started)',
      'Date.now() - started',
      `\`\${String(Date.now() - started)} ms\``,
    ])
      expect(found(`expect(1, ${message}).toBeLessThan(5);`), message).toEqual([]);
    for (const value of [
      "Date.now() - started, 'too slow'",
      'Math.max(0, Date.now() - started)',
      '\n  Date.now() - started,\n',
    ])
      expect(found(`expect(${value}).toBeLessThan(5);`), value).toEqual(LIMIT);
  });

  test('the difference held by a name, and one of two names', () => {
    expect(found('const took = Date.now() - started;\nexpect(took).toBeLessThan(5);')).toEqual([
      'limit took',
    ]);
    expect(found('took = Math.round(Date.now() - started);\nexpect(took < 5).toBe(true);')).toEqual(
      ['limit took'],
    );
    expect(found('const ended = Date.now();\nexpect(ended - started).toBeLessThan(5);')).toEqual([
      'limit ended - started',
    ]);
    expect(
      found(
        'beforeEach(() => {\n  t = Date.now();\n});\nexpect(Date.now() - t).toBeLessThan(5);',
        '',
      ),
    ).toEqual(['limit Date.now() - t']);
  });

  test('the difference put into an error message', () => {
    expect(found(`throw new SlowError(\`took \${Date.now() - started} ms\`);`)).toEqual(MESSAGE);
    expect(found("expect.unreachable('took ' + (Date.now() - started));")).toEqual(MESSAGE);
    expect(
      found(`throw new SlowError({ cause: \`\${String(Date.now() - started)} ms\` });`),
    ).toEqual(MESSAGE);
  });
});

describe('unit · frozen-clock-limit · what is right', () => {
  test('an exact value, a lower limit and a date in the past', () => {
    expect(found('advanceClock(4000);\nexpect(Date.now() - started).toBe(4000);')).toEqual([]);
    expect(found(`expect(\`\${Date.now() - started}\`).toBe("4000");`)).toEqual([]);
    expect(found('expect(Date.now() - started).toBeGreaterThan(5);')).toEqual([]);
    expect(found('expect(Date.now() - started > 5).toBe(true);')).toEqual([]);
    expect(found('const at = new Date(Date.now() - DAY_MS);')).toEqual([]);
    expect(found('expect(Date.now() - DAY_MS).toBeLessThan(row.at);')).toEqual([]);
    expect(found('expect(Date.now() - started.at).toBeLessThan(5);')).toEqual([]);
  });

  // `if (Date.now() - started > 5)` after `advanceClock(10)` tests a timeout, and was refused.
  test('a file that moves the clock itself is left alone, whichever way it does', () => {
    const limit = 'if (Date.now() - started > 5) expired = true;';
    expect(found(limit)).toEqual(LIMIT);
    for (const move of [
      'advanceClock(10);',
      "setFrozenClock('2026-01-02T00:00:00Z');",
      'await withFrozenClock(LATER, body);',
      'beforeEach(() => installDeterminism({ now: LATER }));',
      "fixtureTest('a', ({ clock }) => { clock.advance('3d'); });",
      "clock.set('2026-01-02T00:00:00Z');",
      "clock?.advance('3d');",
      "clock\n  .advance('3d');",
      "ctx.clock ?. set ('2026-01-02T00:00:00Z');",
      "clock.advance?.('3d');",
      'import { advanceClock as tick } from "@ultimat3/testing"; tick(10);',
      'import { advanceClock as tick } from "@ultimat3/testing"; tick?.(10);',
      'jest.useFakeTimers();',
      'jest.advanceTimersByTime(10);',
      'setSystemTime(LATER);',
      "spyOn(Date, 'now').mockReturnValue(5);",
      'Date.now = () => 5;',
    ]) {
      expect(found(`${move}\n${limit}`), move).toEqual([]);
      expect(found(`${limit}\n${move}`), move).toEqual([]);
      // Named in a comment alone, it moves nothing.
      expect(found(`${limit} // ${move.replaceAll('\n', '')}`), move).toEqual(LIMIT);
    }
    // An import is no call, and a name that only opens as one moves nothing either.
    for (const other of [
      "import { advanceClock } from '@ultimat3/testing';",
      "import { advanceClock as tick } from '@ultimat3/testing';",
      // Another `tick`, in its own block alone.
      "import { advanceClock as tick } from '@ultimat3/testing'; { const tick = beat; tick(10); }",
      'await pager.advancePage();',
      'advance(10);',
      'cursor.advance(10);',
      'clock.settle();',
    ]) {
      expect(found(`${other}\n${limit}`), other).toEqual(LIMIT);
    }
  });

  test('performance.now(), and a name bound again to something else', () => {
    expect(found('expect(performance.now() - started).toBeLessThan(5);')).toEqual([]);
    expect(
      found('started = performance.now();\nexpect(performance.now() - started).toBeLessThan(5);'),
    ).toEqual([]);
    expect(
      found(
        'let took = Date.now() - started;\ntook = performance.now() - from;\nexpect(took).toBeLessThan(5);',
      ),
    ).toEqual([]);
    // A name that holds the answer of a comparison holds no difference.
    expect(
      found('const slow = Date.now() - started > 5;\nthrow new SlowError(String(slow));'),
    ).toEqual([]);
    // An instant moved on is a deadline, and no start.
    expect(found('const end = Date.now() + 5;\nexpect(Date.now() - end).toBeLessThan(5);')).toEqual(
      [],
    );
  });

  // One name, two bindings: the last one written was taken for both.
  test('a name is what it is bound to where it is read', () => {
    const limit = 'expect(Date.now() - started).toBeLessThan(5);';
    for (const inner of ['{ const started = 0; }', 'run(() => { let started; started = 0; });']) {
      expect(found(`${inner}\n${limit}`)).toEqual(LIMIT);
      expect(found(inner.replaceAll('}', `${limit} }`))).toEqual([]);
    }
    // Bound in a block that has ended: another one of that name is not it.
    expect(found(`{ const started = Date.now(); }\n${limit}`, '')).toEqual([]);
    expect(found(`test('b', () => { ${limit} });`)).toEqual(LIMIT);
    // Written, not declared, in there: the outer one moved.
    expect(found(`{ started = performance.now(); }\n${limit}`)).toEqual([]);
  });

  test('a parameter of that name is what its caller hands over, until the function ends', () => {
    const within = 'Date.now() - started < 5';
    for (const own of [
      `function isRecent(started: number): boolean { return ${within}; }`,
      `function isRecent(id: string, started?: number) { if (id) { return ${within}; } }`,
      `function isRecent({ started }: { started: number }) { return ${within}; }`,
      `const o = { isRecent(started: number) { return ${within}; } };`,
      `const isRecent = (started: number) => ${within};`,
      `const isRecent = (started: number): boolean => { return ${within}; };`,
      `rows.filter((started) => ${within});`,
      `rows.filter((started) => { return ${within}; });`,
    ])
      expect(found(own), own).toEqual([]);
    // Past the function the name is the reading again.
    const after = `function isRecent(started: number) { return ${within}; }\nif (${within}) run();`;
    expect(found(after)).toEqual(LIMIT);
    const arrow = `test('a', () => { const at = (started: number) => ${within}; });\nif (${within}) run();`;
    expect(found(arrow)).toEqual(LIMIT);
    // An arrow with no braces ends with its expression, whatever brackets stand around it.
    for (const own of [
      `const isRecent = (started: number) => ${within};`,
      `const isRecent = (started: number): Map<string, number> => ages(${within}, 1);`,
      `const isRecent = (started: number): boolean => { return ${within}; };`,
    ])
      expect(found(`${own}\nif (${within}) run();`), own).toEqual(LIMIT);
    expect(found(`pick((started: number) => ${within}, ${within});`)).toEqual(LIMIT);
    // One function inside of another: each name is its own until its own function ends.
    const two = 'const started = Date.now();\nconst at = Date.now();\n';
    const both = `const old = (started: number) => ids.some((at: number) => at) && ${within};`;
    expect(found(both, two)).toEqual([]);
    expect(found(`${both}\nif (${within}) run();`, two)).toEqual(LIMIT);
    const late = 'Date.now() - at < 5';
    for (const some of [
      `ids.some((at: number) => ${late})`,
      `ids.some((at: number) => { return ${late}; })`,
      `ids.some((at: number) => ${late}, 1)`,
      `((at: number) => ${late})(1)`,
    ]) {
      const inner = `const old = (started: number) => ${some} && ${within} && ${late};`;
      // The one behind the inner function, and not the one in it, which reads the same.
      const [only, ...more] = frozenElapsed(two + inner);
      expect(only?.index, some).toBe((two + inner).lastIndexOf(late));
      expect(more).toEqual([]);
    }
    // One that answers another: both are over at the same place.
    const curried = `const old = (started: number) => (at: number) => ${within} && ${late};`;
    expect(found(curried, two)).toEqual([]);
    expect(found(`${curried}\nif (${within} && ${late}) run();`, two)).toEqual([
      ...LIMIT,
      'limit Date.now() - at',
    ]);
    // With no body at all it ends too.
    const typed = `declare function isRecent(started: number): boolean;\nif (${within}) run();`;
    expect(found(typed)).toEqual(LIMIT);
    // The middle of a choice, or a default, is what is there already.
    expect(found(`note(flag ? started : number);\nif (${within}) run();`)).toEqual(LIMIT);
    expect(found(`note(flag ? started : number, ${within});`)).toEqual(LIMIT);
    expect(found(`note((at = started) => ${within});`)).toEqual(LIMIT);
    // Handed to a call, or named in a type, it is no parameter.
    expect(found(`interface Run { started: number }\nif (${within}) run();`)).toEqual(LIMIT);
    expect(found(`note(started, started);\nif (${within}) run();`)).toEqual(LIMIT);
  });

  test('a real clock is real in its own scope, and nowhere else in the file', () => {
    const body = 'const t = Date.now();\nexpect(Date.now() - t).toBeLessThan(5);';
    const real = `test('a', async () => {\nusing _real = realClock();\n${body}\nrun(() => { ${body} });\n});`;
    const frozen = `test('b', () => {\n${body}\n});`;
    expect(found(real, '')).toEqual([]);
    expect(found(`${real}\n${frozen}`, '')).toEqual(['limit Date.now() - t']);
    expect(found(`${frozen}\n${real}`, '')).toEqual(['limit Date.now() - t']);
    // Held by the file, or by a hook: which tests it covers is not said in the text.
    for (const held of [
      'using _real = realClock();',
      'beforeAll(() => { realClock(); });',
      'beforeAll(() => { clock = realClock(); });',
      'beforeAll(() => { restoreDeterminism(); });',
    ]) {
      expect(found(`${held}\n${frozen}`, '')).toEqual([]);
    }
  });

  test('a call that takes the difference, and what runs in the browser', () => {
    expect(found('expect(rows.filter(() => old(Date.now() - started))).toBeLessThan(5);')).toEqual(
      [],
    );
    for (const call of ['page', 'locator.first()', '(await tab())']) {
      expect(found(`await ${call}.evaluate(() => Date.now() - started < 5);`)).toEqual([]);
    }
    // What the page is handed is worked out in the test, before it.
    expect(found('await page.evaluate(late, Date.now() - started < 5);')).toEqual(LIMIT);
    expect(found('await page.evaluate((a, b) => Date.now() - started < 5, 1);')).toEqual([]);
    // A function of the test's own runs on the test's clock, whatever it is called.
    expect(
      found('evaluate(() => expect(Date.now() - started).toBeLessThan(5));', undefined),
    ).toEqual(LIMIT);
  });

  test('text: a comment, a string, a pattern and the words of a template', () => {
    expect(found('// expect(Date.now() - started).toBeLessThan(5)')).toEqual([]);
    expect(found("const a = 'Date.now() - started < 5';")).toEqual([]);
    expect(found('const a = `Date.now() - started < 5`;')).toEqual([]);
    expect(found('const a = /Date.now() - started < 5/;')).toEqual([]);
    for (const word of ['return', 'typeof', 'case', 'await', 'throw']) {
      expect(found(`${word} /Date.now() - started < 5/;`)).toEqual([]);
    }
    // A name that only ends in one divides.
    expect(
      found('const rate = myreturn / 2;\nexpect(Date.now() - started < 5 / 1).toBe(true);'),
    ).toEqual(LIMIT);
  });
});

describe('unit · frozen-clock-limit · the scanner', () => {
  test('the code stays at its own offsets, a template`s holes with it', () => {
    const text = `a(\`x \${b(\`y \${c} z\`, { d })} w\`, "e\\"f", /[/\`]/g); // \`\nh / i / j;`;
    const code = codeOf(text);
    expect(code).toHaveLength(text.length);
    expect(code.replaceAll(/\s+/g, ' ')).toBe(`a( \${b( \${c} , { d })} , , g); h / i / j;`);
    expect(code.indexOf('h / i')).toBe(text.indexOf('h / i'));
  });

  // A quote, a comment or a bracket that never closes once held a guard, and the gate with it (#1775).
  test('input that closes nothing ends the scan', () => {
    const start = 'const started = Date.now();\nexpect(Date.now() - started';
    for (const open of [
      '',
      '`',
      `\`\${`,
      `\`\${\`\${{`,
      "'",
      '"',
      '/*',
      '//',
      '/',
      '/[',
      '\\',
      '`\\',
      '(',
      '[{(',
    ]) {
      expect(frozenElapsed(`${start}${open}`)).toEqual([]);
      expect(codeOf(`${start}${open}`)).toHaveLength(start.length + open.length);
    }
    expect(frozenElapsed(')]}`}')).toEqual([]);
  });

  test('a long file of openers costs its length, not its square', () => {
    const from = performance.now();
    for (const piece of [
      `\`\${`,
      '(',
      '{',
      '/',
      '/[',
      'expect(',
      'a.',
      'Date.now() - ',
      '((Date.now()-t)',
      '{const t = 0;',
      '{using _ = realClock();',
      '(t: number) => {',
      '((t) => ',
      'a.evaluate(b,',
      'return /',
    ]) {
      frozenElapsed(`const t = Date.now();${piece.repeat(40_000)}`);
    }
    // A word, a long comment, and brackets after it: each one asked again what stood between.
    const apart = `Date.now();return/*${'x'.repeat(400_000)}*/[${'[],'.repeat(40_000)}]`;
    expect(frozenElapsed(apart)).toEqual([]);
    // One second as measured; with an unbounded pattern read, the `/[` line alone took over a minute.
    expect(performance.now() - from).toBeLessThan(15_000);
  }, 60_000);
});
