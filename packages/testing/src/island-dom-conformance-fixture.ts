// The DOM conformance cases: ONE list, run on `island-dom` by `island-dom-conformance.test.ts` and
// on real Chrome by `island-dom-conformance.e2e.test.ts`, each against the same `expected`. A case
// that passes on one and fails on the other is the divergence (#1777) — an attribute-vs-property
// bug that passed under `bun test` and failed in a browser.
//
// `run` is shipped to Chrome as its SOURCE, so it closes over nothing: it reads `host` (a detached
// `<div>` holding `html`, parsed through a `<template>`) and returns plain JSON.

export interface DomConformanceCase {
  readonly name: string;
  /** Static markup, no whitespace between tags: a text node there is a fact neither side needs. */
  readonly html: string;
  readonly run: (host: HTMLElement) => unknown;
  readonly expected: unknown;
}

export const DOM_CONFORMANCE_CASES: readonly DomConformanceCase[] = [
  {
    name: 'an input’s value starts as its value attribute',
    html: '<input value="a">',
    run: (host) => {
      const el = host.querySelector('input') as HTMLInputElement;
      return [el.value, el.defaultValue, el.getAttribute('value')];
    },
    expected: ['a', 'a', 'a'],
  },
  {
    name: 'setting an input’s value leaves the attribute; a later attribute write is ignored',
    html: '<input value="a">',
    run: (host) => {
      const el = host.querySelector('input') as HTMLInputElement;
      el.value = 'b';
      const set = [el.value, el.getAttribute('value')];
      el.setAttribute('value', 'c');
      return [...set, el.value, el.defaultValue];
    },
    expected: ['b', 'a', 'b', 'c'],
  },
  {
    name: 'an untouched input follows its value attribute, and is empty without one',
    html: '<input>',
    run: (host) => {
      const el = host.querySelector('input') as HTMLInputElement;
      const before = el.value;
      el.setAttribute('value', 'c');
      const during = el.value;
      el.removeAttribute('value');
      return [before, during, el.value];
    },
    expected: ['', 'c', ''],
  },
  {
    name: 'a checkbox’s checked starts as its attribute; the property never writes it',
    html: '<input type="checkbox" checked><input type="checkbox">',
    run: (host) => {
      const [on, off] = [host.children[0], host.children[1]] as HTMLInputElement[];
      const start = [on?.checked, off?.checked];
      if (on === undefined || off === undefined) return 'missing';
      on.checked = false;
      off.setAttribute('checked', '');
      return [...start, on.checked, on.hasAttribute('checked'), off.checked, on.defaultChecked];
    },
    expected: [true, false, false, true, true, true],
  },
  {
    name: 'a dirty checkbox ignores its checked attribute',
    html: '<input type="checkbox">',
    run: (host) => {
      const el = host.querySelector('input') as HTMLInputElement;
      el.checked = false;
      el.setAttribute('checked', '');
      return [el.checked, el.value];
    },
    expected: [false, 'on'],
  },
  {
    name: 'checking a radio unchecks the others of its group, and only its group',
    html: '<input type="radio" name="g" checked><input type="radio" name="g"><input type="radio" name="h" checked>',
    run: (host) => {
      const radios = [...host.querySelectorAll('input')] as HTMLInputElement[];
      (radios[1] as HTMLInputElement).checked = true;
      return radios.map((radio) => radio.checked);
    },
    expected: [false, true, true],
  },
  {
    // Chrome's answer, and the island's path: a template clone copies checkedness and settles no
    // group — only a checkedness WRITE unchecks the rest.
    name: 'two radios of a group checked in markup both stay checked through a template',
    html: '<input type="radio" name="g" checked><input type="radio" name="g" checked>',
    run: (host) => [...host.querySelectorAll('input')].map((radio) => radio.checked),
    expected: [true, true],
  },
  {
    name: 'disabled reflects the attribute, both ways',
    html: '<button disabled></button><input>',
    run: (host) => {
      const button = host.querySelector('button') as HTMLButtonElement;
      const field = host.querySelector('input') as HTMLInputElement;
      const start = [button.disabled, field.disabled];
      button.disabled = false;
      field.disabled = true;
      return [...start, button.hasAttribute('disabled'), field.getAttribute('disabled')];
    },
    expected: [true, false, false, ''],
  },
  {
    name: 'readOnly reflects the readonly attribute on an input and a textarea',
    html: '<input readonly><textarea></textarea>',
    run: (host) => {
      const field = host.querySelector('input') as HTMLInputElement;
      const area = host.querySelector('textarea') as HTMLTextAreaElement;
      const start = [field.readOnly, area.readOnly];
      field.readOnly = false;
      area.readOnly = true;
      return [...start, field.hasAttribute('readonly'), area.getAttribute('readonly')];
    },
    expected: [true, false, false, ''],
  },
  {
    name: 'a textarea’s value is its text until set, and setting it leaves the text',
    html: '<textarea>hi</textarea>',
    run: (host) => {
      const area = host.querySelector('textarea') as HTMLTextAreaElement;
      const start = area.value;
      area.value = 'bye';
      return [start, area.value, area.textContent, area.defaultValue];
    },
    expected: ['hi', 'bye', 'hi', 'hi'],
  },
  {
    name: 'an option’s value falls back to its text, and setting it writes the attribute',
    html: '<select><option> a  b </option><option value="v">c</option></select>',
    run: (host) => {
      const [first, second] = [...host.querySelectorAll('option')] as HTMLOptionElement[];
      if (first === undefined || second === undefined) return 'missing';
      const start = [first.value, second.value];
      first.value = 'x';
      return [...start, first.getAttribute('value')];
    },
    expected: ['a b', 'v', 'x'],
  },
  {
    name: 'a select with nothing marked shows its first enabled option',
    html: '<select><option disabled>a</option><option>b</option><option>c</option></select>',
    run: (host) => {
      const select = host.querySelector('select') as HTMLSelectElement;
      const options = [...host.querySelectorAll('option')] as HTMLOptionElement[];
      return [select.value, ...options.map((option) => option.selected)];
    },
    expected: ['b', false, true, false],
  },
  {
    name: 'a select’s value follows the selected attribute, and setting it selects by value',
    html: '<select><option>a</option><option selected>b</option><option>c</option></select>',
    run: (host) => {
      const select = host.querySelector('select') as HTMLSelectElement;
      const options = [...host.querySelectorAll('option')] as HTMLOptionElement[];
      const start = select.value;
      select.value = 'c';
      const picked = options.map((option) => option.selected);
      select.value = 'none';
      return [start, ...picked, select.value, options[1]?.hasAttribute('selected')];
    },
    expected: ['b', false, false, true, '', true],
  },
  {
    name: 'selecting an option deselects the others; the property never writes the attribute',
    html: '<select><option selected>a</option><option>b</option></select>',
    run: (host) => {
      const [first, second] = [...host.querySelectorAll('option')] as HTMLOptionElement[];
      if (first === undefined || second === undefined) return 'missing';
      second.selected = true;
      return [
        first.selected,
        second.selected,
        second.hasAttribute('selected'),
        first.defaultSelected,
      ];
    },
    expected: [false, true, false, true],
  },
  {
    name: 'a button’s value reflects its attribute',
    html: '<button value="go"></button><button></button>',
    run: (host) => {
      const [named, bare] = [...host.querySelectorAll('button')] as HTMLButtonElement[];
      if (named === undefined || bare === undefined) return 'missing';
      bare.value = 'set';
      return [named.value, bare.getAttribute('value')];
    },
    expected: ['go', 'set'],
  },
  {
    name: 'a clone keeps an input’s dirty value and checkedness',
    html: '<input type="checkbox"><input value="a">',
    run: (host) => {
      const [box, text] = [...host.querySelectorAll('input')] as HTMLInputElement[];
      if (box === undefined || text === undefined) return 'missing';
      box.checked = true;
      text.value = 'typed';
      const [boxCopy, textCopy] = [box.cloneNode(), text.cloneNode()] as HTMLInputElement[];
      return [boxCopy?.checked, textCopy?.value];
    },
    expected: [true, 'typed'],
  },
  {
    name: 'defaultValue writes the attribute on an input and the text of a textarea',
    html: '<input><textarea></textarea>',
    run: (host) => {
      const field = host.querySelector('input') as HTMLInputElement;
      const area = host.querySelector('textarea') as HTMLTextAreaElement;
      field.defaultValue = 'd';
      area.defaultValue = 't';
      return [field.getAttribute('value'), field.value, area.textContent, area.value];
    },
    expected: ['d', 'd', 't', 't'],
  },
  {
    name: 'null is the empty string on a value; anything else is stringified',
    html: '<input><input>',
    run: (host) => {
      const [first, second] = [...host.querySelectorAll('input')] as HTMLInputElement[];
      if (first === undefined || second === undefined) return 'missing';
      (first as unknown as { value: unknown }).value = null;
      (second as unknown as { value: unknown }).value = 42;
      return [first.value, second.value];
    },
    expected: ['', '42'],
  },
  {
    name: 'a multiple select picks nothing for itself, and its value is the first selected',
    html: '<select multiple><option>a</option><option selected>b</option><option selected>c</option></select>',
    run: (host) => {
      const select = host.querySelector('select') as HTMLSelectElement;
      const options = [...host.querySelectorAll('option')] as HTMLOptionElement[];
      const start = [select.value, ...options.map((option) => option.selected)];
      (options[0] as HTMLOptionElement).selected = true;
      return [...start, ...options.map((option) => option.selected)];
    },
    expected: ['b', false, true, true, true, true, true],
  },
  {
    name: 'an option in a disabled optgroup is not the one a select shows by default',
    html: '<select><optgroup disabled><option>a</option></optgroup><option>b</option></select>',
    run: (host) => (host.querySelector('select') as HTMLSelectElement).value,
    expected: 'b',
  },
  {
    name: 'a radio’s checkedness is its own outside a group: no name, no group',
    html: '<input type="radio" checked><input type="radio">',
    run: (host) => {
      const [first, second] = [...host.querySelectorAll('input')] as HTMLInputElement[];
      if (first === undefined || second === undefined) return 'missing';
      second.checked = true;
      return [first.checked, second.checked, second.value];
    },
    expected: [true, true, 'on'],
  },
  {
    name: 'a hidden input’s value IS its attribute',
    html: '<input type="hidden" value="h">',
    run: (host) => {
      const field = host.querySelector('input') as HTMLInputElement;
      field.value = 'k';
      return [field.value, field.getAttribute('value')];
    },
    expected: ['k', 'k'],
  },
  {
    name: 'a non-form element has none of these properties',
    html: '<div></div>',
    run: (host) => {
      const div = host.querySelector('div') as unknown as Record<string, unknown>;
      const names = ['value', 'checked', 'disabled', 'readOnly', 'selected'];
      const before = names.map((name) => typeof div[name]);
      div['value'] = 'expando';
      return [...before, div['value']];
    },
    expected: ['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'expando'],
  },
];
