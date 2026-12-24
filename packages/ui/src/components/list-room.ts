// Where a field with a list under it sits when the list opens on a touch screen: the on-screen
// keyboard takes the lower half, so the field goes to the top and the list opens into the half
// that is still visible. `Combobox`'s and `SearchableSelect`'s one rule.

export function makeRoomForList(root: Element | undefined): void {
  // A DOM with no `matchMedia` or no layout (jsdom, a test harness) has no keyboard to make room for.
  if (typeof matchMedia !== 'function' || !matchMedia('(pointer: coarse)').matches) return;
  root?.scrollIntoView?.({ block: 'start' });
}
