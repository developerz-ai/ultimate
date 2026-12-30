// An island that reads one record must not carry realtime's whole code table. Measured on the
// artifact: `Bun.build` with `minify: false` writes one `// <path>` banner per retained module, so
// the retained SET is read off the chunk and a regression names its file — `errors.ts` (the sync
// node's refusal classes) must be absent, and `page-errors.ts` (the refusals a browser can reach,
// titled through `error-titles.ts`, which the barrel imports bare) present in its place. An island
// that names its own channel with `channelRef()` is held to the same.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry is written INSIDE the package so `@ultimat3/realtime`
// resolves through the workspace, and each banner is resolved back to an absolute path.
import { join, resolve } from 'node:path';

/** Gitignored repo-wide; one directory per process so concurrent runs never delete each other. */
const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `page-errors-bundle-${process.pid}`);
const PACKAGES = resolve(import.meta.dir, '..', '..');

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

/** An island's body: one hook held, or the source given for it. */
interface Island {
  readonly name: string;
  readonly source: string;
}

const hookOnly = (hook: string): Island => ({
  name: hook,
  source: `import { ${hook} } from '@ultimat3/realtime';\nglobalThis.probe = ${hook};\n`,
});

/** What an app's island is: `useChannel` always takes a ref, and `channelRef()` is what makes one. */
const NAMED_CHANNEL: Island = {
  name: 'named-channel',
  source: [
    "import { channelRef, useChannel } from '@ultimat3/realtime';",
    "const feed = channelRef('org-feed', { params: ['orgId'] });",
    'globalThis.probe = [useChannel, feed];',
    '',
  ].join('\n'),
};

async function chunk({ name, source }: Island, minify: boolean): Promise<string> {
  const entry = join(FIXTURE_DIR, `${name}.ts`);
  await Bun.write(entry, source);
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm', minify });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`${name} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  return output.text();
}

/** Every module the chunk kept, the generated entry aside. */
async function retained(island: Island): Promise<string[]> {
  const modules: string[] = [];
  for (const line of (await chunk(island, false)).split('\n')) {
    if (!line.startsWith('// ')) continue;
    const path = resolve(process.cwd(), line.slice(3));
    if (path.startsWith(FIXTURE_DIR) || !path.startsWith(`${PACKAGES}/`)) continue;
    if (await Bun.file(path).exists()) {
      modules.push(path.slice(PACKAGES.length + 1));
    }
  }
  return modules;
}

describe('the browser path to a record', () => {
  for (const hook of ['useRecord', 'useMutation']) {
    test(`${hook} retains the page refusals, never the code table`, async () => {
      const modules = await retained(hookOnly(hook));
      expect(modules).toContain('realtime/src/page-errors.ts');
      expect(modules).not.toContain('realtime/src/errors.ts');
      expect(modules).not.toContain('realtime/src/error-titles-server.ts');
    }, 60_000);
  }
});

