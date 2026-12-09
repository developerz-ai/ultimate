### Added

- The chart's PrometheusRule alerts (and `x g chart-alerts --print`) carry a `description` annotation on every rule: what is wrong and the first check or command to run. Every shipped rule already had a `severity` label, a `summary` and a `for:` duration; `scripts/chart-alerts.test.ts` now fails on a rule that loses any of them, or that fires immediately without a documented `immediate` annotation (none do) (#2790).
