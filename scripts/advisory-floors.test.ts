import { describe, expect, test } from 'bun:test';
import type { AdvisoryFetch } from './advisory-floors';
import {
  ADVISORY_API,
  ADVISORY_FETCH_WIDTH,
  advisoryFloorsResult,
  declarationsOf,
  loadWorld,
} from './advisory-floors';
import type { AcknowledgedAdvisory } from './lib/advisory-acknowledged';
import type { Acknowledgements, Declaration } from './lib/advisory-floors';

// The shell around `lib/advisory-floors.ts`: which declarations it audits, what it asks the two
// services, and the findings `.github/workflows/security-channel.yml` turns into a PR or an issue.

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

const PACKUMENTS: Readonly<Record<string, unknown>> = {
  'solid-js': {
    versions: {
      '1.9.17': { dependencies: { seroval: '~1.6.8' } },
      '1.9.18': { dependencies: { seroval: '~1.6.11' } },
    },
  },
  seroval: { versions: { '1.6.8': {}, '1.6.11': {} } },
  sass: {
    versions: {
      '1.106.1': { dependencies: { immutable: '^5.1.5', 'source-map-js': '>=0.6.2 <2.0.0' } },
    },
  },
  immutable: { versions: { '5.1.5': {}, '5.1.9': {} } },
  // As the registry stood 2026-12-23: every plugin release asks for a parse5 line with no patch.
  '@solidjs/babel-plugin': {
    versions: {
      '2.0.4': { dependencies: { parse5: '^7.1.2' } },
      '2.0.5': { dependencies: { parse5: '^7.1.2' } },
    },
  },
  parse5: { versions: { '7.1.2': {}, '7.3.0': {}, '8.0.0': {}, '8.1.0': {}, '8.1.1': {} } },
  'source-map-js': { versions: { '1.2.1': {}, '1.2.2': {} } },
};

const advisory = (id: string, name: string, range: string): unknown => ({
  ghsa_id: id,
  withdrawn_at: null,
  vulnerabilities: [{ package: { name }, vulnerable_version_range: range }],
});

const ADVISORIES: Readonly<Record<string, unknown[]>> = {
  immutable: [advisory('GHSA-xvcm-6775-5m9r', 'immutable', '>= 5.0.0-beta.1, < 5.1.8')],
  'source-map-js': [advisory('GHSA-68fv-2mgg-jv7q', 'source-map-js', '>= 1.0.0, < 1.2.2')],
  parse5: [advisory('GHSA-wp8c-jm64-5g84', 'parse5', '>= 7.0.0, < 8.1.1')],
  seroval: [
    {
      ghsa_id: 'GHSA-f86p-h4j2-7qgj',
      withdrawn_at: null,
      vulnerabilities: [
        { package: { name: 'seroval' }, vulnerable_version_range: '>= 1.6.0, < 1.6.11' },
      ],
    },
  ],
};

const asked: string[] = [];
const fetcher: AdvisoryFetch = async (url) => {
  asked.push(url);
  const parsed = new URL(url);
  if (parsed.hostname === 'registry.npmjs.org') {
    const body = PACKUMENTS[decodeURIComponent(parsed.pathname.slice(1))];
    return body === undefined ? new Response('', { status: 404 }) : json(body);
  }
  return json(ADVISORIES[parsed.searchParams.get('affects') ?? ''] ?? []);
};

const solidPeer: Declaration = {
  manifest: 'packages/ui/package.json',
  field: 'peerDependencies',
  name: 'solid-js',
  range: '^1.9.0',
};

const plugin: Declaration = {
  manifest: 'packages/cli/package.json',
  field: 'dependencies',
  name: '@solidjs/babel-plugin',
  range: '2.0.4',
};

/** `bun.lock`'s `packages` block, reduced to what is read: each path's resolved head. */
const lockOf = (heads: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(heads).map(([key, head]) => [key, [head, '', {}, 'sha512-x']]));

const FLOORED = lockOf({
  sass: 'sass@1.106.1',
  immutable: 'immutable@5.1.9',
  'source-map-js': 'source-map-js@1.2.2',
  '@solidjs/babel-plugin': '@solidjs/babel-plugin@2.0.4',
  parse5: 'parse5@8.1.1',
});

