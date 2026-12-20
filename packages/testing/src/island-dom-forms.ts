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
/** A property on an element it does not belong to is an expando, as on any JS object. */
const expandos = new WeakMap<FakeElement, Map<string, unknown>>();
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

// --- input `checked` and radio groups -----------------------------------------------------------

const checkedness = (el: FakeElement): boolean =>
  states.get(el)?.checked ?? el.hasAttribute('checked');

/** Same tree, same form owner, same non-empty name: the spec's radio button group, in tree order. */
const groupOf = (radio: FakeElement): FakeElement[] => {
  const name = radio.getAttribute('name') ?? '';
  if (inputType(radio) !== 'radio' || name === '') return [radio];
  const form = ancestor(radio, 'form');
  return [...descendants(rootOf(radio))].filter(
    (other) =>
      tag(other) === 'input' &&
      inputType(other) === 'radio' &&
      other.getAttribute('name') === name &&
      ancestor(other, 'form') === form,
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

/** Multiple or sized: every option answers for itself, and nothing is picked for it. */
const isListBox = (select: FakeElement): boolean =>
  select.hasAttribute('multiple') || Number(select.getAttribute('size') ?? '0') > 1;

const optionDisabled = (option: FakeElement): boolean =>
  option.hasAttribute('disabled') ||
  (isTag(option.parentNode, 'optgroup') && option.parentNode.hasAttribute('disabled'));

/** The selectedness setting algorithm, read rather than run: the last marked, else the first enabled. */
const shownOption = (select: FakeElement): FakeElement | undefined => {
  const options = optionsOf(select);
  const marked = options.filter(selectedness);
  if (marked.length > 0) return marked[marked.length - 1];
  if (emptied.has(select)) return undefined;
  return options.find((option) => !optionDisabled(option));
};

const isSelected = (option: FakeElement): boolean => {
  const select = ancestor(option, 'select');
  if (select === undefined || isListBox(select)) return selectedness(option);
  return shownOption(select) === option;
};

const setSelectedness = (option: FakeElement, selected: boolean): void => {
  stateOf(option).selected = selected;
  const select = ancestor(option, 'select');
  if (select === undefined || !selected) return;
  emptied.delete(select);
  if (isListBox(select)) return;
  for (const other of optionsOf(select)) if (other !== option) stateOf(other).selected = false;
};

/** ASCII whitespace stripped and collapsed: the spec's `option.text`, and its value fallback. */
const optionText = (option: FakeElement): string =>
  option.textContent.replace(/[\t\n\f\r ]+/g, ' ').trim();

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

/** The spec's value modes: a checkbox reads `on` with no attribute; a button-like input writes it. */
const valueMode = (el: FakeElement): 'value' | 'default' | 'default/on' => {
  const type = inputType(el);
  if (type === 'checkbox' || type === 'radio') return 'default/on';
  return ['hidden', 'submit', 'image', 'reset', 'button'].includes(type) ? 'default' : 'value';
};

const readValue = (el: FakeElement): string => {
  const dirty = states.get(el)?.value;
  switch (tag(el)) {
    case 'input': {
      const mode = valueMode(el);
      if (mode === 'value') return dirty ?? el.getAttribute('value') ?? '';
      return el.getAttribute('value') ?? (mode === 'default/on' ? 'on' : '');
    }
    case 'textarea':
      return dirty ?? el.textContent;
    case 'select': {
      const shown = isListBox(el) ? optionsOf(el).find(selectedness) : shownOption(el);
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

/** `null` is the empty string on these (`[LegacyNullToEmptyString]`); anything else is stringified. */
const domString = (value: unknown): string => (value === null ? '' : String(value));

const REFLECTED: Readonly<Record<string, Reflected>> = {
  value: {
    on: ['input', 'textarea', 'select', 'option', 'button'],
    get: readValue,
    set: (el, value) => writeValue(el, domString(value)),
  },
  defaultValue: {
    on: ['input', 'textarea'],
    get: (el) => (tag(el) === 'input' ? (el.getAttribute('value') ?? '') : el.textContent),
    set: (el, value) => {
      if (tag(el) === 'input') el.setAttribute('value', domString(value));
      else el.textContent = domString(value);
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

/** Called once, on `FakeElement.prototype`: an accessor per property, an expando where it has none. */
export function reflectFormProperties(prototype: object): void {
  for (const [name, reflected] of Object.entries(REFLECTED)) {
    Object.defineProperty(prototype, name, {
      configurable: true,
      enumerable: true,
      get(this: FakeElement): unknown {
        if (reflected.on.includes(tag(this))) return reflected.get(this);
        return expandos.get(this)?.get(name);
      },
      set(this: FakeElement, value: unknown): void {
        if (reflected.on.includes(tag(this))) {
          reflected.set(this, value);
          return;
        }
        let held = expandos.get(this);
        if (held === undefined) {
          held = new Map();
          expandos.set(this, held);
        }
        held.set(name, value);
      },
    });
  }
}

/**
 * `setAttribute` / `removeAttribute` tell this module: adding `checked` checks an input, and
 * `selected` selects an option, until the property was written (the dirty flag) — and checking a
 * radio or selecting in a single select unchecks or deselects the rest, as the spec's state does.
 */
export function formAttributeChanged(el: FakeElement, name: string, present: boolean): void {
  if (name === 'checked' && tag(el) === 'input' && states.get(el)?.dirtyChecked !== true) {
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
