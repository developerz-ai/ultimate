### Added

- `@ultimat3/admin`: opt-in Postgres audit retention through hourly `x.purge`. Set `admin.machineAuditRetentionMs` to expire machine activity without shortening human history. Legacy rows stay unclassified and expire only under a shared `admin.auditRetentionMs` window. Apply the framework schema upgrade before serving the new build, and run `x db gen` in apps that commit schema dumps. See [audit retention](https://github.com/developerz-ai/ultimate/wiki/Admin-Dashboard#retention).
