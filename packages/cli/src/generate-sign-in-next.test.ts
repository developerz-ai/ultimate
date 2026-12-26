// What `x g sign-in --password` prints after its files: the steps to a signed-in page, in an order each
// of them runs in and in every state an app can be in. The whole way to a signed-in page is `packages/cli/e2e/sign-in.e2e.test.ts`'s.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { resetRegistries } from './cmd-dev-fixture';
import { writeNewApp } from './cmd-new';
import { dispatch } from './dispatch';
import { runsSignInSeed, signInNext } from './generate-sign-in-next';
import { linkOnce } from './link-fixture';
import {
  SIGN_IN_EMAIL,
  SIGN_IN_PASSWORD,
  SIGN_IN_SEED_FILE,
  signInSeedFiles,
} from './templates/sign-in-seed';

let root = '';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-sign-in-next-'));
});
afterEach(async () => {
  // `db seed` loads the whole app: its entities would be the next app's duplicates.
  resetRegistries();
  await rm(root, { recursive: true, force: true });
});

const write = (path: string, text: string): Promise<number> => Bun.write(join(root, path), text);

/** An app the generator has just run in: installed, and with its first migration written or not. */
const app = async (options: { readonly written: boolean }): Promise<void> => {
  await write('node_modules/@ultimat3/cli/package.json', '{}\n');
  if (options.written) await write('packages/db/migrations/20260101000000_initial.sql', '\n');
};

/** What puts the person there, whatever has run before: each does nothing where it is done. */
const ROWS = ['x db migrate', 'x db seed sign-in'];

/** The lock of an `x dev` that is running: this process is alive, as its child is. */
const running = (url: string): Promise<number> =>
  write('.x/dev.lock', JSON.stringify({ pid: process.pid, port: Number(new URL(url).port), url }));

const POSTGRES = { DATABASE_URL: 'postgres://app:app@localhost:5432/app' };

describe('unit · the steps from a written sign-in to a signed-in page', () => {
  // A clone has the migration files and an empty database: seeded alone, the person signs in and the
  // page behind the form is a 500 over tables nobody made. No file says which of the two it is.
  test('the migrations before the seed, which is there whatever else ran', async () => {
    await app({ written: true });
    expect(await signInNext(root, {})).toEqual({
      steps: [...ROWS, 'x dev'],
      url: 'http://localhost:3000/auth/sign-in',
    });
    expect((await signInNext(root, { PORT: '4100' })).url).toBe(
      'http://localhost:4100/auth/sign-in',
    );
  });

  test('an app with no migration writes its first, and one never installed is installed', async () => {
    await app({ written: false });
    expect((await signInNext(root, {})).steps).toEqual(['x db gen initial', ...ROWS, 'x dev']);
    await rm(join(root, 'node_modules'), { recursive: true });
    expect((await signInNext(root, {})).steps).toEqual([
      'bun install',
      'x db gen initial',
      ...ROWS,
      'x dev',
    ]);
  });

  // The script is the app's own: one that only installed left nobody to sign in as.
  test('no `setup` script stands in for a step', async () => {
    await app({ written: false });
    const { steps } = await signInNext(root, {});
    await write('package.json', '{ "scripts": { "setup": "bun install" } }\n');
    expect((await signInNext(root, {})).steps).toEqual(steps);
  });

  test('beside a running x dev: stopped first when it holds the database, else left alone', async () => {
    await app({ written: true });
    await running('http://localhost:3007');
    // The embedded database has one writer: the bare seed is X_DEV_ALREADY_RUNNING. It starts again
    // where it was: a bare `x dev` would answer on 3000, and the printed page on nothing.
    expect(await signInNext(root, {})).toEqual({
      steps: ['x stop', ...ROWS, 'x dev --port 3007'],
      url: 'http://localhost:3007/auth/sign-in',
    });
    expect((await signInNext(root, { PORT: '3007' })).steps.at(-1)).toBe('x dev');
    expect(await signInNext(root, POSTGRES)).toEqual({
      steps: ROWS,
      url: 'http://localhost:3007/auth/sign-in',
    });
  });

  // `--host` and `--tls` are not in the lock's own words, so the page named is the one the printed
  // command serves, never the address the stopped server had.
  test('a restart is described by the command it prints', async () => {
    await app({ written: true });
    await running('https://192.168.1.20:3007');
    const { steps, url } = await signInNext(root, {});
    expect(steps.at(-1)).toBe('x dev --port 3007');
    expect(url).toBe('http://localhost:3007/auth/sign-in');
    // Left running, it is where it says it is.
    expect((await signInNext(root, POSTGRES)).url).toBe('https://192.168.1.20:3007/auth/sign-in');
  });
});

/** `x` in the app, its answer as the text `--json` prints. */
const x = async (env: Readonly<Record<string, string>>, ...argv: readonly string[]) => {
  const out: string[] = [];
  await dispatch({
    argv: [...argv, '--json'],
    cwd: root,
    env,
    bunVersion: Bun.version,
    write: (line) => out.push(line),
  });
  return out.join('\n');
};

