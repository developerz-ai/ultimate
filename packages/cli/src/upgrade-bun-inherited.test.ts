// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a `${…}` below is Dockerfile SOURCE TEXT, a build arg.
// Which pin files outside an app root a hop names (#1812), and the lines it names in each.

import { describe, expect, test } from 'bun:test';
import { inheritedSites, isInherited, isOutsideApp } from './upgrade-bun-inherited';

describe('unit · pin files outside the app root', () => {
  test('a path that leaves the root is outside; one under it is not', () => {
    expect(isOutsideApp('../.bun-version')).toBe(true);
    expect(isOutsideApp('..')).toBe(true);
    expect(isOutsideApp('docker/Dockerfile')).toBe(false);
    expect(isOutsideApp('..hidden/x.yml')).toBe(false);
  });

  test('an ancestor file and the repository workflows are inherited; a sibling stack is not', () => {
    expect(isInherited('../.bun-version', '.bun-version')).toBe(true);
    expect(isInherited('../../package.json', 'package.json')).toBe(true);
    expect(isInherited('../.github/workflows/ci.yml', '.github/workflows/ci.yml')).toBe(true);
    expect(isInherited('../stacks/api/stack.yml', 'stacks/api/stack.yml')).toBe(false);
    expect(isInherited('../stacks/api/package.json', 'stacks/api/package.json')).toBe(false);
  });

  test('lists every line the floor would raise or could not, by number, and writes none', () => {
    const source = [
      'jobs:',
      "  bun-version: '1.3.14'",
      '  image: oven/bun:1.5-alpine',
      '  other: oven/bun:${TAG}',
      '',
    ].join('\n');
    const sites = inheritedSites('../.github/workflows/ci.yml', source, '1.5.0');
    expect(sites.map((site) => [site.line, site.text])).toEqual([
      [2, "bun-version: '1.3.14'"],
      [4, 'other: oven/bun:${TAG}'],
    ]);
    for (const site of sites) expect(site.why).toContain('Bun 1.5.0');
  });

  test('a file at the floor lists nothing', () => {
    expect(inheritedSites('../.bun-version', '1.5.0\n', '1.5.0')).toEqual([]);
  });
});
