### Fixed

- `x upgrade --json`'s `bun.to` is the range the app ends on. An app already above the release's Bun floor keeps its own range, where it used to read as lowered (`>=1.5.0` → `>=1.4.4`).
- The `fixture-in-image` guard tells a shipped file already named `*.test.ts` to add the dockerignore rule, rather than to rename it to the name it already has.
