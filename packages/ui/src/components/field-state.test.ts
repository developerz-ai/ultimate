// The two rules a control's state follows, under real Solid and without a runtime: a prop is
// written when it changes and never otherwise, and a pick outlives the options it was made in.
// Every component on them: `packages/cli/src/island-ui-form-fields.test.ts`.

import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { browserSolid, runtimeOf, type Solid } from '../browser-fake-fixture';
import { FakeElement } from '../fake-dom-fixture';
import { clearSolidRuntime, setSolidRuntime } from '../theme/runtime-slot';
import { followed, heldPick, resetListener } from './field-state';

let solid: Solid;
beforeAll(async () => {
  solid = await browserSolid('development');
});
afterEach(clearSolidRuntime);

/** A component body under a root of its own, with the effects it made already run. */
const body = <T>(run: () => T): { readonly made: T; readonly dispose: () => void } => {
  setSolidRuntime(runtimeOf(solid));
  let dispose = (): void => {};
  const made = solid.createRoot((done) => {
    dispose = done;
    return run();
  });
  solid.flush();
  return { made, dispose: () => dispose() };
};

describe('followed', () => {
  test('the first value is the drawn one, never written; a changed one is, an equal one is not', () => {
    const [value, setValue] = solid.createSignal('stored');
    const written: string[] = [];
    const { made: drawn, dispose } = body(() => followed(value, (next) => written.push(next)));
    expect([drawn(), written]).toEqual(['stored', []]);
    setValue('loaded');
    solid.flush();
    setValue('loaded');
    solid.flush();
    // What a form reset gives back is the first value, whatever came after.
    expect([drawn(), written]).toEqual(['stored', ['loaded']]);
    dispose();
  });

  test('a change nobody made is not one: an object read again with the same text writes nothing', () => {
    const [record, setRecord] = solid.createSignal({ title: 'a' });
    const written: string[] = [];
    const { dispose } = body(() =>
      followed(
        () => record().title,
        (next) => written.push(next),
      ),
    );
    setRecord({ title: 'a' });
    solid.flush();
    expect(written).toEqual([]);
    dispose();
  });

  test('with no runtime the control’s own template runs it, and the rule is the same', () => {
    let value = 'stored';
    const written: string[] = [];
    const drawn = followed(
      () => value,
      (next) => written.push(next),
    );
    expect([drawn(), drawn(), written]).toEqual(['stored', 'stored', []]);
    value = 'loaded';
    expect([drawn(), drawn(), written]).toEqual(['stored', 'stored', ['loaded']]);
  });
});

test('a reset is told once it is over, with whether it was cancelled in the end', async () => {
  const heard: unknown[] = [];
  const listener = resetListener(() => {
    heard.push('reset');
    return (cancelled) => heard.push(cancelled);
  });
  const event = { defaultPrevented: false };
  listener(event as Event);
  expect(heard).toEqual(['reset']);
  await new Promise((done) => setTimeout(done, 0));
  listener({ defaultPrevented: true } as Event);
  listener(event as Event);
  event.defaultPrevented = true;
  await new Promise((done) => setTimeout(done, 0));
  expect(heard).toEqual(['reset', false, 'reset', true]);
});

describe('heldPick', () => {
  const inForm = () => {
    const form = new FakeElement('form');
    return { form, control: () => ({ form }) as unknown as HTMLSelectElement };
  };

  test('the reader’s pick stands until the prop changes, and a form reset gives the first back', () => {
    const [value, setValue] = solid.createSignal<string | undefined>('a');
    const { form, control } = inForm();
    const { made: held, dispose } = body(() => heldPick(value, control));
    held.pick('b');
    solid.flush();
    expect([held.first(), held.now()]).toEqual(['a', 'b']);
    setValue('c');
    solid.flush();
    expect(held.now()).toBe('c');
    form.dispatch('reset', {});
    solid.flush();
    expect(held.now()).toBe('a');
    // Controlled, then not: nothing is picked, as in a control that never had a value.
    setValue(undefined);
    solid.flush();
    expect(held.now()).toBeUndefined();
    dispose();
    expect(form.listeners.get('reset')?.size ?? 0).toBe(0);
  });

  /** A reset as a browser sends it: `listeners` in turn on one event, which any may cancel. */
  const cancelledBy = (at: 'before' | 'after', form: FakeElement, also = (): void => {}): void => {
    const event = { defaultPrevented: false };
    const cancel = (): void => {
      event.defaultPrevented = true;
      also();
    };
    if (at === 'before') cancel();
    form.dispatch('reset', event);
    if (at === 'after') cancel();
    solid.flush();
  };
  const over = async (): Promise<void> => {
    await new Promise((done) => setTimeout(done, 0));
    solid.flush();
  };

  test.each(['before', 'after'] as const)(
    'a reset cancelled %s it is heard here takes no pick',
    async (at) => {
      const { form, control } = inForm();
      const { made: held, dispose } = body(() => heldPick(() => 'a', control));
      held.pick('b');
      solid.flush();
      cancelledBy(at, form);
      await over();
      expect(held.now()).toBe('b');
      dispose();
    },
  );

  test('a value given by whoever cancelled the reset, or right after one, stands', async () => {
    const [value, setValue] = solid.createSignal<string | undefined>('a');
    const { form, control } = inForm();
    const { made: held, dispose } = body(() => heldPick(value, control));
    held.pick('b');
    solid.flush();
    cancelledBy('after', form, () => setValue('c'));
    await over();
    expect(held.now()).toBe('c');
    form.dispatch('reset', {});
    setValue('d');
    solid.flush();
    await over();
    expect(held.now()).toBe('d');
    dispose();
  });

  test('with no runtime the prop is what is drawn: the browser alone holds the pick', () => {
    let value = 'a';
    const held = heldPick(
      () => value,
      () => undefined,
    );
    held.pick('b');
    expect(held.now()).toBe('a');
    value = 'c';
    expect([held.now(), held.first()]).toEqual(['c', 'c']);
  });
});
