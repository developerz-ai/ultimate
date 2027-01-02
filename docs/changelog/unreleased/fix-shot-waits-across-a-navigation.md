### Fixed

- `@ultimat3/cli`: `x shot` and the page tools of the dev MCP server wait across a navigation. A `waitFor`, or a click that waits for its target, whose question was on its way while the page was replaced failed with `X_CDP_CALL_FAILED`, "Inspected target navigated or closed". It is asked again on the page that came. A closed tab is still refused at once.
