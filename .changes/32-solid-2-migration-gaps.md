### Added

- Three 32.0.0 codemods: `solid-2-attribute-case` lowercases native minLength/maxLength DOM attributes, `solid-2-effect-split` rewrites a supported single-function debounce `createEffect` into the two-function form and reports unsupported shapes in `skipped[]`, and `testing-kits-out-of-app` moves per-domain kits from `app/<domain>/testing/` to `testing/<domain>/`, repoints importers, skips conflicts without partial writes and is idempotent.
- The shipped `legacy-jsx-attribute` build guard raises `X_LEGACY_JSX_ATTRIBUTE` on native camelCase DOM JSX attributes and stays silent on component props and valid or lowercase attributes.
