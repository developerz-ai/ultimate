// The island and the pages `island-mount-state.e2e.test.ts` builds and serves: one field per way a
// visitor can change one before its island mounts. Sources only; the suite owns the server and Chrome.

export const FILE = 'apps/web/site/visitor.island.tsx';

/** `name: [what the server sent, what the island draws]`; `on` counts what a handler hears. */
export const VIEWS: Readonly<Record<string, readonly [string, string]>> = {
  controlled: [
    '<label>City <input id="city" name="city"></label>',
    '<label>City <input id="city" name="city" value={text()} onInput={on(setText)} onChange={on(setText)} /></label><p id="said">{text()}</p>',
  ],
  combobox: [
    '<label for="where">Where</label><input id="where" name="where">',
    '<label for="where">Where</label><Combobox id="where" name="where" onFilter={(q) => (window as any).__heard.push("filter:" + q)} options={[{ value: "Atlanta" }, { value: "Oslo" }]} />',
  ],
  uncontrolled: [
    '<textarea name="note">Hi</textarea>',
    '<textarea name="note" value="Hi" onInput={on()} />',
  ],
  newer: [
    '<input name="qty" value="1"><input type="range" name="level"><input name="mail" type="email" value=" a@b.c ">',
    '<input name="qty" value="2" onInput={on()} /><input type="range" name="level" value="9" onInput={on()} /><input name="mail" type="email" value="new@b.c" onInput={on()} />',
  ],
  picks: [
    '<select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select><label><input type="checkbox" name="terms"> Terms</label><label><input type="radio" name="size" value="s" checked> S</label><label><input type="radio" name="size" value="m"> M</label>',
    '<select name="plan" value={plan()} onChange={on(setPlan)}><option value="free">Free</option><option value="pro">Pro</option></select><label><input type="checkbox" name="terms" checked={terms()} onChange={onCheck(setTerms)} /> Terms</label><label><input type="radio" name="size" value="s" checked={size() === "s"} onChange={on(setSize)} /> S</label><label><input type="radio" name="size" value="m" checked={size() === "m"} onChange={on(setSize)} /> M</label><p id="said">{plan()} {String(terms())} {size()}</p>',
  ],
  untouchedPicks: [
    '<select name="plan"><option value="free">Free</option><option value="pro">Pro</option></select><input type="checkbox" name="terms" checked>',
    '<select name="plan" value="pro" onChange={on()}><option value="free">Free</option><option value="pro">Pro</option></select><input type="checkbox" name="terms" onChange={on()} />',
  ],
  secrets: [
    '<input name="user"><input type="password" name="pass"><input name="code">',
    '<input name="user" onInput={on()} /><input type="password" name="pass" onInput={on()} /><input type="hidden" name="code" value="server" />',
  ],
  rows: [
    '<div><p>Ada <input name="qty"></p><p>Bob <input name="qty"></p></div>',
    '<div><p>Bob <input name="qty" /></p><p>Cy <input name="qty" /></p></div>',
  ],
  sameRows: [
    '<div><p>Ada <input name="qty"></p><p>Bob <input name="qty"></p></div>',
    '<div><p>Ada <input name="qty" /></p><p>Bob <input name="qty" /></p></div>',
  ],
  open: [
    '<button type="button" id="trigger" popovertarget="m">More</button><div id="m" popover><a href="#one" autofocus>One</a><a href="#two" id="two">Two</a></div><details><summary id="sum">Why</summary><input name="why"></details>',
    '<button type="button" id="trigger" popovertarget="m2">More</button><div id="m2" popover><a href="#one" autofocus>One</a><a href="#two" id="two">Two</a></div><details><summary id="sum">Why</summary><input name="why" /></details>',
  ],
  gone: [
    '<select name="plan"><option value="free">Free</option><option value="old">Old</option></select>',
    '<select name="plan" onChange={on()}><option value="new">New</option><option value="free" selected>Free</option></select>',
  ],
  many: [
    '<select name="tags" multiple><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>',
    '<select name="tags" multiple onChange={on()}><option value="a">A</option><option value="b">B</option><option value="c">C</option></select>',
  ],
  saved: [
    '<input name="note" value="server"><select name="status"><option value="open">Open</option><option value="closed">Closed</option></select><input type="checkbox" name="done">',
    '<input name="note" value="server" onInput={on(save)} onChange={on(save)} /><select name="status" onChange={on(save)}><option value="open">Open</option><option value="closed">Closed</option></select><input type="checkbox" name="done" onChange={on(save)} />',
  ],
  scroller: [
    `<div style="height:60px;overflow:auto"><p style="height:900px">Long</p></div>`,
    `<div style="height:60px;overflow:auto"><p style="height:900px">Long</p></div>`,
  ],
};

const RUNTIME = `createContext, createEffect, createMemo, createRoot, createSignal, getOwner, onCleanup, runWithOwner, untrack, useContext`;
export const ISLAND = `import { ${RUNTIME} } from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
import { Combobox, setSolidRuntime } from '@ultimat3/ui';
export function mount(el: HTMLElement, props: { view: string }): () => void {
  setSolidRuntime({ ${RUNTIME} });
  const w = window as any;
  const [text, setText] = createSignal('');
  const [plan, setPlan] = createSignal('free');
  const [terms, setTerms] = createSignal(false);
  const [size, setSize] = createSignal('s');
  const say = (event: any) => w.__heard.push(event.type + ':' + (event.currentTarget.type === 'checkbox' ? event.currentTarget.checked : event.currentTarget.value));
  const on = (set?: (value: string) => void) => (event: any) => { say(event); set?.(event.currentTarget.value); };
  const save = () => { w.__saved = fetch('/store', { method: 'POST' }).then((answer) => answer.text()); };
  const onCheck = (set: (value: boolean) => void) => (event: any) => { say(event); set(event.currentTarget.checked); };
  const views: Record<string, () => any> = {
${Object.entries(VIEWS)
  .map(([name, [, live]]) => `    ${name}: () => <>${live}</>,`)
  .join('\n')}
  };
  const dispose = mountOver(el, (root) => render(views[props.view]!, root));
  w.__mounted = true;
  return dispose;
}
`;
