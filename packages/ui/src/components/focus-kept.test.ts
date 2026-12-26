// Who takes the focus when the control that held it left with the update it asked for, under real
// Solid: the next one is asked only then, and never when the reader is somewhere else. In a real
// browser: `ui-form-fields.e2e.test.ts` (calendar, sort header, pager).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { firstEnabled, keepFocus } from './focus-kept';

let solid: Solid;
beforeAll(async () => {
  solid = await browserSolid('development');
});

/** The few facts the rule asks an element for, and a focus that moves the document's. */
class Control {
  isConnected = true;
  disabled = false;
  /** By `display: none`, or by a property the browser speaks of only when it is asked to. */
  hidden: 'display' | 'visibility' | 'inert' | undefined;
  constructor(
    readonly page: Page,
    readonly name: string,
  ) {}
  matches(selector: string): boolean {
    return selector === ':disabled' ? this.disabled : expect.unreachable(selector);
  }
  checkVisibility(asked?: { readonly visibilityProperty?: boolean }): boolean {
    if (this.hidden === 'visibility') return asked?.visibilityProperty !== true;
    return this.hidden !== 'display';
  }
  /** `inert` around it, which leaves it visible. */
  closest(selector: string): Control | null {
    if (selector !== '[inert]') expect.unreachable(selector);
    return this.hidden === 'inert' ? this : null;
  }
  focus(): void {
    this.page.activeElement = this;
  }
}
class Page {
  activeElement: Control | null = null;
  readonly inside = new Set<Control>();
  readonly root = {
    ownerDocument: this,
    contains: (control: Control) => this.inside.has(control),
    querySelectorAll: (selector: string) =>
      // Not `[disabled]`: a fieldset disables the buttons in it, and they carry no attribute.
      selector.includes('button:not(:disabled)')
        ? [...this.inside].filter((control) => control.isConnected && !control.disabled)
        : expect.unreachable(selector),
  };
  add(name: string, inside = true): Control {
    const control = new Control(this, name);
    if (inside) this.inside.add(control);
    return control;
  }
}

const disposers: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposers) dispose();
});

/** A list whose update runs `draw` as it lands: after the rule's read, before its effect. */
const list = (page: Page, draw: () => void) => {
  const [at, setAt] = solid.createSignal(0);
  solid.createRoot((dispose) => {
    disposers.push(dispose);
    solid.createRenderEffect(at, (value) => {
      if (value > 0) draw();
    });
    keepFocus(runtimeOf(solid), () => page.root as unknown as HTMLElement, at);
  });
  solid.flush();
  return () => {
    setAt((value) => value + 1);
    solid.flush();
    return page.activeElement?.name;
  };
};

describe('keepFocus', () => {
  test('the pressed control left the page: the first one still usable takes the focus', () => {
    const page = new Page();
    const previous = page.add('previous');
    page.add('next');
    previous.focus();
    const update = list(page, () => {
      previous.isConnected = false;
      page.activeElement = null;
    });
    expect(update()).toBe('next');
  });

  test('it was disabled under the reader: a disabled control answers no key either', () => {
    const page = new Page();
    page.add('previous');
    const next = page.add('next');
    next.focus();
    const update = list(page, () => {
      next.disabled = true;
    });
    expect(update()).toBe('previous');
  });

  test('it is still there, or the reader is elsewhere: nothing moves', () => {
    const kept = new Page();
    kept.add('previous');
    kept.add('next').focus();
    expect(list(kept, () => {})()).toBe('next');

    const elsewhere = new Page();
    const previous = elsewhere.add('previous');
    elsewhere.add('search', false).focus();
    const update = list(elsewhere, () => {
      previous.isConnected = false;
    });
    expect(update()).toBe('search');
  });

  test('a hidden control is passed over: it takes no focus and says nothing', () => {
    const page = new Page();
    const previous = page.add('previous');
    page.add('closed menu').hidden = 'display';
    page.add('faded out').hidden = 'visibility';
    page.add('set aside').hidden = 'inert';
    page.add('next');
    previous.focus();
    const update = list(page, () => {
      previous.isConnected = false;
      page.activeElement = null;
    });
    expect(update()).toBe('next');
  });

  test('the update itself put the focus somewhere: it stays there', () => {
    const page = new Page();
    const previous = page.add('previous');
    page.add('next');
    const search = page.add('search', false);
    previous.focus();
    const update = list(page, () => {
      previous.isConnected = false;
      search.focus();
    });
    expect(update()).toBe('search');
  });

  test('nobody left to take it: the focus is not forced anywhere', () => {
    const page = new Page();
    const only = page.add('next');
    only.focus();
    const update = list(page, () => {
      only.disabled = true;
    });
    expect(update()).toBe('next');
    expect(firstEnabled(page.root as unknown as HTMLElement)).toBeNull();
  });
});
