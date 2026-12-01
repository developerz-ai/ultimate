// `linkOnce`: a fixture's link made by a repeat, or by another worker first, is the setup done;
// anything else at the path is refused by name. Each collision is built on disk before the call,
// so no case depends on two processes racing.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory, mkdir, symlink, realpath or recursive remove API.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { DIR_LINK, linkOnce } from './link-fixture';
import { quoteArg } from './shell-quote';

// A space in the root, so every refusal's `fix:` is checked as the line a reader pastes.
const root = mkdtempSync(join(tmpdir(), 'x fixture link-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
/** A fresh target directory and the path a fixture links it at. */
const pair = (): { readonly target: string; readonly path: string } => {
  seq += 1;
  const target = join(root, `target-${String(seq)}`);
  mkdirSync(target);
  return { target, path: join(root, `link-${String(seq)}`) };
};

const refusal = (call: () => void): { code: string; cause: string; fix: string } => {
  try {
    call();
  } catch (error) {
    return error as { code: string; cause: string; fix: string };
  }
  return expect.unreachable('linkOnce accepted a path that holds something else');
};

describe('linkOnce', () => {
  test('is a junction on Windows, where a dir symlink needs Developer Mode', () => {
    expect(DIR_LINK).toBe(process.platform === 'win32' ? 'junction' : 'dir');
  });

  test('makes the link', () => {
    const { target, path } = pair();
    linkOnce(target, path);
    expect(realpathSync(path)).toBe(realpathSync(target));
  });

  test('a repeat over its own link is the setup done', () => {
    const { target, path } = pair();
    linkOnce(target, path);
    linkOnce(target, path);
    expect(realpathSync(path)).toBe(realpathSync(target));
  });

  test('a link another worker made first, to the same target, is the setup done', () => {
    const { target, path } = pair();
    // The other worker's link, made its own way: through an alias, so the stored text differs.
    const alias = join(root, `alias-${String(seq)}`);
    symlinkSync(target, alias, DIR_LINK);
    symlinkSync(alias, path, DIR_LINK);
    linkOnce(target, path);
    expect(realpathSync(path)).toBe(realpathSync(target));
  });

  // A POSIX symlink reads a relative target from its own directory, not the working directory.
  test.skipIf(process.platform === 'win32')(
    'a repeat with a relative target, resolved from the link, is the setup done',
    () => {
      const { target, path } = pair();
      const relative = `target-${String(seq)}`;
      linkOnce(relative, path);
      linkOnce(relative, path);
      expect(realpathSync(path)).toBe(realpathSync(target));
    },
  );

  test('a link to another target is refused, naming both', () => {
    const { target, path } = pair();
    const other = pair().target;
    symlinkSync(other, path, DIR_LINK);
    const error = refusal(() => linkOnce(target, path));
    expect(error.code).toBe('X_INVARIANT');
    expect(error.cause).toContain(path);
    expect(error.cause).toContain(`a link to ${realpathSync(other)}`);
    expect(path).toContain(' ');
    expect(error.fix).toStartWith(`rm -rf ${quoteArg(path)}`);
  });

  test('a real directory or a file is refused, never read as the link', async () => {
    const dir = pair();
    mkdirSync(dir.path);
    expect(refusal(() => linkOnce(dir.target, dir.path)).cause).toEndWith('a directory');
    const file = pair();
    await Bun.write(file.path, 'x');
    expect(refusal(() => linkOnce(file.target, file.path)).cause).toEndWith('a file');
  });

  test('a dangling link is refused', () => {
    const { target, path } = pair();
    symlinkSync(join(root, 'gone'), path, DIR_LINK);
    expect(refusal(() => linkOnce(target, path)).cause).toEndWith('a link that resolves nowhere');
  });

  test('an error that is not EEXIST is thrown as it came', () => {
    const { target } = pair();
    const error = refusal(() => linkOnce(target, join(root, 'no-such-dir', 'link')));
    expect(error.code).toBe('ENOENT');
  });
});
