// Single responsibility: the Bun series is pinned in one place per site, and every site must name
// the same one. Prose in `.github/actions/setup/action.yml` said so and could not enforce it, which
// is how CI sat on 1.3 while every dev box ran 1.4 — a green local `bun run verify` that was not
// evidence of a green CI, and one PR merged red on a bundling difference between the two series.
//
// The tracked apps' own Dockerfiles are sites too, and were outside this test until 2026-08-22:
// six `FROM oven/bun:1.3-alpine` lines, `dummy/social-media-clone/docker/Dockerfile.monorepo`
// among them — the image `.github/workflows/deploy-social-demo.yml` builds on every push to main.
// A series nothing in CI exercises, installing a lockfile written by 1.4 under `--frozen-lockfile`.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { planNewApp } from '@ultimat3/cli';
import { APP_ROOTS } from './boundaries';
import { expr } from './lib/ci-workflow-read';

const ROOT = join(import.meta.dir, '..');

/** `1.4.x` / `1.4-slim` / `1.4-alpine` all reduce to the series `1.4`. */
const SERIES = /^(\d+\.\d+)/;

const seriesOf = (raw: string): string => {
  const found = SERIES.exec(raw);
  expect(found, `no MAJOR.MINOR series in ${JSON.stringify(raw)}`).not.toBeNull();
  return found?.[1] ?? '';
};

const slurp = async (relative: string): Promise<string> => Bun.file(join(ROOT, relative)).text();

/** Every `bun-version:` value in a workflow or composite action. */
const workflowPins = (yaml: string): string[] =>
  [...yaml.matchAll(/^\s*bun-version:\s*'([^']+)'/gm)].map((match) => match[1] ?? '');

/**
 * Every `FROM oven/bun:<tag>` — anchored, so the historical tags in comments are not pins. The
 * `@sha256:` digest beside the tag is what builds; the tag is the series this file compares.
 */
const imagePins = (dockerfile: string): string[] =>
  [...dockerfile.matchAll(/^FROM oven\/bun:([^\s@]+)/gm)].map((match) => match[1] ?? '');

/**
 * The exact tag a Dockerfile says its digest was read from — "The digest is `oven/bun:1.4.2-slim`'s".
 * The tag on the `FROM` line names only the series, and a digest cannot be read back offline, so
 * the recorded tag is the one place an image site states the patch it builds on.
 */
const recordedDigestTags = (dockerfile: string): { patch: string; variant: string }[] =>
  // `\\?`: the scaffold's Dockerfile is read as the template literal it is written in.
  [...dockerfile.matchAll(/digest is \\?`oven\/bun:(\d+\.\d+\.\d+)-(slim|alpine)\\?`/g)].map(
    (match) => ({
      patch: match[1] ?? '',
      variant: match[2] ?? '',
    }),
  );

/** Every external `FROM` image (a stage name is not one) that carries no `@sha256:` digest. */
const unpinnedBases = (dockerfile: string): string[] => {
  const stages = [...dockerfile.matchAll(/^FROM\s+(?:--\S+\s+)*\S+\s+AS\s+(\S+)/gim)].map((match) =>
    (match[1] ?? '').toLowerCase(),
  );
  return [...dockerfile.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)/gim)]
    .map((match) => match[1] ?? '')
    .filter((image) => !stages.includes(image.toLowerCase()))
    .filter((image) => !/@sha256:[0-9a-f]{64}$/.test(image));
};

/**
 * Every Dockerfile the tracked apps ship, DERIVED from `APP_ROOTS` rather than restated: a new
 * application root added to that constant would otherwise leave its images' Bun pin unchecked, with
 * nothing red — the same class of hole this whole file exists for. `Dockerfile*` also matches the
 * `.dockerignore` beside each one, which carries no `FROM` and would read as a site with no pin.
 */
const APP_DOCKERFILES = `${APP_ROOTS}/*/docker/Dockerfile*`;

