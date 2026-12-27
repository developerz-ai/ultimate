### Added

- `@ultimat3/cli`: shipped guards reuse blanked source from a bounded cache within each `boundaries` run. Findings, warnings and exit status are unchanged. Installed guards pick this up automatically; see the [upgrade notes](https://github.com/developerz-ai/ultimate/wiki/Upgrading) for affected guards and vendored copies (#1996).
- `@ultimat3/cli`: a guard of your own can opt in with `sources.memoBlank`, which answers the blanked text of a file once per run and function ([how](https://github.com/developerz-ai/ultimate/wiki/Interface-Rules)).