// The barrel's one side effect is `error-titles.ts`, in every chunk that reaches it. It registered
// through `@ultimat3/core`'s BARREL, whose own anchors are core's and schema's titles tables — so
// an island that only follows a channel carried two tables it never reads beside the one it does.
// Measured 2026-10-10, Bun 1.4.2, `minify: true`, an island whose whole body is `useChannel`:
// 12,692 B (5,407 gzip) → 8,121 B (3,658 gzip) with the registration through `@ultimat3/core/page`.
describe('what reaching the barrel costs an island that only follows a channel', () => {
  test('realtime titles its own codes, and brings no other package table', async () => {
    const modules = await retained(hookOnly('useChannel'));
    expect(modules).toContain('realtime/src/error-titles.ts');
    expect(modules).toContain('realtime/src/use-channel.ts');
    expect(modules).not.toContain('realtime/src/errors.ts');
    expect(modules).not.toContain('realtime/src/error-titles-server.ts');
    expect(modules).not.toContain('core/src/core-error-codes.ts');
    expect(modules).not.toContain('core/src/schema-error-codes.ts');
    expect(modules).not.toContain('schema/src/error-codes.ts');
    // Nothing of the record store, the outbox or the first-paint wait either.
    expect(modules.filter((module) => /record-|outbox|first-paint/.test(module))).toEqual([]);
  }, 60_000);

  test('the measured size holds', async () => {
    const bytes = new TextEncoder().encode(await chunk(hookOnly('useChannel'), true)).byteLength;
    // 8,121 B when measured; the ceiling is the measurement plus headroom for a reworded title.
    // measured: 8,726 B (2026-11-09, Bun 1.4.4), 8,513 without this change. why: +213 B, core's
    // `boundedCause` in `UltimateError`'s constructor — a cause is cut at 4 KiB in the browser too,
    // so a decoded problem `detail` is bounded (plan 101 slice 02, K2). The ceiling moves by it.
    // measured: 8,816 B (2026-11-09, Bun 1.4.4), 8,726 without this change. why: +90 B, realtime's
    // plan 101 wave B — the `X_CHANNEL_CATCHUP_POLICY_MISMATCH` title (`error-titles.ts`, in every
    // chunk) and `channel-ref.ts` holding each ref's catch-up read. Core's `./page` additions of the
    // same wave add 0 B here (built against the previous `page.ts`: 8,816 either way).
    // measured: 9,001 B (2026-11-09, Bun 1.4.4), 8,816 without this change. why: +185 B, three
    // titles in `error-titles.ts` (every chunk): `X_REPLICATION_SLOT_INVALIDATED`,
    // `X_REPLICATION_SLOT_RECREATED` (plan 101 R3) and `X_OFFLINE_QUEUE_FULL` (R7).
    // measured: 8,397 B (2026-11-10, Bun 1.4.4), 9,027 without this change. why: −630 B, the nine
    // server-only titles (replication, topology, producer conflict) moved to
    // `error-titles-server.ts`, which no island chunk reaches. The ceiling moves down by the saving.
    // measured: 8,495 B (2026-11-12, Bun 1.4.4), 8,397 without this change. why: +98 B, every hook
    // releasing itself through the installed cleanup (`ownedRelease`, `reactivity.ts`; plan 101
    // sweep 9b R7; +78 B) — a forgotten `onCleanup` no longer holds a subscription — and the two
    // install fixes in `page-errors.ts` naming `cleanup: onCleanup` (+20 B), so a hand-built island
    // that follows them keeps it. The ceiling moves by it.
    // 8,556 → 8,713 (2026-11-28, measured 8,712): core's registry derives an error's docs link per
    // code (`errorDocsUrl`, framework-owned codes only), in every graph that constructs one.
    // 8,713 → 8,743 (2026-11-29, measured: 8,742 B). why: +30 B, errorDocsUrl validates the code before building the path (PR #1406): a `..` code
    // escaped `/errors/`.
    // measured: 8,810 B (Bun 1.5.0). why: +68 B for the X_PRESENCE_TTL_EXCEEDED title, which a
    // browser can receive when its channel subscribe or heartbeat cannot renew presence.
    expect(bytes).toBeLessThan(8_811);
  }, 60_000);
});

// `channelRef()` took its refusal from `errors.ts`, whose bare imports are both titles tables: an
// island that named its own channel carried the sync node's titles for one class (#1966).
describe('what naming a channel adds to an island that follows it', () => {
  test('the ref, and no module of the sync node', async () => {
    const modules = await retained(NAMED_CHANNEL);
    expect(modules).toContain('realtime/src/channel-ref.ts');
    expect(modules).toContain('realtime/src/error-titles.ts');
    expect(modules).toContain('realtime/src/use-channel.ts');
    expect(modules).toContain('realtime/src/page-errors.ts');
    expect(modules).not.toContain('realtime/src/errors.ts');
    expect(modules).not.toContain('realtime/src/error-titles-server.ts');
    // By list, so the next module a ref brings is named here and not found in an app's budget.
    const hook = await retained(hookOnly('useChannel'));
    expect(modules.filter((module) => !hook.includes(module))).toEqual([
      'core/src/assert.ts',
      'realtime/src/channel-ref.ts',
    ]);
  }, 60_000);

  // why: a new pin, not a raised one: what naming a channel costs had no figure of its own (#1966).
  test('the measured cost of the ref holds', async () => {
    const [hook, named] = await Promise.all([
      chunk(hookOnly('useChannel'), true),
      chunk(NAMED_CHANNEL, true),
    ]);
    const bytes = (code: string): number => new TextEncoder().encode(code).byteLength;
    // The difference, so a change to what every hook carries is the ceiling above's to judge.
    // measured: 1,431 B (2026-12-25, Bun 1.5.0), 10,173 against 8,742; 3,615 B (12,357) while the
    // refusal came from `errors.ts`. The rest is headroom for a reworded refusal.
    expect(bytes(named) - bytes(hook)).toBeLessThan(1_500);
  }, 60_000);
});
