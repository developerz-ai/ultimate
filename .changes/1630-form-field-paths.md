### Added

- A native form post fills a nested object input from field-path names: `<input name="route.mode">` reaches an action whose `input` declares `route: t.object({ mode })` as `route.mode`, coerced like every form field, at any depth (#1630). Before, the flat key failed validation and only a JSON call worked.
