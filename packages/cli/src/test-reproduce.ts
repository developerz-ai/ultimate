// The command that reproduces a test run exactly: every input to the run, printed back. Split out
// of test-shards.ts at its line ceiling; a printed reproduction is only true if it carries every
// input, and that rule is this file's.

import type { AffectedSelection } from './affected';
import { quoteArg } from './shell-quote';
import type { TestType } from './verify-tests';

export interface ReproduceOptions {
  /** The *effective* worker count: the run clamps it to the file count, and the rerun follows. */
  readonly workers: number;
  readonly filter?: string;
  readonly type?: TestType;
  /** Files `--sample` kept, so the rerun samples the same corpus instead of the whole type. */
  readonly sample?: number;
  /**
   * The `--affected` narrowing, when there was one. The input most easily forgotten: `--affected`
   * decides which files exist to run at all, so a rerun without it selects the WHOLE corpus.
   */
  readonly affected?: AffectedSelection;
  /** What the caller put after `--`. It reaches `bun test`, so a rerun without it runs differently. */
  readonly passthrough?: readonly string[];
  /** The run was isolated per file; the rerun must be too. */
  readonly isolate?: boolean;
  /** The `simulateJobs` seed the run replayed: without it the rerun draws the default seeds. */
  readonly seed?: number;
}

/**
 * Every input to the run, printed back. The type, `--filter` and `--affected` decide which files
 * exist, `--sample` decides how many of them survive, `--workers` decides the width — drop any one
 * and the command still runs, over a different file set, which reproduces nothing.
 */
export function reproduceFor(options: ReproduceOptions): string {
  return `x ${quoteArg(reproduceWords(options))}`;
}

/** `reproduceFor`'s words after `x`, unquoted: each is quoted on its own (`quoteArg`) where pasted. */
export function reproduceWords(options: ReproduceOptions): readonly string[] {
  return [
    'test',
    ...(options.type === undefined ? [] : [options.type]),
    ...(options.filter === undefined ? [] : ['--filter', options.filter]),
    ...(options.sample === undefined ? [] : ['--sample', String(options.sample)]),
    // `--base` is emitted always rather than only when non-default: the default is `main`, and a
    // rerun days later against a moved `main` is a different diff wearing the same flag.
    ...(options.affected === undefined ? [] : ['--affected', '--base', options.affected.base]),
    ...(options.affected?.dirty === true ? ['--dirty'] : []),
    '--workers',
    String(options.workers),
    ...(options.isolate === true ? ['--isolate'] : []),
    ...(options.seed === undefined ? [] : ['--seed', String(options.seed)]),
    // Last, and after a `--` of its own, because that is where the caller typed it and where the
    // parser will find it again.
    ...(options.passthrough === undefined || options.passthrough.length === 0
      ? []
      : ['--', ...options.passthrough]),
  ];
}
