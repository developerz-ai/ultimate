// A release's two acts on `.changes/`, against real git: the preflight refuses a note that is not
// the blob git indexes, or whose indexed text is no fragment, and hands on the indexed text; the
// cleanup `git rm`s what was promoted, keeps and names a note changed since, and HEAD keeps the rest.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no chmod, directory listing, stat times or utimes.
import { chmodSync, readdirSync, statSync, utimesSync } from 'node:fs';
import {
  TEMP_TREE_GIT_ENV,
  TEMP_TREE_GIT_TIMEOUT_MS,
  tempTrees,
} from '../../packages/testing/src/temp-tree';
import {
  blobId,
  fragmentRefusals,
  removeFragments,
  unlinkable,
} from './changelog-fragment-release';
import { readFragments } from './changelog-fragments';
import { run } from './run';

setDefaultTimeout(TEMP_TREE_GIT_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

const git = (command: readonly string[], options: { readonly cwd: string; stdin?: Uint8Array }) =>
  run(command, { ...options, env: TEMP_TREE_GIT_ENV });

/** A repository holding `notes` (name to text, or raw bytes), committed as written. */
async function repo(
  prefix: string,
  notes: Readonly<Record<string, string | Uint8Array>>,
  attributes?: string,
) {
  const root = trees.make(prefix);
  const must = async (...args: string[]): Promise<string> => {
    const out = await git(
      ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args],
      {
        cwd: root,
      },
    );
    expect({ args, ok: out.ok }).toEqual({ args, ok: true });
    return out.output;
  };
  await must('init', '--quiet', '-b', 'main');
  // A Windows runner's global `core.autocrlf` would check the notes out as CRLF: the bytes these
  // tests compare are the ones written, unless a case's `.gitattributes` asks for a conversion.
  await must('config', 'core.autocrlf', 'false');
  if (attributes !== undefined) await Bun.write(`${root}/.gitattributes`, attributes);
  for (const [name, text] of Object.entries(notes))
    await Bun.write(`${root}/.changes/${name}`, text);
  return { root, must };
}

const commit = async (must: (...args: string[]) => Promise<string>) => {
  await must('add', '-A');
  await must('commit', '--quiet', '-m', 'notes');
};

const A = '### Fixed\n\n- a fix\n';
const B = '### Fixed\n\n- b fix\n';

