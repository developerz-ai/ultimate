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

interface Manifest {
  readonly errorCodes: readonly { readonly code: string }[];
}

const manifest = async (): Promise<readonly string[]> => {
  const parsed = (await Bun.file(`${repoRoot()}/framework.manifest.json`).json()) as Manifest;
  return parsed.errorCodes.map((entry) => entry.code);
};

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
