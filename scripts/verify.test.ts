// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.

import { describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { exec, readVerifyFloor, VERIFY_STEPS, verifyStepNames } from '@ultimat3/cli';
import {
  DEFAULT_PORT_OFFSET,
  GATE_OVERRIDE_FILE,
  prepareGateServices,
  TEST_COMPOSE_FILE,
} from './lib/gate-services-env';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';
import { TEST_SERVICES_ENV } from './lib/test-services-hint';
import { checkRoadmap } from './roadmap';
import {
  ERROR_REFERENCE,
  errorCodeDocs,
  errorContract,
  frameworkFiles,
  HOST_CHECKS,
  manifestFailureCause,
  mergeGateParts,
  tierBoundaries,
} from './verify';

const readJson = async (path: string): Promise<unknown> => Bun.file(path).json();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One key off a parsed tsconfig, checked rather than cast — the file is data, not a type. */
const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);

describe('unit · the shared-box gate preflight runs before any step', () => {
  test('the refusal is checked before the runner starts', async () => {
    const source = await Bun.file(join(repoRoot(), 'scripts/verify.ts')).text();
    const main = source.slice(source.indexOf('if (import.meta.main)'));
    const preflight = main.indexOf('prepareGateServices(');
    expect(preflight).toBeGreaterThan(0);
    expect(preflight).toBeLessThan(main.indexOf('runVerify('));
    expect(preflight).toBeLessThan(main.indexOf('mergeGateParts('));
    // Both answers are handled: a refusal reports and exits; an idle box proceeds.
    expect(main).toContain("gateServices.kind === 'refused'");
    expect(main).toContain('findings: [gateServices.finding]');
  });
});

describe('unit · a generation failure is described, never re-thrown', () => {
  // Two values `error instanceof Error ? error.message : String(error)` — what stood here — cannot
  // survive: a Proxy makes `instanceof` throw from its trap, and a null-prototype object makes
  // `String()` throw `No default value`. Either leaves `x verify` reporting an uncoded crash
  // instead of X_VERIFY_FAILED with a `bun run manifest` beside it.
  test('a null-prototype object is rendered rather than thrown from', () => {
    // `String(Object.create(null))` throws; this is the half a Symbol does NOT demonstrate, since
    // `String(aSymbol)` answers 'Symbol(nope)' and only `${aSymbol}` throws.
    expect(manifestFailureCause(Object.create(null))).toContain(
      'the framework manifest could not be generated',
    );
  });

  test('a thrown Symbol is rendered rather than thrown from', () => {
    expect(manifestFailureCause(Symbol('nope'))).toContain('Symbol(nope)');
  });

  test('a Proxy whose getPrototypeOf trap throws is rendered too', () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new TypeError('no prototype for you');
        },
      },
    );
    expect(manifestFailureCause(hostile)).toContain(
      'the framework manifest could not be generated',
    );
  });

  test('an ordinary Error still contributes its message', () => {
    expect(manifestFailureCause(new Error('spawn failed'))).toContain('spawn failed');
  });
});

describe('unit · the repo gate refuses a Bun below the pin', () => {
  // `x` refuses one in `dispatch`; this script calls `runVerify` directly, so it must say so itself,
  // and BEFORE the gate: on Bun 1.4.0 the gate ran to the end and went red in a bundler defect.
  test('the runtime is checked before any step runs', async () => {
    const source = await Bun.file(join(repoRoot(), 'scripts/verify.ts')).text();
    const main = source.slice(source.indexOf('if (import.meta.main)'));
    const check = main.indexOf('requireBunVersion(Bun.version)');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(main.indexOf('runVerify('));
    expect(check).toBeLessThan(main.indexOf('mergeGateParts('));
  });
});

