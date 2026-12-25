// The serialisation and the gate around `x.manifest.json`: fixed key order, what a file that
// will not parse is allowed to mean, and the two ways a committed manifest goes stale — the code
// moved on, or someone typed into the generated file.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive: `mkdtemp`/`rm` give each test a throwaway tree,
// because nothing here may write inside the repo or into `examples/`. No tmpdir() and no path
// join either.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ManifestSources } from './build';
import { buildManifest } from './build';
import {
  assertNoDrift,
  emitManifest,
  KEY_ORDER,
  MANIFEST_FILENAME,
  manifestJson,
  parseManifest,
  readManifest,
} from './emit';
import type { ActionFact, JsonValue, Manifest } from './schema';
import { isManifest } from './schema';

const publishPost: ActionFact = {
  name: 'publishPost',
  input: { postId: 'uuid' },
  output: { id: 'uuid' },
  policy: 'post:publish',
  permissions: ['post:publish'],
  cacheInvalidates: ['post'],
  mcp: { expose: true },
};

const sources: ManifestSources = {
  app: { name: 'acme', version: '1.4.2' },
  routes: [{ url: '/', render: 'static' }],
  entities: [{ name: 'post', table: 'posts', columns: [], invariants: [] }],
  actions: [publishPost],
  mounts: [{ prefix: '/v1', scopes: { 'post:write': ['publishPost'] } }],
  consumers: [
    {
      name: 'ledgerFeed',
      queue: 'default',
      supervisor: 'ledgerFeed.supervisor',
      arm: 'ledgerFeed.arm',
      rearm: '* * * * *',
      batch: 100,
      lags: false,
    },
  ],
  subjects: [
    {
      entity: 'member',
      batch: 200,
      tables: [{ entity: 'member', treatment: 'delete' }],
      targets: [],
    },
  ],
  locales: ['en'],
};

const fresh = buildManifest(sources);
/** One fact moved, same permission set: drift with exactly one section to name. */
const moved = buildManifest({ ...sources, actions: [{ ...publishPost, mutator: true }] });

interface Thrown {
  readonly code?: string;
  readonly cause?: string;
  readonly fix?: string;
}

