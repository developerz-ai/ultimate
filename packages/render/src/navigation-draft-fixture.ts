// TEST-ONLY. One tab for the draft keeper: its storage across documents, a page holding forms for a
// member, and controls that know what the server rendered in them. A fixture: no test of its own.

import {
  FakeDocument,
  type FakeElement,
  type FakeForm,
  fakeWindow,
  h,
  routerHead,
} from './navigation-dom-fixture';
import { drafts } from './navigation-draft';
import type { Answer } from './navigation-fetch';

export const AT = 'https://app.test/messages/7?tab=all';

export interface Field {
  value?: string;
  /** What the server rendered; a hidden field's value is always that. */
  defaultValue?: string;
  checked?: boolean;
  autocomplete?: string;
}
export type Control = FakeElement & Required<Field> & { name: string };

export const control = (tag: string, name: string, type: string, field: Field = {}): Control =>
  Object.assign(
    h(tag, { name, type }),
    {
      name,
      value: '',
      checked: false,
      autocomplete: '',
      defaultValue: type === 'hidden' ? (field.value ?? '') : '',
      defaultChecked: false,
    },
    field,
  );

/** A form of a thread: its hidden row, a box, a password, a tick, and what the test adds. */
export const form = (
  row: string,
  body = '',
  attrs: Record<string, string> = {},
  more: Control[] = [],
) =>
  h('form', { action: '/api/send', ...attrs }, [
    control('input', 'row', 'hidden', { value: row }),
    control('input', 'secret', 'password', { value: 'hunter2' }),
    control('textarea', 'body', '', { value: body }),
    control('input', 'urgent', 'checkbox', { value: 'on', checked: body !== '' }),
    ...more,
  ]) as FakeForm;

/** One tab's storage, across every document it shows: its entries are its own keys, as a browser's. */
export const tabStorage = (): Record<string, string> => {
  const held = new Map<string, string>();
  const methods: Record<string, string> = Object.create({
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => held.set(key, value),
    removeItem: (key: string) => held.delete(key),
  });
  return new Proxy(methods, {
    ownKeys: () => [...held.keys()],
    getOwnPropertyDescriptor: (_target, key) =>
      held.has(String(key))
        ? { value: held.get(String(key)), enumerable: true, configurable: true }
        : undefined,
    get: (target, key) => held.get(String(key)) ?? Reflect.get(target, key),
    set: (_target, key, value) => {
      held.set(String(key), String(value));
      return true;
    },
  });
};
export const pagesOf = (storage: Storage): string[] => Object.keys(storage);
export type Storage = ReturnType<typeof tabStorage>;

/** The page on screen, holding `forms`, rendered for `scope`. */
export const show = (
  storage: Storage | undefined,
  forms: FakeForm[],
  scope: string | null = 'member:1',
  words?: string,
) => {
  const meta = scope === null ? {} : { scope };
  const doc = new FakeDocument(
    routerHead(
      'T',
      words === undefined
        ? []
        : [h('meta', { name: 'ultimate-navigation-unsent', content: words })],
      meta,
    ),
    [h('main', {}, forms)],
  );
  const win = Object.assign(
    fakeWindow(doc, AT, () => Promise.reject(new TypeError('no fetch here'))),
    storage === undefined ? {} : { sessionStorage: storage },
  );
  const [keep, answered, restore, unsent, hold] = drafts(win as unknown as Window);
  return {
    doc,
    keep: (one: FakeForm, url = AT) => keep(one as unknown as HTMLFormElement, url),
    answered: (answer: Partial<Answer>) =>
      answered({ status: 204, refused: false, location: null, ...answer } as Answer),
    restore: (url = AT) => restore(url),
    unsent,
    hold: (url = AT) => hold(doc.body as unknown as Element, url),
  };
};
export const fieldOf = (one: FakeForm, name: string): Control =>
  one.elements.find((el) => (el as Control).name === name) as Control;
export const bodyOf = (one: FakeForm): string => fieldOf(one, 'body').value;
