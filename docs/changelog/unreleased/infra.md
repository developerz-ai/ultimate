### Changed

- Running an app: the observability page of `docs/ops` lists every metric a role serves (ten were missing, the refusals
  by error code and the real-user page timings among them), and says what the boot does by itself: set
  `OTEL_EXPORTER_OTLP_ENDPOINT` and spans, metrics and logs are exported, with nothing to register.
  [Observability](https://github.com/developerz-ai/ultimate/wiki/Observability#exporting-otlp-spans-logs-and-metrics)

### Fixed

- The documentation site and the demo app no longer go back to an older version when the checks of two merges finish out
  of order: a commit is published unless the published one is newer, one at a time. One that changes nothing they ship
  is published too.
- Watching an app: `docs/ops/03-observability.md` lists nine series it only named in its alert rules, among them the
  server's connections, the memory limit and whether the schema is applied. `docs/ops/04-datastores.md` now tells a full
  pool from a server that opens no connection: the two have different remedies.
- Running an app on Kubernetes: `docs/ops` said a pod with no `NATS_URL` needs `ULTIMATE_STATE_DIR`, and that `migrate`
  gives up on a busy table after 3 seconds. Only a release with no object storage or no `DATABASE_URL` needs the
  variable, and `migrate` tries for about 25 seconds.
- Working on the framework: the repository health check and the daily npm alarm no longer call a release that is still on
  its way a failure. The nightly alarm now names a job that ran into its time limit, which it used to pass over.
- Working on the framework: a CI checkout that stops receiving data is cut after 20 seconds and tried again. It used to
  wait for minutes, 449 seconds in one run.
- Working on the framework: the weekly benchmark's pull request now changes the pages that state its figures too, so
  it is green as opened when every page could be rewritten, and says so when one could not.
- Working on the framework: an issue the flake hunt filed closes itself once its test has stayed green for sixteen
  shuffled runs of each suite, and reopens when the test fails again. A hunt of which one run left no report, or did not
  get to its end, starts the count again, and an issue a person wrote in is left alone.
