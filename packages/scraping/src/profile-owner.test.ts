// The profile of a worker that was killed is removed by the next one to start a browser, and one
// somebody still runs in, or whose owner cannot be told, is not.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no mkdtemp, mkdir, symlink or recursive-remove primitive.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
// why: Bun exposes no hostname() or tmpdir().
import { hostname, tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { throwawayProfile } from './cdp-launch-profile';
import { claimProfile, PROFILE_PREFIX, sweepProfiles } from './profile-owner';

const roots: string[] = [];
const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'x-own-'));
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
    const root = tempRoot();
    const left = profile(root, 'dead01', `${hostname()}\n${String(await deadPid())}\n`);
    const mine = throwawayProfile(root);
    expect(existsSync(left)).toBe(false);
    expect(await Bun.file(join(mine.path, 'ultimate-owner')).text()).toBe(
      `${hostname()}\n${String(process.pid)}\n`,
    );
  });

  test('is kept when its owner runs, is on another machine, or is not named', async () => {
    const root = tempRoot();
    const dead = String(await deadPid());
    const kept = [
      profile(root, 'other1', `another-machine\n${dead}\n`),
      profile(root, 'none01'),
      profile(root, 'torn01', hostname()),
    ];
    const running = profile(root, 'mine01');
    claimProfile(running);
    sweepProfiles(root);
    expect([...kept, running].filter((path) => !existsSync(path))).toEqual([]);
  });

  test('a name of somebody else, and a link to a directory, are not followed', async () => {
    const root = tempRoot();
    const owner = `${hostname()}\n${String(await deadPid())}\n`;
    const elsewhere = profile(tempRoot(), 'dead02', owner);
    symlinkSync(elsewhere, join(root, `${PROFILE_PREFIX}link01`));
    const foreign = join(root, 'puppeteer_dev_chrome_profile-abc');
    mkdirSync(foreign);
    writeFileSync(join(foreign, 'ultimate-owner'), owner);
    sweepProfiles(root);
    expect([existsSync(elsewhere), existsSync(foreign)]).toEqual([true, true]);
  });

  test('a temp root that is not there is no reason to refuse a launch', () => {
    expect(() => sweepProfiles(join(tempRoot(), 'gone'))).not.toThrow();
  });
});
