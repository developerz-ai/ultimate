### Fixed

- `@ultimat3/cli`: `x verify` on a shared machine limits estimated overlap peaks to 12 GiB even when the cgroup allows more, and limits the serial suites' worker allowance to the memory left after the parent and admitted steps. Steps that do not fit run once in their normal turn instead of overlapping.
