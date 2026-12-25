// An import of an `@ultimat3/…` package that does not exist. The scope is the framework's own, so a
// name it does not hold is a misspelling, and `bun add` of it a 404. Loaded only when a load has
// already failed (`app-load.ts`).

// why: Bun ships no path API; the finding names its file from the app root.
import { resolve } from 'node:path';
import { nearestName, stripComments } from '@ultimat3/core';
import { installablePackage } from './app-load-unresolved';
import { commentSafe } from './comment-safe';
import { CATALOG_PACKAGES } from './error-catalog';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';

const SCOPE = '@ultimat3/';
export const FRAMEWORK_PACKAGES: readonly string[] = [...CATALOG_PACKAGES, '@ultimat3/cli'];

/** The line of `file` that imports `specifier`, never a comment's: the first one, when none spells it. */
async function importLine(file: string, specifier: string): Promise<number> {
  const text = stripComments(
    await Bun.file(file)
      .text()
      .catch(() => ''),
  );
  const at = text.split('\n').findIndex((line) => /['"]([^'"]+)['"]/.exec(line)?.[1] === specifier);
  return Math.max(at, 0) + 1;
}

/** `finding` told as the misspelling it is; as it stands for a package that exists. */
export async function misspeltPackage(
  finding: Finding,
  specifier: string,
  root: string,
): Promise<Finding> {
  const pkg = installablePackage(specifier);
  const file = finding.at;
  if (file === undefined || pkg?.startsWith(SCOPE) !== true || FRAMEWORK_PACKAGES.includes(pkg))
    return finding;
  const name = pkg.slice(SCOPE.length);
  const near = nearestName(
    name,
    FRAMEWORK_PACKAGES.map((real) => real.slice(SCOPE.length)),
  );
  const told = {
    ...finding,
    cause: `${file} imports ${pkg}, and the framework has no such package`,
  };
  if (near === undefined) {
    return {
      ...told,
      fix: `x docs ${quoteArg(name)}   # names the package to import in ${commentSafe(file)}`,
    };
  }
  const line = await importLine(resolve(root, file), specifier);
  return {
    ...told,
    fix: `edit ${commentSafe(file)}:${String(line)} — import from '${SCOPE}${near}'; then: x manifest --json`,
    at: `${file}:${String(line)}`,
  };
}
