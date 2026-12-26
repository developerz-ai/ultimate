// The in-memory queue every generated action and service test installs for itself. A handler that
// comes to call its first `.enqueue()` answered X_DRIVER_UNAVAILABLE in the tests beside it: two red
// steps for a line the author wrote right. `x dev` and the container install the real one.

/** The two names a test needs, each for the import line of its package. */
export const QUEUE_IMPORT = "import { memoryJobDriver } from '@ultimat3/jobs';";
export const QUEUE_HELPER = 'swapAdapter';

/** Module scope: `swapAdapter` puts the process's own queue back when the file ends. */
export const QUEUE_INSTALLED = `// The queue an \`.enqueue()\` in the code under test reaches: in memory, this file's own.
await swapAdapter('jobs', memoryJobDriver());
`;
