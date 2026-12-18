// The claim each `SUPERTYPES` row makes, held where a build can refuse it: a value of the narrower
// type assigns to the wider one. Should `RowUpdate` stop accepting every `RowPatch`, this file
// stops compiling, and the row that lets the public-api check pass the widening goes with it.

import { describe, expect, test } from 'bun:test';
import type { RowPatch, RowUpdate } from '../../packages/entity/src/index';
import { SUPERTYPES } from './public-api-supertypes';

/** Compiles only while every `RowPatch<Row>` is a `RowUpdate<Row>`, for any `Row`. */
const widened = <Row>(patch: RowPatch<Row>): RowUpdate<Row> => patch;

describe('public-api-supertypes', () => {
  test('RowUpdate accepts every RowPatch, and the row says so', () => {
    expect(widened<{ readonly n: number }>({ n: 1 })).toEqual({ n: 1 });
    expect(SUPERTYPES['RowUpdate']?.of).toBe('RowPatch');
    expect(SUPERTYPES['RowUpdate']?.why).toStartWith('why: ');
  });
});
