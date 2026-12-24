// What a process with no job queue is told, by what it is. In a test the repair is that test's own
// queue; anywhere else it is a process the boot started. NEVER a memory queue for the app: pasted into
// `runtime.ts`, that line leaves the test red and moves the app's work to a heap a restart empties.

import { tryResolveEnvironment } from '@ultimat3/core';

/** The `fix:` of a call that found no queue. It names its imports: pasted with them, it runs. */
export function noQueueFix(): string {
  return tryResolveEnvironment() === 'test'
    ? "beforeAll(() => swapAdapter('jobs', memoryJobDriver()));   // in this test file, with import { beforeAll } from 'bun:test', import { swapAdapter } from '@ultimat3/testing' and import { memoryJobDriver } from '@ultimat3/jobs'"
    : "postgresJobDriver({ executor })   # jobs: in apps/<app>/runtime.ts, or drop that field and the boot (the image's own entry, or x dev) builds it over DATABASE_URL: an action, a job or a task (x tasks run <name>) enqueues there; a script or a hand-built server has no queue";
}

/** `installJobDriver`'s line for a queue that only its own process reads, outside `x dev` and a test. */
export const IN_PROCESS_QUEUE = {
  cause:
    'this process keeps its job queue in its own memory: no other process sees a job it queues, a separate worker never runs one, and a restart or a deploy loses every job still waiting',
  fix: 'postgresJobDriver({ executor })   # jobs: in apps/<app>/runtime.ts, or drop that field and the boot builds it over DATABASE_URL',
} as const;

/** Whether this process is one where losing a queue costs somebody their work. Unset is yes. */
export function queueMustLast(): boolean {
  const environment = tryResolveEnvironment({ fallback: 'production' });
  return environment !== 'development' && environment !== 'test';
}
