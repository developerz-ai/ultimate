// The DOM conformance cases on `island-dom`: the same list `island-dom-conformance.e2e.test.ts`
// runs on real Chrome, against the same expected values. Red here and green there is a place the
// micro-DOM answers a component differently from a browser (#1777).

import { describe, expect, test } from 'bun:test';
import type { FakeElement, FakeTemplate } from './island-dom';
import { createIslandDocument } from './island-dom';
import { DOM_CONFORMANCE_CASES } from './island-dom-conformance-fixture';

/** `html` through a `<template>` into a detached `<div>`, as the browser half builds it. */
const hostOf = (html: string): FakeElement => {
  const { document } = createIslandDocument().globals as {
    readonly document: {
      createElement(tag: string): FakeElement;
      importNode(node: FakeElement, deep: boolean): FakeElement;
    };
  };
  const template = document.createElement('template') as FakeTemplate;
  template.innerHTML = html;
  const host = document.createElement('div');
  for (const child of [...template.content.children]) {
    host.appendChild(document.importNode(child as FakeElement, true));
  }
  return host;
};

describe('island-dom · DOM conformance', () => {
  for (const each of DOM_CONFORMANCE_CASES) {
    test(each.name, () => {
      expect(each.run(hostOf(each.html) as unknown as HTMLElement)).toEqual(each.expected);
    });
  }
});
