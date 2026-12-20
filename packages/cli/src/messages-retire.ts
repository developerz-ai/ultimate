// The `x retire` and `x env --contract` rows of the CLI catalog (`messages.ts` composes them): the
// two answers a deploy reads off the CLI — how a pod leaves, and what it must be handed. Data only.

export const RETIRE_MESSAGES = {
  'cli.retire.retired': 'pid {pid} retired: {signal} sent {sent} time(s), gone after {ms}ms',
  'cli.retire.signalled':
    'sent {signal} to pid {pid}; not waiting — x retire --wait returns once it is gone',
  'cli.retire.gone': 'pid {pid} is not running — nothing to retire',
  'cli.env.contract':
    '{count} variable(s) in the env contract: {required} required, {deployed} required when deployed, {optional} optional',
  'cli.env.contractRole':
    '{count} variable(s) in the env contract the {role} role reads: {required} required, {deployed} required when deployed, {optional} optional',
  'cli.env.contractRow': '  {key}  {need}  {roles}{secret}  {source}',
} as const;
