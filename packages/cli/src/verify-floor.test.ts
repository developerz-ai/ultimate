// The ratchet's own tests. A floor that reads wrong is a gate that is green over a suite nobody
// runs — the exact false green it exists to close — so every way the file can be malformed is
// pinned here, and so is the rule that both findings it emits are runnable as written.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent for either: `mkdtemp`/`rm` own a throwaway root's lifetime,
// and `join` builds the host-separator path the committed floor is written to.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { errorDocsUrl } from '@ultimat3/core';
import { AGENTS_MD_MAX_BYTES } from '@ultimat3/manifest';
import { fixProblem } from './error-contract';
import { explainErrorCode } from './mcp-errors';
import { parseArgs } from './parse';
import { commandFor, SPECS } from './registry';
import {
  BUDGET_FIELD,
  floorProblemFindings,
  floorRequires,
  parseVerifyFloor,
  readVerifyFloor,
  TYPECHECK_BIN_FIELD,
  VERIFY_FLOOR_FILE,
  vanishedSuiteFinding,
} from './verify-floor';
import { judgeUnrun, STRICT_UNRUN_CODE, strictUnrunFinding } from './verify-strict';

const DECLARED = ['unit', 'contract', 'job', 'e2e'] as const;

const parse = (text: string) => parseVerifyFloor(text, DECLARED);

/**
 * Input that hands the parse's catch a value the process did not build. `JSON.parse` over a string
 * raises a `SyntaxError` and nothing else, so a hostile throwable only reaches that catch through
 * the `ToString` the parse performs first — which is where the two tests below inject one.
 */
const thrower = (thrown: unknown): string =>
  ({
    toString(): string {
      throw thrown;
    },
  }) as unknown as string;

