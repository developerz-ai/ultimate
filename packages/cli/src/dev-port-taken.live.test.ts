// A port `x dev` was about to bind, taken by somebody else first. Real processes: `--port 0` ended
// `X_CLI_UNEXPECTED: Failed to start server. Is port 40681 in use?` in CI, for a port nobody had
// chosen (#1893). No luck in it: the fixture app itself takes the port, once `x dev` found it free
// and before it binds it.

import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import { allowHost, bindFreePorts } from '@ultimat3/testing';
import { CLI_COMMAND_ENV } from './cli-runner';
import { descendantsOf, leftovers, pump, reap, reapIn, waitFor } from './dev-live-fixture';
import { writtenLock } from './dev-lock-file';
import { processRoot } from './process-root-fixture';

const TIMEOUT_MS = paced(120_000);
const ROOT = processRoot(join(import.meta.dir, '..', '.dev-port-fixture'));
const STATE = join(ROOT, '.x');
/** Which port each boot is to lose: 0 the web role's, 1 the sync role's beside it, null neither. */
const LOSES = join(STATE, 'loses.json');
/** The `--port` of every child that got as far as the app, in order. */
const BOOTS = join(STATE, 'boots.json');
const SERVICE = 'apps/web/app/greet/service.ts';
const FILES: Readonly<Record<string, string>> = {
  'package.json': '{"name":"dev-port","version":"1.0.0"}',
  // Its own repository, so the watcher's ignore walk stops here (see `cmd-dev-fixture.ts`).
  '.git/HEAD': 'ref: refs/heads/main\n',
  'app.config.ts': "export const config = { name: 'dev-port' };\n",
  [SERVICE]: "export const greeting = (): string => 'one';\n",
  // Imported between the preflight and the bind, once per process: the stranger that wins the race.
  'apps/web/app/greet/queries.ts': `import { readFileSync, writeFileSync } from 'node:fs';
import { allow } from '@ultimat3/policy';
import { from, query, t } from '@ultimat3/query';
import { greeting } from './service';
const read = (path: string) => JSON.parse(readFileSync(path, 'utf-8'));
const port = Number(process.argv[process.argv.lastIndexOf('--port') + 1]);
const boots = read(${JSON.stringify(BOOTS)});
writeFileSync(${JSON.stringify(BOOTS)}, JSON.stringify([...boots, port]));
const lost = read(${JSON.stringify(LOSES)})[boots.length] ?? null;
if (lost !== null) Bun.serve({ hostname: 'localhost', port: port + lost, fetch: () => new Response() });
export const greetingRead = query({
  input: t.object({}),
  policy: allow('public'),
  sql: () => from<{ id: string }>('greetings', () => [{ id: greeting() }]).orderBy('id'),
});
`,
};

const scaffold = async (loses: readonly (number | null)[]): Promise<void> => {
  const files = { ...FILES, '.x/loses.json': JSON.stringify(loses), '.x/boots.json': '[]' };
  for (const [path, contents] of Object.entries(files)) await Bun.write(join(ROOT, path), contents);
};

const boots = async (): Promise<readonly number[]> => await Bun.file(BOOTS).json();

/** Every document on fd 1: `--json` promises its reader one. */
const documents = (text: string): readonly Record<string, unknown>[] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('{"ok"'))
    .map((line) => JSON.parse(line));