describe('declarationsOf', () => {
  test('audits external dependencies and peers, never a sibling or a dev tool', () => {
    const declarations = declarationsOf('packages/ui/package.json', {
      dependencies: { '@ultimat3/core': '31.27.0', sass: '1.106.1', local: 'workspace:*' },
      peerDependencies: { 'solid-js': '^1.9.0' },
      devDependencies: { typescript: '^7.0.2' },
    });
    expect(declarations.map((d) => `${d.field}.${d.name}@${d.range}`)).toEqual([
      'dependencies.sass@1.106.1',
      'peerDependencies.solid-js@^1.9.0',
    ]);
  });
});

describe('advisoryFloorsResult', () => {
  test('a transitive advisory through a peer becomes a raise the workflow can apply', async () => {
    const loaded = await loadWorld([solidPeer], fetcher, undefined);
    const result = advisoryFloorsResult([solidPeer], loaded);
    expect(result.ok).toBe(false);
    expect(result.findings?.[0]).toMatchObject({
      code: 'X_ADVISORY_RANGE_OPEN',
      at: 'packages/ui/package.json peerDependencies.solid-js',
      fix: 'bun run scripts/advisory-floors.ts --write',
    });
    expect(result.data).toMatchObject({
      raises: [{ name: 'solid-js', from: '^1.9.0', to: '^1.9.18' }],
    });
    // The dependency's dependencies are asked about too: that is where the advisory was.
    expect(asked.some((url) => url.includes('affects=seroval'))).toBe(true);
  });

  test('an advisory no release floors is a ledger row to add, and the update that floors a lockfile', async () => {
    const sass: Declaration = {
      manifest: 'packages/render/package.json',
      field: 'dependencies',
      name: 'sass',
      range: '1.106.1',
    };
    const result = advisoryFloorsResult([sass], await loadWorld([sass], fetcher, undefined));
    expect(result.raises).toEqual([]);
    expect(result.findings?.[0]?.code).toBe('X_ADVISORY_UNFLOORABLE');
    expect(result.findings?.[0]?.cause).toContain('immutable, source-map-js: patched inside');
    // Both halves: the update alone left the finding red, which is how the daily job stayed red.
    expect(result.findings?.[0]?.fix).toStartWith(
      'edit scripts/lib/advisory-acknowledged.ts:1 — add to ADVISORY_ACKNOWLEDGED { manifest: ',
    );
    expect(result.findings?.[0]?.fix).toEndWith('; then: bun update immutable source-map-js');
  });

  // `bun update parse5` exits 0 and moves nothing: `^7.1.2` admits no patched release.
  test('a package patched only past the declared range is floored by an override, never an update', async () => {
    const result = advisoryFloorsResult([plugin], await loadWorld([plugin], fetcher, undefined));
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNFLOORABLE']);
    expect(result.findings?.[0]?.cause).toContain('parse5: patched from 8.1.1, past the range');
    expect(result.findings?.[0]?.fix).toEndWith(
      "; then: bun pm pkg set 'overrides[@solidjs/babel-plugin][parse5]=^8.1.1' && bun install",
    );
    expect(result.findings?.[0]?.fix).not.toContain('bun update');
  });

  test('a dependency of a dependency that does not answer leaves the range unjudged', async () => {
    const partial: AdvisoryFetch = async (url, init) =>
      url.includes('affects=seroval') ? new Response('', { status: 503 }) : fetcher(url, init);
    const result = advisoryFloorsResult(
      [solidPeer],
      await loadWorld([solidPeer], partial, undefined),
    );
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNREACHABLE']);
  });

  test('a registry that does not answer is a finding, never a clean audit', async () => {
    const down: AdvisoryFetch = async () => new Response('', { status: 503 });
    const loaded = await loadWorld([solidPeer], down, undefined);
    const result = advisoryFloorsResult([solidPeer], loaded);
    expect(result.ok).toBe(false);
    expect(result.findings?.map((f) => f.code)).toContain('X_ADVISORY_UNREACHABLE');
  });
});

