// Where an error's `docs:` points, held against what the docs site serves. `/errors/<code>/` is a
// page for a FRAMEWORK code (`dummy/docs-site` builds one per manifest code, and refuses a build
// missing one); an app's own or an unregistered code has no page, so it carries no `docs:` at all.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  defineError,
  describeErrorCode,
  errorCodeSnapshot,
  errorDocsUrl,
  hasErrorCode,
  listErrorCodes,
} from '@ultimat3/core';
import { loadErrorCatalog } from '../packages/cli/src/error-catalog';
import { appErrorStatusSnapshot } from '../packages/core/src/error-status-declared';
import { codeRows, readErrorCodePages } from './lib/error-code-pages';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

interface ManifestEntry {
  readonly code: string;
  readonly owner: string;
}

const manifestEntries = async (): Promise<readonly ManifestEntry[]> => {
  const parsed = (await Bun.file(`${repoRoot()}/framework.manifest.json`).json()) as {
    readonly errorCodes: readonly ManifestEntry[];
  };
  return parsed.errorCodes;
};

const manifest = async (): Promise<readonly string[]> =>
  (await manifestEntries()).map((entry) => entry.code);

describe('every framework code links to its docs-site page', () => {
  test('each manifest code that is registered resolves to its per-code URL — none forgot its owner option', async () => {
    await loadErrorCatalog();
    const wrong = (await manifest()).filter(
      (code) => hasErrorCode(code) && describeErrorCode(code).docs !== errorDocsUrl(code),
    );
    expect(wrong).toEqual([]);
  });

  test('the codes that link are codes the site serves, and it serves every manifest code', async () => {
    await loadErrorCatalog();
    const served = new Set(
      (await readErrorCodePages(repoRoot())).flatMap((page) =>
        codeRows(page.text).flatMap((row) => row.codes),
      ),
    );
    const linked = listErrorCodes()
      .filter((entry) => entry.docs === errorDocsUrl(entry.code))
      .map((entry) => entry.code);
    // A link the site cannot serve is a 404 under `docs:`.
    expect(linked.filter((code) => !served.has(code))).toEqual([]);
    // `dummy/docs-site` builds `/errors/<code>/` from these and refuses a build missing one.
    expect((await manifest()).filter((code) => !served.has(code))).toEqual([]);
  });
});

describe('what the site does not serve carries no link', () => {
  test('an app code and an unknown code have no docs', () => {
    // Taken back: a later file of the same process reads every registered code (`manifest.test.ts`).
    const restoreCodes = errorCodeSnapshot();
    const restoreStatus = appErrorStatusSnapshot();
    try {
      defineError({
        code: 'X_APP_DOCS_PROBE',
        title: 'an app probe',
        status: 409,
        cause: 'a probe',
        fix: 'x errors list --json',
      });
      expect(describeErrorCode('X_APP_DOCS_PROBE').docs).toBeUndefined();
      expect(describeErrorCode('X_NOBODY_REGISTERED_THIS_ONE').docs).toBeUndefined();
    } finally {
      restoreCodes();
      restoreStatus();
    }
    expect(hasErrorCode('X_APP_DOCS_PROBE')).toBe(false);
  });
});

// `scripts` and `testing` have no barrel an app loads for its codes; `admin`, `effects` and `ui`
// are Solid JSX, which only a package's own bunfig transform loads — the in-process tests above
// hold them.
const NOT_LOADABLE_ALONE = new Set(['scripts', 'testing', 'admin', 'effects', 'ui']);

/**
 * The codes a package registers from a subpath export and NOT from its barrel, by the subpath that
 * does: an app reaches them only by importing that entry. Listed, never inferred — a barrel that
 * stops registering one of its own codes must read as missing, not as one more subpath code.
 */
const SUBPATH_ONLY: Readonly<Record<string, readonly [owner: string, subpath: string]>> = {
  X_OUTBOUND_TRANSPORT_REDIRECTED: ['core', './outbound'],
  X_TEST_PACE_INVALID: ['core', './test-pace'],
};