const appDockerfiles = (): readonly string[] =>
  [...new Bun.Glob(APP_DOCKERFILES).scanSync({ cwd: ROOT })]
    .filter((path) => !path.endsWith('.dockerignore'))
    .sort();

/** `scripts/setup.ts`'s contributor floor, read as source rather than imported: the module installs. */
const requiredBun = (source: string): string => {
  const found = /const REQUIRED_BUN = '(\d+)\.(\d+)\.(\d+)';/.exec(source);
  expect(found, 'REQUIRED_BUN not found in scripts/setup.ts').not.toBeNull();
  return `${found?.[1]}.${found?.[2]}.${found?.[3]}`;
};

/**
 * The floor the SHIPPED `x` enforces (`packages/cli/src/app-root.ts`). Outside this test until
 * 2026-08-27, and it had drifted a whole minor below every other pin: `1.3.0`, while `x test`
 * emitted `bun test --isolate`, a flag Bun added in 1.3.13. A user on a runtime the CLI declared
 * supported got an unknown-flag failure and an `x doctor` that called the runtime fine.
 */
const cliFloor = (source: string): string => {
  const found = /export const REQUIRED_BUN = '(\d+)\.(\d+)\.(\d+)';/.exec(source);
  expect(found, 'REQUIRED_BUN not found in packages/cli/src/app-root.ts').not.toBeNull();
  return `${found?.[1]}.${found?.[2]}.${found?.[3]}`;
};

/**
 * The floor NPM enforces on anyone installing an `@ultimat3/*` package. The widest site of all and
 * the last one anybody edits — 42 manifests, each free to disagree in silence, because a workspace
 * install never reads its own `engines`. Derived by glob so a new package is covered by existing.
 */
const enginesFloors = async (): Promise<Record<string, string>> => {
  const found: Record<string, string> = {};
  // The ROOT manifest is a site too and lives under none of the workspace roots — it was the one
  // the first draft of this glob missed, which is the same shape of hole as the whole file.
  for (const path of [
    'package.json',
    ...new Bun.Glob('{packages,examples,dummy}/**/package.json').scanSync({ cwd: ROOT }),
  ].sort()) {
    if (path.includes('node_modules')) continue;
    const manifest = (await Bun.file(join(ROOT, path)).json()) as {
      engines?: { bun?: string };
    };
    const declared = manifest.engines?.bun;
    if (declared !== undefined) found[path] = declared.replace(/^[^\d]*/, '');
  }
  return found;
};

/**
 * The floor the SCAFFOLD EMITS — `engines.bun` in the `package.json` that `x new` writes, and the
 * one site of all of them that ships to a stranger's machine. It was checked by NOTHING until
 * 2026-09-11: `enginesFloors` globs manifests that exist ON DISK, and this manifest is a template
 * literal (`packages/cli/src/templates/scaffold-repo.ts`) until the moment a user runs the
 * generator. It had drifted a whole minor below the `x` it hands the app — `>=1.3.0` against a CLI
 * that refuses anything under 1.4.0 — so `bin/setup`'s first line installed, and its second died.
 *
 * Read off the EMITTED file rather than off a constant in the template's source, deliberately: a
 * symbol match asserts only that a name is present, and the thing that reaches the user is the
 * bytes. Whatever `scaffold-repo.ts` spells the floor as, this reads what it produced.
 */
const scaffoldEnginesFloor = (): string => {
  // `GeneratedFile.contents` is text OR bytes — an asset is bytes — so the manifest being text is
  // part of what is asserted here, not an assumption cast away.
  const emitted = planNewApp({ name: 'bun-pin', example: false }).find(
    (file) => file.path === 'package.json',
  )?.contents;
  expect(typeof emitted, 'x new writes no root package.json as text').toBe('string');
  const declared = (
    JSON.parse(typeof emitted === 'string' ? emitted : '{}') as { engines?: { bun?: string } }
  ).engines?.bun;
  expect(declared, "the scaffold's root package.json declares no engines.bun").toBeDefined();
  return (declared ?? '').replace(/^[^\d]*/, '');
};

