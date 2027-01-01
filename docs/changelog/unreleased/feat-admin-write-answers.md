### Added

- `@ultimat3/admin`: `AdminAction.landing({ id, output })` names where an action goes when it is done, and where its form's Cancel leads: an address of the admin, such as one of your `pages:`. Without it, the row or the home, as before ([Admin dashboard](https://github.com/developerz-ai/ultimate/wiki/Admin-Dashboard)).
- `@ultimat3/schema`: `holdsSensitive(node)` says whether a schema node, or anything under it, is `.sensitive()`.

### Changed

- `@ultimat3/admin`: an action's input that is `.sensitive()`, or named like a credential, is a password box.

### Fixed

- `@ultimat3/admin`: a 4xx that an action, or a generated create, edit or delete, throws is shown on the form it came from, in the admin's frame, with its words and what was typed. It was the bare error page with a code and a request id. A program still reads the problem document, and a fault is still the error page.

### Security

- `@ultimat3/admin`: a refused action form no longer writes a `.sensitive()` input back into the page.
