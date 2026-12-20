// `errors.explain`'s rows for processes per container (`ULTIMATE_PROCESSES`) — the supervisor's
// family, split out of `mcp-errors.ts` under the 500-line ceiling. Spread into `CLI_FIXES` there,
// whose `Record<CliErrorCode, string>` is still what makes a code without a row a build error.

import type { CliErrorCode } from './error-codes';

export const PROCESSES_FIXES = {
  X_RETIRE_TIMEOUT:
    'x jobs list --json   # the job still running names the bound it needs: raise drain.workerRetireMs in app.config.ts, then x deploy --method helm --json; a hand-written preStop raises its own x retire --wait --timeout to the same bound',
  X_RETIRE_SIGNAL_REFUSED:
    'ps -o user= -p 1   # then run the preStop as that user: x retire --wait --pid 1 --json',
  X_PROCESSES_INVALID:
    'export ULTIMATE_PROCESSES=auto   # in the deploy environment of this service, or a positive whole number such as 2',
  X_PROCESSES_ROLE_SINGLETON:
    'export ULTIMATE_PROCESSES=1   # in the environment of the scheduler, replicator and migrate services',
  X_PROCESSES_UNSHARED_STATE:
    "export ULTIMATE_PROCESSES=1   # or share the state: set NATS_URL (REDIS_URL or VALKEY_URL for the cache) and drop the per-process store from the app's runtime.ts; the error lists each",
  X_PROCESSES_OVER_POOL:
    'export ULTIMATE_PROCESSES=1   # or raise DATABASE_POOL_MAX to at least the count; the error names both numbers',
  X_PROCESSES_UNBALANCED: 'export ULTIMATE_PROCESSES=1   # or run the image in a Linux container',
  X_PROCESS_CRASH_LOOP:
    'docker compose logs --tail 200   # the last error line with the crashing child index names the boot error to fix',
  X_PROCESSES_CPU_UNDECLARED:
    "cpus: '2'   # on the role's service in docker/docker-compose.prod.yml",
  X_PROCESSES_MIGRATE_REQ_OFF:
    'sysctls: { net.ipv4.tcp_migrate_req: 1 }   # uncomment it on web and sync in docker/docker-compose.prod.yml; Linux >= 5.14 only, an older kernel refuses to create the container',
} as const satisfies Partial<Record<CliErrorCode, string>>;