/**
 * `@types/bun` is a pin site, `As of 2026-08-27`, and it was the one nobody counted — a `^1.4.0`
 * caret where every other Bun pin in the repository names an exact series. It decides which Bun API
 * surface `bun run typecheck` believes in, so a range here is the same defect as a range on the
 * runtime, one layer up: the step whose whole job is catching a call the runtime cannot answer,
 * type-checking against a Bun nobody has pinned. Found while trialling the 1.3 series, where the
 * caret held the types a whole minor ahead of the runtime under test.
 *
 * Exact, not a range, for the reason the pinning rule already gives: a range is a silent upgrade.
 */
const typesFloor = async (): Promise<string> => {
  const manifest = (await Bun.file(join(ROOT, 'package.json')).json()) as {
    devDependencies?: Record<string, string>;
  };
  const declared = manifest.devDependencies?.['@types/bun'];
  expect(declared, '@types/bun is not declared in the root manifest').toBeDefined();
  expect(declared, '@types/bun must be pinned exactly — a range re-opens the skew').toMatch(
    /^\d+\.\d+\.\d+$/,
  );
  return declared ?? '';
};

describe('the Bun series is pinned once, in agreement', () => {
  test('CI, the release job, both images and the contributor floor name one series', async () => {
    const setupAction = await slurp('.github/actions/setup/action.yml');
    const release = await slurp('.github/workflows/release.yml');
    const frameworkImage = await slurp('docker/Dockerfile');
    const appImage = await slurp('packages/cli/src/templates/scaffold-container.ts');
    const setupScript = await slurp('scripts/setup.ts');
    const cliSeries = seriesOf(cliFloor(await slurp('packages/cli/src/app-root.ts')));
    const scaffoldEngines = seriesOf(scaffoldEnginesFloor());
    const typesSeries = seriesOf(await typesFloor());
    const engines = Object.fromEntries(
      Object.entries(await enginesFloors()).map(([path, floor]) => [path, seriesOf(floor)]),
    );
    // A glob matching nothing would agree with every other pin.
    expect(Object.keys(engines).length).toBeGreaterThanOrEqual(42);

    const ciPins = workflowPins(setupAction);
    const releasePins = workflowPins(release);
    const frameworkTags = imagePins(frameworkImage);
    const appTags = imagePins(appImage);

    // Each site must actually HAVE a pin — an empty list would otherwise agree with everything.
    expect(ciPins).toHaveLength(1);
    // Two jobs pin Bun (`publish`, and `npm-scaffold` after it): at least one, and every one the same.
    expect(releasePins.length).toBeGreaterThanOrEqual(1);
    expect(
      new Set(releasePins).size,
      `release.yml pins Bun twice, differently: ${releasePins.join(', ')}`,
    ).toBe(1);
    expect(frameworkTags).toHaveLength(3);
    expect(appTags).toHaveLength(2);

    const tracked: Record<string, readonly string[]> = {};
    for (const path of appDockerfiles()) tracked[path] = imagePins(await slurp(path)).map(seriesOf);
    // Three Dockerfiles across the two apps, and a glob matching none would agree with everything.
    expect(Object.keys(tracked).length).toBeGreaterThanOrEqual(3);
    for (const [path, series] of Object.entries(tracked)) {
      expect(series.length, `${path} pins no oven/bun image`).toBeGreaterThan(0);
    }

    const found = {
      ci: seriesOf(ciPins[0] ?? ''),
      release: seriesOf(releasePins[0] ?? ''),
      frameworkImage: frameworkTags.map(seriesOf),
      appImage: appTags.map(seriesOf),
      trackedApps: tracked,
      contributorFloor: seriesOf(requiredBun(setupScript)),
      cliFloor: cliSeries,
      // The app `x new` writes must accept the `x` it is handed: the generated floor is the CLI's
      // floor, not a floor of its own, and a scaffold below it is an app whose own `bin/setup`
      // cannot run.
      scaffoldEngines,
      typesSeries,
      engines,
    };

    const every = [
      found.ci,
      found.release,
      ...found.frameworkImage,
      ...found.appImage,
      ...Object.values(tracked).flat(),
      found.contributorFloor,
      found.cliFloor,
      found.scaffoldEngines,
      found.typesSeries,
      ...Object.values(engines),
    ];
    expect(
      new Set(every).size,
      `the Bun series disagrees across pins: ${JSON.stringify(found)}`,
    ).toBe(1);
  });

  // The series test above passes with CI on 1.4.0, `@types/bun` at 1.4.1 and both images on a
  // 1.4.2 digest — the exact state of `main` on 2026-10-04, when the images had been building on a
  // patch CI never ran. A pin names the patch somebody measured (`.github/actions/setup/action.yml`),
  // so every site that CAN name a patch must name that one: the floors because a floor is a claim
  // about a runtime somebody tested, the types because they decide which API surface typecheck
  // believes in, and each image by recording which exact tag its digest was read from.
  test('every site that names a patch names the one CI runs', async () => {
    const ci = workflowPins(await slurp('.github/actions/setup/action.yml'))[0] ?? '';
    expect(ci, 'the CI pin must name the measured patch, not a series').toMatch(/^\d+\.\d+\.\d+$/);

    const patches: Record<string, string> = {
      release: workflowPins(await slurp('.github/workflows/release.yml'))[0] ?? '',
      contributorFloor: requiredBun(await slurp('scripts/setup.ts')),
      cliFloor: cliFloor(await slurp('packages/cli/src/app-root.ts')),
      scaffoldEngines: scaffoldEnginesFloor(),
      types: await typesFloor(),
      // The file a toolchain manager reads. `engines.bun` is a RANGE, and mise resolves no Bun from
      // it: a box with mise but no `.bun-version` ran this gate on whatever Bun it carried, 1.4.0
      // among them, and went red in `browser-barrel.test.ts` over oven-sh/bun#40578 (2026-10-18).
      // mise reads this file only because `mise.toml` enables it
      // (`idiomatic_version_file_enable_tools`, off by default since mise 2025.10) — held by
      // `scripts/node-pin.test.ts`.
      toolchainFile: (await slurp('.bun-version')).trim(),
    };
    for (const [path, floor] of Object.entries(await enginesFloors())) patches[path] = floor;
    for (const [image, path] of [
      ['frameworkImage', 'docker/Dockerfile'],
      ['appImage', 'packages/cli/src/templates/scaffold-container.ts'],
    ] as const) {
      const source = await slurp(path);
      const recorded = recordedDigestTags(source);
      expect(recorded, `${path} must record the one exact tag its digest is`).toHaveLength(1);
      const variants = new Set(imagePins(source).map((tag) => tag.replace(SERIES, '')));
      expect([...variants], `${path} FROMs disagree on the image variant`).toEqual([
        `-${recorded[0]?.variant ?? ''}`,
      ]);
      patches[image] = recorded[0]?.patch ?? '';
    }

    const disagreeing = Object.fromEntries(
      Object.entries(patches).filter(([, patch]) => patch !== ci),
    );
    expect(disagreeing, `every patch-naming site must name CI's ${ci}`).toEqual({});
  });

  // A series (`1.4.x`) or an exact patch (`1.4.0`); never `latest`, never a bare major. The exact
  // form joined on 2026-09-05: `1.4.x` admitted Bun 1.4.2 the morning it was published, and its
  // bundler retains more of a re-export barrel than 1.4.0's — `scripts/ui-barrel-bytes.test.ts`
  // fails on `main` under it with nothing changed. A patch that changes what ships to a browser is
  // a change this repository measures, so the pin may name the patch somebody measured.
  test('the pins are a series or an exact patch, never `latest` — nothing lands unannounced', async () => {
    const setupAction = await slurp('.github/actions/setup/action.yml');
    const release = await slurp('.github/workflows/release.yml');

    for (const pin of [...workflowPins(setupAction), ...workflowPins(release)]) {
      expect(pin).toMatch(/^\d+\.\d+\.(?:x|\d+)$/);
    }
  });

  test('every `oven/bun` image tag carries an explicit series, never `latest`', async () => {
    const frameworkImage = await slurp('docker/Dockerfile');
    const appImage = await slurp('packages/cli/src/templates/scaffold-container.ts');
    const tracked: string[] = [];
    for (const path of appDockerfiles()) tracked.push(...imagePins(await slurp(path)));

    for (const tag of [...imagePins(frameworkImage), ...imagePins(appImage), ...tracked]) {
      expect(tag).toMatch(/^\d+\.\d+-(slim|alpine)$/);
    }
  });

  // A tag is a pointer its publisher can move: the same commit built twice could run on two
  // different bases, and a moved tag reaches the image before any check here sees it. Dependabot's
  // docker ecosystem (.github/dependabot.yml) moves the digest with the tag, so the pin does not rot.
  test('every base image is pinned by digest, in every Dockerfile this test reads', async () => {
    const files = ['docker/Dockerfile', ...appDockerfiles()];
    const unpinned: string[] = [];
    for (const path of files) {
      for (const image of unpinnedBases(await slurp(path))) unpinned.push(`${path}: ${image}`);
    }
    const scaffold = await slurp('packages/cli/src/templates/scaffold-container.ts');
    for (const image of unpinnedBases(scaffold))
      unpinned.push(`x new → docker/Dockerfile: ${image}`);
    expect(unpinned).toEqual([]);
  });

  test('the image the demo DEPLOYS is one of the files this test reads', () => {
    // `.github/workflows/deploy-social-demo.yml` builds this file on every push to main, and it
    // was the furthest thing from CI's reach: nothing exercised the series it names.
    expect(appDockerfiles()).toContain('dummy/social-media-clone/docker/Dockerfile.monorepo');
  });
});

