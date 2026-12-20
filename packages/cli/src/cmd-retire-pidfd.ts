// A kernel handle on `x retire`'s target (Linux pidfd, libc's `syscall` through bun:ffi, as
// `heavy-flock.ts` binds flock): every signal goes to the process the handle was opened on, so a
// pid reused after the identity read never receives it. No handle (another OS or arch, a kernel
// before 5.3, no libc) is `undefined`, and the caller refuses rather than signal a bare number.

/** What one signal through the handle did: delivered, the process gone (ESRCH), or refused. */
export type PinnedSend = 'sent' | 'gone' | { readonly errno: number };

/** A signal bound to one process. */
export interface PinnedProcess {
  send(signal: number): PinnedSend;
  close(): void;
}

/** The same numbers on x64 and arm64: both use the generic syscall table from Linux 5.3 on. */
const SYS_PIDFD_SEND_SIGNAL = 424n;
const SYS_PIDFD_OPEN = 434n;
const ESRCH = 3;

/** glibc first; the two musl names are Alpine's, the base of many app images. */
const LIBCS = ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1'];

interface Libc {
  readonly syscall: (nr: bigint, a: bigint, b: bigint, c: bigint, d: bigint) => bigint;
  readonly close: (fd: number) => number;
  readonly errno: () => number;
}

let bound: Promise<Libc | undefined> | undefined;

async function bind(): Promise<Libc | undefined> {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) return undefined;
  // Imported here so nothing but a retire of a pid other than init loads FFI.
  const { dlopen, FFIType, read } = await import('bun:ffi');
  for (const lib of LIBCS) {
    try {
      const { symbols } = dlopen(lib, {
        syscall: { args: Array(5).fill(FFIType.i64), returns: FFIType.i64 },
        close: { args: [FFIType.i32], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      });
      const errnoAt = symbols.__errno_location as unknown as () => Parameters<typeof read.i32>[0];
      return {
        syscall: symbols.syscall as unknown as Libc['syscall'],
        close: symbols.close as unknown as Libc['close'],
        errno: () => read.i32(errnoAt(), 0),
      };
    } catch {
      // Not this libc: the next name, and no handle when none loads.
    }
  }
  return undefined;
}

/** A handle on the process that holds `pid` now, or `undefined` where the platform gives none. */
export async function pinProcess(pid: number): Promise<PinnedProcess | undefined> {
  bound ??= bind();
  const c = await bound;
  if (c === undefined) return undefined;
  // ENOSYS (a kernel before 5.3), ESRCH (already gone), EPERM: no handle; the caller decides.
  const fd = Number(c.syscall(SYS_PIDFD_OPEN, BigInt(pid), 0n, 0n, 0n));
  if (fd < 0) return undefined;
  return {
    send(signal) {
      if (c.syscall(SYS_PIDFD_SEND_SIGNAL, BigInt(fd), BigInt(signal), 0n, 0n) === 0n)
        return 'sent';
      const errno = c.errno();
      return errno === ESRCH ? 'gone' : { errno };
    },
    close() {
      c.close(fd);
    },
  };
}
