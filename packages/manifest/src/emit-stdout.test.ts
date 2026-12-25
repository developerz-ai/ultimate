// `emitManifest({ stdout: true })` from a real child process: every byte is out before it resolves.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive, and nothing here may write inside the repo.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { Manifest } from './schema';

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
