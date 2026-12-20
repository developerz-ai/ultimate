// `style` and `classList`, the two objects compiled Solid writes through instead of an attribute.
// Split from `island-dom.ts` (the 500-line ceiling); both record what was written, so a test can
// read back the custom property or class a component set.

/**
 * The three writes compiled Solid makes to `style`, over ONE declaration map: `setProperty` and
 * `removeProperty` (`setStyleProperty`, `@solidjs/web`'s, which is what the compiler
 * emits per dynamic entry of a `style={{ … }}` prop) and `cssText` (its `style()` runtime, for a
 * whole-object or string prop). It RECORDS: `<Form>`, `<Stack>`, `<Grid>` and `<Container>` each
 * set a custom property, so `style = {}` killed every one of them inside `mount`, and a no-op that
 * only stopped the crash would leave "the component set `--form-gap`" untestable instead — the
 * same shape of hole one layer down.
 */
export class FakeStyle {
  /** Declaration order, as `CSSStyleDeclaration` enumerates. */
  readonly properties = new Map<string, string>();

  setProperty(name: string, value: string): void {
    this.properties.set(name, String(value));
  }

  /** The old value, as the DOM's does — Solid ignores it, a test asserting a removal need not. */
  removeProperty(name: string): string {
    const previous = this.properties.get(name) ?? '';
    this.properties.delete(name);
    return previous;
  }

  getPropertyValue(name: string): string {
    return this.properties.get(name) ?? '';
  }

  get cssText(): string {
    return [...this.properties].map(([name, value]) => `${name}: ${value};`).join(' ');
  }

  /** A declaration with no `:` is dropped rather than stored, which is also how Solid's own reset
   *  lands: `style()` assigns `undefined` here to clear, and the DOM parses that to nothing. */
  set cssText(text: string) {
    this.properties.clear();
    for (const declaration of String(text).split(';')) {
      const at = declaration.indexOf(':');
      if (at > 0) {
        this.properties.set(declaration.slice(0, at).trim(), declaration.slice(at + 1).trim());
      }
    }
  }
}

/**
 * Backed by the element's `class` ATTRIBUTE rather than a list of its own: `classList.toggle` is
 * emitted inline by the compiler for `classList={{ … }}` while `class` goes through `className`,
 * and two representations would let one element answer a test two ways. `toggle` is the call Solid
 * makes and `add` was the one this stood in for — the double implemented the method nothing calls.
 */
export class FakeClassList {
  constructor(private readonly element: { className: string }) {}

  private get names(): string[] {
    return this.element.className.split(/\s+/).filter((name) => name.length > 0);
  }

  private write(names: readonly string[]): void {
    this.element.className = names.join(' ');
  }

  add(...names: readonly string[]): void {
    this.write([...this.names, ...names.filter((name) => !this.contains(name))]);
  }

  remove(...names: readonly string[]): void {
    this.write(this.names.filter((name) => !names.includes(name)));
  }

  contains(name: string): boolean {
    return this.names.includes(name);
  }

  toggle(name: string, force?: boolean): boolean {
    const next = force ?? !this.contains(name);
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
}
