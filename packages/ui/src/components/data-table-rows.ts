// DataTable's keyed rows: `kept-rows.ts`' one node per key, and the refusal of two rows under one —
// a `rowKey` that is not unique is the caller's bug, named here. Every list keyed by the app uses it.

import { renderCauseValue } from '@ultimat3/core/page';
import { UI_ERROR_CODES, UiError } from '../errors';
import type { Accessor } from '../theme/solid-adapter';
import { type KeyedRowsRuntime, keptRows } from './kept-rows';

/** Two rows under one key cannot both keep a node. */
function duplicateKeyError(key: string): UiError {
  return new UiError({
    code: UI_ERROR_CODES.invalidValue,
    cause: `<DataTable> rowKey answered ${renderCauseValue(key)} for two rows, so one node would have to be both — rowKey must be unique per row`,
    fix: 'rowKey: (row) => row.id   # on <DataTable>: the row primary key, unique within rows',
  });
}

/** Call once, in the component body; the rules are `keptRows`'. */
export const keyedRows = <Row, Node>(
  runtime: KeyedRowsRuntime,
  keyOf: (row: Row) => string,
  build: (row: Accessor<Row>, key: string) => Node,
): ((rows: readonly Row[]) => Node[]) => keptRows(runtime, keyOf, build, duplicateKeyError);
