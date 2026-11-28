// Where an error's `docs:` points, held against what the docs site serves. `/errors/<code>/` is a
// page for a FRAMEWORK code (`dummy/docs-site` builds one per manifest code, and refuses a build
// missing one); an app's own or an unregistered code has no page, so it carries no `docs:` at all.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  defineError,
  describeErrorCode,
  errorDocsUrl,
  hasErrorCode,
  listErrorCodes,
} from '@ultimat3/core';
import { loadErrorCatalog } from '../packages/cli/src/error-catalog';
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
    defineError({
      code: 'X_APP_DOCS_PROBE',
      title: 'an app probe',
      status: 409,
      cause: 'a probe',
      fix: 'x errors list --json',
    });
    expect(describeErrorCode('X_APP_DOCS_PROBE').docs).toBeUndefined();
    expect(describeErrorCode('X_NOBODY_REGISTERED_THIS_ONE').docs).toBeUndefined();
  });
});

// `scripts` and `testing` have no barrel an app loads for its codes; `admin`, `effects` and `ui`
// are Solid JSX, which only a package's own bunfig transform loads — the in-process tests above
// hold them.
const NOT_LOADABLE_ALONE = new Set(['scripts', 'testing', 'admin', 'effects', 'ui']);

describe('a package barrel alone registers its codes as framework-owned', () => {
  // The in-process checks above see whatever the whole test process loaded. A package that
  // registers its codes WITHOUT the owner option, or only from a module its barrel does not
  // import, is green there and unlinked for an app that loads just that package — so each
  // package's barrel is loaded in a process of its own.
  test('every code a barrel registers links, in a fresh process per package', async () => {
    const root = repoRoot();
    const owners = [...new Set((await manifestEntries()).map((entry) => entry.owner))].filter(
      (owner) => !NOT_LOADABLE_ALONE.has(owner),
    );
    const script = (owner: string, codes: readonly string[]): string =>
      `import { describeErrorCode, errorDocsUrl, hasErrorCode } from './packages/core/src/index';
await import('./packages/${owner}/src/index');
const bad = ${JSON.stringify(codes)}.filter((code) => hasErrorCode(code) && describeErrorCode(code).docs !== errorDocsUrl(code));
console.log(JSON.stringify(bad));`;
    const results = await Promise.all(
      owners.map(async (owner) => {
        const codes = (await manifestEntries())
          .filter((entry) => entry.owner === owner)
          .map((entry) => entry.code);
        const child = Bun.spawn(['bun', '-e', script(owner, codes)], {
          cwd: root,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [out, code] = [await new Response(child.stdout).text(), await child.exited];
        return {
          owner,
          code,
          bad:
            code === 0
              ? (JSON.parse(out.trim().split('\n').at(-1) ?? '[]') as string[])
              : ['<child failed>'],
        };
      }),
    );
    expect(results.filter((result) => result.bad.length > 0)).toEqual([]);
  });
});