describe('loadWorld, against the advisory API', () => {
  const linked = (body: unknown, next: string | undefined): Response =>
    new Response(JSON.stringify(body), {
      headers: {
        'content-type': 'application/json',
        ...(next === undefined ? {} : { link: `<${next}>; rel="next", <${next}>; rel="last"` }),
      },
    });

  test('follows rel="next": an advisory on the second page is still read', async () => {
    const page2 = `${ADVISORY_API}?ecosystem=npm&per_page=100&affects=seroval&page=2`;
    const paged: AdvisoryFetch = async (url, init) => {
      if (url === page2) return json(ADVISORIES['seroval']);
      if (url.startsWith(ADVISORY_API) && url.includes('affects=seroval')) return linked([], page2);
      return fetcher(url, init);
    };
    const result = advisoryFloorsResult(
      [solidPeer],
      await loadWorld([solidPeer], paged, undefined),
    );
    expect(result.raises.map((r) => r.to)).toEqual(['^1.9.18']);
  });

  test('a next page on another host is never followed with the token: the range is unjudged', async () => {
    const asked: string[] = [];
    const elsewhere: AdvisoryFetch = async (url, init) => {
      asked.push(url);
      if (url.startsWith(ADVISORY_API) && url.includes('affects=seroval')) {
        return linked([], 'https://evil.example/advisories?page=2');
      }
      return fetcher(url, init);
    };
    const result = advisoryFloorsResult(
      [solidPeer],
      await loadWorld([solidPeer], elsewhere, 'token'),
    );
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNREACHABLE']);
    expect(asked.some((url) => new URL(url).hostname === 'evil.example')).toBe(false);
  });

  test('a list with pages past the cap is unjudged, never read as complete', async () => {
    let page = 0;
    const endless: AdvisoryFetch = async (url, init) => {
      if (url.startsWith(ADVISORY_API) && url.includes('affects=seroval')) {
        page += 1;
        return linked([], `${ADVISORY_API}?ecosystem=npm&affects=seroval&page=${page + 1}`);
      }
      return fetcher(url, init);
    };
    const result = advisoryFloorsResult(
      [solidPeer],
      await loadWorld([solidPeer], endless, undefined),
    );
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNREACHABLE']);
  });

  test(`never more than ${ADVISORY_FETCH_WIDTH} packages in flight at once`, async () => {
    let inFlight = 0;
    let peak = 0;
    const slow: AdvisoryFetch = async (url) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      return url.startsWith(ADVISORY_API) ? json([]) : json({ versions: { '1.0.0': {} } });
    };
    const many: Declaration[] = Array.from({ length: ADVISORY_FETCH_WIDTH * 4 }, (_, i) => ({
      ...solidPeer,
      name: `pkg-${i}`,
      range: '^1.0.0',
    }));
    await loadWorld(many, slow, undefined);
    // Two requests per package: its packument and its advisories, asked together.
    expect(peak).toBeLessThanOrEqual(ADVISORY_FETCH_WIDTH * 2);
    expect(peak).toBeGreaterThan(1);
  });
});

