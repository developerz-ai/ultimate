// A module's text with everything a formatter decides taken out: whitespace, quotes, semicolons,
// trailing commas, the parentheses round a lone arrow parameter or a conditional body. What two spellings of one program
// share, so "is this still the file `x new` wrote" does not ask which formatter the app runs.

import { maskOf } from './source-list-edit';

/** A string, a template or a regular expression on the MASKED text: nothing but blanks inside. */
const LITERAL = /(['"`/])[ \n]*\1/g;

/** Every literal as hex between its delimiters: its text is the program's, so no rule edits it. */
function literalsSealed(source: string): string {
  let sealed = '';
  let from = 0;
  for (const { 0: blanked, 1: quote = '', index } of maskOf(source).matchAll(LITERAL)) {
    const end = index + blanked.length;
    // A checkout's CRLF inside a template is the same string to the program that reads it.
    const text = source.slice(index + 1, end - 1).replaceAll('\r\n', '\n');
    const mark = quote === '"' ? "'" : quote;
    sealed += `${source.slice(from, index)}${mark}${Buffer.from(text).toString('hex')}${mark}`;
    from = end;
  }
  return sealed + source.slice(from);
}

/** Comments stay: a file whose author added one is no longer the one that was written. */
export const layoutFree = (source: string): string =>
  literalsSealed(source)
    .replace(/\s+/g, '')
    .replace(/;/g, '')
    .replace(/,(?=[)\]}])/g, '')
    .replace(/\(([\w$]+)\)=>/g, '$1=>')
    // `=> (a ? b : c)` loses the pair when it wraps. A whole body only, and never a sequence.
    .replace(/=>\(([^(){},]*)\)(?=[,)\]}]|$)/g, '=>$1');

/** Whether `now` is `written` as another formatter lays it out: no word of it moved. */
export const onlyRestyled = (now: string, written: string): boolean =>
  layoutFree(now) === layoutFree(written);
