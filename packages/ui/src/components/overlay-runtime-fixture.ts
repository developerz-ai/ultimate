// The runtime the overlay tests register: it queues effects and runs them once the tree exists.

import { manualRuntime } from '../browser-fake-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';

export interface Runtime {
  flush(): void;
  cleanup(): void;
  restore(): void;
}

/** Queued effects and cleanups — nothing here decides anything the components decide. */
export function runtime(): Runtime {
  const fake = manualRuntime();
  setSolidRuntime(fake.runtime);
  return { flush: fake.flush, cleanup: fake.cleanup, restore: clearSolidRuntime };
}
