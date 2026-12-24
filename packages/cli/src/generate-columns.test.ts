// The columns named after `x g resource <name>`: what each spelling becomes, and that every refusal
// carries a command that runs — each `fix:` is parsed back through the same reader.

import { describe, expect, test } from 'bun:test';
import { readColumns } from './generate-columns';

const read = (...words: readonly string[]) => readColumns(words, 'resource', 'invoice');

const refusal = (run: () => unknown): { cause: string; fix: string } => {
  try {
    run();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'fix' in error && 'cause' in error) {
      return { cause: String(error.cause), fix: String(error.fix) };
    }
    throw error;
  }
  return expect.unreachable('nothing was refused');
};

describe('unit · columns named on the command line', () => {
  test('none named is none asked for: the default pair stays the generator’s', () => {
    expect(read()).toBeUndefined();
  });

  test('a name becomes its property, and `:nullable` one that may hold null', () => {
    expect(read('number:text', 'due-date:date:nullable', 'paid:boolean')).toEqual([
      { name: 'number', type: 'text', nullable: false },
      { name: 'dueDate', type: 'date', nullable: true },
      { name: 'paid', type: 'boolean', nullable: false },
    ]);
  });

  test.each([
    [
      'another tool’s type, each of them',
      ['name:string', 'qty:int'],
      'x g resource invoice name:text qty:integer',
    ],
    ['a misspelled type', ['name:text', 'due:dat'], 'x g resource invoice name:text due:date'],
    ['no type at all', ['number'], 'x g resource invoice number:text'],
    ['a word every object answers to', ['name:constructor'], 'x g resource invoice name:text'],
    [
      'an instant, which no form can read',
      ['name:text', 'startsAt:timestamp', 'endsAt:datetime:nullable'],
      "x g resource invoice name:text   # then add startsAt: timestamp(), endsAt: timestamp() to the slice's entity.ts by hand",
    ],
    [
      'nothing but an instant',
      ['at:timestamptz'],
      "x g resource invoice title:text   # then add at: timestamp() to the slice's entity.ts by hand",
    ],
    [
      'a name the generator declares',
      ['name:text', 'orgId:uuid'],
      'x g resource invoice name:text',
    ],
    ['a label the form uses', ['name:text', 'saved:boolean'], 'x g resource invoice name:text'],
    ['one name twice', ['a-b:text', 'aB:money'], 'x g resource invoice aB:text'],
    [
      'a nullable checkbox',
      ['name:text', 'on:boolean:nullable'],
      'x g resource invoice name:text on:boolean',
    ],
    ['no text to read a row by', ['total:money'], 'x g resource invoice title:text total:money'],
    [
      'only a nullable text',
      ['title:text:nullable'],
      'x g resource invoice name:text title:text:nullable',
    ],
    [
      'a `?` a shell would expand',
      ['a:text', 'b:date?'],
      'x g resource invoice a:text b:date:nullable',
    ],
    ['not a column', ['name:text', '-:x:y'], 'x g resource invoice name:text title:text'],
    [
      'not a column, beside a title',
      ['title:text', '-:x:y'],
      'x g resource invoice title:text name:text',
    ],
    [
      'no text, and both usual names taken',
      ['name:integer', 'title:integer'],
      'x g resource invoice title2:text name:integer title:integer',
    ],
    [
      'a nullable checkbox, spelled with a `?`',
      ['name:text', 'on:boolean?'],
      'x g resource invoice name:text on:boolean',
    ],
  ])('%s is refused with the corrected command', (_what, words, fix) => {
    const refused = refusal(() => read(...words));
    expect(refused.fix).toBe(fix);
    // As a shell reads it, and accepted: no second refusal behind the first.
    const pasted = (fix.split('   #')[0] ?? '').replaceAll("'", '').split(' ').slice(4);
    expect(() => read(...pasted)).not.toThrow();
  });

  test('one refusal names every word that is wrong', () => {
    const refused = refusal(() =>
      read('total:float', 'orgId:uuid', 'qty:int?', 'ok:bool:nullable'),
    );
    for (const word of ['total:float', 'orgId:uuid', 'qty:int?', 'ok:bool:nullable']) {
      expect(refused.cause).toContain(`"${word}"`);
    }
    expect(refused.fix).toBe(
      'x g resource invoice title:text total:money qty:integer:nullable ok:boolean',
    );
  });

  test('a corrected command keeps the flags of the run it corrects', () => {
    const flags = ['--feature', 'posts', '--locales', 'en'];
    const typed = refusal(() => readColumns(['title:string'], 'entity', 'gift', flags));
    expect(typed.fix).toBe('x g entity gift title:text --feature posts --locales en');
    const kind = refusal(() => readColumns(['title:text'], 'action', 'publish-post', flags));
    expect(kind.fix).toBe('x g action publish-post --feature posts --locales en');
  });

  test('a kind that writes no table takes no columns', () => {
    const refused = refusal(() => readColumns(['title:text'], 'action', 'publish-post'));
    expect(refused.cause).toContain('only x g resource and x g entity take columns');
    expect(refused.fix).toBe('x g action publish-post');
  });
});
