// `docs/changelog/unreleased.md`: which lines are refused, which notes are still pending after a
// release, and what git's union merge of two real branches leaves for the release to fold.

import { afterAll, describe, expect, test } from 'bun:test';
import { TEMP_TREE_GIT_ENV, tempTrees } from '../../packages/testing/src/temp-tree';
import { UNRELEASED_PATH } from './changelog-format';
import {
  EMPTY_UNRELEASED,
  pendingBody,
  pendingFindings,
  shippedBullets,
  stillPending,
} from './changelog-pending';
import { repoRoot, run } from './run';

const body = (text: string): string => pendingBody(text.split('\n').slice(1));
const wrong = (text: string) =>
  pendingFindings(`# Unreleased\n${text}`).map((one) => [one.code, one.at]);
const INVALID = 'X_DOC_CHANGELOG_SECTION_INVALID';

describe('unit · changelog-pending · what is refused', () => {
  test('the title alone, every kind, a wrapped bullet and a recorded exception are the shape', () => {
    expect(pendingFindings(EMPTY_UNRELEASED)).toEqual([]);
    expect(wrong('\n### Fixed\n\n- a\n  more of a\n* b\n\n### Security\n\n- c\n')).toEqual([]);
    expect(wrong('\n> **Security exception:** `CVE-2026-1` — why\n\n### Fixed\n\n- a\n')).toEqual(
      [],
    );
    expect(wrong('\n### BREAKING — (#2) renames\n\n- a\n')).toEqual([]);
  });

  test('a missing file or a lost title is refused, never read as nothing pending', () => {
    for (const text of ['', '### Fixed\n\n- a\n', '# Changelog\n\n### Fixed\n\n- a\n']) {
      expect(pendingFindings(text).map((one) => one.code)).toEqual([
        'X_RELEASE_UNRELEASED_MISSING',
      ]);
    }
  });

  test('each line the release would misfile or lose is named', () => {
    const at = (line: number) => [INVALID, `${UNRELEASED_PATH}:${line}`];
    expect(wrong('\n### Fixes\n\n- a\n')).toEqual([at(3)]);
    expect(wrong('\n- under no heading\n')).toEqual([at(3)]);
    expect(wrong('\n### Fixed\n\nprose\n\n- a\n')).toEqual([at(5)]);
    expect(wrong('\n### Added\n### Fixed\n\n- a\n')).toEqual([at(3)]);
    expect(wrong('\n### Fixed\n\n- a\n\n### Added\n')).toEqual([at(7)]);
    // Its own section to the parser: what follows would leave the pending notes.
    expect(wrong('\n### Fixed\n\n- a\n\n## 33.3.0\n\n- b\n')).toEqual([at(7)]);
    expect(wrong('\n### Fixed\n\n<<<<<<< HEAD\n- a\n=======\n- b\n>>>>>>> x\n')).toHaveLength(3);
  });
});

describe('unit · changelog-pending · a note a release holds is shipped', () => {
  const RELEASE = '## 1.0.0 - 2026-11-10\n\n### Fixed\n\n- old\n  its second line\n';

  test('it and the heading it leaves empty go, and every other line keeps its number', () => {
    const text = '# Unreleased\n\n### Added\n\n- new\n\n### Fixed\n\n- old\n  its second line\n';
    const left = stillPending(text, shippedBullets([RELEASE]));
    expect(left.split('\n')).toHaveLength(text.split('\n').length);
    expect(left.trimEnd()).toBe('# Unreleased\n\n### Added\n\n- new');
  });

  test('a note no release holds stays, beside one that shipped', () => {
    const text = '# Unreleased\n\n### Fixed\n\n- old\n  its second line\n- old, but longer\n';
    expect(body(stillPending(text, shippedBullets([RELEASE])))).toBe(
      '### Fixed\n\n- old, but longer',
    );
    expect(stillPending(text, shippedBullets([]))).toBe(text);
  });
});

// One owner for every repository: each is removed after the git that ran in it.
const trees = tempTrees();
afterAll(() => trees.dispose());

/** `docs/changelog/unreleased.md` after branches `a` and `b` of `base` merge, this repo's attributes on. */
async function merged(base: string, a: string, b: string): Promise<string> {
  const dir = trees.make('changelog-union-');
  const git = async (...args: string[]) => {
    const out = await run(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: dir,
      env: { ...Bun.env, ...TEMP_TREE_GIT_ENV },
    });
    if (!out.ok) expect.unreachable(`git ${args.join(' ')}: ${out.output}`);
  };
  const commit = async (text: string, message: string) => {
    await Bun.write(`${dir}/${UNRELEASED_PATH}`, text);
    await git('add', '.');
    await git('commit', '-q', '-m', message);
  };
  await git('init', '-q', '-b', 'main');
  await Bun.write(`${dir}/.gitattributes`, Bun.file(`${repoRoot()}/.gitattributes`));
  await commit(base, 'base');
  await git('switch', '-q', '-c', 'a');
  await commit(a, 'a');
  await git('switch', '-q', '-c', 'b', 'main');
  await commit(b, 'b');
  await git('merge', '-q', '-m', 'merge', 'a');
  return Bun.file(`${dir}/${UNRELEASED_PATH}`).text();
}

const bullets = (text: string): readonly string[] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .sort();

describe('two real branches that each add a note merge with no conflict', () => {
  test('under a heading both already had, and under the same new one', async () => {
    const old = '# Unreleased\n\n### Fixed\n\n- old\n';
    const both = await merged(old, `${old}- a\n`, `${old}- b\n`);
    expect(bullets(both)).toEqual(['- a', '- b', '- old']);
    const fresh = await merged(
      EMPTY_UNRELEASED,
      '# Unreleased\n\n### Fixed\n\n- a\n',
      '# Unreleased\n\n### Fixed\n\n- b\n',
    );
    expect(pendingFindings(fresh)).toEqual([]);
    expect(bullets(fresh)).toEqual(['- a', '- b']);
  });

  // Git keeps both `### Fixed` headings here: the release writes one, and no note is lost.
  test('a heading the merge doubled is folded, not dropped', async () => {
    const text = await merged(
      EMPTY_UNRELEASED,
      '# Unreleased\n\n### Added\n\n- a\n\n### Fixed\n\n- fa\n',
      '# Unreleased\n\n### Fixed\n\n- fb\n',
    );
    expect(text.split('\n').filter((line) => line === '### Fixed')).toHaveLength(2);
    expect(pendingFindings(text)).toEqual([]);
    const folded = body(text);
    expect(folded.split('\n').filter((line) => line === '### Fixed')).toHaveLength(1);
    expect(bullets(folded)).toEqual(['- a', '- fa', '- fb']);
  });

  // The merge brings `- old` back: 1.0.0 already announced it, so only the branch's note is pending.
  test('a release that emptied the file does not have its notes announced again', async () => {
    const old = '# Unreleased\n\n### Fixed\n\n- old\n';
    const text = await merged(old, EMPTY_UNRELEASED, `${old}- new\n`);
    expect(bullets(text)).toEqual(['- new', '- old']);
    expect(
      body(stillPending(text, shippedBullets(['## 1.0.0 - 2026-11-10\n\n### Fixed\n\n- old\n']))),
    ).toBe('### Fixed\n\n- new');
  });
});
