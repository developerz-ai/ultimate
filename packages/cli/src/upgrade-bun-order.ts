// Single responsibility: the one ordering every Bun floor editor reads a version by. Precision-aware,
// so a series spelling floats: `1.5` reaches a `1.5.0` floor, and `1.4` does not reach `1.4.4`'s.

/** Below the floor, read at the version's own precision: `1.4` floats, so it reaches `1.4.4`. */
export const isBelow = (version: string, floor: string): boolean => {
  const held = version.split('.').map(Number);
  const wanted = floor.split('.').map(Number);
  for (let at = 0; at < held.length; at += 1) {
    const left = held[at] ?? 0;
    const right = wanted[at] ?? 0;
    if (left !== right) return left < right;
  }
  return false;
};
