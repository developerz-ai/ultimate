// Single responsibility: one test file as the argument of a `bun test` or `x test --filter` line
// somebody pastes. A path is uncontrolled text in a command position, so what a shell would still
// read in it never travels.

import { isFixShellSafe, renderFixLiteral } from '@ultimat3/core';

/** The placeholder is the cause's own sentence: whoever prints this line names the file there. */
export const FILE_PLACEHOLDER = '<the file the cause names>';

/**
 * Inside double quotes `$`, a backtick and `!` are still live, and `renderFixLiteral` answers double
 * quotes — so a path carrying one becomes the quoted placeholder in the `bun test` command. Any other
 * path stays the JSON literal: an ordinary path, or one with a quote JSON escapes, still runs.
 */
const DOUBLE_QUOTE_LIVE = /[$`!]/;

/**
 * A relative path gets `./`: to `bun test` a bare one is a SUBSTRING filter, so
 * `packages/cli/x.test.ts` also ran `examples/dummy/packages/cli/x.test.ts` under the wrong config.
 */
const anchored = (file: string): string =>
  file.startsWith('/') || file.startsWith('./') || file.startsWith('../') ? file : `./${file}`;

export const rerunArg = (file: string): string =>
  isFixShellSafe(file) || !DOUBLE_QUOTE_LIVE.test(file)
    ? renderFixLiteral(anchored(file), FILE_PLACEHOLDER)
    : `'${FILE_PLACEHOLDER}'`;

/** The same file for `x test --filter`, a part of its path: never anchored, bare where it can be. */
export const filterArg = (file: string): string => {
  if (isFixShellSafe(file)) return file;
  return DOUBLE_QUOTE_LIVE.test(file)
    ? `'${FILE_PLACEHOLDER}'`
    : renderFixLiteral(file, FILE_PLACEHOLDER);
};
