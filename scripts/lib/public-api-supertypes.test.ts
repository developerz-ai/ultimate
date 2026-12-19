// The claim each `SUPERTYPES` row makes, held where a build can refuse it: a value of the narrower
// type assigns to the wider one. Should `RowUpdate` stop accepting every `RowPatch`, this file
// stops compiling, and the row that lets the public-api check pass the widening goes with it.
// Each row's declarations must still be where it says, or the row matches nothing.

import { describe, expect, test } from 'bun:test';
import type { RowPatch, RowUpdate } from '../../packages/entity/src/index';
import { SUPERTYPES } from './public-api-supertypes';

/** Compiles only while every `RowPatch<Row>` is a `RowUpdate<Row>`, for any `Row`. */
const widened = <Row>(patch: RowPatch<Row>): RowUpdate<Row> => patch;

/** `entity/src/types.d.ts#RowPatch` → the source file and the name it must declare. */
const sourceOf = (origin: string): { readonly file: string; readonly name: string } => {
  const [path = '', name = ''] = origin.split('#');
  return { file: `${import.meta.dir}/../../packages/${path.replace(/\.d\.ts$/, '.ts')}`, name };
};

describe('public-api-supertypes', () => {
  test('RowUpdate accepts every RowPatch, and the row says so', () => {
    expect(widened<{ readonly n: number }>({ n: 1 })).toEqual({ n: 1 });
    const row = SUPERTYPES['entity/src/patch-increment.d.ts#RowUpdate'];
    expect(row?.of).toBe('RowPatch');
    expect(row?.why).toStartWith('why: ');
  });

  test('every row names the declarations that exist: wider and narrower, by file and name', async () => {
    for (const [wider, row] of Object.entries(SUPERTYPES)) {
      for (const [origin, name] of [
        [wider, row.name],
        [row.ofOrigin, row.of],
      ] as const) {
        const source = sourceOf(origin);
        expect(source.name).toBe(name);
        const text = await Bun.file(source.file).text();
        expect(text).toMatch(new RegExp(`export (?:type|interface) ${name}\\b`));
      }
    }
  });
});
