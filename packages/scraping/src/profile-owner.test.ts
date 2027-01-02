// The profile of a worker that was killed is removed by the next one to start a browser, and one
// somebody still runs in, or whose owner cannot be told, is not.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no mkdtemp, mkdir, symlink or recursive-remove primitive.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no hostname() or tmpdir().
import { hostname, tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { POSIX_TEMP_ROOT, throwawayProfile } from './cdp-launch-profile';
import { claimProfile, PROFILE_PREFIX, sweepProfiles } from './profile-owner';

const roots: string[] = [];
const tempRoot = (parent = tmpdir()): string => {
  const root = mkdtempSync(join(parent, 'x-own-'));
  roots.push(root);
  return root;
};

const profile = (root: string, name: string, owner?: string): string => {
  const path = join(root, `${PROFILE_PREFIX}${name}`);
  mkdirSync(join(path, 'Default'), { recursive: true });
  writeFileSync(join(path, 'Default', 'Cookies'), 'a session');
  if (owner !== undefined) writeFileSync(join(path, 'ultimate-owner'), owner);
  return path;
};

/** Where this process says its pid was numbered. */
const here = (): string => {
  const path = profile(tempRoot(), 'here01');
  claimProfile(path);
  return readFileSync(join(path, 'ultimate-owner'), 'utf8').split('\n')[0] ?? '';
};

/** A process id that was somebody's and is nobody's now. */
const deadPid = async (): Promise<number> => {
  const child = Bun.spawn([process.execPath, '--version'], { stdout: 'ignore' });
  await child.exited;
  return child.pid;
};

describe('unit · a profile whose owner is gone', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  test('is removed by the next launch, and the one it makes names this process', async () => {
    // A long ambient TMPDIR would make the launcher sweep its fallback instead of the fixture.
    const root = tempRoot(process.platform === 'win32' ? tmpdir() : POSIX_TEMP_ROOT);
    const left = profile(root, 'dead01', `${here()}\n${String(await deadPid())}\n`);
    const mine = throwawayProfile(root);
    roots.push(mine.path);
    expect(mine.tempRoot).toBe(root);
    expect(existsSync(left)).toBe(false);
    expect(await Bun.file(join(mine.path, 'ultimate-owner')).text()).toBe(
      `${here()}\n${String(process.pid)}\n`,
    );
  });

  test.skipIf(process.platform !== 'linux')(
    'is found whichever release left it: the owner is spelled as 33.5 spelled it',
    async () => {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const spelled = `${hostname()}/${boot}/${readlinkSync('/proc/self/ns/pid')}`;
      const root = tempRoot();
      const left = profile(root, 'dead33', `${spelled}\n${String(await deadPid())}\n`);
      sweepProfiles(root);
      expect(existsSync(left)).toBe(false);
    },
  );

  test('is kept when its owner runs, is on another machine, or is not named', async () => {
    const root = tempRoot();
    const dead = String(await deadPid());
    const kept = [
      profile(root, 'other1', `another-machine\n${dead}\n`),
      // A container on the host's network has the host's name, and pids of its own.
      profile(root, 'named1', `${hostname()}/another-boot/pid:[1]\n${dead}\n`),
      profile(root, 'none01'),
      profile(root, 'torn01', hostname()),
    ];
    const running = profile(root, 'mine01');
    claimProfile(running);
    sweepProfiles(root);
    expect([...kept, running].filter((path) => !existsSync(path))).toEqual([]);
  });

  test('is removed once its owner has gone, by a process that found it running before', async () => {
    const root = tempRoot();
    const peer = Bun.spawn(['sleep', '30'], {
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: 30_000,
    });
    const left = profile(root, 'peer01', `${here()}\n${String(peer.pid)}\n`);
    sweepProfiles(root);
    expect(existsSync(left)).toBe(true);
    peer.kill(9);
    await peer.exited;
    sweepProfiles(root);
    expect(existsSync(left)).toBe(false);
  });

  test('a name of somebody else, and a link to a directory, are not followed', async () => {
    const root = tempRoot();
    const owner = `${here()}\n${String(await deadPid())}\n`;
    const elsewhere = profile(tempRoot(), 'dead02', owner);
    symlinkSync(elsewhere, join(root, `${PROFILE_PREFIX}link01`));
    const foreign = join(root, 'puppeteer_dev_chrome_profile-abc');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'ultimate-owner'), owner);
    sweepProfiles(root);
    expect([existsSync(elsewhere), existsSync(foreign)]).toEqual([true, true]);
  });

  test.skipIf(process.platform === 'win32')(
    'a pipe or a link where the owner is named holds no launch, and is left',
    async () => {
      const root = tempRoot();
      const pipe = join(profile(root, 'pipe01'), 'ultimate-owner');
      expect(Bun.spawnSync(['mkfifo', pipe], { timeout: 10_000 }).exitCode).toBe(0);
      const owner = join(tempRoot(), 'owner');
      writeFileSync(owner, `${here()}\n${String(await deadPid())}\n`);
      const linked = profile(root, 'link02');
      symlinkSync(owner, join(linked, 'ultimate-owner'));
      // In a process of its own: a read that waits on the pipe would hold this one for ever.
      const child = Bun.spawn(
        [
          process.execPath,
          '-e',
          `import { sweepProfiles } from ${JSON.stringify(join(import.meta.dir, 'profile-owner.ts'))}; sweepProfiles(${JSON.stringify(root)}); console.log('swept');`,
        ],
        { stdout: 'pipe', stderr: 'pipe', timeout: 20_000 },
      );
      expect(await new Response(child.stdout).text()).toBe('swept\n');
      expect([existsSync(pipe), existsSync(linked)]).toEqual([true, true]);
    },
    30_000,
  );

  test('a profile that cannot be named an owner is not left behind either', () => {
    const path = profile(tempRoot(), 'full01');
    // A directory where the name goes: writing it fails, as on a disk that is full.
    mkdirSync(join(path, 'ultimate-owner'));
    expect(() => claimProfile(path)).toThrow('EISDIR');
    expect(existsSync(path)).toBe(false);
  });

  test('a record that stops partway names nobody: its digits may be the beginning of a live one', async () => {
    const root = tempRoot();
    const left = profile(root, 'half01', `${here()}\n${String(await deadPid())}`);
    sweepProfiles(root);
    expect(existsSync(left)).toBe(true);
  });

  test('a temp root that is not there is no reason to refuse a launch', () => {
    expect(() => sweepProfiles(join(tempRoot(), 'gone'))).not.toThrow();
  });
});
