// The pins a rendered document stamps (`clientPinTags`): every registered action and query with
// `http: { path }`, read off the registries per render, so a call by NAME goes where it is served.
// Never `describeActions()`, which converts both schemas of each to JSON Schema: cheap enough to
// hold no answer that a reload could leave stale.

import { actionHttpPinOf, listActions } from '@ultimat3/action';
import type { ActionPin, ClientPins } from '@ultimat3/core';
import { listQueries, queryHttpPinOf } from '@ultimat3/query';

export function servedPins(): ClientPins {
  const actions: Record<string, ActionPin> = {};
  for (const target of listActions()) {
    const pin = actionHttpPinOf(target);
    if (pin !== undefined) actions[target.name] = pin;
  }
  const queries: Record<string, string> = {};
  for (const target of listQueries()) {
    const pin = queryHttpPinOf(target);
    if (pin !== undefined) queries[target.name] = pin.path;
  }
  return { actions, queries };
}
