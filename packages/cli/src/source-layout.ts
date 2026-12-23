// A module's text with everything a formatter decides taken out: whitespace, quotes, semicolons,
// trailing commas, the parentheses round a lone arrow parameter or a conditional body. What two spellings of one program
// share, so "is this still the file `x new` wrote" does not ask which formatter the app runs.

/** Comments stay: a file whose author added one is no longer the one that was written. */
export const layoutFree = (source: string): string =>
  source
    .replace(/\s+/g, '')
    .replace(/"/g, "'")
    .replace(/;/g, '')
    .replace(/,(?=[)\]}])/g, '')
    .replace(/\(([\w$]+)\)=>/g, '$1=>')
    // `=> (a ? b : c)` loses the pair when it wraps. A whole body only, and never a sequence.
    .replace(/=>\(([^(){},]*)\)(?=[,)\]}]|$)/g, '=>$1');

/** Whether `now` is `written` as another formatter lays it out: no word of it moved. */
export const onlyRestyled = (now: string, written: string): boolean =>
  layoutFree(now) === layoutFree(written);
