// The hop that brings a framework table writes its schema dump (#1807): the installed CLI's own
// `refreshSchemaDump` runs in the app, before the gate's `verify`, and only where a dump is owed.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory or recursive-remove primitive.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { ExecResult, Runner } from './exec';
import { exec } from './exec';
import { runHopGate } from './upgrade-gate';
import type { HopSchemaDump } from './upgrade-gate-schema';
import { refreshHopSchemaDump, schemaDumpScript } from './upgrade-gate-schema';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const temp = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'x-upgrade-gate-schema-'));
  roots.push(root);
  return root;
};

const withMigrations = async (): Promise<string> => {
  const root = await temp();
  await mkdir(join(root, 'packages/db/migrations'), { recursive: true });
  return root;
};

const answer = (command: readonly string[], stdout: string, code = 0): ExecResult => ({
  command,
  code,
  ok: code === 0,
  stdout,
  stderr: '',
  durationMs: 1,
});

const WRITTEN: { readonly schemaDump: HopSchemaDump } = {
  schemaDump: {
    status: 'written',
    written: ['packages/db/schema/framework/04_tables/x_webhook_endpoints.sql'],
    removed: [],
  },
};

describe('unit · refreshHopSchemaDump', () => {
  test('an app with no migrations and no dump owes none: nothing is spawned', async () => {
    const calls: string[][] = [];
    const runner: Runner = async (command) => {
      calls.push([...command]);
      return answer(command, '');
    };
    expect(await refreshHopSchemaDump(runner, await temp())).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test('the installed refresh is run in the app and its answer read', async () => {
    const root = await withMigrations();
    const runner: Runner = async (command, options) => {
      expect(options.cwd).toBe(root);
      expect(command.slice(1, 2)).toEqual(['--eval']);
      return answer(command, JSON.stringify(WRITTEN));
    };
    expect(await refreshHopSchemaDump(runner, root)).toEqual(WRITTEN.schemaDump);
  });

  test('an answer it cannot read is said as unread, never as current', async () => {
    const root = await withMigrations();
    const runner: Runner = async (command) => answer(command, 'SyntaxError: nope', 1);
    const refreshed = await refreshHopSchemaDump(runner, root);
    expect(refreshed?.status).toBe('unread');
    expect(refreshed?.finding?.cause).toContain('SyntaxError: nope');
  });

  test('the script runs the real refresh and prints the document the gate reads', async () => {
    const root = await temp();
    const script = schemaDumpScript(join(import.meta.dir, 'index.ts'));
    const ran = await exec([process.execPath, '--eval', script], { cwd: root });
    expect(ran.stderr).toBe('');
    expect(JSON.parse(ran.stdout)).toEqual({
      schemaDump: { status: 'skipped', written: [], removed: [] },
    });
  });
});

describe('unit · the schema dump script, owed a dump', () => {
  // #1807 itself: a dump written before a release added framework tables gains them in this hop.
  test('writes the framework tables the release adds, through the real refresh', async () => {
    const root = await temp();
    await mkdir(join(root, 'packages/db/schema'), { recursive: true });
    const script = schemaDumpScript(join(import.meta.dir, 'index.ts'));
    const ran = await exec([process.execPath, '--eval', script], { cwd: root });
    const document = JSON.parse(ran.stdout) as { schemaDump: HopSchemaDump };
    expect(document.schemaDump.status).toBe('written');
    const table = 'packages/db/schema/framework/04_tables/x_webhook_endpoints.sql';
    expect(document.schemaDump.written).toContain(table);
    expect(await Bun.file(join(root, table)).exists()).toBe(true);
  }, 60_000);

  test('an unread refresh points at the dump-only refresh, never at x db gen', async () => {
    const root = await withMigrations();
    const runner: Runner = async (command) => answer(command, '', 1);
    const fix = (await refreshHopSchemaDump(runner, root))?.finding?.fix ?? '';
    expect(fix).toStartWith('bun --eval ');
    expect(fix).toContain('refreshSchemaDump');
    expect(fix).not.toContain('x db gen');
  });
});

describe('unit · runHopGate, the schema dump', () => {
  test('is refreshed before verify, so drift judges the dump the hop leaves', async () => {
    const root = await withMigrations();
    const calls: string[] = [];
    const runner: Runner = async (command) => {
      const eval_ = command[1] === '--eval';
      calls.push(eval_ ? 'schema' : command.slice(2).join(' '));
      return answer(command, JSON.stringify(eval_ ? WRITTEN : { ok: true, summary: 'ok' }));
    };
    const stages: string[] = [];
    const gate = await runHopGate({ runner, root, onStage: (stage) => stages.push(stage) });
    expect(gate.schemaDump).toEqual(WRITTEN.schemaDump);
    expect(calls.indexOf('schema')).toBeGreaterThan(-1);
    expect(calls.indexOf('schema')).toBeLessThan(calls.indexOf('verify --json'));
    expect(stages).toContain('schema');
  });
});
