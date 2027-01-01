// Where a pid means something, as each system says it: read from a stand-in for /proc and for macOS's
// sysctl, so every branch runs on any machine, and from this one's own.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun exposes no mkdtemp, mkdir, symlink, chmod or recursive-remove primitive, and reads no link.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { pidNumbering } from './pid-numbering';

const BOOT = '0b0a5b1e-95a5-4b5e-8a3a-6f0a4e1c2d3f';
let root = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'x-pids-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const procOf = (name: string, boot: string, namespace: number): string => {
  const proc = join(root, name);
  mkdirSync(join(proc, 'sys/kernel/random'), { recursive: true });
  mkdirSync(join(proc, 'self/ns'), { recursive: true });
  writeFileSync(join(proc, 'sys/kernel/random/boot_id'), `${boot}\n`);
  symlinkSync(`pid:[${String(namespace)}]`, join(proc, 'self/ns/pid'));
  return proc;
};
const sysctlOf = (name: string, script: string): string => {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
};

describe('unit · where a pid means something', () => {
  test('on Linux it is the boot and the PID namespace', () => {
    const proc = procOf('host', BOOT, 4026531836);
    const word = `${BOOT}/4026531836`;
    expect(pidNumbering(proc)).toEqual({ boot: BOOT, namespace: '4026531836', word });
    // Another container of this machine, and another machine with a kernel's first number.
    expect(pidNumbering(procOf('container', BOOT, 4026532999))?.word).not.toBe(word);
    expect(pidNumbering(procOf('twin', BOOT.replace('0', '1'), 4026531836))?.word).not.toBe(word);
  });

  test.skipIf(process.platform === 'win32')('with no /proc it is the boot macOS names', () => {
    const named = sysctlOf('sysctl', `[ "$*" = "-n kern.bootsessionuuid" ] && echo ${BOOT}`);
    expect(pidNumbering(join(root, 'none'), named)).toEqual({ boot: BOOT, word: BOOT });
  });

  test('a system that names neither says so, and throws nothing', () => {
    expect(pidNumbering(join(root, 'none'), join(root, 'no-such-program'))).toBeUndefined();
    if (process.platform === 'win32') return;
    // Linux has a sysctl too, and it does not know the name.
    const unknown = sysctlOf('unknown', 'echo "cannot stat kern.bootsessionuuid"; exit 255');
    expect(pidNumbering(join(root, 'none'), unknown)).toBeUndefined();
  });

  test.skipIf(process.platform === 'win32')('a sysctl that failed has named nothing', () => {
    for (const end of ['exit 1', 'kill -9 $$']) {
      const failed = sysctlOf(`failed-${end.charAt(0)}`, `echo ${BOOT}; ${end}`);
      expect(pidNumbering(join(root, 'none'), failed)).toBeUndefined();
    }
  });

  test.skipIf(process.platform !== 'linux')('this process is where its own /proc says', () => {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const here = pidNumbering();
    expect(here?.boot).toBe(boot);
    expect(readlinkSync('/proc/self/ns/pid')).toBe(`pid:[${here?.namespace ?? ''}]`);
  });
});
