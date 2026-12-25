# Pending release notes

One file per change, named like its branch or its issue: `form-leaves-the-site.md`. In it a heading
per kind, a blank line, and what a user sees:

```markdown
### Fixed

- `@ultimat3/http`: a form that lands on another origin is no longer refused.
```

The kinds are `Highlights`, `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` and `Security`. The
next release moves every note to its own file in `docs/changelog/` and removes it here
([PUBLISHING.md](../../../PUBLISHING.md#ongoing-releases-automated)).
