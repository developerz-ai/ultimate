// A gate to kill, run as `bun verify-orphans-fixture.ts <mark> <hangs|leaves|collects>`: the real runner over
// one step. `hangs` waits on a tree that ignores every signal it can, one of it in a session of its
// own and re-parented away from the gate; `leaves` ends green with a background process running;
// `collects` ends green after collecting its garbage over and over beside a child that must live.

import { exec } from './exec';
import { runVerify } from './verify-run';

/** Set on every process of the tree, so a test finds them whatever became of their parents. */
export const ORPHAN_MARK = 'ULTIMATE_ORPHAN_TEST_MARK';

const HANGS = `trap '' TERM INT HUP; (setsid sleep 300 &); sleep 300 & sleep 300`;
const LEAVES = 'sleep 300 >/dev/null 2>&1 &';
const COLLECTS = 'sleep 2';

if (import.meta.main) {
  const [, , mark = '', mode = ''] = process.argv;
  const result = await runVerify(
    [
      {
        name: 'e2e',
        summary: mode,
        run: async (ctx) => {
          const script = mode === 'hangs' ? HANGS : mode === 'leaves' ? LEAVES : COLLECTS;
          const env = { [ORPHAN_MARK]: mark };
          const collecting = mode === 'collects' ? setInterval(() => Bun.gc(true), 20) : undefined;
          const ran = await ctx.runner(['sh', '-c', script], { cwd: '/', env });
          clearInterval(collecting);
          return { ok: ran.ok, findings: [] };
        },
      },
    ],
    { root: '/nowhere', runner: exec },
  );
  process.exit(result.exitCode);
}
