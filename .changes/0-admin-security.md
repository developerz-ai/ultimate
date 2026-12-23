### Security

- `@ultimat3/admin`: `sensitive` and `hidden` columns follow one rule on every way out: MCP results, an action's answer, labels, cursors, validation messages, search and the audit log. An action's answer over MCP is masked row by row, each by the entity it belongs to, for global actions too. Part of another entity's row is masked once the action declares `output`.
