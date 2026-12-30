// A JSX prop, read once. In an island `footer={<Save />}` is a getter that BUILDS a `<Save />` each time
// it is read, so asking "is there one?" and then drawing it ran the component twice: a second copy no
// one sees, with its effects, its listeners and its subscriptions, for as long as the page lives.

import { registeredSolidRuntime } from '../theme/runtime-slot';
import type { Accessor } from '../theme/solid-adapter';

/**
 * Call once in the component body, and read the answer wherever the prop was read. With no runtime
 * registered there is nothing to remember it with, and it reads as the prop does.
 */
export function slotOnce<T>(read: () => T): Accessor<T> {
  const rt = registeredSolidRuntime();
  return rt === null ? read : rt.createMemo(read);
}
