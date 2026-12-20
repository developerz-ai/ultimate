// The micro-DOM's form-control properties as the HTML spec defines them: `value`, `checked` and
// `selected` (state with a dirty flag), `disabled` and `readOnly` (reflections), and their
// `default*` twins. `island-dom-conformance-fixture.ts` holds each answer to real Chrome's (#1777).

import type { FakeElement, FakeNode } from './island-dom';

/** The spec's per-element state: a value or a checkedness only once the property was written. */
interface FormState {
  value?: string;
  checked?: boolean;
  dirtyChecked?: boolean;
  selected?: boolean;
  dirtySelected?: boolean;
}

const states = new WeakMap<FakeElement, FormState>();
/** The roots that ARE a document (`markDocumentRoot`): a node under one is connected. */
const documentRoots = new WeakSet<FakeNode>();
/** A single select whose `value` was set to no option's: nothing shows until an option is picked. */
const emptied = new WeakSet<FakeElement>();

const stateOf = (el: FakeElement): FormState => {
  let state = states.get(el);
  if (state === undefined) {
    state = {};
    states.set(el, state);
  }
  return state;
};

const tag = (el: FakeElement): string => el.tagName.toLowerCase();
const isTag = (node: FakeNode | null, name: string): node is FakeElement =>
  node !== null && 'tagName' in node && tag(node as FakeElement) === name;
const inputType = (el: FakeElement): string => (el.getAttribute('type') ?? 'text').toLowerCase();

function* descendants(node: FakeNode): Generator<FakeElement> {
  for (const child of node.children) {
    if ('tagName' in child) yield child as FakeElement;
    yield* descendants(child);
  }
}

const ancestor = (el: FakeElement, name: string): FakeElement | undefined => {
  for (let node = el.parentNode; node !== null; node = node.parentNode) {
    if (isTag(node, name)) return node;
  }
  return undefined;
};

const rootOf = (el: FakeNode): FakeNode => {
  let node = el;
  while (node.parentNode !== null) node = node.parentNode;
  return node;
};

/** `createIslandDocument` names its root: the spec's "connected" is being under one. */
export function markDocumentRoot(root: FakeNode): void {
  documentRoots.add(root);
}

const isConnected = (el: FakeElement): boolean => documentRoots.has(rootOf(el));

/**
 * The spec's form owner: a `form` attribute names it by id — only once connected, which is why a
 * detached island's radios ignore it (Chrome's answer too) — else the nearest ancestor form.
 */
const formOwner = (el: FakeElement): FakeElement | undefined => {
  const id = el.getAttribute('form');
  if (id === null || !isConnected(el)) return ancestor(el, 'form');
  const named = [...descendants(rootOf(el))].find((other) => other.getAttribute('id') === id);
  return named !== undefined && tag(named) === 'form' ? named : undefined;
};

// --- input `checked` and radio groups -----------------------------------------------------------

const checkedness = (el: FakeElement): boolean =>
  states.get(el)?.checked ?? el.hasAttribute('checked');

/** Same tree, same form owner, same non-empty name: the spec's radio button group, in tree order. */
const groupOf = (radio: FakeElement): FakeElement[] => {
  const name = radio.getAttribute('name') ?? '';
  if (inputType(radio) !== 'radio' || name === '') return [radio];
  const form = formOwner(radio);
  return [...descendants(rootOf(radio))].filter(
    (other) =>
      tag(other) === 'input' &&
      inputType(other) === 'radio' &&
      other.getAttribute('name') === name &&
      formOwner(other) === form,
  );
};

const uncheckGroup = (radio: FakeElement): void => {
  for (const other of groupOf(radio)) if (other !== radio) stateOf(other).checked = false;
};

const setCheckedness = (el: FakeElement, checked: boolean): void => {
  stateOf(el).checked = checked;
  if (checked) uncheckGroup(el);
};

// --- select / option ----------------------------------------------------------------------------

const selectedness = (option: FakeElement): boolean =>
  states.get(option)?.selected ?? option.hasAttribute('selected');

const optionsOf = (select: FakeElement): FakeElement[] =>
  [...descendants(select)].filter((el) => tag(el) === 'option');

/** Two rules, two attributes: `multiple` lets several stay selected (exclusivity is its)... */
const isMultiple = (select: FakeElement): boolean => select.hasAttribute('multiple');

/** ...and a display size over 1 (`size`, or `multiple`'s default 4) picks nothing for itself. */
const picksForItself = (select: FakeElement): boolean =>
  !isMultiple(select) && !(Number.parseInt(select.getAttribute('size') ?? '', 10) > 1);