async function withTempDir<T>(run: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ultimate-manifest-emit-'));
  try {
    return await run(join(dir, MANIFEST_FILENAME));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function rejectedBy(call: () => Promise<unknown>): Promise<Thrown> {
  try {
    await call();
  } catch (error) {
    return error as Thrown;
  }
  return expect.unreachable('expected a rejection');
}

describe('manifestJson', () => {
  test('writes the top-level keys in KEY_ORDER, not the order the builder happened to use', () => {
    const keys = Object.keys(JSON.parse(manifestJson(fresh)) as Record<string, unknown>);
    expect(keys).toEqual([
      'manifestVersion',
      'app',
      'routes',
      'entities',
      'actions',
      'queries',
      'channels',
      'admin',
      'mounts',
      'jobs',
      'consumers',
      'subjects',
      'tasks',
      'policies',
      'permissions',
      'locales',
      'errorCodes',
    ]);
  });

  // `KEY_ORDER` is hand-maintained and `fingerprint` hashes the WHOLE body, so a 14th top-level
  // field would be built into the hash and then dropped from the file — after which `assertNoDrift`
  // refuses every file the command itself writes. The same treatment `ARRAY_SECTIONS` already has, and for the same reason: `satisfies` catches a key that
  // does not exist, a walk catches one that is missing.
  test('KEY_ORDER covers every key a built manifest has but its id — no field can be dropped in silence', () => {
    // Both sides as plain strings: `KEY_ORDER` is a union of key literals and `Object.keys` is
    // `string[]`, and `toEqual` infers its expected type from the actual one — so the comparison
    // this test exists to make does not typecheck until the two are read at the same width.
    const ordered: readonly string[] = KEY_ORDER;
    const { buildId: _id, ...body } = fresh;
    expect([...ordered].sort()).toEqual(Object.keys(body).sort());
  });

  test('every fact survives the round trip to the file, and the id is derived from them', () => {
    expect(JSON.parse(manifestJson(fresh))).not.toHaveProperty('buildId');
    expect(parseManifest(manifestJson(fresh))).toEqual(fresh);
  });

  test('is two-space indented and ends in a newline — it is diffed by git', () => {
    const text = manifestJson(fresh);
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('\n  "app": {');
    expect(text).not.toContain('\n\t');
  });
});

describe('readManifest', () => {
  test('a file that is not there reads as undefined, never as an empty manifest', async () => {
    await withTempDir(async (path) => {
      expect(await readManifest(path)).toBeUndefined();
    });
  });

  test('a file that will not parse reads as undefined', async () => {
    await withTempDir(async (path) => {
      await Bun.write(path, '{ "manifestVersion": ');
      expect(await readManifest(path)).toBeUndefined();
    });
  });

  test('valid JSON of the wrong shape reads as undefined', async () => {
    await withTempDir(async (path) => {
      // Parses, and is still not a manifest: no `actions`, `routes` or `entities` to trust.
      for (const wrong of [{ manifestVersion: 1, buildId: 'abc' }, null, [], 7]) {
        await Bun.write(path, JSON.stringify(wrong));
        expect(await readManifest(path)).toBeUndefined();
      }
    });
  });

  // Every file an earlier release wrote. The stored id is right in most of them, and wrong in one
  // that was merged or edited by hand: the contents answer for both.
  test('a file that still carries a buildId is read, and its id comes from its contents', async () => {
    await withTempDir(async (path) => {
      for (const buildId of [fresh.buildId, 'left-by-a-merge', 7]) {
        await Bun.write(path, JSON.stringify({ ...fresh, buildId }));
        expect(await readManifest(path)).toEqual(fresh);
        expect(await assertNoDrift({ manifest: fresh, path })).toBeUndefined();
      }
    });
  });

  // `isManifest` checked five of the thirteen keys and CAST the rest, so a file with `routes`,
  // `actions` and `entities` was trusted whole — and `diffManifest` reads `before.queries`,
  // `before.jobs`, `before.permissions` and `before.locales` with no guard at all. The section it
  // did not check is a bare `TypeError` two calls later, out of the gate that exists to explain.
  test.each([
    ['jobs', 'a missing section'],
    ['queries', 'a missing section'],
    ['tasks', 'a missing section'],
    ['policies', 'a missing section'],
    ['permissions', 'a missing section'],
    ['locales', 'a missing section'],
    ['errorCodes', 'a missing section'],
    ['app', 'a missing app identity'],
  ])('%s is checked, not cast: %s reads as undefined', async (key) => {
    await withTempDir(async (path) => {
      const partial: Record<string, unknown> = { ...(fresh as unknown as Record<string, unknown>) };
      delete partial[key];
      await Bun.write(path, JSON.stringify(partial));
      expect(await readManifest(path)).toBeUndefined();
    });
  });

  test('a section of the wrong type reads as undefined', async () => {
    await withTempDir(async (path) => {
      await Bun.write(path, JSON.stringify({ ...fresh, jobs: {}, locales: 'en' }));
      expect(await readManifest(path)).toBeUndefined();
    });
  });

  test('an unreadable shape is drift with a code, never a TypeError from the diff', async () => {
    await withTempDir(async (path) => {
      const partial: Record<string, unknown> = { ...(fresh as unknown as Record<string, unknown>) };
      delete partial['jobs'];
      await Bun.write(path, JSON.stringify(partial));
      const thrown = await rejectedBy(() => assertNoDrift({ manifest: fresh, path }));
      expect(thrown.code).toBe('X_MANIFEST_DRIFT');
    });
  });

  test('what emitManifest wrote is what readManifest reads back', async () => {
    await withTempDir(async (path) => {
      await emitManifest({ manifest: fresh, path });
      expect(await readManifest(path)).toEqual(fresh);
    });
  });
});

// The release before #1899 read the file as `isManifest(JSON.parse(text))` and wrote the id into it.
describe('going back one release', () => {
  const releaseBefore = {
    reads: (text: string): Manifest | undefined => {
      const parsed: unknown = JSON.parse(text);
      return isManifest(parsed) ? parsed : undefined;
    },
    writes: (manifest: Manifest): string => {
      const { manifestVersion, ...facts } = JSON.parse(manifestJson(manifest)) as Omit<
        Manifest,
        'buildId'
      >;
      return JSON.stringify({ manifestVersion, buildId: manifest.buildId, ...facts });
    },
  };

  test('it does not read the new file, so its check says so and `x manifest` repairs it', async () => {
    // `undefined` there is `X_MANIFEST_DRIFT`, "file is missing or unreadable", fix `x manifest`:
    // never a file read wrong. Requiring the key is what makes that answer, so `isManifest` keeps it.
    expect(releaseBefore.reads(manifestJson(fresh))).toBeUndefined();
    const repaired = releaseBefore.writes(fresh);
    expect(releaseBefore.reads(repaired)?.buildId).toBe(fresh.buildId);
    // And forward again: the file it wrote is no drift here.
    await withTempDir(async (path) => {
      await Bun.write(path, repaired);
      expect(await assertNoDrift({ manifest: fresh, path })).toBeUndefined();
    });
  });
});

describe('emitManifest', () => {
  test('reports changed on the first write and not on an identical second one', async () => {
    await withTempDir(async (path) => {
      const first = await emitManifest({ manifest: fresh, path });
      expect(first).toEqual({
        path,
        bytes: manifestJson(fresh).length,
        buildId: fresh.buildId,
        changed: true,
      });

      // Same bytes means no write at all — an untouched mtime is what keeps watchers quiet.
      const second = await emitManifest({ manifest: fresh, path });
      expect(second.changed).toBe(false);
      expect(second.bytes).toBe(first.bytes);
      expect(await Bun.file(path).text()).toBe(manifestJson(fresh));
    });
  });

  // `bytes` is a byte count, and a manifest carries app strings — a locale name, an entity
  // description, a title in the app's own language. `String.length` counts UTF-16 code units, so
  // it under-reports every one of them, and `agents-md.ts` measures the same thing with
  // `Buffer.byteLength` one file away.
  test('bytes counts the bytes on disk, not the code units in the string', async () => {
    const accented = buildManifest({
      ...sources,
      app: { name: 'caf\u00e9-\u65e5\u672c-\ud83d\ude80', version: '1.4.2' },
    });
    await withTempDir(async (path) => {
      const result = await emitManifest({ manifest: accented, path });
      expect(result.bytes).toBe(Bun.file(path).size);
      expect(result.bytes).toBeGreaterThan(manifestJson(accented).length);
    });
  });

  test('a changed manifest over the same path reports changed again', async () => {
    await withTempDir(async (path) => {
      await emitManifest({ manifest: fresh, path });
      expect((await emitManifest({ manifest: moved, path })).changed).toBe(true);
      expect(await Bun.file(path).text()).toBe(manifestJson(moved));
    });
  });
});

/** `policyTree` arrived in a file apps have committed: a regeneration writes it, an upgrade may not ask. */
describe('assertNoDrift · a file written before policyTree', () => {
  const composite = (policyTree?: ActionFact['policyTree']): ManifestSources => ({
    ...sources,
    actions: [
      {
        ...publishPost,
        policy: 'or(post:publish, org:administer)',
        permissions: ['org:administer', 'post:publish'],
        ...(policyTree === undefined ? {} : { policyTree }),
      },
    ],
  });
  const tree = { or: ['post:publish', 'org:administer'] };

  test('of the same code is no drift', async () => {
    await withTempDir(async (path) => {
      await Bun.write(path, manifestJson(buildManifest(composite())));
      expect(
        await assertNoDrift({ manifest: buildManifest(composite(tree)), path }),
      ).toBeUndefined();
    });
  });

  test('of other code is drift, and so is a tree that no longer matches', async () => {
    await withTempDir(async (path) => {
      const manifest = buildManifest(composite(tree));
      await Bun.write(path, manifestJson(fresh));
      expect((await rejectedBy(() => assertNoDrift({ manifest, path }))).code).toBe(
        'X_MANIFEST_DRIFT',
      );
      await Bun.write(path, manifestJson(buildManifest(composite({ and: tree.or }))));
      expect((await rejectedBy(() => assertNoDrift({ manifest, path }))).code).toBe(
        'X_MANIFEST_DRIFT',
      );
    });
  });
});

describe('assertNoDrift', () => {
  test('a freshly emitted file is not drift', async () => {
    await withTempDir(async (path) => {
      await emitManifest({ manifest: fresh, path });
      expect(await assertNoDrift({ manifest: fresh, path })).toBeUndefined();
    });
  });

  test('no committed manifest at all is drift, with the command that writes one', async () => {
    await withTempDir(async (path) => {
      const thrown = await rejectedBy(() => assertNoDrift({ manifest: fresh, path }));
      expect(thrown.code).toBe('X_MANIFEST_DRIFT');
      expect(thrown.cause).toContain('missing or unreadable');
      expect(thrown.fix).toBe('x manifest');
    });
  });

  test('a file built from older code is drift, and names the section that moved', async () => {
    await withTempDir(async (path) => {
      await emitManifest({ manifest: fresh, path });
      const thrown = await rejectedBy(() => assertNoDrift({ manifest: moved, path }));
      expect(thrown.code).toBe('X_MANIFEST_DRIFT');
      expect(thrown.cause).toContain('actions differs');
    });
  });

  // The failure the whole drift gate exists to kill: an agent edits the generated file to say
  // what it wishes were true. A `buildId` an older release left in the file vouches for nothing.
  test.each([
    ['', {}],
    [' under the buildId of a fresh build', { buildId: fresh.buildId }],
  ])('a body edited by hand%s is drift, and names the section', async (_how, id) => {
    await withTempDir(async (path) => {
      const { buildId: _id, ...body } = fresh;
      const edited = { ...body, ...id, app: { name: 'acme', version: '99.0.0' } };
      await Bun.write(path, JSON.stringify(edited));
      const thrown = await rejectedBy(() => assertNoDrift({ manifest: fresh, path }));
      expect(thrown.code).toBe('X_MANIFEST_DRIFT');
      expect(thrown.cause).toContain('app differs');
      expect(thrown.fix).toBe('x manifest');
    });
  });

  test('a top-level key typed into the file is drift too', async () => {
    await withTempDir(async (path) => {
      await Bun.write(path, JSON.stringify({ ...fresh, note: 'by hand' }));
      const thrown = await rejectedBy(() => assertNoDrift({ manifest: fresh, path }));
      expect(thrown.code).toBe('X_MANIFEST_DRIFT');
      expect(thrown.cause).toContain('a key no section names differs');
    });
  });
});

/**
 * `--json` must survive a pipe, and `emitManifest({ stdout: true })` IS the `--json` wire for the
 * manifest. `Bun.stdout.write()` returns a promise this function did not await, so the bytes past
 * the kernel buffer were still queued when the caller exited — the same discard
 * `scripts/stdout-truncation.test.ts` exists for, in the one function whose payload is the largest
 * thing the CLI ever prints.
 *
 * A real process, because the bug is not in-process: it is a property of fd 1 being a pipe and of
 * the runtime's write queue, and no mock reproduces either. Nothing reads until the child is gone,
 * so what it queued rather than wrote is still queued when it exits — asserting the rule instead
 * of racing a reader.
 */
describe('emitManifest to stdout', () => {
  /** Past any pipe buffer a Linux runner holds (~475KB measured), so the queue is non-empty. */
  const ROUTES = 60_000;

  test('every byte is written before the call resolves', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ultimate-manifest-stdout-'));
    try {
      const script = join(dir, 'emit-json.ts');
      await Bun.write(
        script,
        [
          `import { buildManifest } from ${JSON.stringify(join(import.meta.dir, 'build.ts'))};`,
          `import { emitManifest } from ${JSON.stringify(join(import.meta.dir, 'emit.ts'))};`,
          `const routes = Array.from({ length: ${ROUTES} }, (_, i) => ({`,
          "  url: '/p/' + i,",
          "  render: 'static',",
          '}));',
          'const manifest = buildManifest({',
          "  app: { name: 'acme', version: '1.0.0' },",
          '  routes,',
          '  entities: [],',
          '  actions: [],',
          "  locales: ['en'],",
          '});',
          'await emitManifest({ manifest, stdout: true });',
          'process.exit(0);',
        ].join('\n'),
      );

      const proc = Bun.spawn(['bun', script], { stdout: 'pipe', stderr: 'pipe' });
      const code = await proc.exited;
      const out = await new Response(proc.stdout).text();

      expect(code).toBe(0);
      // Truncated output is not JSON, so a parse IS the assertion — plus the count, because a
      // payload that happened to break on a valid boundary would still be a lost manifest.
      const parsed = JSON.parse(out) as Manifest;
      expect(parsed.routes).toHaveLength(ROUTES);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * The consequence of hashing over an INJECTIVE form rather than over what JSON can write down:
 * `buildId` distinguishes `-0`, `NaN` and `±Infinity` where the document cannot, so a fact carrying
 * one round-tripped to a different body than the one hashed and the committed file read as drift.
 * `buildManifest` refuses such a fact now (`X_MANIFEST_FACT_INVALID`), so every manifest that
 * exists is one its own file gives back.
 */
describe('unit · every built manifest comes back from its own written bytes', () => {
  const balance = (amount: JsonValue): ManifestSources => ({
    app: { name: 'acme', version: '1.0.0' },
    actions: [
      {
        name: 'setBalance',
        input: { type: 'object', properties: { amount: { default: amount } } },
        output: {},
        policy: null,
        permissions: [],
        cacheInvalidates: [],
        mcp: { expose: true },
      },
    ],
  });

  test('a -0 default is refused at build, never written as a 0 its buildId disagrees with', () => {
    expect(() => buildManifest(balance(-0))).toThrow('X_MANIFEST_FACT_INVALID');
  });

  test('an ordinary fact round-trips unchanged, which is every fact the framework emits', () => {
    const fresh = buildManifest(balance(0));
    expect(parseManifest(manifestJson(fresh))).toEqual(fresh);
  });
});