const dev = (port: number, env: Readonly<Record<string, string>> = {}) =>
  Bun.spawn(['bun', join(import.meta.dir, 'bin.ts'), 'dev', '--port', String(port), '--json'], {
    cwd: ROOT,
    // A reader whose command is `x` itself, so the fix reads as it was thrown.
    env: { ...Bun.env, METRICS_PORT: '0', [CLI_COMMAND_ENV]: 'x', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

afterEach(async () => {
  await reapIn(ROOT);
  await rm(ROOT, { recursive: true, force: true });
});

describe('live · a port another process took before x dev bound it', () => {
  test(
    'one the supervisor picked is another pick, web or sync: one document, and a restart stays on it',
    async () => {
      await scaffold([0, 1]);
      const supervisor = dev(0);
      const output = pump(supervisor.stdout);
      const logs = pump(supervisor.stderr);
      const started = new Set<number>([supervisor.pid]);
      try {
        await Promise.race([
          waitFor(output, '"command":"dev"'),
          supervisor.exited.then((code) =>
            expect.unreachable(`x dev ended ${String(code)}: ${output.seen()}\n${logs.seen()}`),
          ),
        ]);
        for (const pid of descendantsOf(supervisor.pid)) started.add(pid);
        const [answer] = documents(output.seen());
        expect(answer).toMatchObject({ ok: true, command: 'dev' });
        const url = new URL(String(Reflect.get(Object(answer?.['data']), 'url')));
        const tried = await boots();
        expect(tried).toHaveLength(3);
        expect(new Set(tried).size).toBe(3);
        expect(Number(url.port)).toBe(tried[2] ?? 0);
        expect(logs.seen()).not.toContain('X_CLI_UNEXPECTED');

        await Bun.write(join(ROOT, SERVICE), "export const greeting = (): string => 'two';\n");
        // real-clock: another process restarts on its own time
        while ((await boots()).length < 4) await Bun.sleep(50);
        expect((await boots())[3]).toBe(tried[2] ?? 0);
        allowHost(url.host);
        const ready = async (): Promise<boolean> =>
          await fetch(new URL('/readyz', url)).then(
            (response) => response.ok,
            () => false,
          );
        // real-clock: as above
        while (!(await ready())) await Bun.sleep(50);
        for (const pid of descendantsOf(supervisor.pid)) started.add(pid);
        supervisor.kill('SIGINT');
        expect(await supervisor.exited).toBe(0);
        expect(await leftovers(ROOT, Number(url.port))).toEqual({ pids: [], port: false });
      } finally {
        await reap([...started, ...descendantsOf(supervisor.pid)]);
      }
    },
    TIMEOUT_MS * 2,
  );

  test(
    'a Ctrl-C between the two children leaves no lock',
    async () => {
      await scaffold([0]);
      const supervisor = dev(0);
      const logs = pump(supervisor.stderr);
      const started = new Set<number>([supervisor.pid]);
      try {
        while (writtenLock(STATE)?.pid !== supervisor.pid) {
          if (supervisor.exitCode !== null) return expect.unreachable(logs.seen());
          for (const pid of descendantsOf(supervisor.pid)) started.add(pid);
          await Bun.sleep(1); // real-clock: another process hands its lock over on its own time
        }
        supervisor.kill('SIGINT');
        await supervisor.exited;
        expect(writtenLock(STATE)).toBeUndefined();
        expect((await leftovers(ROOT, undefined)).pids).toEqual([]);
      } finally {
        await reap([...started, ...descendantsOf(supervisor.pid)]);
      }
    },
    TIMEOUT_MS,
  );

  test.each([0, 1])(
    'one the person typed is refused by its code, with a port that is free (port + %i)',
    async (lost) => {
      const { port, code, stdout } = await bindFreePorts(
        async ([port = 0]) => {
          await scaffold([lost]);
          const child = dev(port);
          const [stdout, code] = await Promise.all([
            new Response(child.stdout).text(),
            child.exited,
            new Response(child.stderr).text(),
          ]);
          return { port, code, stdout };
        },
        { pair: true },
      );
      expect(await boots()).toEqual([port]);
      const answers = documents(stdout);
      expect(answers).toHaveLength(1);
      expect(answers[0]).toMatchObject({ ok: false, findings: [{ code: 'X_PORT_IN_USE' }] });
      expect(code).toBe(1);
      const said = JSON.stringify(answers);
      expect(said).toContain(
        lost === 0 ? `:${String(port)} is already bound by ` : `needs port ${String(port + 1)}`,
      );
      const named = Number(/"fix":"x dev --port (\d+)/.exec(said)?.[1]);
      expect(named).toBeGreaterThan(0);
      expect([port - 1, port, port + 1]).not.toContain(named);
      expect(writtenLock(STATE)).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  // `localhost` is one of the two: there the port is taken, on the other somebody else's page.
  test.each(['127.0.0.1', '::1'])(
    'a child whose picked port %s has before it boots prints nothing and leaves the lock to its supervisor',
    async (hostname) => {
      await scaffold([]);
      const holder = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
      try {
        const child = dev(holder.port ?? 0, {
          ULTIMATE_DEV_CHILD: 'port-picked',
          ULTIMATE_DEV_SUPERVISOR_PID: String(process.pid),
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stdout }).toEqual({ code: 76, stdout: '' });
        expect(stderr).not.toContain('X_PORT_IN_USE');
        // `x stop` meets the retry here: this pid is the one that would start the next child.
        expect(writtenLock(STATE)?.pid).toBe(process.pid);
        expect(await boots()).toEqual([]);
      } finally {
        await holder.stop(true);
      }
    },
    TIMEOUT_MS,
  );
});
