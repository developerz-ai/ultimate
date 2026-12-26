// A `fix:` in this package may not tell the reader to edit `jobs.driver`.
//
// `JobsConfig.driver` was declared and read by NOTHING — boot always builds `postgresJobDriver`
// (`driver.ts`'s header states it, `dev-queue.ts` is where it happens). Six shipped `fix:` lines
// named that field as the repair for `X_NOT_IMPLEMENTED`, so six error paths handed an agent an
// instruction that changes nothing and returns it to the same throw. Axiom 4 asks for the exact
// command that repairs the failure; a no-op is the one thing a `fix:` may never be.
//
// The `errors` gate step cannot see this: it checks that a fix names a *command* that exists, and
// `set jobs: { driver: 'postgres' } in app.config.ts` names none.
//
// **The field itself is deleted as of 5.0.0**, and this test is not redundant now that it is. A
// `fix:` is prose: nothing stops an author writing `set jobs: { driver: 'postgres' }` into one
// tomorrow, and the compiler would not see a word inside a string. What the deletion removed is the
// declaration that made the instruction look plausible; this is what keeps it from coming back.

import { describe, expect, test } from 'bun:test';

const SRC = import.meta.dir;

/** `jobs: { driver: … }` or `jobs.driver`, in either quote style, anywhere in a fix string. */
const DEAD_FIELD = /jobs\s*[:.]\s*\{?\s*driver|jobs\.driver/;

/** Every `fix:` string literal in a source file, single- or double-quoted or a template. */
const FIX_LINE = /fix:\s*(['"`])((?:\\.|(?!\1).)*)\1/gs;

const sources = (): readonly string[] =>
  [...new Bun.Glob('*.ts').scanSync({ cwd: SRC })].filter((name) => !name.endsWith('.test.ts'));

const read = (name: string): Promise<string> => Bun.file(`${SRC}/${name}`).text();

describe('fix lines', () => {
  test('no fix: instructs the reader to edit jobs.driver, which selects nothing', async () => {
    const offenders: string[] = [];
    for (const name of sources()) {
      const text = await read(name);
      for (const [, , body] of text.matchAll(FIX_LINE)) {
        if (body !== undefined && DEAD_FIELD.test(body)) offenders.push(`${name}: ${body}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Guards the guard: a regex that matched nothing would pass the test above forever. This is the
  // exact string that shipped in five places, and it must be caught.
  test('the rule catches the string that actually shipped', () => {
    expect(DEAD_FIELD.test("set jobs: { driver: 'postgres' } in app.config.ts")).toBe(true);
    expect(DEAD_FIELD.test('or set jobs.driver in app.config.ts and run `x dev`')).toBe(true);
    expect(DEAD_FIELD.test('drop jobs: from apps/<app>/runtime.ts')).toBe(false);
  });

  // Boot applies `app.config.ts`'s `drain` section AFTER the app's modules load, and `defineConfig` gives
  // that section a `deadlineMs` whether the app names one or not (`serve-boot.ts`, `lifecycleForRole`; an
  // app with no config file has no section): a call the app makes is overwritten, so the three
  // `drain-abandoned` lines sent an operator to an edit that left the next job cut at 25 s again.
  test('no fix: raises the drain budget with a call the boot overwrites', async () => {
    const offenders: string[] = [];
    const named: string[] = [];
    for (const name of sources()) {
      for (const [, , body] of (await read(name)).matchAll(FIX_LINE)) {
        if (body === undefined) continue;
        if (body.includes('configureLifecycle(')) offenders.push(`${name}: ${body}`);
        const option = /^drain: \{ (\w+): [\d_]+ \}/.exec(body)?.[1];
        if (option !== undefined) named.push(`${name}: ${option}`);
      }
    }
    expect(offenders).toEqual([]);
    // Each one, and no other, names the option that is read for its role, letter for letter.
    expect(named.sort()).toEqual([
      'outbox-relay.ts: workerDeadlineMs',
      'scheduler.ts: deadlineMs',
      'worker.ts: workerDeadlineMs',
    ]);
  });

  test('every fix: in this package is non-empty', async () => {
    for (const name of sources()) {
      const text = await read(name);
      for (const [, , body] of text.matchAll(FIX_LINE)) {
        expect(body?.trim().length ?? 0).toBeGreaterThan(0);
      }
    }
  });
});
