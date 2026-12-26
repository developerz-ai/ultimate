### Fixed

- `@ultimat3/cli`: the shipped `fixture-in-image` and `image-excluded-import` guards follow the build Dockerfile's own ignore file instead of an unrelated scaffold file. For a known app-root build, its adjacent Dockerfile-specific ignore takes precedence, even when empty; without it, the context-root `.dockerignore` applies. When build selection is uncertain, findings name the actual ignore file read and label fallback selection as assumed (#1978).
