// What `x g sign-in --password` prints after its files: only the steps this app still lacks, in an
// order each of them runs in. The whole way to a signed-in page is `packages/cli/e2e/sign-in.e2e.test.ts`'s.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { writeNewApp } from './cmd-new';
import { dispatch } from './dispatch';
import { signInNext } from './generate-sign-in-next';
import { SIGN_IN_EMAIL, SIGN_IN_PASSWORD, SIGN_IN_SEED_FILE } from './templates/sign-in-seed';

let root = '';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-sign-in-next-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const write = (path: string, text: string): Promise<number> => Bun.write(join(root, path), text);

/** An app the generator has just run in: the seed, and the manifest `x new` wrote. */
const app = async (options: { readonly migrated: boolean }): Promise<void> => {
  await write(SIGN_IN_SEED_FILE, 'export const seed = 1;\n');
  await write('package.json', '{ "scripts": { "setup": "bun bin/setup.ts" } }\n');
  if (options.migrated) await write('packages/db/migrations/20260101000000_initial.sql', '\n');
};

/** The lock of an `x dev` that is running: this process is alive, as its child is. */
const running = (url: string): Promise<number> =>
  write('.x/dev.lock', JSON.stringify({ pid: process.pid, port: Number(new URL(url).port), url }));

const POSTGRES = { DATABASE_URL: 'postgres://app:app@localhost:5432/app' };

describe('unit · the steps from a written sign-in to a signed-in page', () => {
  test('an app that is set up owes the seed, then x dev', async () => {
    await app({ migrated: true });
    expect(await signInNext(root, {})).toEqual({
      steps: ['x db seed sign-in', 'x dev'],
      url: 'http://localhost:3000/auth/sign-in',
    });
    expect((await signInNext(root, { PORT: '4100' }))?.url).toBe(
      'http://localhost:4100/auth/sign-in',
    );
  });

  test('one that never was owes its setup, which runs every seed itself', async () => {
    await app({ migrated: false });
    expect((await signInNext(root, {}))?.steps).toEqual(['bun run setup', 'x dev']);
  });

  test('beside a running x dev: stopped first when it holds the database, else left alone', async () => {
    await app({ migrated: true });
    await running('http://localhost:3007');
    // The embedded database has one writer: the bare seed is X_DEV_ALREADY_RUNNING.
    expect(await signInNext(root, {})).toEqual({
      steps: ['x stop', 'x db seed sign-in', 'x dev'],
      url: 'http://localhost:3007/auth/sign-in',
    });
    expect(await signInNext(root, POSTGRES)).toEqual({
      steps: ['x db seed sign-in'],
      url: 'http://localhost:3007/auth/sign-in',
    });
  });

  test('an app that was handed no seed is told nothing it could not run', async () => {
    await write('package.json', '{}\n');
    expect(await signInNext(root, {})).toBeUndefined();
  });
});

describe('unit · x g sign-in prints them', () => {
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    await dispatch({
      argv: [...argv, '--json'],
      cwd: root,
      env: {},
      bunVersion: Bun.version,
      write: (line) => out.push(line),
    });
    return JSON.parse(out.join('\n')) as {
      readonly summary: string;
      readonly data: { readonly next?: readonly string[]; readonly signIn?: unknown };
    };
  };

  test('--password: the lines, the page and who signs in, in the summary and in data', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    const { summary, data } = await run('g', 'sign-in', '--password');
    const next = data.next ?? [];
    expect(next).toHaveLength(2);
    expect(summary).toContain(` — next: ${next.join(' && ')}   # then open `);
    expect(summary).toContain('/auth/sign-in and sign in as ');
    expect(data.signIn).toEqual({
      url: 'http://localhost:3000/auth/sign-in',
      email: SIGN_IN_EMAIL,
      password: SIGN_IN_PASSWORD,
    });
    // The person the summary names is the one the seed writes.
    const seed = await Bun.file(join(root, SIGN_IN_SEED_FILE)).text();
    expect(seed).toContain(`'${SIGN_IN_EMAIL}'`);
    expect(seed).toContain(`'${SIGN_IN_PASSWORD}'`);
  }, 60_000);

  test('--oidc writes no person: who signs in is the issuer’s to say', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    const { data } = await run('g', 'sign-in', '--oidc', 'corp-sso');
    expect(data.next).toBeUndefined();
    expect(await Bun.file(join(root, SIGN_IN_SEED_FILE)).exists()).toBe(false);
  }, 60_000);

  test('an app with no packages/db is handed no seed, and no line that needs one', async () => {
    await writeNewApp(root, { name: 'probe', example: true });
    await rm(join(root, 'packages/db'), { recursive: true });
    const { data } = await run('g', 'sign-in', '--password');
    expect(data.next).toBeUndefined();
    expect(await Bun.file(join(root, SIGN_IN_SEED_FILE)).exists()).toBe(false);
  }, 60_000);
});
