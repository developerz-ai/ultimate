// Where a focus trap lets go of Tab, and where it must not: a control nobody can focus is no end of
// the panel, and a modal over the panel has its own Tab. The rest is in `a11y.test.ts`; the modal in
// Chrome, in `packages/cli/e2e/ui-layers.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
import { focusTrap } from './a11y';
import { FakeElement, installFakeDom, keydown } from './fake-dom-fixture';

describe('focusTrap, past what cannot take the focus', () => {
  test('a button its fieldset disables is no end of the panel: Tab wraps at the one before it', () => {
    const root = new FakeElement('div');
    const close = new FakeElement('button');
    const save = new FakeElement('button');
    const last = new FakeElement('button');
    root.append(close, save, new FakeElement('fieldset', { disabled: '' }).append(last));
    const dom = installFakeDom(new FakeElement('div').append(root));
    try {
      focusTrap(root as unknown as HTMLElement).activate();
      save.focus();
      const tab = keydown('Tab');
      dom.document.dispatch('keydown', tab);
      expect(tab.defaultPrevented).toBe(true);
      expect(dom.document.activeElement).toBe(close);
    } finally {
      dom.restore();
    }
  });

  test('a modal opened over the panel keeps its own Tab; one the panel is in does not', () => {
    const root = new FakeElement('div');
    const first = new FakeElement('button');
    root.append(first);
    const around = new FakeElement('dialog').append(root);
    const inside = new FakeElement('button');
    const over = new FakeElement('dialog').append(inside);
    const dom = installFakeDom(new FakeElement('div').append(around, over));
    let shown: FakeElement[] = [around];
    Object.assign(dom.document, { querySelectorAll: () => shown });
    try {
      focusTrap(root as unknown as HTMLElement).activate();
      inside.focus();
      shown = [around, over];
      const kept = keydown('Tab');
      dom.document.dispatch('keydown', kept);
      expect([kept.defaultPrevented, dom.document.activeElement]).toEqual([false, inside]);
      shown = [around];
      dom.document.dispatch('keydown', keydown('Tab'));
      expect(dom.document.activeElement).toBe(first);
    } finally {
      dom.restore();
    }
  });
});
