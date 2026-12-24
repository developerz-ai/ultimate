// The module graph a ceiling counts: one plain build's metafile and the modules an entry evaluates.
// `serve-graph.test.ts` holds each container role to a count of it, `registry-lazy.test.ts` holds
// `x --help`. A count is a ledger in a `*-ceiling*-fixture.ts`, each raise with its number and reason.

import { expect } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove; the metafile needs a scratch directory.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; the child's argv takes paths already joined.
import { join } from 'node:path';
import { exec } from './exec';

/** A path, not the package name: a `bun -e` script resolves a bare specifier from no file. */
const RENDER_SERVER = Bun.fileURLToPath(import.meta.resolve('@ultimat3/render/server'));

interface MetaInput {
  readonly imports: readonly { readonly path: string; readonly kind: string }[];
}

/** Module path → what it imports, as the bundler's metafile names them. */
export type ModuleGraph = Readonly<Record<string, MetaInput>>;

/**
 * Everything reachable from one file of this directory, lazily or not. A child build, never
 * `Bun.build` in this process: the test preload installs plugins that change what resolves, and the
 * graph under test is the one a plain build sees. Plain but for the server `.tsx` transform, which
 * every graph that loads a component carries: without it Bun 1.4.3 refuses the build (`No matching
 * export … for import "jsxDEV"`, issue #883). Its prelude's one edge per `.tsx` is the edge the
 * runtime loader gives that file.
 */
export async function moduleGraphOf(entry: string): Promise<ModuleGraph> {
  const dir = mkdtempSync(join(tmpdir(), 'serve-graph-'));
  const meta = join(dir, 'meta.json');
  const script = [
    `const { serverTsxBuildPlugin } = await import(${JSON.stringify(RENDER_SERVER)});`,
    'const built = await Bun.build({',
    `  entrypoints: [${JSON.stringify(join(import.meta.dir, entry))}],`,
    "  target: 'bun',",
    `  outdir: ${JSON.stringify(join(dir, 'out'))},`,
    '  metafile: true,',
    '  plugins: [serverTsxBuildPlugin],',
    '  throw: false,',
    '});',
    'if (!built.success) { console.error(built.logs.map(String).join("\\n")); process.exit(1); }',
    `await Bun.write(${JSON.stringify(meta)}, JSON.stringify(built.metafile));`,
  ].join('\n');
  try {
    // Awaited through the CLI's one subprocess boundary, never `Bun.spawnSync`: a synchronous wait
    // holds the test worker's only thread, so a build that does not come back is a worker the
    // test timeout cannot end.
    const child = await exec([process.execPath, '-e', script], {
      // The root, whatever directory the suite runs in: the metafile names paths from it.
      cwd: join(import.meta.dir, '../../..'),
    });
    expect([child.code, child.stderr.slice(0, 400)]).toEqual([0, '']);
    return ((await Bun.file(meta).json()) as { inputs: ModuleGraph }).inputs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every module evaluated when `roots` are: static edges only — an `await import()` is a choice. */
export function evaluatedWith(inputs: ModuleGraph, roots: readonly string[]): readonly string[] {
  const seen = new Set<string>(roots);
  const stack = [...roots];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const edge of inputs[current]?.imports ?? []) {
      if (edge.kind === 'dynamic-import' || seen.has(edge.path)) continue;
      if (inputs[edge.path] === undefined) continue;
      seen.add(edge.path);
      stack.push(edge.path);
    }
  }
  return [...seen];
}