describe('fragmentRefusals', () => {
  test('no fragment asks git nothing', async () => {
    const asked: string[] = [];
    const scripted = async (command: readonly string[]) => {
      asked.push(command.join(' '));
      return { ok: true, output: '' };
    };
    expect(await fragmentRefusals('/repo', [], scripted)).toEqual({ findings: [], verified: [] });
    expect(asked).toEqual([]);
  });

  test('a fragment git does not track is refused; a tracked one passes with its indexed text', async () => {
    const { root, must } = await repo('fragment-release-tracked-', { '1-a.md': A });
    await commit(must);
    // Never added: published from this machine alone, then deleted with no trace.
    await Bun.write(`${root}/.changes/2-new.md`, B);
    const { findings, verified } = await fragmentRefusals(root, await readFragments(root), git);
    expect(findings.map((one) => [one.at, one.cause])).toEqual([
      ['.changes/2-new.md', expect.stringContaining('not tracked by git')],
    ]);
    expect(verified).toEqual([{ path: '.changes/1-a.md', text: A, id: blobId(A), raw: blobId(A) }]);
  });

  test('an edit assume-unchanged hides from a clean status is refused', async () => {
    const { root, must } = await repo('fragment-release-hidden-', { '1-a.md': A });
    await commit(must);
    await must('update-index', '--assume-unchanged', '.changes/1-a.md');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a draft nobody reviewed\n');
    expect(await must('status', '--porcelain')).toBe('');
    const { findings, verified } = await fragmentRefusals(root, await readFragments(root), git);
    expect(findings.map((one) => one.cause)).toEqual([
      expect.stringContaining('is not the blob git holds'),
    ]);
    expect(verified).toEqual([]);
  });

  test('a byte that decodes to the same text as the blob is still a different note', async () => {
    // Committed: U+FFFD as UTF-8. On disk: one invalid byte, which a decoder also reads as U+FFFD.
    const committed = '### Fixed\n\n- caf\u{FFFD}\n';
    const { root, must } = await repo('fragment-release-bytes-', { '1-a.md': committed });
    await commit(must);
    await must('update-index', '--assume-unchanged', '.changes/1-a.md');
    const head = new TextEncoder().encode('### Fixed\n\n- caf');
    await Bun.write(`${root}/.changes/1-a.md`, new Uint8Array([...head, 0xe9, 0x0a]));
    const read = await readFragments(root);
    expect(read[0]?.text).toBe(committed);
    const { findings } = await fragmentRefusals(root, read, git);
    expect(findings.map((one) => one.cause)).toEqual([
      expect.stringContaining('is not the blob git holds'),
    ]);
  });

  test('a text eol=crlf checkout is the blob git holds, and promotes the indexed text', async () => {
    const { root, must } = await repo(
      'fragment-release-crlf-',
      { '1-a.md': A },
      '*.md text eol=crlf\n',
    );
    await commit(must);
    // A fresh checkout of the note: CRLF on disk over the LF blob.
    await must('rm', '-q', '--cached', '--', '.changes/1-a.md');
    await must('reset', '--quiet', '--hard');
    expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toBe('### Fixed\r\n\r\n- a fix\r\n');
    const { findings, verified } = await fragmentRefusals(root, await readFragments(root), git);
    expect(findings).toEqual([]);
    // The blob's text, LF as committed (`run` trims the trailing line break the fold trims too).
    expect(verified).toEqual([
      {
        path: '.changes/1-a.md',
        text: A.trimEnd(),
        id: expect.any(String),
        raw: expect.any(String),
      },
    ]);
  });

  test.skipIf(process.platform === 'win32')(
    'a smudge filter that makes a broken blob read well on disk is refused on the indexed text',
    async () => {
      const { root, must } = await repo('fragment-release-smudge-', {}, '*.md filter=head\n');
      // The blob holds no heading; the checkout gains one, and cleaning takes it off again.
      await must('config', 'filter.head.clean', 'sed 1,2d');
      await must('config', 'filter.head.smudge', 'sh -c \'printf "### Fixed\\n\\n"; cat\'');
      await Bun.write(`${root}/.changes/1-a.md`, A);
      await commit(must);
      expect(await must('cat-file', '-p', 'HEAD:.changes/1-a.md')).toBe('- a fix');
      const read = await readFragments(root);
      expect(read[0]?.text).toBe(A);
      const { findings, verified } = await fragmentRefusals(root, read, git);
      expect(findings.map((one) => [one.at, one.cause])).toEqual([
        ['.changes/1-a.md:1', expect.stringContaining('is not a changelog fragment')],
      ]);
      expect(verified).toEqual([]);
    },
  );

  test("blobId is git's own id for the bytes", async () => {
    const { must } = await repo('fragment-release-hash-', { '1-a.md': '- café, über\n' });
    expect((await must('hash-object', '.changes/1-a.md')).trim()).toBe(blobId('- café, über\n'));
  });
});

