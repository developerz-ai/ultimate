// `errors.explain`'s rows for `x upgrade`'s own refusals, split out of `mcp-errors.ts` under the
// 500-line ceiling. Spread into `CLI_FIXES` there, whose `Record<CliErrorCode, string>` is still
// what makes a code without a row a build error.

import type { CliErrorCode } from './error-codes';

export const UPGRADE_FIXES = {
  X_UPGRADE_DIRTY_TREE: 'git status --short   # then commit or stash, and re-run: x upgrade --json',
  X_UPGRADE_MIXED_PINS: 'x upgrade --dry-run --json   # the refusal names the exact --to to paste',
  X_UPGRADE_HOP_TOO_WIDE:
    'x upgrade --dry-run --json   # with no --to, it answers the one hop this app may take',
  X_UPGRADE_REGISTRY_UNREACHABLE:
    'bun pm view @ultimat3/cli version   # once this answers, re-run: x upgrade --json',
  X_UPGRADE_PIN_UNREADABLE:
    'x upgrade --json   # after editing the package.json the cause names, so every @ultimat3/* carries a version',
  X_UPGRADE_VERSION_UNPUBLISHED:
    'bun pm view @ultimat3/cli versions --json   # then: x upgrade --to <one of them> --json',
  X_UPGRADE_INSTALL_FAILED:
    'git restore .   # undoes the pins, since the tree was clean; then fix what the cause names and re-run: x upgrade --json',
  X_UPGRADE_GATE_UNREADABLE: 'bun node_modules/@ultimat3/cli/src/bin.ts verify --json',
  X_UPGRADE_DEV_VOLUMES_ORPHANED:
    'docker volume ls --filter label=com.docker.compose.project=docker; docker ps -a --filter label=com.docker.compose.project=docker   # keep the data: run the dump, down, name:, copy and restore commands the compose-dev-name skip printed (docs/changelog/32.0.1.md) — the name: <app>-dev line you add by hand is never touched again; data nobody needs: docker compose -p docker -f docker/docker-compose.dev.yml down -v, then rerun x upgrade codemods',
  X_UPGRADE_GATE_QUEUED: 'x heavy status --json',
} as const satisfies Partial<Record<CliErrorCode, string>>;
