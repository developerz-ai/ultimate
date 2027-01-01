#!/usr/bin/env bun
// The proof that `x upgrade` needs no hands (plan 101, slice 08): for each past release, its own
// `x new` output, set up and committed, hopped to HEAD by this checkout's `x upgrade` — HEAD packed
// and served as if published — and judged by the gate that hop runs. Every file the hop left to a
// human is a finding.
//
//   bun run scripts/upgrade-fixtures.ts [--versions 32.0.0,32.1.0] [--root <checkout>] [--before]
//     [--verify] [--keep] [--stamped] [--json]

// why: Bun has no mkdtemp or recursive remove; a fixture tree is removed once judged unless --keep.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { dirname, join } from 'node:path';
import { renderFixShellArg } from '../packages/core/src/error-render';
import { flagBool, flagList, flagString, parseScriptArgs } from './lib/args';
import { breakingBySection } from './lib/changelog-pairing';
import { loadChangelog } from './lib/changelog-store';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { RELEASE_SUBJECT } from './lib/release-subject';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';
import { strangerEnvAt } from './lib/stranger-env';
import { loopbackEntries, purgeLoopbackEntries } from './upgrade-fixtures-cache';
import type { FixtureRun } from './upgrade-fixtures-findings';
import { fixtureFindings, fixtureLines } from './upgrade-fixtures-findings';
import { nextRelease } from './upgrade-fixtures-packument';
import { packHead } from './upgrade-fixtures-registry';
import { runFixture, scaffoldHead } from './upgrade-fixtures-run';
import { stopFixtureServices } from './upgrade-fixtures-services';

const SCRIPT = 'upgrade-fixtures';

/**
 * The previous major's scaffolds: one hop crosses one major (`X_UPGRADE_HOP_TOO_WIDE`), so each
 * major moves this list (and `upgrade-fixtures.yml`'s matrix) to the one before it. 32.0 is the
 * Solid 2 scaffold, 32.1 the minor fixture after it — each the first patch of its minor.
 */
export const FIXTURE_VERSIONS: readonly string[] = ['32.0.0', '32.1.0'];

const FLAGS = ['versions', 'root', 'before', 'verify', 'keep', 'stamped'];

const badFlag = (cause: string): ScriptError =>
  new ScriptError({
    code: 'X_CLI_BAD_FLAG',
    cause,
    fix: `bun run scripts/upgrade-fixtures.ts --versions ${renderFixShellArg(FIXTURE_VERSIONS.join(','), '<versions>')} --json`,
  });

/** `--versions`, each a plain release; the plan's four when absent. */
export const readVersions = (given: readonly string[]): readonly string[] => {
  if (given.length === 0) return FIXTURE_VERSIONS;
  const bad = given.filter((version) => !/^\d+\.\d+\.\d+$/.test(version));
  if (bad.length > 0)
    throw badFlag(`--versions takes major.minor.patch releases; got ${bad.join(', ')}`);
  return given;
};

/** The version HEAD's packages carry, read off its CLI manifest; undefined when it names none. */
export const headVersionOf = (manifest: unknown): string | undefined =>
  typeof manifest === 'object' &&
  manifest !== null &&
  'version' in manifest &&
  typeof manifest.version === 'string' &&
  /^\d+\.\d+\.\d+$/.test(manifest.version)
    ? manifest.version
    : undefined;

/** Released packages keep their stamped identity. Pending changes need the upcoming version. */
export function fixtureTarget(
  stamped: string,
  breaking: boolean,
  exact: boolean,
  subject: string,
): string {
  const release = RELEASE_SUBJECT.exec(subject)?.[0];
  if (exact || release?.endsWith(` ${stamped}`) === true) return stamped;
  return nextRelease(stamped, breaking) ?? stamped;
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: FLAGS,
    values: ['versions', 'root'],
    refuse: (unknown) =>
      badFlag(`unknown flag(s): ${unknown.map((name) => `--${name}`).join(', ')}`),
  });
  // `--root`: another checkout to pack and hop with — `git archive <rev> | tar -x` plus
  // `bun install` baselines a committed revision while this tree is mid-edit.
  const root = flagString(args, 'root') ?? repoRoot();
  const versions = readVersions(flagList(args, 'versions'));
  const keep = flagBool(args, 'keep');
  const cacheDir = join(repoRoot(), 'node_modules', '.cache', 'upgrade-fixtures');
  const cliManifest = join(root, 'packages', 'cli', 'package.json');
  const headVersion = headVersionOf(
    (await Bun.file(cliManifest).exists()) ? await Bun.file(cliManifest).json() : undefined,
  );
  if (headVersion === undefined) {
    report(
      {
        ok: false,
        script: SCRIPT,
        summary: `${root} holds no packages/cli/package.json with a release version to hop to`,
        findings: [
          {
            code: 'X_UPGRADE_FIXTURE_UNBUILT',
            cause: `${cliManifest} is missing or names no major.minor.patch version`,
            fix: 'bun run scripts/upgrade-fixtures.ts --json   # from this checkout, or --root <a checkout>',
            at: cliManifest,
          },
        ],
      },
      args.json,
    );
  }
  // HEAD as the release that will ship it: codemods are registered `since` that version, and a hop
  // to the stamped one would skip them all. `headVersionOf` admitted a release, so this is one too.
  const unreleased = breakingBySection(await loadChangelog(root)).get('unreleased') ?? [];
  const target = fixtureTarget(
    headVersion,
    unreleased.length > 0,
    flagBool(args, 'stamped'),
    Bun.env['FIXTURE_RELEASE_SUBJECT'] ?? '',
  );
  // The fixtures run code this checkout did not write: an allowlisted env, a throwaway home.
  const env = strangerEnvAt(root);
  const installCache = env['BUN_INSTALL_CACHE_DIR'];
  // Taken before the first server starts: the entries this run's servers add are the ones it removes.
  const before = new Set(installCache === undefined ? [] : loopbackEntries(installCache));
  // One pack directory per run, so two runs never pack over each other's tarballs.
  const packDir = mkdtempSync(join(tmpdir(), 'upgrade-fixtures-pack-'));
  const runs: FixtureRun[] = [];
  let packFindings: readonly Finding[] = [];
  try {
    const head = await packHead(root, packDir, target);
    packFindings = head.findings;
    const { packed } = head;
    const headScaffold = packFindings.length === 0 ? await scaffoldHead(root, env) : undefined;
    for (const version of packFindings.length === 0 ? versions : []) {
      const one = await runFixture({
        root,
        version,
        head: target,
        packed,
        cacheDir,
        env,
        before: flagBool(args, 'before'),
        verify: flagBool(args, 'verify'),
        headScaffold,
      });
      runs.push(one);
      if (!keep) {
        const left = await stopFixtureServices(one.dir, env);
        if (left !== undefined) console.error(left);
        rmSync(dirname(one.dir), { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(packDir, { recursive: true, force: true });
    if (installCache !== undefined) purgeLoopbackEntries(installCache, before);
  }
  const findings: Finding[] = [...packFindings, ...runs.flatMap(fixtureFindings)];
  const green = runs.filter((one) => fixtureFindings(one).length === 0).length;
  report(
    {
      ok: findings.length === 0 && runs.length === versions.length,
      script: SCRIPT,
      summary: `${String(green)} of ${String(versions.length)} fixture(s) reach ${target} (HEAD, stamped ${headVersion}) with no hand edit`,
      findings,
      lines: runs.flatMap(fixtureLines),
      data: { head: target, stamped: headVersion, kept: keep, fixtures: runs },
    },
    args.json,
  );
}
