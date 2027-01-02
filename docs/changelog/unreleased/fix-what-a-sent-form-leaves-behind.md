### Added

- `@ultimat3/render`: `data-x-draft="off"` on a field, or on its form for each field that does not say `on` itself, keeps what is typed there out of the draft the router puts back after a refusal. A field that `native.echo` names is still sent back by the server. `autocomplete="off"` did that alone, and a field for a person's own name has to say `autocomplete="name"`: a key typed there by mistake was kept for the tab and shown again.

### Fixed

- `@ultimat3/render`: a modal route opened as a whole page, whose form leads to another modal route, is followed by that route as a page. It opened in a dialog over the form that had just been sent, which still held the text, at the form's address.
