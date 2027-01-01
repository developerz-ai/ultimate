// Single responsibility: which numbering a pid is in. A pid left in a file or a database is read by
// processes of other containers and machines, where the number is another process's or nobody's:
// asked for there, an owner that runs reads as gone, and what it holds is taken from under it.

// why: Bun reads no link, and answers '' for a file of /proc, which says it is empty.
import { readFileSync, readlinkSync } from 'node:fs';

export interface PidNumbering {
  /**
   * This boot of this machine. Every kernel gives its first PID namespace one number, so the boot is
   * what tells two machines apart; and a machine that was started again numbers from the start.
   */
  readonly boot: string;
  /** The PID namespace, a number: two containers of one machine. Linux alone has them. */
  readonly namespace?: string;
  /** Both as one word, `<boot>/<namespace>`, or the boot where there are no namespaces. */
  readonly word: string;
}

const SYSCTL_MS = 2_000;
const BOOT_SESSION = /^[0-9A-F-]{36}$/i;

function linux(proc: string): PidNumbering | undefined {
  try {
    const boot = readFileSync(`${proc}/sys/kernel/random/boot_id`, 'utf8').trim();
    const namespace = readlinkSync(`${proc}/self/ns/pid`).replace(/\D/g, '');
    return { boot, namespace, word: `${boot}/${namespace}` };
  } catch {
    // No /proc: not Linux, or one that shows none.
    return undefined;
  }
}

function macOS(sysctl: string): PidNumbering | undefined {
  try {
    const asked = Bun.spawnSync([sysctl, '-n', 'kern.bootsessionuuid'], { timeout: SYSCTL_MS });
    const boot = asked.stdout.toString().trim();
    return asked.success && BOOT_SESSION.test(boot) ? { boot, word: boot } : undefined;
  } catch {
    // No such program: Windows.
    return undefined;
  }
}

/** By where it was asked: neither answer changes while a process lives, and one of them is a spawn. */
const known = new Map<string, PidNumbering | undefined>();

/**
 * Where this process's pid means something: compare it before a pid somebody else wrote is looked up,
 * compared or signalled. `undefined` where the system names neither (Windows): the host's name is
 * then all there is. The paths are a test's.
 */
export function pidNumbering(
  proc = '/proc',
  sysctl = '/usr/sbin/sysctl',
): PidNumbering | undefined {
  const at = `${proc}\n${sysctl}`;
  if (!known.has(at)) known.set(at, linux(proc) ?? macOS(sysctl));
  return known.get(at);
}
