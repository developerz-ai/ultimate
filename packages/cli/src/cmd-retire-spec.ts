// `x retire`'s declaration, apart from its body: the parser, `x help` and the `errors` step read it
// without loading `cmd-retire.ts`, which `registry.ts` imports only when the command runs.

import type { CommandSpec } from './parse';

export const retireSpec: CommandSpec = {
  name: 'retire',
  summary:
    "retire a serving process from its container's preStop: send it the retire signal and, with --wait, return once it has drained and exited",
  usage: 'x retire [--wait] [--pid 1] [--timeout 3600s] [--json]',
  // A preStop runs in the image, where no app root need be the cwd: the pid is the whole authority.
  requiresApp: false,
  flags: [
    {
      name: 'wait',
      type: 'boolean',
      summary:
        'wait until the process is gone, signalling only once it has armed its retire and re-sending every 5s; exit 1 at the bound',
    },
    {
      name: 'pid',
      type: 'string',
      summary: 'the process to retire (default: 1, the server in a container)',
    },
    {
      name: 'timeout',
      type: 'string',
      // No `default:` — the default is core's WORKER_RETIRE_DEFAULT_MS, read at run time.
      summary:
        "how long --wait waits: 3600s, 2h, PT1H (default: core's worker retire budget, 1h; a hook of your own passes its drain.workerRetireMs here, which nothing reads for it)",
    },
  ],
};