const withRoot = async (
  files: Readonly<Record<string, string>>,
  assert: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-verify-floor-'));
  try {
    for (const [name, body] of Object.entries(files)) await Bun.write(join(root, name), body);
    await assert(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe('unit · the suite floor', () => {
  test('a floor naming declared steps enforces exactly those', () => {
    const floor = parse('{"steps":["unit","contract"]}');
    expect(floor).toEqual({ steps: ['unit', 'contract'], problems: [] });
    expect(floorRequires(floor, 'contract')).toBe(true);
    expect(floorRequires(floor, 'job')).toBe(false);
  });

  // The whole point of the ratchet is that it is not advisory, so the file failing to parse may
  // never read as "nothing required": it reports, and it enforces nothing until it is fixed.
  test('a file that is not JSON enforces nothing and says why', () => {
    const floor = parse('steps: unit');
    expect(floor.steps).toEqual([]);
    expect(floor.problems[0]).toContain('does not parse as JSON');
  });

  // Both halves of `error instanceof Error ? error.message : String(error)` are reads on a value
  // nothing here constructed, and each dies on its own shape — so one test per shape, or the
  // half that still works hides the half that does not.
  test('a null-prototype throwable is described, where String() would have thrown', () => {
    const refused = Object.create(null) as unknown;
    // The raw form this replaced, proven to die rather than assumed to.
    expect(() => String(refused)).toThrow();

    const floor = parse(thrower(refused));
    expect(floor.steps).toEqual([]);
    expect(floor.problems[0]).toContain('does not parse as JSON');
  });

  test('a proxy refusing getPrototypeOf is described, where instanceof would have thrown', () => {
    // A `TypeError` because that is what the engine itself raises on a proxy invariant violation,
    // so the trap stands in for a real one rather than for a convenient one.
    const trapped = new Proxy(
      {},
      {
        getPrototypeOf: (): never => {
          throw new TypeError('this proxy answers no prototype');
        },
      },
    );
    expect(() => trapped instanceof Error).toThrow();

    const floor = parse(thrower(trapped));
    expect(floor.steps).toEqual([]);
    expect(floor.problems[0]).toContain('does not parse as JSON');
  });

  test('a JSON file with no steps array is not a floor', () => {
    expect(parse('{"suites":["unit"]}').problems).toEqual([
      'it has no "steps" array of step names',
    ]);
    expect(parse('["unit"]').problems).toEqual(['it has no "steps" array of step names']);
    expect(parse('null').problems).toEqual(['it has no "steps" array of step names']);
  });

  // A typo enforces nothing at all — `contarct` can never apply, so pinning it would hold the gate
  // red forever, and dropping it silently would leave a floor everybody believes is covering a
  // suite it never names.
  test('a name no step declares is dropped and reported, never enforced', () => {
    const floor = parse('{"steps":["unit","contarct"]}');
    expect(floor.steps).toEqual(['unit']);
    expect(floor.problems).toEqual(['"steps" names contarct, which x verify does not run']);
    expect(floorRequires(floor, 'contarct')).toBe(false);
  });

  test('a non-string entry is reported rather than coerced', () => {
    const floor = parse('{"steps":["unit",7]}');
    expect(floor.steps).toEqual(['unit']);
    expect(floor.problems).toEqual(['"steps" holds an entry that is not a string']);
  });

  test('an empty floor is a floor: it requires nothing and reports nothing', () => {
    expect(parse('{"steps":[]}')).toEqual({ steps: [], problems: [] });
  });

  describe('reading it off disk', () => {
    test('no file is no floor, so an unratcheted repo is unchanged', async () => {
      await withRoot({}, async (root) => {
        expect(await readVerifyFloor(root)).toBeUndefined();
        expect(floorRequires(await readVerifyFloor(root), 'unit')).toBe(false);
      });
    });

    // `Bun.file().exists()` answers false for a directory (#1169's review): a floor path that is a
    // directory must stay a visible problem, never read as "no floor" and skip the ratchet.
    test('a directory where the floor file belongs is a problem, not an absent floor', async () => {
      await withRoot({ [`${VERIFY_FLOOR_FILE}/keep`]: '' }, async (root) => {
        expect(await readVerifyFloor(root)).toEqual({
          steps: [],
          problems: ['it could not be read as a file'],
        });
      });
    });

    test('a committed file is parsed against the real step names', async () => {
      await withRoot({ [VERIFY_FLOOR_FILE]: '{"steps":["unit","budgets"]}' }, async (root) => {
        expect(await readVerifyFloor(root)).toEqual({
          steps: ['unit', 'budgets'],
          problems: [],
        });
      });
    });

    test('a floor problem becomes a finding the gate can report', async () => {
      await withRoot({ [VERIFY_FLOOR_FILE]: '{"steps":["nope"]}' }, async (root) => {
        const findings = floorProblemFindings(await readVerifyFloor(root));
        expect(findings).toHaveLength(1);
        expect(findings[0]?.code).toBe('X_CONFIG_INVALID');
        expect(findings[0]?.at).toBe(VERIFY_FLOOR_FILE);
      });
    });

    test('no floor is no findings', () => {
      expect(floorProblemFindings(undefined)).toEqual([]);
    });
  });

  // Axiom 4: the fix is the instruction. Both findings name the file, both name a runnable
  // command, and the `errors` step's own rule is what decides whether that is true.
  describe('every finding it emits is actionable as written', () => {
    const findings = [
      vanishedSuiteFinding('job'),
      ...floorProblemFindings({ steps: [], problems: ['it does not parse as JSON (x)'] }),
    ];

    test('the vanished-suite finding names the step, the file and both edits', () => {
      const finding = vanishedSuiteFinding('job');
      expect(finding.code).toBe('X_VERIFY_SUITE_VANISHED');
      expect(finding.cause).toContain('job');
      expect(finding.fix).toContain(VERIFY_FLOOR_FILE);
      expect(finding.docs).toBe(errorDocsUrl(finding.code));
    });

    // "Runnable as written" is decided against this build, not by shape: everything before the `#`
    // is what a shell would execute, so the registry has to hold that command and the real parser
    // has to accept its flags — the check `mcp-errors.test.ts` makes of the same code's MCP entry.
    // A regex over the line would have blessed `x verfy --jsn` exactly as readily. Everything after
    // the `#` is a comment the shell drops, which is what lets one line carry both remedies.
    test('each fix runs verbatim: a shipped command first, every alternative behind a #', () => {
      for (const finding of findings) {
        expect(fixProblem(finding.fix)).toBeUndefined();
        const argv = (finding.fix.split('#')[0] ?? '').trim().split(/\s+/);
        expect(argv[0]).toBe('x');
        const spec = commandFor(argv[1] ?? '')?.spec;
        expect(spec?.name).toBe(argv[1]);
        expect(spec?.summary.endsWith('(planned)')).toBe(false);
        expect(() => parseArgs(argv.slice(1), SPECS)).not.toThrow();
        // Axiom 4 again: the agent that ran a machine-readable command to get here is handed one.
        expect(argv).toContain('--json');
      }
    });

    // A fix that ran the gate and said nothing else would leave an author with the failure and no
    // edit, so both remedies have to survive the split the shell makes.
    test('the comment half still carries the edits, so nothing is lost to the #', () => {
      const [vanished, malformed] = findings;
      expect(vanished?.fix.split('#')[1]).toContain(VERIFY_FLOOR_FILE);
      expect(vanished?.fix.split('#')[1]).toContain('job');
      expect(malformed?.fix.split('#')[1]).toContain('"steps"');
    });

    // Two surfaces answer for this one code — the finding `runVerify` prints, and `errors.explain`
    // for the agent that asked the MCP host instead — and the tables live in different modules, so
    // nothing but this stops one from drifting off the other. Neither is scripted to perform the
    // edit: a command that rewrites the floor is the gate ratcheting its own ratchet, so what both
    // offer to repeat is the run that proves the suite is back.
    test('errors.explain answers this code with the same command and the same two edits', () => {
      const finding = vanishedSuiteFinding('job');
      const explained = explainErrorCode('X_VERIFY_SUITE_VANISHED');
      const command = (fix: string) => (fix.split('#')[0] ?? '').trim();
      expect(command(explained?.fix ?? '')).toBe(command(finding.fix));
      expect(explained?.fix).toContain('restore the');
      expect(explained?.fix).toContain(`drop its name from ${VERIFY_FLOOR_FILE}`);
      expect(explained?.docs).toBe(finding.docs);
    });
  });
});

// --------------------------------------------------------------------------------------------
// The `AGENTS.md` budget. `@ultimat3/manifest` has taken a `maxBytes` since it was written and
// the gate never passed one, so 12kB was the only budget any repository could have — and one
// whose conventions genuinely need more room had to delete a rule to make space.
// --------------------------------------------------------------------------------------------

describe('the AGENTS.md budget a repository declares for itself', () => {
  test('a positive whole number of bytes is carried, beside the steps', () => {
    const floor = parse('{"steps":["unit"],"agentsMdMaxBytes":14000}');
    expect(floor.agentsMdMaxBytes).toBe(14_000);
    expect(floor.steps).toEqual(['unit']);
    expect(floor.problems).toEqual([]);
  });

  test('a floor that declares none leaves the key off, which is what "use the default" means', () => {
    const floor = parse('{"steps":["unit"]}');
    expect('agentsMdMaxBytes' in floor).toBe(false);
    expect(floor.problems).toEqual([]);
  });

  test('a budget that is not a number is a problem, never a silent fall back to the default', () => {
    // The failure this closes: a floor saying `"16kb"`, quietly ignored, is a repository that
    // believes it raised a budget it did not — and finds out when the gate goes red on a commit
    // that changed nothing in the file it is red about.
    for (const bad of ['"16kb"', 'null', 'true', '[14000]', '12.5', '0', '-1']) {
      const floor = parse(`{"steps":["unit"],"agentsMdMaxBytes":${bad}}`);
      expect(floor.agentsMdMaxBytes).toBeUndefined();
      expect(floor.problems.join(' ')).toContain('not a positive whole number of bytes');
    }
  });

  test('a bad budget is reported even when "steps" is the thing that is missing', () => {
    const floor = parse('{"agentsMdMaxBytes":"16kb"}');
    expect(floor.problems).toHaveLength(2);
    expect(floor.problems.join(' ')).toContain('no "steps" array');
    expect(floor.problems.join(' ')).toContain('not a positive whole number');
  });

  test('a valid budget survives a floor whose steps are missing, so one edit fixes one thing', () => {
    expect(parse('{"agentsMdMaxBytes":14000}').agentsMdMaxBytes).toBe(14_000);
  });
});

// --------------------------------------------------------------------------------------------
// The `typecheck` step's binary. Same shape as the budget above: a key on this file, read by the
// step it names, absent means the framework default (`tsc`).
// --------------------------------------------------------------------------------------------

describe('the typecheck binary a repository swaps in for tsc', () => {
  test('a non-empty string is carried, beside the steps', () => {
    const floor = parse('{"steps":["unit"],"typecheckBin":"tsgo"}');
    expect(floor.typecheckBin).toBe('tsgo');
    expect(floor.steps).toEqual(['unit']);
    expect(floor.problems).toEqual([]);
  });

  test('a floor that declares none leaves the key off, which is what "run tsc" means', () => {
    const floor = parse('{"steps":["unit"]}');
    expect('typecheckBin' in floor).toBe(false);
    expect(floor.problems).toEqual([]);
  });

  test('a non-string or empty value is a problem, never a silent fall back to tsc', () => {
    // The failure this closes: a floor saying `"typecheckBin": 7` or `""`, quietly ignored, is a
    // repository that believes the gate is running a checker it is not.
    for (const bad of ['7', 'null', 'true', '["tsgo"]', '""', '"   "']) {
      const floor = parse(`{"steps":["unit"],"typecheckBin":${bad}}`);
      expect(floor.typecheckBin).toBeUndefined();
      expect(floor.problems.join(' ')).toContain('not a binary name');
    }
  });

  test('a bad value is reported even when "steps" is the thing that is missing', () => {
    const floor = parse('{"typecheckBin":""}');
    expect(floor.problems).toHaveLength(2);
    expect(floor.problems.join(' ')).toContain('no "steps" array');
    expect(floor.problems.join(' ')).toContain('not a binary name');
  });

  test('a valid value survives a floor whose steps are missing, so one edit fixes one thing', () => {
    expect(parse('{"typecheckBin":"tsgo"}').typecheckBin).toBe('tsgo');
  });
});

describe('a floor problem carries the edit that repairs THAT problem', () => {
  test('a bad budget names the budget key, not a steps-shaped example without it', () => {
    // The steps fix prints `{"steps":[…]}` with no budget in it, so an author who ran it
    // verbatim would still hold the value that failed — a finding whose fix does not fix it.
    const [finding] = floorProblemFindings(parse('{"steps":["unit"],"agentsMdMaxBytes":"16kb"}'));
    expect(finding?.code).toBe('X_CONFIG_INVALID');
    expect(finding?.cause).toContain(BUDGET_FIELD);
    expect(finding?.fix).toContain(BUDGET_FIELD);
    expect(finding?.fix).toContain('positive whole number of bytes');
    // And it names the default, so "drop the key" is an answer with a number behind it.
    expect(finding?.fix).toContain(String(AGENTS_MD_MAX_BYTES));
  });

  test('a steps problem still gets the steps fix, unchanged', () => {
    const [finding] = floorProblemFindings(parse('{"steps":["nosuchstep"]}'));
    expect(finding?.fix).toContain('"steps"');
    expect(finding?.fix).not.toContain(BUDGET_FIELD);
  });

  test('both problems at once each get their own fix', () => {
    const findings = floorProblemFindings(parse('{"steps":["nosuchstep"],"agentsMdMaxBytes":0}'));
    expect(findings).toHaveLength(2);
    expect(findings.filter((f) => f.fix.includes(BUDGET_FIELD))).toHaveLength(1);
  });

  test('every fix is one runnable command, whichever problem it answers', () => {
    for (const finding of floorProblemFindings(parse('{"agentsMdMaxBytes":"16kb"}')))
      expect(finding.fix.startsWith('x verify')).toBe(true);
  });

  test('a bad typecheckBin names the key, not a steps-shaped example without it', () => {
    const [finding] = floorProblemFindings(parse('{"steps":["unit"],"typecheckBin":""}'));
    expect(finding?.code).toBe('X_CONFIG_INVALID');
    expect(finding?.cause).toContain(TYPECHECK_BIN_FIELD);
    expect(finding?.fix).toContain(TYPECHECK_BIN_FIELD);
    // And it names the fallback, so "drop the key" is an answer with a binary behind it.
    expect(finding?.fix).toContain('tsc');
  });
});

describe('the coverage floor and the step deadlines a repository states', () => {
  test('both are carried beside the steps, and absent means absent', () => {
    const floor = parse(
      '{"steps":["unit"],"coverage":{"lines":95,"funcs":95},"stepTimeoutMs":{"unit":900000}}',
    );
    expect(floor.problems).toEqual([]);
    expect(floor.coverage).toEqual({ lines: 95, funcs: 95, exclude: [] });
    expect(floor.stepTimeoutMs).toEqual({ unit: 900_000 });
    const bare = parse('{"steps":["unit"]}');
    expect(bare.coverage).toBeUndefined();
    expect(bare.stepTimeoutMs).toBeUndefined();
  });

  test('a bad one is a problem whose fix names its own key — and survives missing steps', () => {
    const findings = floorProblemFindings(
      parse('{"coverage":{"lines":"95","funcs":95},"stepTimeoutMs":{"unit":"15m"}}'),
    );
    const fixes = findings.map((finding) => finding.fix);
    expect(findings).toHaveLength(3);
    expect(fixes.filter((fix) => fix.includes('"coverage" in x.verify.json'))).toHaveLength(1);
    expect(fixes.filter((fix) => fix.includes('"stepTimeoutMs" in x.verify.json'))).toHaveLength(1);
    for (const fix of fixes) expect(fix.startsWith('x verify')).toBe(true);
  });

  test('a deadline for a step the gate does not run is refused against the declared list', () => {
    const floor = parseVerifyFloor('{"steps":[],"stepTimeoutMs":{"unit":5,"units":5}}', ['unit']);
    expect(floor.stepTimeoutMs).toEqual({ unit: 5 });
    expect(floor.problems).toEqual(['"stepTimeoutMs" names units, which x verify does not run']);
  });

  test('a vanished suite’s fix is spelled for the entry that raised it', () => {
    expect(vanishedSuiteFinding('unit').fix.startsWith('x verify --json')).toBe(true);
    expect(
      vanishedSuiteFinding('unit', 'bun run verify').fix.startsWith('bun run verify --json'),
    ).toBe(true);
  });
});

describe('rollingSince', () => {
  test('a migration id reads through, and absent is off', () => {
    expect(parse('{"steps":[],"rollingSince":"20261102_x"}').rollingSince).toBe('20261102_x');
    expect(parse('{"steps":[]}').rollingSince).toBeUndefined();
  });

  test('anything else is a problem, whose fix repairs that key', () => {
    for (const bad of ['""', '12', 'null', '[]']) {
      const floor = parse(`{"steps":[],"rollingSince":${bad}}`);
      expect(floor.rollingSince).toBeUndefined();
      expect(floor.problems[0]).toContain('"rollingSince"');
      expect(floorProblemFindings(floor)[0]?.fix).toContain('"rollingSince"');
    }
  });
});

describe('strict: every step runs, or carries a written why', () => {
  test('strict and skip read through, and absent is off', () => {
    const floor = parse('{"steps":["unit"],"strict":true,"skip":{"e2e":"no browser surface"}}');
    expect(floor.strict).toBe(true);
    expect(floor.skip).toEqual({ e2e: 'no browser surface' });
    expect(floor.problems).toEqual([]);
    const off = parse('{"steps":[]}');
    expect(off.strict).toBeUndefined();
    expect(off.skip).toBeUndefined();
  });

  test('a strict floor missing a step fails it without its why, and passes it with one', () => {
    const bare = parse('{"steps":["unit"],"strict":true}');
    const red = judgeUnrun(bare, 'e2e', 'no *.e2e.test.ts file', floorRequires(bare, 'e2e'));
    expect(red.map((finding) => finding.code)).toEqual([STRICT_UNRUN_CODE]);
    expect(red[0]?.cause).toContain('no *.e2e.test.ts file');
    expect(red[0]?.fix).toContain('"skip": { "e2e": "<why>" }');
    const excused = parse('{"steps":["unit"],"strict":true,"skip":{"e2e":"JSON API only"}}');
    expect(judgeUnrun(excused, 'e2e', 'r', false)).toEqual([]);
  });

  // 32.0.0: strict is the default — no floor, and a floor silent on the key, are strict.
  test('strict by default: a missing step is red with no floor or no key', () => {
    for (const floor of [parse('{"steps":[]}'), undefined]) {
      expect(judgeUnrun(floor, 'e2e', 'r', false).map((one) => one.code)).toEqual([
        'X_VERIFY_STRICT_UNRUN',
      ]);
    }
  });

  test('"strict": false is the opt-out: a missing step is never red — the run warns instead', () => {
    expect(judgeUnrun(parse('{"steps":[],"strict":false}'), 'e2e', 'r', false)).toEqual([]);
  });

  test('strict never judges a step the floor requires twice: that is the vanished suite', () => {
    const floor = parse('{"steps":["e2e"],"strict":true}');
    expect(judgeUnrun(floor, 'e2e', 'r', floorRequires(floor, 'e2e'))).toEqual([]);
  });

  test('a strict fix runs verbatim: a shipped command first, the edit behind the #', () => {
    const fix = strictUnrunFinding('live', 'r').fix;
    expect(fix.startsWith('x verify --only live --json')).toBe(true);
    expect(fix).toContain('{ "steps": [], "skip": { "live": "<why>" } }');
    expect(fixProblem(fix)).toBeUndefined();
  });

  test('a bad strict or skip is a problem whose fix names its own key', () => {
    const cases = [
      ['"strict":"yes"', '"strict"'],
      ['"skip":["e2e"]', '"skip"'],
      ['"skip":{"e2e":"  "}', 'no written why'],
      ['"skip":{"nope":"x"}', 'nope'],
      ['"skip":{"unit":"x"}', 'requires'],
    ] as const;
    for (const [body, said] of cases) {
      const floor = parse(`{"steps":["unit"],${body}}`);
      expect(floor.problems.join('\n')).toContain(said);
      const fix = floorProblemFindings(floor)[0]?.fix ?? '';
      expect(fix).toContain(body.startsWith('"strict"') ? '"strict"' : '"skip"');
      expect(fixProblem(fix)).toBeUndefined();
    }
  });
});

describe('guardBaseline: a per-guard count that may only fall', () => {
  test('a count per guard reads through, and absent is none', () => {
    expect(parse('{"steps":[],"guardBaseline":{"no-eval":3}}').guardBaseline).toEqual({
      'no-eval': 3,
    });
    expect(parse('{"steps":[]}').guardBaseline).toBeUndefined();
  });

  test('anything else is a problem, whose fix repairs that key', () => {
    for (const bad of ['[]', '{"no-eval":-1}', '{"no-eval":1.5}', '{"../x":1}']) {
      const floor = parse(`{"steps":[],"guardBaseline":${bad}}`);
      expect(floor.guardBaseline).toBeUndefined();
      expect(floor.problems[0]).toContain('"guardBaseline"');
      expect(floorProblemFindings(floor)[0]?.fix).toContain('"guardBaseline"');
    }
  });
});
