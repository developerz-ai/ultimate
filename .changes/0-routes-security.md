### Security

- `@ultimat3/render`: `defineRoute` refuses a `policy` that is present and names no permission (`undefined`, `null`, `{}`), and a `cache` that is present and `undefined` or `null` (`X_ROUTE_MODE_INVALID`). A merge of group defaults and a page can no longer lose either without a word.
