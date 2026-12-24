// The two backfill refusals only a live queue or a real source raises: what each tells its reader.

import { describe, expect, test } from 'bun:test';
import { BackfillRunningError, BackfillStalledError } from './backfill-errors';

describe('unit · why a sweep is not running', () => {
  test('one already going names the run that holds the key, and the command that shows it', () => {
    const running = new BackfillRunningError({ backfill: 'post.slugs', jobId: 'job_42' });
    expect(running.code).toBe('X_BACKFILL_RUNNING');
    expect(running.cause).toContain('"post.slugs" already has a live pass queued as job_42');
    expect(running.fix).toBe('x jobs show job_42 --json');
  });

  test('an id carrying shell syntax never reaches the command', () => {
    const hostile = new BackfillRunningError({ backfill: 'post.slugs', jobId: '$(rm -rf ~)' });
    expect(hostile.fix).toBe('x jobs show <job id> --json');
  });

  test('a source that ran out before its count did says both numbers, and what to align', () => {
    const stalled = new BackfillStalledError({ backfill: 'post.slugs', remaining: 3, swept: 200 });
    expect(stalled.code).toBe('X_BACKFILL_STALLED');
    expect(stalled.cause).toContain('swept 200 rows');
    expect(stalled.cause).toContain('count() still matches 3');
    expect(stalled.fix).toContain('count() selects on exactly what source() selects on');
  });
});
