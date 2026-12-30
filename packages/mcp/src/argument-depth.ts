// The first thing `validateArgs` asks: how deep the arguments nest, without copying or recursing past
// the bound. Nothing after it meets a deeper value.

import { isJsonObject } from '@ultimat3/core';
import { JSON_MAX_DEPTH } from '@ultimat3/schema';
import type { ArgIssue } from './validate-args';

export function argumentDepthIssue(args: unknown): ArgIssue | undefined {
  return exceedsDepth(args, 1, new WeakMap())
    ? {
        path: '',
        message: `arguments may nest at most ${JSON_MAX_DEPTH} containers; send shallower arguments`,
      }
    : undefined;
}

function exceedsDepth(value: unknown, depth: number, checked: WeakMap<object, number>): boolean {
  if (typeof value !== 'object' || value === null) return false;
  // The bound is checked before descending, so the stack never follows the full input depth.
  if (depth > JSON_MAX_DEPTH) return true;
  // A completed walk can be reused only where the same subtree has at least as much room.
  if ((checked.get(value) ?? 0) >= depth) return false;
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    for (let i = 0; i < items.length; i += 1) {
      if (Object.hasOwn(items, i) && exceedsDepth(items[i], depth + 1, checked)) return true;
    }
  } else if (isJsonObject(value)) {
    for (const key of Object.keys(value)) {
      if (exceedsDepth(value[key], depth + 1, checked)) return true;
    }
  }
  checked.set(value, depth);
  return false;
}