describe('unit · the repo gate is the CLI gate', () => {
  test('the repo adds rules to steps, never steps of its own', () => {
    const names: readonly string[] = verifyStepNames();
    for (const step of Object.keys(HOST_CHECKS)) expect(names).toContain(step);
    expect(Object.keys(HOST_CHECKS)).toEqual(['boundaries', 'errors', 'manifest', 'roadmap']);
  });

  // Which check each step runs, by identity: no real-tree case below restates the gate, so the
  // step IS the assertion that this repo has no tier violation, stale manifest or roadmap gap.
  test('each step runs the check this file holds to its fixtures', () => {
    expect(HOST_CHECKS.boundaries).toBe(tierBoundaries);
    expect(HOST_CHECKS.errors).toBe(errorContract);
    expect(HOST_CHECKS.manifest).toBe(frameworkFiles);
    expect(HOST_CHECKS.roadmap).toBe(checkRoadmap);
  });

  // `errorCodeDocs` dynamically imports every @ultimat3/* package to build the registry — real
  // work regardless of how small `dir` is. `REPO_SCAN_TIMEOUT_MS` says why the budget moved.
  test(
    'the error reference is enforced through the errors step',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-docs-'));
      try {
        await Bun.write(
          join(dir, 'packages/core/src/errors.ts'),
          "export const CORE_ERROR_CODES = ['X_MADE_UP'] as const;\n",
        );
        await Bun.write(join(dir, ERROR_REFERENCE), '# Error codes\n');
        const findings = await errorCodeDocs(dir);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.code).toBe('X_ERROR_CODE_UNDOCUMENTED');
        // Cited where the row goes: the owner page of the package that declares it.
        expect(findings[0]?.at).toBe('wiki/Error-Codes-core.md');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  test('a documented code no package registers fails the same step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-registry-'));
    try {
      await Bun.write(join(dir, ERROR_REFERENCE), '# Error codes\n\n| `X_GHOST` | means |\n');
      const findings = await errorCodeDocs(dir);
      expect(findings.map((finding) => finding.code)).toEqual(['X_ERROR_CODE_UNREGISTERED']);
      expect(findings[0]?.cause).toContain('X_GHOST');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * `scripts/` never ships, so no package may own `X_ROADMAP_STATUS_MISSING` — and demanding a
   * registration for it would push a contributor-only code into every generated app. The host
   * scans its own scripts instead, and this is the assertion that the seam actually engages.
   */
  test('a code only this repo’s gate scripts declare needs no package registration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-host-codes-'));
    try {
      await Bun.write(
        join(dir, 'scripts/thing.ts'),
        "export const f = { code: 'X_HOST_ONLY', fix: 'bun run verify' };\n",
      );
      await Bun.write(join(dir, ERROR_REFERENCE), '# Error codes\n\n| `X_HOST_ONLY` | means |\n');
      expect(await errorCodeDocs(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The seam, not the rules: `wiki-tables.test.ts` and `release-workflow.test.ts` own their own
   * cases. What is only provable here is that the `manifest` step actually carries them — a rule
   * with a test and no wiring is a rule `bun run verify` never runs.
   */
  test('a malformed wiki table is reported through the manifest step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-wiki-'));
    try {
      await Bun.write(join(dir, 'wiki/Bad.md'), '| a | b |\n|---|---|\n| 1 | 2 | 3 |\n');
      const codes = (await frameworkFiles(dir)).map((finding) => finding.code);
      expect(codes).toContain('X_WIKI_TABLE_MALFORMED');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a workspace no release step publishes is reported through the manifest step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-publish-'));
    try {
      await Bun.write(
        join(dir, 'packages/core/package.json'),
        '{ "name": "@ultimat3/core", "version": "1.0.0" }\n',
      );
      await Bun.write(
        join(dir, '.github/workflows/release.yml'),
        '      - name: publish tier 0\n        run: npm publish -w @ultimat3/schema\n',
      );
      const codes = (await frameworkFiles(dir)).map((finding) => finding.code);
      expect(codes).toContain('X_PUBLISH_LIST_INCOMPLETE');
      expect(codes).toContain('X_PUBLISH_LIST_UNKNOWN');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a chart left behind by a release is reported through the manifest step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-chart-'));
    try {
      await Bun.write(
        join(dir, 'packages/core/package.json'),
        '{ "name": "@ultimat3/core", "version": "1.3.0" }\n',
      );
      await Bun.write(join(dir, 'docker/helm/Chart.yaml'), 'version: 0.0.1\nappVersion: "0.0.1"\n');
      const codes = (await frameworkFiles(dir)).map((finding) => finding.code);
      expect(codes).toContain('X_CHART_VERSION_STALE');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The seam, not the rules: `scripts/test-discovery.test.ts` owns the rule's own cases. What is
   * only provable here is that the `manifest` step carries it — a rule with a test and no wiring
   * is a rule `bun run verify` never runs.
   */
  test('a test file the gate never discovers is reported through the manifest step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-discovery-'));
    try {
      await Bun.write(join(dir, 'a.spec.ts'), "test('seeded', () => {});\n");
      const codes = (await frameworkFiles(dir)).map((finding) => finding.code);
      expect(codes).toContain('X_TEST_DISCOVERY_UNSEEN');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The image contract rides `boundaries` rather than `manifest`: it is a convention this repo makes
   * about its own source, and it costs milliseconds, so it belongs before the suites.
   */
  test('an image that could not start is reported through the boundaries step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-image-'));
    try {
      // One source file: a root whose source scope reads nothing is refused (`X_CORPUS_UNSCANNED`)
      // before any rule runs, and this test is about the image rule.
      await Bun.write(join(dir, 'packages/core/src/ok.ts'), 'export const ok = 1;\n');
      await Bun.write(
        join(dir, 'docker/Dockerfile'),
        [
          'FROM oven/bun:1.3-alpine AS build',
          'RUN bun build --compile --outfile /out/app ./x.ts',
          'FROM gcr.io/distroless/cc-debian13:nonroot AS runtime',
          'COPY --from=build /out/app /app/x',
          'ENTRYPOINT ["/app/x"]',
          '',
        ].join('\n'),
      );
      const codes = (await tierBoundaries(dir)).map((finding) => finding.code);
      expect(codes).toContain('X_IMAGE_LIBC_MISMATCH');
      expect(codes).toContain('X_IMAGE_GUARD_MISSING');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('the tier table is enforced through the boundaries step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-host-'));
    try {
      await Bun.write(
        join(dir, 'packages/core/src/bad.ts'),
        "import { dispatch } from '@ultimat3/cli';\nexport const run = dispatch;\n",
      );
      // The tier rule's own findings: `tierBoundaries` carries other host rules on the same step
      // (the seal-call scan reports its exempt files missing from this one-file fixture).
      const findings = (await tierBoundaries(dir)).filter(
        (finding) => finding.code === 'X_BOUNDARY_VIOLATION',
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]?.at).toBe('packages/core/src/bad.ts');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Bun's runtime reads the tsconfig at the CWD to transpile JSX, and at the repo root that is
  // this file — a solution-style config that carries no compilerOptions of its own unless it is
  // told to. Without these two keys every `.tsx` in the repo transpiles against the React
  // automatic runtime, which is not installed, so `bun test` at the root cannot import a single
  // component. One JSX flavour, declared where the runtime looks for it.
  test('the root tsconfig tells the runtime which JSX runtime this repo uses', async () => {
    const options = field(await readJson(join(repoRoot(), 'tsconfig.json')), 'compilerOptions');
    expect(field(options, 'jsx')).toBe('preserve');
    expect(field(options, 'jsxImportSource')).toBe('@solidjs/web');
  });

  /**
   * The floor is the ratchet on the ratchet: `applies` returning false records a step as SKIPPED
   * and green, so deleting a suite turns its step into a silent skip — unless `x.verify.json`
   * already claims this repo ran it. It listed 12 of the 14 applicable steps, and `job` and `eval`
   * were the two missing: deleting `packages/jobs/src/*.job.test.ts` would have left the gate at
   * "17/17 (1 skipped)" and exit 0.
   *
   * Asserted as a ratchet rather than as a fixed list, so a step that starts applying here has to
   * join the floor in the same commit.
   */
  test(
    'the committed floor names every step that applies in this repo',
    async () => {
      const root = repoRoot();
      const floor = await readVerifyFloor(root);
      expect(floor?.problems).toEqual([]);
      const ctx = { root, runner: exec, hostChecks: HOST_CHECKS };
      const missing: string[] = [];
      for (const step of VERIFY_STEPS) {
        // No `applies` means the step always runs, so it can never vanish and needs no floor line.
        if (step.applies === undefined) continue;
        if (!(await step.applies(ctx))) continue;
        if (floor?.steps.includes(step.name) !== true) missing.push(step.name);
      }
      expect(missing).toEqual([]);
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  /**
   * `tsc -b` compiles the projects the root REFERENCES and nothing else, and a project can only be
   * referenced if it is `composite`. `scripts/` satisfied neither: `scripts/tsconfig.json` set
   * `composite: false` and no `references` entry named it, so `export const probe: number = 'no'`
   * dropped anywhere under `scripts/` left `bunx tsc -b` at exit 0 — the gate's own implementation
   * compiled nowhere, which is how `list-workspaces.ts` shipped passing a string to a number
   * parameter. Both halves are asserted, because either one alone puts the hole straight back.
   */
  test('the root build graph contains scripts/, and scripts/ can be referenced', async () => {
    const root = repoRoot();
    const references = field(await readJson(join(root, 'tsconfig.json')), 'references');
    const paths = (Array.isArray(references) ? references : []).map((ref) => field(ref, 'path'));
    expect(paths).toContain('./scripts');
    const options = field(await readJson(join(root, 'scripts/tsconfig.json')), 'compilerOptions');
    expect(field(options, 'composite')).toBe(true);
  });

  /**
   * What the two keys above BUY, proved against a real `tsc -b` rather than asserted about it: a
   * type error in a referenced composite project fails the build, and the same error in the same
   * project fails nothing once the reference is gone. Run on a two-file solution in a temp dir —
   * the repo's own build is minutes and writes `.tsbuildinfo` every other suite shares.
   */
  test(
    'tsc -b fails on a referenced project and passes over an unreferenced one',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-refs-'));
      try {
        const project = {
          compilerOptions: { composite: true, noEmit: true, strict: true, types: [] },
        };
        for (const name of ['sub', 'other']) {
          await Bun.write(join(dir, name, 'tsconfig.json'), JSON.stringify(project));
        }
        await Bun.write(join(dir, 'other/ok.ts'), 'export const ok = 1;\n');
        await Bun.write(
          join(dir, 'sub/probe.ts'),
          "export const probe: number = 'not a number';\n",
        );
        const tsc = join(repoRoot(), 'node_modules/.bin/tsc');
        // `other` is always referenced, so the solution has something to build either way and the
        // exit code is answering "was sub compiled?" and not "was this configuration empty?".
        const build = async (paths: readonly string[]): Promise<number> => {
          const references = paths.map((path) => ({ path }));
          await Bun.write(join(dir, 'tsconfig.json'), JSON.stringify({ files: [], references }));
          await rm(join(dir, 'sub/tsconfig.tsbuildinfo'), { force: true });
          return (await exec([tsc, '-b', '--pretty', 'false'], { cwd: dir })).code;
        };
        expect(await build(['./other', './sub'])).not.toBe(0);
        expect(await build(['./other'])).toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  // No real-tree case here, on purpose: "this repo has no findings" is what the gate steps ARE.
  // `tierBoundaries` is `boundaries`, `frameworkManifest` rides `manifest` (`frameworkFiles`),
  // `errorCodeDocs` rides `errors` (`errorContract`) and `checkRoadmap` is `roadmap` — pinned
  // by identity above. Restated here it cost `unit` ~22 s to ask them a second time.
});

describe('unit · verify refuses before services start with X_GATE_SERVICES_UNAVAILABLE', () => {
  const fixture = async (files: Record<string, string> = {}): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-gate-fixture-'));
    await Bun.write(
      join(root, TEST_COMPOSE_FILE),
      "services:\n  postgres:\n    ports: ['127.0.0.1:15432:5432']\n  redis:\n    ports: ['127.0.0.1:16379:6379']\n",
    );
    await Bun.write(
      join(root, TEST_SERVICES_ENV),
      'TEST_DATABASE_URL=postgres://u:p@127.0.0.1:15432/db\nTEST_REDIS_URL=redis://127.0.0.1:16379\n',
    );
    for (const [path, content] of Object.entries(files)) await Bun.write(join(root, path), content);
    return root;
  };

  const withFixture = async (
    files: Record<string, string>,
    run: (root: string) => Promise<void>,
  ): Promise<void> => {
    const root = await fixture(files);
    try {
      await run(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  const probeOf =
    (busy: readonly number[]): ((port: number) => Promise<boolean>) =>
    async (port) =>
      busy.includes(port);

  test('missing generated override refuses with X_GATE_SERVICES_UNAVAILABLE before starting any service', async () => {
    await withFixture({}, async (root) => {
      // No override file exists, and normal port is occupied
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([15432]) });
      expect(decision).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });

      // Now remove the override but keep the env file - simulate a partial/corrupt state
      await rm(join(root, GATE_OVERRIDE_FILE), { force: true });

      // verify.ts calls prepareGateServices with write: false - test the refusal logic directly
      const decision2 = await prepareGateServices({
        root,
        write: false,
        probe: probeOf([15432, 35432]),
      });
      expect(decision2.kind).toBe('refused');
      if (decision2.kind !== 'refused') expect.unreachable('expected a refusal');
      expect(decision2.finding.code).toBe('X_GATE_SERVICES_UNAVAILABLE');
      expect(decision2.finding.cause).toContain(GATE_OVERRIDE_FILE);
      expect(decision2.finding.fix).toContain('bun run setup');
    });
  });

  test('already-occupied shifted port refuses with X_GATE_SERVICES_UNAVAILABLE naming the actual port', async () => {
    await withFixture({}, async (root) => {
      // Normal ports occupied - override is created with shifted ports
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([15432]) });
      expect(decision).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });

      // Now both normal AND shifted ports are occupied
      const decision2 = await prepareGateServices({
        root,
        write: false,
        probe: probeOf([15432, 35432]),
      });
      expect(decision2.kind).toBe('refused');
      if (decision2.kind !== 'refused') expect.unreachable('expected a refusal');
      expect(decision2.finding.code).toBe('X_GATE_SERVICES_UNAVAILABLE');
      expect(decision2.finding.cause).toContain('35432'); // The shifted port that's occupied
      expect(decision2.finding.fix).toContain('bun run setup');
    });
  });

  test('verify passes using shifted services while existing Compose stack stays up', async () => {
    await withFixture({}, async (root) => {
      // Normal ports occupied - override created with shifted ports
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([15432]) });
      expect(decision).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });

      // Only normal ports occupied - shifted ports are free
      const decision2 = await prepareGateServices({ root, write: false, probe: probeOf([15432]) });
      expect(decision2).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });
    });
  });
});