/**
 * The files whose setup-bun may spell the patch: the composite every CI job starts with — the
 * measured pin the patch test above reads — and the two jobs whose output ships (release.yml
 * publishes, deploy-social-demo.yml builds the demo's image). Every other job names no Bun of its
 * own: it reads `.bun-version` (`bun-version-file:`), so a bump cannot leave it behind — the docs
 * site built on 1.4.4 after a bump would have passed every assertion above (#1403).
 */
const LITERAL_PIN_SITES = new Set([
  '.github/actions/setup/action.yml',
  '.github/workflows/release.yml',
  '.github/workflows/deploy-social-demo.yml',
]);
/**
 * The one expression each of these files may hand on, never any other: compat.yml runs a matrix of
 * Bun versions by design, ci.yml's `changes` job hands on `.bun-version`'s (what its `bun` step
 * reads, `ci-workflow-shape-critical-path.test.ts`), and the `bun` composite installs what it is given.
 */
const EXPRESSION_PIN_SITES: Readonly<Record<string, string>> = {
  '.github/workflows/compat.yml': expr('steps.bun.outputs.version'),
  '.github/workflows/ci.yml': expr('steps.bun.outputs.version'),
  '.github/actions/bun/action.yml': expr('inputs.bun-version'),
};

const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/**
 * The `with` mapping of each step that installs Bun, in a workflow's jobs or a composite's `runs`:
 * `oven-sh/setup-bun` itself, or the `bun` composite around it.
 */
