// The two tables that say which commands the design specifies and this build does not ship. Both
// are empty, and `bun run scripts/finished.ts` is red the moment either holds a row: a command
// either ships or is refused by the parser as unknown, with its decision in wiki/Known-Gaps.md.

export interface PlannedCommand {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly subcommands?: readonly string[];
  /** Runnable today, and closer to the answer than nothing. Never a doc link. */
  readonly fix: string;
}

/**
 * Empty `As of 2026-11-16` (plan 101b slice 13): `x branch`, `x ai` and `x money` left the registry,
 * each with its decision and extension point in wiki/Known-Gaps.md, and the parser refuses each
 * with `X_CLI_UNKNOWN_COMMAND`. Read by the citation checks (`fix-command.ts`) and the finished row.
 */
export const PLANNED_COMMANDS: readonly PlannedCommand[] = [];

export interface PlannedSubcommand {
  readonly command: string;
  readonly subcommand: string;
  /** Runnable today, and closer to the answer than nothing. Never a doc link. */
  readonly fix: string;
}

/**
 * Empty `As of 2026-11-15` (plan 101-finished-and-self-maintained G6). `x token grant`,
 * `x cache stats`, `x db studio` and `x jobs drain` left the registry rather than stay planned;
 * each reason is its row in `wiki/Known-Gaps.md`.
 */
export const PLANNED_SUBCOMMANDS: readonly PlannedSubcommand[] = [];