/** The file a package's `exports` maps `subpath` to, repo-relative. */
const exportedFile = async (owner: string, subpath: string): Promise<string> => {
  const manifest = (await Bun.file(`${repoRoot()}/packages/${owner}/package.json`).json()) as {
    readonly exports: Readonly<Record<string, string>>;
  };
  const target = manifest.exports[subpath];
  if (target === undefined) expect.unreachable(`@ultimat3/${owner} exports no ${subpath}`);
  return `./packages/${owner}/${target.replace(/^\.\//, '')}`;
};

interface EntryVerdict {
  /** Promised by the barrel and not registered once it loaded. */
  readonly missing: readonly string[];
  /** Listed as subpath-only and registered by the barrel anyway: the list is stale. */
  readonly notSubpathOnly: readonly string[];
  /** Registered, from whichever entry, without its framework docs page. */
  readonly unlinked: readonly string[];
}

describe('a package barrel alone registers its codes as framework-owned', () => {
  // The in-process checks above see whatever the whole test process loaded. A package that
  // registers its codes WITHOUT the owner option, or only from a module its barrel does not
  // import, is green there and unlinked for an app that loads just that package — so each
  // package's barrel is loaded in a process of its own, and every code it promises must be
  // REGISTERED there: filtering by `hasErrorCode` would read a dropped registration as nothing
  // to check.
  test('every code a barrel promises is registered and links, in a fresh process per package', async () => {
    const root = repoRoot();
    const entries = await manifestEntries();
    const owners = [...new Set(entries.map((entry) => entry.owner))].filter(
      (owner) => !NOT_LOADABLE_ALONE.has(owner),
    );
    const script = (
      owner: string,
      codes: readonly string[],
      subpaths: Readonly<Record<string, string>>,
    ): string =>
      `import { describeErrorCode, errorDocsUrl, hasErrorCode } from './packages/core/src/index';
const codes = ${JSON.stringify(codes)};
const subpaths = ${JSON.stringify(subpaths)};
await import('./packages/${owner}/src/index');
const missing = codes.filter((code) => !(code in subpaths) && !hasErrorCode(code));
const notSubpathOnly = Object.keys(subpaths).filter((code) => hasErrorCode(code));
for (const file of new Set(Object.values(subpaths))) await import(file);
const unlinked = codes.filter((code) => !hasErrorCode(code) || describeErrorCode(code).docs !== errorDocsUrl(code));
console.log(JSON.stringify({ missing, notSubpathOnly, unlinked }));`;
    const results = await Promise.all(
      owners.map(async (owner) => {
        const codes = entries.filter((entry) => entry.owner === owner).map((entry) => entry.code);
        const subpaths: Record<string, string> = {};
        for (const [code, [from, subpath]] of Object.entries(SUBPATH_ONLY)) {
          if (from === owner) subpaths[code] = await exportedFile(owner, subpath);
        }
        const child = Bun.spawn(['bun', '-e', script(owner, codes, subpaths)], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [out, code] = [await new Response(child.stdout).text(), await child.exited];
        const failed: EntryVerdict = {
          missing: ['<child failed>'],
          notSubpathOnly: [],
          unlinked: [],
        };
        const verdict =
          code === 0 ? (JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as EntryVerdict) : failed;
        return { owner, ...verdict };
      }),
    );
    expect(
      results.filter(
        (result) =>
          result.missing.length + result.notSubpathOnly.length + result.unlinked.length > 0,
      ),
    ).toEqual([]);
  });

  test('every subpath-only code is a manifest code its owner owns', async () => {
    const owners = new Map((await manifestEntries()).map((entry) => [entry.code, entry.owner]));
    for (const [code, [owner]] of Object.entries(SUBPATH_ONLY))
      expect(owners.get(code)).toBe(owner);
  });
});
