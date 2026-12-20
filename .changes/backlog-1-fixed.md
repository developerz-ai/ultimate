### Fixed

- A hop that brings a framework table now writes the app's schema dump itself, so the tables land in that hop's diff (#1807).
- `x doctor`'s `oidc-by-hand` no longer flags a test identity provider that serves discovery, or a test file (#1805).
- `x upgrade`'s snippet edits count an insert as done when only spaces and tabs differ, so a formatter's respacing never re-applies it (#1767).
- OpenAPI: two pins spelling one path template with different parameter names (`/orders/:id` and `/orders/:orderId`) are refused as `X_OPENAPI_METHOD_CLASH` instead of producing an invalid document (#1786).
- A Sass member clash inside a partial, or between two of the app's own modules, names the partial and the forwarding barrel, with the `@forward … hide <member>;` edit (#1774, #1786).
- `@ultimat3/testing`'s island DOM reflects `value`, `checked`, `selected`, `disabled` and `readOnly` as the HTML spec does; one case list runs on it and on real Chrome, so a divergence fails the gate (#1777).
- The test registry guard restores the action tool-gate table between test files, and guards `.test.tsx` files too (#1787, #1786).