describe('removeFragments', () => {
  test('git rm takes each promoted note, keeps and names one edited since, and HEAD keeps the rest', async () => {
    const { root, must } = await repo('fragment-release-rm-', { '1-a.md': A, '2-b.md': B });
    await commit(must);
    const { verified } = await fragmentRefusals(root, await readFragments(root), git);
    // An editor saves a note after the check, before the cleanup.
    await Bun.write(`${root}/.changes/2-b.md`, '### Fixed\n\n- b fix, edited\n');
    const kept = await removeFragments(root, verified, git);
    expect(kept.map((one) => [one.at, one.cause])).toEqual([
      ['.changes/2-b.md', expect.stringContaining('no longer the bytes the release checked')],
    ]);
    expect(await Bun.file(`${root}/.changes/1-a.md`).exists()).toBe(false);
    expect(await Bun.file(`${root}/.changes/2-b.md`).text()).toContain('edited');
    // Staged for the release commit, and recoverable from HEAD until then and after.
    expect(await must('status', '--porcelain', '--', '.changes')).toBe(
      'D  .changes/1-a.md\n M .changes/2-b.md',
    );
    expect(await must('show', 'HEAD:.changes/1-a.md')).toBe(A.trimEnd());
    await must('checkout', 'HEAD', '--', '.changes');
    expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toBe(A);
  });

  test('an edit assume-unchanged would hide from git rm is kept too', async () => {
    const { root, must } = await repo('fragment-release-rm-hidden-', { '1-a.md': A });
    await commit(must);
    const { verified } = await fragmentRefusals(root, await readFragments(root), git);
    await must('update-index', '--assume-unchanged', '.changes/1-a.md');
    await Bun.write(`${root}/.changes/1-a.md`, '### Fixed\n\n- a fix, edited\n');
    const kept = await removeFragments(root, verified, git);
    expect(kept.map((one) => one.at)).toEqual(['.changes/1-a.md']);
    expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toContain('edited');
  });
});

describe('removeFragments, the blob the release read', () => {
  // git rm trusts its stat cache: a same-size edit with the old mtime looks unchanged to it.
  test('a same-size edit that restores its mtime is kept, read byte for byte', async () => {
    const { root, must } = await repo('fragment-release-stat-', { '1-a.md': A });
    await must('config', 'core.trustctime', 'false');
    await commit(must);
    const { verified } = await fragmentRefusals(root, await readFragments(root), git);
    const at = `${root}/.changes/1-a.md`;
    const { atime, mtime } = statSync(at);
    await Bun.write(at, A.replace('a fix', 'a fax'));
    utimesSync(at, atime, mtime);
    const kept = await removeFragments(root, verified, git);
    expect(kept.map((one) => one.at)).toEqual(['.changes/1-a.md']);
    expect(await Bun.file(at).text()).toContain('a fax');
  });

  // A branch switch after the check: the note on disk is clean, but not the one released.
  test('a note the index moved to another blob is kept', async () => {
    const { root, must } = await repo('fragment-release-moved-', { '1-a.md': A });
    await commit(must);
    const { verified } = await fragmentRefusals(root, await readFragments(root), git);
    await Bun.write(`${root}/.changes/1-a.md`, B);
    await must('commit', '--quiet', '-am', 'another note');
    const kept = await removeFragments(root, verified, git);
    expect(kept.map((one) => [one.at, one.cause])).toEqual([
      ['.changes/1-a.md', expect.stringContaining('index no longer holds the blob')],
    ]);
    expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toBe(B);
  });
});

describe('removeFragments, the bytes the release checked', () => {
  // The filter drops draft lines, so a draft added after the check hashes to the promoted blob.
  test.skipIf(process.platform === 'win32')(
    'a draft a clean filter hides from the blob id is kept, never removed unpublished',
    async () => {
      const { root, must } = await repo(
        'fragment-release-draft-',
        { '1-a.md': A },
        '*.md filter=draft\n',
      );
      await must('config', 'filter.draft.clean', 'grep -v DRAFT');
      await must('config', 'filter.draft.smudge', 'cat');
      await commit(must);
      const { verified } = await fragmentRefusals(root, await readFragments(root), git);
      expect(verified.map((one) => one.path)).toEqual(['.changes/1-a.md']);
      await Bun.write(`${root}/.changes/1-a.md`, `${A}- DRAFT not yet published\n`);
      const kept = await removeFragments(root, verified, git);
      expect(kept.map((one) => [one.at, one.cause])).toEqual([
        ['.changes/1-a.md', expect.stringContaining('no longer the bytes the release checked')],
      ]);
      expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toContain('DRAFT');
    },
  );
});

