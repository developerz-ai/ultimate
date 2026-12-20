// The DOM conformance cases at the edges of the form-control rules — select display size, file
// inputs, value sanitization, `null` per IDL, form owners, attribute-name case — split from
// `island-dom-conformance-fixture.ts` at the file ceiling and run by both of its suites (#1777).
//
// Each `run` is shipped to Chrome as its SOURCE (`island-dom-conformance.e2e.test.ts`), so it
// closes over nothing.

import type { DomConformanceCase } from './island-dom-conformance-fixture';

export const DOM_CONFORMANCE_EDGE_CASES: readonly DomConformanceCase[] = [
  {
    name: 'a sized select keeps one option selected, and picks none for itself',
    html: '<select size="2"><option selected>a</option><option selected>b</option></select><select size="2"><option>c</option></select>',
    run: (host) => {
      const [both, none] = [...host.querySelectorAll('select')] as HTMLSelectElement[];
      if (both === undefined || none === undefined) return 'missing';
      const options = [...both.querySelectorAll('option')] as HTMLOptionElement[];
      return [both.value, ...options.map((option) => option.selected), none.value];
    },
    expected: ['b', false, true, ''],
  },
  {
    name: 'an option’s text fallback strips ASCII whitespace only, never a no-break space',
    html: '<select><option>\u00a0a\u00a0</option></select>',
    run: (host) => (host.querySelector('option') as HTMLOptionElement).value,
    expected: '\u00a0a\u00a0',
  },
  {
    name: 'a file input’s value is empty, refuses a filename, and takes the empty string',
    html: '<input type="file" value="x">',
    run: (host) => {
      const field = host.querySelector('input') as HTMLInputElement;
      const start = field.value;
      let refused = 'nothing';
      try {
        field.value = 'y';
      } catch (error) {
        refused = (error as { name: string }).name;
      }
      field.value = '';
      return [start, refused, field.value, field.defaultValue];
    },
    expected: ['', 'InvalidStateError', '', 'x'],
  },
  {
    name: 'a text input drops newlines, a url input trims, a textarea normalizes CRLF',
    html: '<input value="a&#10;b"><input type="url" value=" u "><textarea>c&#13;&#10;d</textarea>',
    run: (host) => {
      const [text, url] = [...host.querySelectorAll('input')] as HTMLInputElement[];
      const area = host.querySelector('textarea') as HTMLTextAreaElement;
      if (text === undefined || url === undefined) return 'missing';
      const start = [text.value, url.value, area.value];
      text.value = 'e\r\nf';
      area.value = 'g\rh';
      return [...start, text.value, area.value];
    },
    expected: ['ab', 'u', 'c\nd', 'ef', 'g\nh'],
  },
  {
    name: 'null is "null" wherever the IDL has no [LegacyNullToEmptyString]',
    html: '<select><option>a</option><option value="null">n</option></select><button></button><input><textarea></textarea>',
    run: (host) => {
      const select = host.querySelector('select') as HTMLSelectElement;
      const option = host.querySelector('option') as HTMLOptionElement;
      const button = host.querySelector('button') as HTMLButtonElement;
      const field = host.querySelector('input') as HTMLInputElement;
      const area = host.querySelector('textarea') as HTMLTextAreaElement;
      const assign = (target: object, name: string): void => {
        (target as Record<string, unknown>)[name] = null;
      };
      assign(select, 'value');
      const picked = select.value;
      assign(option, 'value');
      assign(button, 'value');
      assign(field, 'defaultValue');
      assign(area, 'value');
      const areaValue = area.value;
      assign(area, 'defaultValue');
      return [
        picked,
        option.getAttribute('value'),
        button.getAttribute('value'),
        field.getAttribute('value'),
        areaValue,
        area.textContent,
      ];
    },
    expected: ['null', 'null', 'null', 'null', '', 'null'],
  },
  {
    name: 'a form property is the control’s; on anything else the name is an ordinary expando',
    html: '<div></div><input><button></button>',
    run: (host) => {
      const div = host.querySelector('div') as unknown as Record<string, unknown>;
      const field = host.querySelector('input') as unknown as Record<string, unknown>;
      const button = host.querySelector('button') as unknown as Record<string, unknown>;
      const names = ['value', 'checked', 'disabled', 'readOnly', 'selected'];
      const before = names.map((name) => name in div);
      div['value'] = 'expando';
      const own = [Object.hasOwn(div, 'value'), div['value']];
      delete div['value'];
      button['checked'] = true;
      return [
        ...before,
        ...own,
        'value' in div,
        'value' in field,
        Object.hasOwn(field, 'value'),
        Object.hasOwn(button, 'checked'),
      ];
    },
    expected: [false, false, false, false, false, true, 'expando', false, true, false, true],
  },
  {
    // Chrome's answer, the spec's too in a document or a form: a radio that joins a group by a
    // `name` change unchecks the member that was checked. Detached and formless, Chrome keeps both.
    name: 'a radio renamed into a group unchecks the group’s checked member, in a document',
    html: '<input type="radio" name="g" checked><input type="radio" name="h" checked>',
    connected: true,
    run: (host) => {
      const radios = [...host.querySelectorAll('input')] as HTMLInputElement[];
      radios[1]?.setAttribute('name', 'g');
      return radios.map((radio) => radio.checked);
    },
    expected: [false, true],
  },
  {
    name: 'a radio renamed into a group in a detached form unchecks the group’s checked member',
    html: '<form><input type="radio" name="g" checked><input type="radio" name="h" checked></form>',
    run: (host) => {
      const radios = [...host.querySelectorAll('input')] as HTMLInputElement[];
      radios[1]?.setAttribute('name', 'g');
      return radios.map((radio) => radio.checked);
    },
    expected: [false, true],
  },
  {
    name: 'a radio renamed into a group in a detached tree with no form keeps both checked',
    html: '<input type="radio" name="g" checked><input type="radio" name="h" checked>',
    run: (host) => {
      const radios = [...host.querySelectorAll('input')] as HTMLInputElement[];
      radios[1]?.setAttribute('name', 'g');
      return radios.map((radio) => radio.checked);
    },
    expected: [true, true],
  },
  {
    // Out of a document the `form` attribute names nothing: the form owner is the ancestor form.
    name: 'a detached radio’s form attribute is ignored: its group is its ancestor form’s',
    html: '<form id="a"><input type="radio" name="g" checked><input type="radio" name="g" form="b"></form><form id="b"></form>',
    run: (host) => {
      const radios = [...host.querySelectorAll('input')] as HTMLInputElement[];
      (radios[1] as HTMLInputElement).checked = true;
      return radios.map((radio) => radio.checked);
    },
    expected: [false, true],
  },
  {
    name: 'a connected radio’s form attribute moves it to that form’s group',
    html: '<form id="xa"><input type="radio" name="g" checked><input type="radio" name="g" form="xb"></form><form id="xb"></form>',
    connected: true,
    run: (host) => {
      const radios = [...host.querySelectorAll('input')] as HTMLInputElement[];
      (radios[1] as HTMLInputElement).checked = true;
      return radios.map((radio) => radio.checked);
    },
    expected: [true, true],
  },
  {
    name: 'an HTML element’s attribute names are case-insensitive; an SVG element’s are not',
    html: '<input type="checkbox"><svg viewBox="0 0 1 1"></svg>',
    run: (host) => {
      const box = host.querySelector('input') as HTMLInputElement;
      const svg = host.querySelector('svg') as SVGElement;
      box.setAttribute('CHECKED', '');
      const set = [box.checked, box.hasAttribute('checked'), box.getAttribute('Checked')];
      box.removeAttribute('Checked');
      return [...set, box.checked, svg.getAttribute('viewBox'), svg.getAttribute('viewbox')];
    },
    expected: [true, true, '', false, '0 0 1 1', null],
  },
];