describe('acknowledged advisories', () => {
  const sass: Declaration = {
    manifest: 'packages/render/package.json',
    field: 'dependencies',
    name: 'sass',
    range: '1.106.1',
  };
  const row: AcknowledgedAdvisory = {
    manifest: 'packages/render/package.json',
    dependency: 'sass',
    advisories: ['GHSA-xvcm-6775-5m9r', 'GHSA-68fv-2mgg-jv7q'],
    via: ['immutable', 'source-map-js'],
    reason: 'sass declares the ranges; no sass release raises them',
    appFix: 'bun update immutable source-map-js',
    expires: '2027-02-25',
  };
  // The clock is an argument: a test that read the wall clock would turn red on 2027-02-26.
  // The ledger as written: the row's `dependency:` is line 4, the line a fix sends the reader to.
  const source = [
    '[',
    '  {',
    "    manifest: 'packages/render/package.json',",
    "    dependency: 'sass',",
    '  },',
    ']',
  ].join('\n');
  const on = (
    today: string,
    rows: readonly AcknowledgedAdvisory[] = [row],
    lock: Acknowledgements['lock'] = FLOORED,
  ): Acknowledgements => ({ rows, today, source, lock });
  const audit = async (ack: Acknowledgements, declarations: Declaration[] = [sass]) =>
    advisoryFloorsResult(declarations, await loadWorld(declarations, fetcher, undefined), ack);

  test('an unfloorable range every exposure of which a live row covers is green', async () => {
    const result = await audit(on('2027-02-25'));
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('1 acknowledged');
  });

  test('an exposure no row names keeps the range unfloorable', async () => {
    const partial = { ...row, advisories: ['GHSA-xvcm-6775-5m9r'] };
    const result = await audit(on('2026-11-27', [partial]));
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNFLOORABLE']);
  });

  test('a row for another manifest acknowledges nothing here', async () => {
    const other = { ...row, manifest: 'packages/ui/package.json' };
    const result = await audit(on('2026-11-27', [other]));
    expect(result.findings?.map((f) => f.code)).toEqual([
      'X_ADVISORY_UNFLOORABLE',
      'X_ADVISORY_ACK_STALE',
    ]);
  });

  test('the day after a row expires it is a finding naming the row and the app fix', async () => {
    const result = await audit(on('2027-02-26'));
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings?.[0]).toMatchObject({
      code: 'X_ADVISORY_ACK_EXPIRED',
      at: 'packages/render/package.json dependencies.sass',
    });
    expect(result.findings?.[0]?.cause).toContain('2027-02-25');
    // An edit at the row's own line: the guard's shape, and the place the reader re-dates.
    expect(result.findings?.[0]?.fix).toMatch(
      /^edit scripts\/lib\/advisory-acknowledged\.ts:4 — re-date the sass row/,
    );
  });

  test('a row dated exactly 90 days out acknowledges; 91 days out acknowledges nothing', async () => {
    expect((await audit(on('2026-11-27'))).ok).toBe(true);
    const result = await audit(on('2026-11-26'));
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_ACK_EXPIRED']);
    expect(result.findings?.[0]?.cause).toContain('91 days after 2026-11-26');
  });

  test('a far-future expiry never silences an advisory', async () => {
    const forever = { ...row, expires: '2099-01-01' };
    const result = await audit(on('2026-11-27', [forever]));
    expect(result.ok).toBe(false);
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_ACK_EXPIRED']);
    expect(result.findings?.[0]?.cause).toContain('more than 90 days');
  });

  test('an expiry that is not a calendar day is never live', async () => {
    for (const expires of ['2027-2-25', '2027-02-30', 'soon']) {
      const result = await audit(on('2026-11-27', [{ ...row, expires }]));
      expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_ACK_EXPIRED']);
    }
  });

  test('a row whose advisory the range no longer admits is stale', async () => {
    const extra = { ...row, advisories: [...row.advisories, 'GHSA-0000-0000-0000'] };
    const result = await audit(on('2026-11-27', [extra]));
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_ACK_STALE']);
    expect(result.findings?.[0]?.cause).toContain('GHSA-0000-0000-0000');
    expect(result.findings?.[0]?.fix).toBe(
      'edit scripts/lib/advisory-acknowledged.ts:4 — remove GHSA-0000-0000-0000 from the sass row (packages/render/package.json)',
    );
  });

  test('a row for a range a floor can close is stale: the raise is the fix, never the ledger', async () => {
    const solid = {
      ...row,
      manifest: solidPeer.manifest,
      dependency: 'solid-js',
      advisories: ['GHSA-f86p-h4j2-7qgj'],
      via: ['seroval'],
    };
    const result = await audit(on('2026-11-27', [solid]), [solidPeer]);
    expect(result.findings?.map((f) => f.code)).toEqual([
      'X_ADVISORY_RANGE_OPEN',
      'X_ADVISORY_ACK_STALE',
    ]);
  });

  test('a range that could not be judged never reads its row as stale', async () => {
    const down: AdvisoryFetch = async () => new Response('', { status: 503 });
    const result = advisoryFloorsResult([sass], await loadWorld([sass], down, undefined), {
      rows: [row],
      today: '2026-11-27',
      lock: FLOORED,
    });
    expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNREACHABLE']);
  });

  const parse5Row: AcknowledgedAdvisory = {
    manifest: plugin.manifest,
    dependency: plugin.name,
    advisories: ['GHSA-wp8c-jm64-5g84'],
    via: ['parse5'],
    reason: 'the plugin bundles its own copy and loads no parse5',
    appFix: "bun pm pkg set 'overrides[@solidjs/babel-plugin][parse5]=^8.1.1' && bun install",
    expires: '2027-02-25',
  };

  describe('an acknowledgement stands on the lockfile floor', () => {
    test('floored and acknowledged is green: the daily job has nothing left to say', async () => {
      const result = await audit(on('2026-12-23', [parse5Row]), [plugin]);
      expect(result.findings).toEqual([]);
      expect(result.summary).toContain('1 acknowledged');
    });

    test('a lockfile still on an advised version is red, and its fix is the one command', async () => {
      const lock = lockOf({
        '@solidjs/babel-plugin': '@solidjs/babel-plugin@2.0.4',
        parse5: 'parse5@7.3.0',
      });
      const result = await audit(on('2026-12-23', [parse5Row], lock), [plugin]);
      expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNFLOORABLE']);
      expect(result.findings?.[0]?.cause).toContain('bun.lock resolves parse5 7.3.0');
      expect(result.findings?.[0]?.fix).toBe(parse5Row.appFix);
      expect(result.summary).toContain('0 acknowledged');
    });

    test('only the package the lockfile holds back is named', async () => {
      const lock = { ...FLOORED, ...lockOf({ immutable: 'immutable@5.1.5' }) };
      const result = await audit(on('2026-12-23', [row], lock));
      expect(result.findings?.map((f) => f.fix)).toEqual(['bun update immutable']);
    });

    test('a lockfile that cannot be read shows no floor: red, never a silent pass', async () => {
      // Spelled out: a trailing `undefined` argument would take the floored default.
      const result = await audit({ ...on('2026-12-23'), lock: undefined });
      expect(result.findings?.map((f) => f.code)).toEqual(['X_ADVISORY_UNFLOORABLE']);
      expect(result.findings?.[0]?.cause).toContain('bun.lock could not be read');
      expect(result.findings?.[0]?.fix).toBe('bun install --lockfile-only');
    });

    test('with no patched release anywhere the row alone holds: no lockfile could do better', async () => {
      const unpatched: AdvisoryFetch = async (url, init) =>
        url.startsWith(ADVISORY_API) && url.includes('affects=parse5')
          ? json([advisory('GHSA-wp8c-jm64-5g84', 'parse5', '>= 7.0.0')])
          : fetcher(url, init);
      const lock = lockOf({
        '@solidjs/babel-plugin': '@solidjs/babel-plugin@2.0.4',
        parse5: 'parse5@7.3.0',
      });
      const loaded = await loadWorld([plugin], unpatched, undefined);
      const held = advisoryFloorsResult([plugin], loaded, on('2026-12-23', [parse5Row], lock));
      expect(held.findings).toEqual([]);
      const unheld = advisoryFloorsResult([plugin], loaded, on('2026-12-23', [], lock));
      expect(unheld.findings?.[0]?.cause).toContain('parse5: no patched release');
      expect(unheld.findings?.[0]?.fix).not.toContain('then:');
    });
  });

  test('a new advisory: the fix is the row to write, dated 90 days out, at the ledger', async () => {
    const ledger = `// header\nexport const ADVISORY_ACKNOWLEDGED: readonly [] = [];\n`;
    const result = await audit({ ...on('2026-12-23', []), source: ledger }, [plugin]);
    // The lockfile is floored here, so the row is the whole fix: applied as printed, it is green.
    expect(result.findings?.map((f) => f.fix)).toEqual([
      "edit scripts/lib/advisory-acknowledged.ts:2 — add to ADVISORY_ACKNOWLEDGED { manifest: 'packages/cli/package.json', dependency: '@solidjs/babel-plugin', advisories: ['GHSA-wp8c-jm64-5g84'], via: ['parse5'], reason: '<why no app input reaches it>', appFix: \"bun pm pkg set 'overrides[@solidjs/babel-plugin][parse5]=^8.1.1' && bun install\", expires: '2027-03-23' }",
    ]);
    const applied = { ...parse5Row, expires: '2027-03-23' };
    expect((await audit(on('2026-12-23', [applied]), [plugin])).ok).toBe(true);
  });

  test('a new advisory on a declaration that has a row extends that row, never a second one', async () => {
    const partial = { ...row, advisories: ['GHSA-xvcm-6775-5m9r'], via: ['immutable'] };
    const result = await audit(on('2026-12-23', [partial]));
    expect(result.findings?.map((f) => f.fix)).toEqual([
      'edit scripts/lib/advisory-acknowledged.ts:4 — add GHSA-68fv-2mgg-jv7q to the advisories and source-map-js to the via of the sass row (packages/render/package.json)',
    ]);
  });
});
