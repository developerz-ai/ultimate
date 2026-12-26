// Single responsibility: the parts of a `money()` column a predicate may name, as a type:
// `'total.minor'` and `'total.currency'`, what `physicalName` (`pg-row.ts`) resolves. Never
// `'total.scale'`: it says which units `minor` counts, so comparing by it compares two questions.

import type { MoneyValue } from './types';

/**
 * Both ways round: a `json()` object that merely holds an amount among other keys has no parts. One
 * that holds an amount and nothing else has the row type of a `money()` column, and a row type is all
 * a chain knows: its parts compile, and `screenPredicates` refuses them on every driver.
 */
type MoneyKeys<Row> = {
  [K in keyof Row & string]-?: [NonNullable<Row[K]>] extends [MoneyValue]
    ? [MoneyValue] extends [NonNullable<Row[K]>]
      ? K
      : never
    : never;
}[keyof Row & string];

export type MoneyPath<Row> = `${MoneyKeys<Row>}.${'minor' | 'currency'}`;