const setupBunSteps = (document: unknown): Readonly<Record<string, unknown>>[] => {
  const doc = record(document);
  return [
    record(doc['runs'])['steps'],
    ...Object.values(record(doc['jobs'])).map((job) => record(job)['steps']),
  ]
    .flatMap((steps) => listOf(steps).map(record))
    .filter((step) =>
      /^(?:oven-sh\/setup-bun@|\.\/\.github\/actions\/bun$)/.test(String(step['uses'])),
    )
    .map((step) => record(step['with']));
};

/** What one setup-bun step pins, or why it is wrong; `ok` is the only passing verdict. */
const setupBunVerdict = (
  path: string,
  given: Readonly<Record<string, unknown>>,
  toolchain: string,
): string => {
  const file = given['bun-version-file'];
  const version = given['bun-version'];
  if (file !== undefined) {
    return file === '.bun-version' && version === undefined ? 'ok' : `reads ${String(file)}`;
  }
  if (typeof version !== 'string') return 'names no Bun: setup-bun installs `latest`';
  if (version.includes('${{'))
    return EXPRESSION_PIN_SITES[path] === version ? 'ok' : `hands on ${version}`;
  if (!LITERAL_PIN_SITES.has(path)) return `hard-codes ${version}: read .bun-version`;
  return version === toolchain ? 'ok' : `hard-codes ${version}, .bun-version says ${toolchain}`;
};

