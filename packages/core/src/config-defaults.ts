// Single responsibility: the value every `app.config.ts` key has when no layer says otherwise.
// Split from `config.ts`, which sits at its 500-line ceiling; literals only, so it reads no key.

import type { AppConfig } from './config';
import {
  JOBS_CONCURRENCY_DEFAULT,
  JOBS_DEAD_RETENTION_MS_DEFAULT,
  JOBS_DONE_RETENTION_MS_DEFAULT,
  JOBS_MAX_ATTEMPTS_DEFAULT,
  JOBS_OUTBOX_RETENTION_MS_DEFAULT,
} from './config-jobs';
import { DRAIN_DEADLINE_DEFAULT_MS, WORKER_RETIRE_DEFAULT_MS } from './drain-deadline';
import { defaultReadinessGraceMs } from './lifecycle-grace';
import { ROLES } from './roles';

/**
 * The keys their own files default: `config-site.ts`, `-navigation`, `-islands`, `-mail`,
 * `-client-errors`, `-assets`, `-failure-capture`, `-time`, `-outbound`.
 */
type Sectioned =
  | 'name'
  | 'site'
  | 'seo'
  | 'navigation'
  | 'islands'
  | 'mail'
  | 'clientErrors'
  | 'failureCapture'
  | 'time'
  | 'outbound'
  | 'assets';

export function configDefaults(): Omit<AppConfig, Sectioned | 'admin'> & {
  readonly admin: NonNullable<AppConfig['admin']>;
} {
  return {
    theme: { defaultMode: 'system' },
    auth: { signInPath: null },
    pwa: {
      enabled: false,
      offline: { fallback: null, image: null, font: null, neverCache: [], personalPages: 'never' },
      backgroundSync: false,
      push: false,
      name: '',
      colors: undefined,
    },
    roles: [...ROLES],
    database: { driver: 'postgres', ssl: false, rowSecurity: false },
    cache: { defaultTtlMs: 60_000, tiers: ['request-memo', 'lru'] },
    jobs: {
      queues: ['default'],
      concurrency: JOBS_CONCURRENCY_DEFAULT,
      // `@ultimat3/jobs`' own default retry reads the same constant: the key is the worker's default
      // for a job that declares none, so the default moves no app that never set it.
      maxAttempts: JOBS_MAX_ATTEMPTS_DEFAULT,
      backoff: 'exponential',
      visibilityTimeoutMs: 30_000,
      doneRetentionMs: JOBS_DONE_RETENTION_MS_DEFAULT,
      deadRetentionMs: JOBS_DEAD_RETENTION_MS_DEFAULT,
      outboxRetentionMs: JOBS_OUTBOX_RETENTION_MS_DEFAULT,
    },
    // ON by default since 22.0.0, when the boot began obeying the key: an app with no section
    // keeps the `sync` node it always got, and `enabled: false` is the explicit opt-out.
    // `maxSubscriptionsPerActor` unset means the sync node's own default, `DEFAULT_MAX_PER_ACTOR`
    // (1,000) in `@ultimat3/realtime` — a tenth of its 10,000 windows, so no one actor fills it.
    realtime: {
      enabled: true,
      maxSubscriptionsPerActor: undefined,
      // Unset: the sync node's `DEFAULT_MAX_SOCKETS_PER_ACTOR` (16).
      maxSocketsPerActor: undefined,
      // Unset: the page outbox queues without a ceiling (`pageOutbox`'s own default).
      maxQueued: undefined,
    },
    notify: { inboxReadRetentionMs: undefined, inboxUnreadRetentionMs: undefined },
    admin: {
      auditRetentionMs: undefined,
      humanAuditRetentionMs: undefined,
      machineAuditRetentionMs: undefined,
    },
    ai: { mcp: { expose: true } },
    // Read from the process env when the config is DEFINED — the same env the drain will run in.
    drain: {
      readinessGraceMs: defaultReadinessGraceMs(),
      deadlineMs: DRAIN_DEADLINE_DEFAULT_MS,
      // Unset: the worker drains on `deadlineMs`, like every role.
      workerDeadlineMs: undefined,
      workerRetireMs: WORKER_RETIRE_DEFAULT_MS,
    },
    health: { readiness: 'dependencies' },
  };
}