describe('removeFragments, a write through an open file', () => {
  // An editor holding the note open writes to the set-aside copy while git updates the index.
  test('a capture written to during git rm is put back and re-staged, not unlinked', async () => {
    const { root, must } = await repo('fragment-release-open-', { '1-a.md': A });
    await commit(must);
    const { verified } = await fragmentRefusals(root, await readFragments(root), git);
    const writing: typeof git = async (command, options) => {
      const out = await git(command, options);
      if (command.includes('--cached')) {
        const [capture] = readdirSync(`${root}/.changes`).filter((name) =>
          name.includes('.releasing-'),
        );
        await Bun.write(`${root}/.changes/${capture ?? 'missing'}`, `${A}- written meanwhile\n`);
      }
      return out;
    };
    const kept = await removeFragments(root, verified, writing);
    expect(kept.map((one) => [one.at, one.cause])).toEqual([
      ['.changes/1-a.md', expect.stringContaining('changed while the release removed it')],
    ]);
    expect(await Bun.file(`${root}/.changes/1-a.md`).text()).toContain('written meanwhile');
    expect(await must('status', '--porcelain', '--', '.changes')).toBe(' M .changes/1-a.md');
  });
});

describe('removeFragments, a long note name', () => {
  // A capture named after the note would pass the 255-byte name limit; it is named on its own.
  // Not on Windows, where a temp root plus 240 bytes can pass its 260-character path limit.
  test.skipIf(process.platform === 'win32')('a note with a 240-byte name is removed', async () => {
    const name = `${'n'.repeat(237)}.md`;
    const { root, must } = await repo('fragment-release-long-', { [name]: A });
    await commit(must);
    const { verified } = await fragmentRefusals(root, await readFragments(root), git);
    expect(await removeFragments(root, verified, git)).toEqual([]);
    expect(await Bun.file(`${root}/.changes/${name}`).exists()).toBe(false);
  });
});

describe('removeFragments by a literal path', () => {
  // `*` is no file name on Windows.
  test.skipIf(process.platform === 'win32')(
    'a note named *.md is the one removed, never every note its glob matches',
    async () => {
      const { root, must } = await repo('fragment-release-glob-', { '*.md': A, '2-b.md': B });
      await commit(must);
      const { verified } = await fragmentRefusals(root, await readFragments(root), git);
      const star = verified.filter((one) => one.path === '.changes/*.md');
      expect(star).toHaveLength(1);
      expect(await removeFragments(root, star, git)).toEqual([]);
      expect(await Bun.file(`${root}/.changes/*.md`).exists()).toBe(false);
      expect(await Bun.file(`${root}/.changes/2-b.md`).text()).toBe(B);
      expect(await must('status', '--porcelain', '--', '.changes')).toBe('D  .changes/*.md');
    },
  );
});

describe('unlinkable', () => {
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a sticky directory another user owns keeps a note only its own owner may remove',
    async () => {
      const { root } = await repo('fragment-release-sticky-', { '1-a.md': A });
      const uid = process.getuid?.() ?? 0;
      chmodSync(`${root}/.changes`, 0o1777);
      // This user owns both: the sticky bit takes nothing from it.
      expect(unlinkable(`${root}/.changes`, `${root}/.changes/1-a.md`, uid)).toBe(true);
      // Another user, owning neither, may not; without the bit, write access is the whole answer.
      expect(unlinkable(`${root}/.changes`, `${root}/.changes/1-a.md`, uid + 1)).toBe(false);
      chmodSync(`${root}/.changes`, 0o777);
      expect(unlinkable(`${root}/.changes`, `${root}/.changes/1-a.md`, uid + 1)).toBe(true);
      expect(unlinkable(`${root}/.changes`, `${root}/.changes/1-a.md`, 0)).toBe(true);
    },
  );
});
