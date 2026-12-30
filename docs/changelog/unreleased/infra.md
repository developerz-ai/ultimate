### Changed

- Running an app: the observability page of `docs/ops` lists every metric a role serves (ten were missing, the refusals
  by error code and the real-user page timings among them), and says what the boot does by itself: set
  `OTEL_EXPORTER_OTLP_ENDPOINT` and spans, metrics and logs are exported, with nothing to register.
  [Observability](https://github.com/developerz-ai/ultimate/wiki/Observability#exporting-otlp-spans-logs-and-metrics)

### Fixed

- The documentation site and the demo app no longer go back to an older version when the checks of two merges finish out
  of order: a commit older than the one already published is not published.
- Running an app on Kubernetes: `docs/ops` said a pod with no `NATS_URL` needs `ULTIMATE_STATE_DIR`, and that `migrate`
  gives up on a busy table after 3 seconds. Only a release with no object storage or no `DATABASE_URL` needs the
  variable, and `migrate` tries for about 25 seconds.
- Working on the framework: the repository health check and the daily npm alarm no longer call a release that is still on
  its way a failure. The nightly alarm now names a job that ran into its time limit, which it used to pass over.
- Working on the framework: a CI checkout that stops receiving data is cut after 20 seconds and tried again. It used to
  wait for minutes, 449 seconds in one run.
- Working on the framework: the weekly benchmark's pull request is green as opened, for it now changes the pages that
  state its figures too. An issue the flake hunt filed closes itself once its test has stayed green for sixteen shuffled
  runs of its suite, or is gone, and reopens when the test fails again. One a person wrote in is left alone.
