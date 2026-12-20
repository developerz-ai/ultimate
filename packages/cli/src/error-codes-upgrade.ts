// The X_* codes of `x upgrade` (the hop, its gate and its codemods) — split out of `error-codes.ts`
// at its 500-line ceiling, as `error-codes-kit.ts` was. `error-codes.ts` folds these into the CLI's
// one owned union and registers them in its one call; nothing else imports this file.

/** Codes `x upgrade` declares and owns. */
export const CLI_UPGRADE_ERROR_CODES = [
  'X_UPGRADE_DIRTY_TREE',
  'X_UPGRADE_MIXED_PINS',
  'X_UPGRADE_HOP_TOO_WIDE',
  'X_UPGRADE_REGISTRY_UNREACHABLE',
  'X_UPGRADE_PIN_UNREADABLE',
  'X_UPGRADE_VERSION_UNPUBLISHED',
  'X_UPGRADE_INSTALL_FAILED',
  'X_UPGRADE_GATE_UNREADABLE',
  'X_UPGRADE_DEV_VOLUMES_ORPHANED',
  'X_UPGRADE_GATE_QUEUED',
] as const;

export type CliUpgradeErrorCode = (typeof CLI_UPGRADE_ERROR_CODES)[number];

/** Their titles, typed over the list above so a code without one is a build error. */
export const CLI_UPGRADE_ERROR_TITLES: Readonly<Record<CliUpgradeErrorCode, string>> = {
  X_UPGRADE_DIRTY_TREE: 'x upgrade refused a tree with uncommitted changes',
  X_UPGRADE_MIXED_PINS: 'x upgrade found two @ultimat3/* versions across the workspaces',
  X_UPGRADE_HOP_TOO_WIDE: 'x upgrade --to is outside the one hop a run may make',
  X_UPGRADE_REGISTRY_UNREACHABLE: 'x upgrade could not read the published versions from npm',
  X_UPGRADE_PIN_UNREADABLE: 'x upgrade found an @ultimat3/* dependency that names no version',
  X_UPGRADE_VERSION_UNPUBLISHED: 'x upgrade --to names a version npm does not have',
  X_UPGRADE_INSTALL_FAILED: 'bun install failed after x upgrade wrote the pins',
  X_UPGRADE_GATE_UNREADABLE: 'the installed x verify answered with no JSON report',
  X_UPGRADE_DEV_VOLUMES_ORPHANED: 'renaming the compose project would strand the dev data volumes',
  X_UPGRADE_GATE_QUEUED: 'the installed x verify never left the machine queue',
};
