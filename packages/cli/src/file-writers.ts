// Which processes have a file open for WRITING: whoever inherited the descriptor of a reservation,
// however bare its environment and whoever its parent is by now. Never one that only looks at the
// file, as every process that waits in the ledger does many times a second.

// why: Bun ships no directory listing, readlink or realpath primitive, and reads no file synchronously.
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { PS_TIMEOUT_MS } from './process-listing';

/** `flags:` of a descriptor is octal, and its last two bits are the access: 0 is read alone. */
const WRITES = /^flags:\s+[0-7]*[1-3567]$/m;

function writes(pid: string, target: string): boolean {
  try {
    return readdirSync(`/proc/${pid}/fd`).some((fd) => {
      try {
        return (
          readlinkSync(`/proc/${pid}/fd/${fd}`) === target &&
          WRITES.test(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))
        );
      } catch {
        return false; // The descriptor closed between the listing and the read.
      }
    });
  } catch {
    return false; // The process ended, or belongs to another user.
  }
}

/** `lsof -F pa`: a line `p<pid>`, then for each descriptor its `f<fd>` and `a<access>`. */
export function writersIn(listed: string): readonly number[] {
  const found = new Set<number>();
  let pid = 0;
  for (const line of listed.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (/^a[wu]/.test(line) && Number.isSafeInteger(pid) && pid > 0) found.add(pid);
  }
  return [...found];
}

/** Elsewhere than Linux. A machine without `lsof` answers nobody. */
export async function lsofWriters(file: string): Promise<readonly number[]> {
  try {
    const lsof = Bun.spawn(['lsof', '-w', '-F', 'pa', '--', file], {
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    return writersIn(await new Response(lsof.stdout).text());
  } catch {
    return [];
  }
}

/** The pids that can write `file`, this process among them when it can. */
export async function fileWriters(file: string): Promise<readonly number[]> {
  let target: string;
  let pids: readonly string[];
  try {
    target = realpathSync(file);
    pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return process.platform === 'linux' ? [] : lsofWriters(file);
  }
  return pids.filter((pid) => writes(pid, target)).map(Number);
}
