// TEST-ONLY. The form half of a DOM, for `island-mount.ts`: a field with a value and a default, a
// focus that detaching drops, a popover, a scroll offset. `querySelectorAll` answers `*` alone and
// refuses any other selector, so a test can never pass on a match this file made up. A real Chrome
// is `packages/cli/e2e/island-mount-state.e2e.test.ts`.

import { assert } from '@ultimat3/core';

export interface FakePage {
  activeElement: FakeControl | null;
}

type Init = Partial<
  Pick<
    FakeControl,
    'type' | 'name' | 'id' | 'defaultValue' | 'defaultChecked' | 'popover' | 'open' | 'disabled'
  >
> & { readonly text?: string; readonly opens?: string; readonly selected?: boolean };

export class FakeControl {
  type: string;
  name: string | undefined;
  id: string;
  defaultValue: string | undefined;
  value: string | undefined;
  defaultChecked: boolean;
  checked: boolean;
  popover: string | undefined;
  open: boolean | undefined;
  disabled: boolean;
  selected: boolean;
  scrollTop = 0;
  scrollLeft = 0;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  popoverOpen = false;
  /** Set by the boot runtime on a field that heard a trusted event (`ISLAND_EDITED_PROPERTY`). */
  __e?: number;
  parentNode: FakeControl | null = null;
  childNodes: FakeControl[] = [];
  readonly text: string;
  readonly opens: string | undefined;
  /** Every event dispatched here, in order: `input`, `change`, `click`. */
  readonly heard: string[] = [];
  private readonly listeners = new Map<string, (() => void)[]>();

  constructor(
    readonly ownerDocument: FakePage,
    readonly tagName: string,
    init: Init = {},
    children: readonly FakeControl[] = [],
  ) {
    this.type = init.type ?? '';
    this.name = init.name;
    this.id = init.id ?? '';
    this.defaultValue = init.defaultValue;
    // A select says its pick and has no `defaultValue`: always a string against `undefined`.
    this.value = tagName === 'SELECT' ? '' : init.defaultValue;
    this.defaultChecked = init.defaultChecked ?? false;
    this.checked = this.defaultChecked;
    this.popover = init.popover;
    this.open = init.open;
    this.disabled = init.disabled ?? false;
    this.selected = init.selected ?? false;
    this.text = init.text ?? '';
    this.opens = init.opens;
    for (const child of children) this.appendChild(child);
  }

  /** A select's options are its children; `undefined` on everything else, as in a DOM. */
  get options(): FakeControl[] | undefined {
    return this.tagName === 'SELECT' ? this.childNodes : undefined;
  }
  get textContent(): string {
    return this.text + this.childNodes.map((child) => child.textContent).join('');
  }
  /** Emptying drops focus held inside, as a browser does when the focused node leaves the page. */
  set textContent(value: string) {
    assert(value === '', 'the fixture only empties a node', "node.textContent = ''");
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
  }
  get popoverTargetElement(): FakeControl | null {
    let root: FakeControl = this;
    while (root.parentNode !== null) root = root.parentNode;
    const target = root.querySelectorAll('*').find((node) => node.id === this.opens);
    return this.opens === undefined ? null : (target ?? null);
  }

  appendChild(child: FakeControl): FakeControl {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  contains(node: FakeControl | null): boolean {
    return (
      node !== null && (node === this || this.childNodes.some((child) => child.contains(node)))
    );
  }
  querySelectorAll(selector: string): FakeControl[] {
    assert(selector === '*', `the fixture answers no ${selector}`, "querySelectorAll('*')");
    return this.childNodes.flatMap((child) => [child, ...child.querySelectorAll('*')]);
  }
  /** What a browser clones of a field: its value too. A cloned select falls back to its defaults. */
  cloneNode(): FakeControl {
    const copy = new FakeControl(this.ownerDocument, this.tagName, {
      type: this.type,
      ...(this.defaultValue === undefined ? {} : { defaultValue: this.defaultValue }),
    });
    copy.value = this.value;
    for (const option of this.options ?? []) {
      const fresh = new FakeControl(this.ownerDocument, 'OPTION', {
        ...(option.value === undefined ? {} : { defaultValue: option.value }),
        defaultChecked: option.defaultChecked,
      });
      fresh.selected = option.defaultChecked;
      copy.appendChild(fresh);
    }
    return copy;
  }

  private shut(): boolean {
    for (let at = this.parentNode; at !== null; at = at.parentNode) {
      if (at.popover !== undefined && !at.popoverOpen) return true;
      if (at.tagName === 'DETAILS' && at.open !== true) return true;
    }
    return false;
  }
  /** Refused in silence inside a closed popover or details, as a browser refuses it. */
  focus(): void {
    if (this.shut()) return;
    const last = this.ownerDocument.activeElement;
    this.ownerDocument.activeElement = this;
    if (last !== this) last?.fire('blur');
  }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  scrollTo(to: { readonly top: number; readonly left: number }): void {
    this.scrollTop = to.top;
    this.scrollLeft = to.left;
  }
  matches(selector: string): boolean {
    assert(selector === ':popover-open', `the fixture answers no ${selector}`, ':popover-open');
    return this.popoverOpen;
  }
  showPopover(options: { readonly source?: FakeControl }): void {
    this.popoverOpen = true;
    this.heard.push(`shown by ${options.source?.id ?? 'nothing'}`);
  }
  click(): void {
    this.checked = this.type === 'radio' ? true : !this.checked;
    this.heard.push('click');
  }
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  dispatchEvent(event: Event): boolean {
    this.heard.push(event.type);
    this.fire(event.type);
    return true;
  }
  private fire(type: string): void {
    const listeners = this.listeners.get(type) ?? [];
    this.listeners.delete(type);
    for (const listener of listeners) listener();
  }
}
