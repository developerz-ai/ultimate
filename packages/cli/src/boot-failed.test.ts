// A boot that fails is one JSON line and an exit code, in the real process: production read about
// 25 plain lines of Bun's own dump per failed pod, with no `level`, `role` or `ts`, so no query on
// `level=fatal` returned any of them (18 failed migrate pods in one hour, 2026-12-21).

import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun ships no path join.
import { tempTree } from '@ultimat3/testing';

// Under the package, so the entry's import of the source resolves this workspace's dependencies.
const tree = tempTree('boot-failed-', { inPackage: join(import.meta.dir, '..') });
const dir = tree.path;
afterAll(() => tree.dispose());

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function boot(body: string, env: Record<string, string>): Promise<Ran> {
  const entry = join(dir, `${crypto.randomUUID()}.ts`);
  await Bun.write(
    entry,
    `import { runRole } from '${join(import.meta.dir, 'serve.ts')}';\nconst input = { root: '${dir}', env: Bun.env };\n${body}\n`,
  );
  const child = Bun.spawn([process.execPath, entry], {
    env: { PATH: Bun.env['PATH'] ?? '', LOG_FORMAT: 'json', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

const lines = (text: string): readonly string[] => text.split('\n').filter((line) => line !== '');

describe('a container entry whose boot fails', () => {
  test('writes one fatal JSON line with the role, code, cause and fix, and exits 1', async () => {
    const ran = await boot('await runRole(input);', { ROLE: 'webb' });
    expect(ran.code).toBe(1);
    const written = lines(ran.stderr + ran.stdout);
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0] ?? '') as Record<string, unknown>;
    expect(line).toMatchObject({
      level: 'fatal',
      msg: 'ultimate boot failed',
      role: 'webb',
      code: 'X_ROLE_UNKNOWN',
    });
    expect(String(line['fix']).length).toBeGreaterThan(0);
    expect(String(line['cause'])).toContain('webb');
    expect(typeof line['stack']).toBe('string');
  }, 30_000);

  test('an entry that catches the refusal keeps it: no exit under it, no listener left', async () => {
    const ran = await boot(
      [
        'const code = await runRole(input).then(() => "none", (error) => error.code);',
        'await Bun.sleep(50);',
        "console.log(JSON.stringify({ code, left: process.listenerCount('uncaughtException') }));",
      ].join('\n'),
      { ROLE: 'webb' },
    );
    expect(ran.code).toBe(0);
    expect(JSON.parse(lines(ran.stdout)[0] ?? '')).toEqual({ code: 'X_ROLE_UNKNOWN', left: 0 });
  }, 30_000);

  test('a supervised child says it once, on the line its supervisor points at', async () => {
    const ran = await boot('await runRole(input);', {
      ROLE: 'webb',
      ULTIMATE_CHILD: '0/2',
    });
    expect(ran.code).toBe(1);
    const levels = lines(ran.stderr + ran.stdout).map(
      (text) => (JSON.parse(text) as { readonly level?: string }).level,
    );
    expect(levels.length).toBe(1);
  }, 30_000);
});
