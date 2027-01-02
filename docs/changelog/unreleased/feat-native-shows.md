### Added

- `@ultimat3/action`: `native: { shows: ['X_MAIL_UNAVAILABLE'] }` names the outages an action brings back to its form. A 5xx always left the person on the error page, also where the service behind the action was down and the app had a sentence for it. A named one lands as a refusal does, with its code for `useActionAnswer`; `fetch`, MCP and jobs still get the 5xx, and the monitor and the log hear of it. Each code has to be registered and answer 500 or over, or `action()` refuses it with `X_ACTION_ERRORS_INVALID`.
