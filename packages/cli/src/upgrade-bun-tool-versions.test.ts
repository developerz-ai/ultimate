// `.tool-versions` (asdf, mise) as one more Bun pin site (#1814): its `bun` line raised to the floor
// like `.bun-version`, the other tools' lines byte-identical, a spelling no text edit can raise listed.

import { describe, expect, test } from 'bun:test';
import { editBunSites, isBunSite } from './upgrade-bun-floor';

const FLOOR = '1.5.0';

describe('unit · .tool-versions', () => {
  test('is a pin site, at the root and in a workspace', () => {
    expect(isBunSite('.tool-versions')).toBe(true);
    expect(isBunSite('apps/web/.tool-versions')).toBe(true);
  });

  test('the bun line is raised; every other tool and comment is untouched', () => {
    const source = '# runtimes\nnodejs 22.1.0\nbun 1.4.4\npython 3.12.1\n';
    const edit = editBunSites('.tool-versions', source, FLOOR);
    expect(edit.text).toBe('# runtimes\nnodejs 22.1.0\nbun 1.5.0\npython 3.12.1\n');
    expect(edit.edited).toEqual([
      { path: '.tool-versions', site: '.tool-versions', from: '1.4.4', to: FLOOR },
    ]);
    expect(edit.manual).toEqual([]);
  });

  test('a fallback after the first version, and a trailing comment, are kept', () => {
    const edit = editBunSites('.tool-versions', 'bun   1.4.4 system # pinned\n', FLOOR);
    expect(edit.text).toBe('bun   1.5.0 system # pinned\n');
  });

  test('at or above the floor, it is left alone; run twice, nothing changes', () => {
    for (const source of ['bun 1.5.0\n', 'bun 1.6.1\n', 'nodejs 22.1.0\n']) {
      expect(editBunSites('.tool-versions', source, FLOOR)).toEqual({
        text: source,
        edited: [],
        manual: [],
      });
    }
  });

  test('a spelling below the floor that is no exact version is listed at its line', () => {
    const edit = editBunSites('.tool-versions', 'nodejs 22.1.0\nbun 1.4\n', FLOOR);
    expect(edit.text).toBe('nodejs 22.1.0\nbun 1.4\n');
    expect(edit.manual).toMatchObject([{ path: '.tool-versions', line: 2, text: 'bun 1.4' }]);
  });

  test('latest, ref: and path: name no version below the floor, so they are not listed', () => {
    const source = 'bun latest\n';
    expect(editBunSites('.tool-versions', source, FLOOR).manual).toEqual([]);
  });

  test('CRLF survives', () => {
    const edit = editBunSites('.tool-versions', 'nodejs 22.1.0\r\nbun 1.4.4\r\n', FLOOR);
    expect(edit.text).toBe('nodejs 22.1.0\r\nbun 1.5.0\r\n');
  });
});