describe('unit · the seed it hands over stays out of production', () => {
  // By the environment and the tier a run asks for, never by the database: what wiki/Auth.md says.
  test.each([
    [{}, true],
    [{ ULTIMATE_ENV: 'staging' }, true],
    [{ ULTIMATE_ENV: 'production' }, false],
    [{ NODE_ENV: 'production' }, false],
    [{ ULTIMATE_ENV: 'production', ULTIMATE_SEED_TIER: 'dev' }, true],
    [{ ULTIMATE_SEED_TIER: 'reference' }, false],
  ])('under %j it runs: %p', (env, runs) => {
    expect(runsSignInSeed(env)).toBe(runs);
  });

  test('refused by its tier, before a database is opened, and no part of a whole pass', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    linkOnce(join(import.meta.dir, '../node_modules'), join(root, 'node_modules'));
    for (const file of signInSeedFiles()) await write(file.path, String(file.contents));
    // Port 1 answers nobody: a run that opened the database would say so instead.
    const env = { ULTIMATE_ENV: 'production', DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' };
    const refused = await x(env, 'db', 'seed', 'sign-in');
    expect(refused).toContain('X_SEED_ENVIRONMENT');
    expect(refused).toContain('is tier dev');
    const pass = JSON.parse(await x(env, 'db', 'seed', '--dry-run')) as { readonly ok: boolean };
    expect(pass.ok).toBe(true);
    expect(JSON.stringify(pass)).not.toContain('sign-in');
    // It is there to be found: development lists it.
    expect(await x({}, 'db', 'seed', '--dry-run')).toContain('sign-in');
  }, 60_000);
});

describe('unit · x g sign-in prints them', () => {
  const run = (...argv: string[]) => runIn({}, ...argv);
  const runIn = async (env: Readonly<Record<string, string>>, ...argv: string[]) => {
    return JSON.parse(await x(env, ...argv)) as {
      readonly summary: string;
      readonly data: {
        readonly next?: readonly string[];
        readonly signIn?: { readonly url: string; readonly ifInserted: unknown };
      };
    };
  };

  test('--password: the lines, the page and who signs in, in the summary and in data', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    const { summary, data } = await run('g', 'sign-in', '--password');
    const next = data.next ?? [];
    // Never installed, never migrated: the steps end in the page all the same.
    expect(next[0]).toBe('bun install');
    expect(next.at(-2)).toEndWith(' db seed sign-in');
    expect(summary).toContain(` — next: ${next.join(' && ')}   # then open `);
    expect(summary).toContain(
      `/auth/sign-in: if the seed says 1 inserted, sign in as ${SIGN_IN_EMAIL}`,
    );
    expect(summary).toEndWith('; if skipped, that account keeps its own password');
    // An address that has an account keeps it: the pair is the seed's only where it inserted one.
    expect(data.signIn).toEqual({
      url: 'http://localhost:3000/auth/sign-in',
      ifInserted: { email: SIGN_IN_EMAIL, password: SIGN_IN_PASSWORD },
    });
    // The person the summary names is the one the seed writes.
    const seed = await Bun.file(join(root, SIGN_IN_SEED_FILE)).text();
    expect(seed).toContain(`'${SIGN_IN_EMAIL}'`);
    expect(seed).toContain(`'${SIGN_IN_PASSWORD}'`);
  }, 60_000);

  // `x db seed sign-in` is X_SEED_ENVIRONMENT there, so the chain stopped in its middle.
  test('where the environment runs no dev seed, no line and no person is named', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    const env = { ULTIMATE_ENV: 'production' };
    const { summary, data } = await runIn(env, 'g', 'sign-in', '--password');
    // Written all the same: the seed is for the checkout it is committed in.
    expect(await Bun.file(join(root, SIGN_IN_SEED_FILE)).exists()).toBe(true);
    expect(summary).toStartWith('wrote ');
    expect(summary).not.toContain('seed');
    expect(summary).not.toContain(SIGN_IN_PASSWORD);
    expect([data.next, data.signIn]).toEqual([undefined, undefined]);
    // A deploy that says it takes the tier is handed the lines: the seed runs there.
    const taken = await runIn(
      { ...env, ULTIMATE_SEED_TIER: 'dev' },
      ...['g', 'sign-in', '--password', '--force'],
    );
    expect(taken.data.next?.join()).toContain('db seed sign-in');
  }, 60_000);

  test('--oidc writes no person: who signs in is the issuer’s to say', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    const { data } = await run('g', 'sign-in', '--oidc', 'corp-sso');
    expect(data.next).toBeUndefined();
    expect(await Bun.file(join(root, SIGN_IN_SEED_FILE)).exists()).toBe(false);
  }, 60_000);

  test('--oidc beside a seed of that name, which this run did not write, names nobody', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    await write(SIGN_IN_SEED_FILE, 'export const seed = 1;\n');
    const { summary, data } = await run('g', 'sign-in', '--oidc', 'corp-sso');
    expect(data.next).toBeUndefined();
    expect(data.signIn).toBeUndefined();
    expect(summary).not.toContain(SIGN_IN_PASSWORD);
  }, 60_000);

  test('an app with no packages/db is handed no seed, and no line that needs one', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    await rm(join(root, 'packages/db'), { recursive: true });
    const { data } = await run('g', 'sign-in', '--password');
    expect(data.next).toBeUndefined();
    expect(await Bun.file(join(root, SIGN_IN_SEED_FILE)).exists()).toBe(false);
  }, 60_000);
});