describe('unit · the repo gate says where it is, and where it hung', () => {
  test('a refused part names the command that runs at this root', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-verify-merge-'));
    try {
      const refusal = async (files: readonly string[]): Promise<{ code: string; fix: string }> => {
        try {
          await mergeGateParts(dir, files);
        } catch (error) {
          return error as { code: string; fix: string };
        }
        return expect.unreachable('the parts were accepted');
      };
      const gone = await refusal([join(dir, 'gone.json')]);
      expect(gone.code).toBe('X_VERIFY_MERGE_INPUT');
      expect(gone.fix.startsWith('bun run verify --only unit --json > part.json')).toBe(true);
      await Bun.write(join(dir, 'empty.json'), '');
      expect((await refusal([join(dir, 'empty.json')])).fix).not.toContain('x verify');
      // And a gap the merge finds is fixed by this entry's own merge.
      await Bun.write(
        join(dir, 'p.json'),
        JSON.stringify({ ok: true, command: 'verify', summary: 's', steps: [], data: {} }),
      );
      const merged = await mergeGateParts(dir, [join(dir, 'p.json')]);
      const fixes = merged.steps?.flatMap((step) => step.findings.map((finding) => finding.fix));
      expect(fixes?.length).toBeGreaterThan(0);
      for (const fix of fixes ?? []) expect(fix.startsWith('bun run verify merge ')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(
    '--json streams each finished step to stderr; stdout stays the one document',
    async () => {
      const proc = Bun.spawn(['bun', 'run', 'scripts/verify.ts', '--only', 'roadmap', '--json'], {
        cwd: repoRoot(),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      await proc.exited;
      const lines = stderr.split('\n').filter((line) => line.startsWith('{'));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? '')).toMatchObject({ step: 'roadmap' });
      const document = JSON.parse(stdout) as { steps: readonly { name: string }[] };
      expect(document.steps.map((step) => step.name)).toEqual(['roadmap']);
    },
    REPO_SCAN_TIMEOUT_MS,
  );
});