describe('every setup-bun in .github reads .bun-version or names its patch', () => {
  test('a job outside the literal sites hard-codes no Bun, and a literal site agrees', async () => {
    const toolchain = (await slurp('.bun-version')).trim();
    const wrong: Record<string, string> = {};
    let steps = 0;
    for (const pattern of [
      '.github/workflows/*.{yml,yaml}',
      '.github/actions/*/action.{yml,yaml}',
    ]) {
      for (const path of new Bun.Glob(pattern).scanSync({ cwd: ROOT, dot: true })) {
        setupBunSteps(Bun.YAML.parse(await slurp(path))).forEach((given, at) => {
          steps += 1;
          const verdict = setupBunVerdict(path, given, toolchain);
          if (verdict !== 'ok') wrong[`${path} step ${at}`] = verdict;
        });
      }
    }
    // A glob matching nothing would pass with nothing checked: twelve steps across ten files today.
    expect(steps).toBeGreaterThanOrEqual(12);
    expect(setupBunVerdict('.github/workflows/x.yml', { 'bun-version': '1.4.4' }, '1.4.4')).toBe(
      'hard-codes 1.4.4: read .bun-version',
    );
    expect(
      setupBunVerdict('.github/workflows/ci.yml', { 'bun-version': expr('matrix.bun') }, '1.4.4'),
    ).toBe(`hands on ${expr('matrix.bun')}`);
    expect(wrong).toEqual({});
  });
});

/**
 * Every Bun floor a reader's page states: `Bun | >= 1.3`, `Bun ≥ 1.4.0`, `older than the required 1.4.0`,
 * `Bun 1.3 is the floor`, `the Bun 1.3 floor`. Three pages named three floors at once (2026-11-02)
 * while `engines.bun` said a fourth. `wiki/Upgrading.md` is history by design — each section
 * names the floor of its own release — and is not read.
 */
const statedFloors = (text: string): string[] =>
  [
    ...text.matchAll(/\bBun\b[\s|*]*(?:>=|≥)\s*(\d+\.\d+(?:\.\d+)?)/g),
    ...text.matchAll(/\bolder than the required (?:>=|≥)?\s*(\d+\.\d+(?:\.\d+)?)/g),
    ...text.matchAll(/\bBun (\d+\.\d+(?:\.\d+)?) (?:is the )?floor\b/g),
  ].map((match) => match[1] ?? '');

describe('the Bun floor a reader is told is the one engines.bun declares', () => {
  test('README.md and every wiki page but Upgrading state engines.bun, or no floor at all', async () => {
    const floor = (
      (await Bun.file(join(ROOT, 'package.json')).json()) as {
        engines: { bun: string };
      }
    ).engines.bun.replace(/^[^\d]*/, '');
    const pages = [
      'README.md',
      ...[...new Bun.Glob('wiki/*.md').scanSync({ cwd: ROOT })].filter(
        (path) => path !== 'wiki/Upgrading.md',
      ),
    ].sort();
    const wrong: string[] = [];
    for (const path of pages) {
      for (const stated of statedFloors(await slurp(path))) {
        if (stated !== floor) wrong.push(`${path}: ${stated}`);
      }
    }
    expect(statedFloors('| Bun | **>= 1.3** |')).toEqual(['1.3']);
    expect(wrong).toEqual([]);
  });
});