const optionDisabled = (option: FakeElement): boolean =>
  option.hasAttribute('disabled') ||
  (isTag(option.parentNode, 'optgroup') && option.parentNode.hasAttribute('disabled'));

/** The selectedness setting algorithm, read rather than run: the last marked, else the first enabled. */
const shownOption = (select: FakeElement): FakeElement | undefined => {
  const options = optionsOf(select);
  const marked = options.filter(selectedness);
  if (marked.length > 0) return marked[marked.length - 1];
  if (emptied.has(select) || !picksForItself(select)) return undefined;
  return options.find((option) => !optionDisabled(option));
};

const isSelected = (option: FakeElement): boolean => {
  const select = ancestor(option, 'select');
  if (select === undefined || isMultiple(select)) return selectedness(option);
  return shownOption(select) === option;
};

const setSelectedness = (option: FakeElement, selected: boolean): void => {
  stateOf(option).selected = selected;
  const select = ancestor(option, 'select');
  if (select === undefined || !selected) return;
  emptied.delete(select);
  if (isMultiple(select)) return;
  for (const other of optionsOf(select)) if (other !== option) stateOf(other).selected = false;
};

/** ASCII whitespace stripped and collapsed — never `trim()`, which takes a no-break space too:
 *  the spec's `option.text`, and its value fallback. */
const optionText = (option: FakeElement): string =>
  option.textContent.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');

const optionValue = (option: FakeElement): string =>
  option.getAttribute('value') ?? optionText(option);

const selectByValue = (select: FakeElement, value: string): void => {
  const options = optionsOf(select);
  const found = options.find((option) => optionValue(option) === value);
  for (const option of options) {
    const state = stateOf(option);
    state.selected = option === found;
    if (option === found) state.dirtySelected = true;
  }
  if (found === undefined) emptied.add(select);
  else emptied.delete(select);
};

// --- value --------------------------------------------------------------------------------------

/** The spec's value modes: a checkbox reads `on` with no attribute; a button-like input writes it;
 *  a file input holds no files here, so it reads empty and refuses a filename. */
const valueMode = (el: FakeElement): 'value' | 'default' | 'default/on' | 'filename' => {
  const type = inputType(el);
  if (type === 'checkbox' || type === 'radio') return 'default/on';
  if (type === 'file') return 'filename';
  return ['hidden', 'submit', 'image', 'reset', 'button'].includes(type) ? 'default' : 'value';
};

/** The value sanitization algorithm for the types that take text: newlines out, and a URL or an
 *  email trimmed of ASCII whitespace. Idempotent, so it runs on every read. */
const sanitized = (type: string, value: string): string => {
  if (!['text', 'search', 'tel', 'password', 'url', 'email'].includes(type)) return value;
  const flat = value.replace(/[\r\n]/g, '');
  return type === 'url' || type === 'email'
    ? flat.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')
    : flat;
};

const readValue = (el: FakeElement): string => {
  const dirty = states.get(el)?.value;
  switch (tag(el)) {
    case 'input': {
      const mode = valueMode(el);
      if (mode === 'filename') return '';
      if (mode === 'value')
        return sanitized(inputType(el), dirty ?? el.getAttribute('value') ?? '');
      return el.getAttribute('value') ?? (mode === 'default/on' ? 'on' : '');
    }
    case 'textarea':
      // The API value: the raw value with every CRLF and lone CR a LF.
      return (dirty ?? el.textContent).replace(/\r\n?/g, '\n');
    case 'select': {
      const shown = isMultiple(el) ? optionsOf(el).find(selectedness) : shownOption(el);
      return shown === undefined ? '' : optionValue(shown);
    }
    case 'option':
      return optionValue(el);
    default:
      return el.getAttribute('value') ?? '';
  }
};

const writeValue = (el: FakeElement, value: string): void => {
  const kind = tag(el);
  if (kind === 'input' && valueMode(el) === 'filename') {
    // The browser's own refusal, as the browser throws it: a script cannot pick a file.
    if (value !== '') throw new DOMException('a file input takes only ""', 'InvalidStateError');
    return;
  }
  if ((kind === 'input' && valueMode(el) === 'value') || kind === 'textarea') {
    stateOf(el).value = value;
  } else if (kind === 'select') selectByValue(el, value);
  else el.setAttribute('value', value);
};

// --- the properties -----------------------------------------------------------------------------

