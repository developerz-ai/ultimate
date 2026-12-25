// Single responsibility: `X_QUERY_INPUT_UNENCODABLE` for a value that is SENT, a `null` inside a
// list, where `errors.ts` refuses a declaration. Its own leaf over `@ultimat3/core/page`, so the
// browser read client can refuse without loading that file's titles table (`client-bundle.test.ts`).

import { UltimateError } from '@ultimat3/core/page';

export class QueryInputNullItemError extends UltimateError {
  constructor(key: string) {
    super({
      code: 'X_QUERY_INPUT_UNENCODABLE',
      // Short on purpose, as the pinned path's refusal is: this class rides the browser client.
      cause: `${key} holds null or undefined inside its list, which a query string cannot carry`,
      fix: `${key}: t.array(t.string)   // in the read's input: no t.nullable() or t.optional() item`,
    });
  }
}