interface Reflected {
  readonly on: readonly string[];
  get(el: FakeElement): unknown;
  set(el: FakeElement, value: unknown): void;
}

const flag = (on: readonly string[], attribute: string): Reflected => ({
  on,
  get: (el) => el.hasAttribute(attribute),
  set: (el, value) => {
    if (value === true || (value !== false && Boolean(value))) el.setAttribute(attribute, '');
    else el.removeAttribute(attribute);
  },
});

/** `null` is the empty string only where the IDL says `[LegacyNullToEmptyString]` — an input's
 *  and a textarea's `value`. Everywhere else it is stringified, `"null"`, as anything is. */
const legacyNullToEmpty = (el: FakeElement, value: unknown): string =>
  value === null && (tag(el) === 'input' || tag(el) === 'textarea') ? '' : String(value);

const REFLECTED: Readonly<Record<string, Reflected>> = {
  value: {
    on: ['input', 'textarea', 'select', 'option', 'button'],
    get: readValue,
    set: (el, value) => writeValue(el, legacyNullToEmpty(el, value)),
  },
  defaultValue: {
    on: ['input', 'textarea'],
    get: (el) => (tag(el) === 'input' ? (el.getAttribute('value') ?? '') : el.textContent),
    set: (el, value) => {
      if (tag(el) === 'input') el.setAttribute('value', String(value));
      else el.textContent = String(value);
    },
  },
  checked: {
    on: ['input'],
    get: checkedness,
    set: (el, value) => {
      stateOf(el).dirtyChecked = true;
      setCheckedness(el, Boolean(value));
    },
  },
  defaultChecked: flag(['input'], 'checked'),
  selected: {
    on: ['option'],
    get: isSelected,
    set: (el, value) => {
      stateOf(el).dirtySelected = true;
      setSelectedness(el, Boolean(value));
    },
  },
  defaultSelected: flag(['option'], 'selected'),
  disabled: flag(
    ['button', 'fieldset', 'input', 'optgroup', 'option', 'select', 'textarea'],
    'disabled',
  ),
  readOnly: flag(['input', 'textarea'], 'readonly'),
};

/**
 * One prototype per control tag, over `base` (`FakeElement.prototype`), holding exactly that
 * control's accessors — as `HTMLInputElement.prototype` does. Any other element has none of them,
 * so `'value' in div` is false and `div.value = …` is an ordinary own property, as in a browser.
 */
export function formPrototypes(base: object): ReadonlyMap<string, object> {
  const prototypes = new Map<string, object>();
  for (const [name, reflected] of Object.entries(REFLECTED)) {
    for (const on of reflected.on) {
      let prototype = prototypes.get(on);
      if (prototype === undefined) {
        prototype = Object.create(base) as object;
        prototypes.set(on, prototype);
      }
      Object.defineProperty(prototype, name, {
        configurable: true,
        enumerable: true,
        get(this: FakeElement): unknown {
          return reflected.get(this);
        },
        set(this: FakeElement, value: unknown): void {
          reflected.set(this, value);
        },
      });
    }
  }
  return prototypes;
}

/** A checked radio that joins a group by `name`, `type` or `form` unchecks the rest of it — in a
 *  document or a form only: detached and formless, Chrome leaves both checked. */
const GROUPING = ['name', 'type', 'form'];

/**
 * `setAttribute` / `removeAttribute` tell this module: adding `checked` checks an input, and
 * `selected` selects an option, until the property was written (the dirty flag) — and checking a
 * radio or selecting in a single select unchecks or deselects the rest, as the spec's state does.
 */
export function formAttributeChanged(el: FakeElement, name: string, present: boolean): void {
  if (GROUPING.includes(name) && tag(el) === 'input' && inputType(el) === 'radio') {
    const scoped = isConnected(el) || formOwner(el) !== undefined;
    if (scoped && checkedness(el)) uncheckGroup(el);
  } else if (name === 'checked' && tag(el) === 'input' && states.get(el)?.dirtyChecked !== true) {
    setCheckedness(el, present);
  } else if (
    name === 'selected' &&
    tag(el) === 'option' &&
    states.get(el)?.dirtySelected !== true
  ) {
    setSelectedness(el, present);
  }
}

/** The spec's cloning steps for a form control: the value, checkedness and selectedness go along. */
export function cloneFormState(from: FakeElement, to: FakeElement): void {
  const state = states.get(from);
  if (state !== undefined) states.set(to, { ...state });
}
