### Added

- `@ultimat3/core`: a `redactValues` matcher can be told where a match sits. `when: (match, path) => path.at(-1) !== 'importId'` leaves an id of your own in clear where an account number spelt the same is redacted; `path` holds the field names, outermost first. `numbers: true` offers number fields to a matcher too. A matcher that names neither does what it did ([Observability](https://github.com/developerz-ai/ultimate/wiki/Observability)).
- `@ultimat3/money`: `amountRefusal(error)` says why `parseAmount` refused a typed amount, as a reason and its values, and `@ultimat3/i18n` ships a sentence for each reason in `en`, `es`, `pt-BR` and `ro`: `` t(`money.refused.${reason}`, values) `` ([Money](https://github.com/developerz-ai/ultimate/wiki/Money)).
- `@ultimat3/core`: `otlp_dropped_total{signal}` counts the spans and log lines dropped from a full export queue, and one `otlp queue overflow` line says so. They were dropped in silence while the collector answered 200 ([Observability](https://github.com/developerz-ai/ultimate/wiki/Observability)).
- `@ultimat3/core`: `pwa.startUrl`, `pwa.scope` and `pwa.icons` in `app.config.ts`: where an installed app opens, which pages it shows in its own window, and icons you drew yourself ([Configuration](https://github.com/developerz-ai/ultimate/wiki/Configuration)).

### Changed

- `@ultimat3/core`: a refused environment variable names the rule its value broke: `CODE is not a non-empty string matching /^[A-Z]{3}$/`, `WORKERS is not an integer >= 1 and <= 10`. It named the type alone, which the value already was.
- `@ultimat3/core`: a `url` variable's own `pattern` was declared and read by nothing. A value set in the environment that it does not match now boots with the `env.unusable` warning, and is handed to the app as it is; the next major refuses it. A `default` is yours, and is not checked ([Configuration](https://github.com/developerz-ai/ultimate/wiki/Configuration)).

### Fixed

- `@ultimat3/core`: a `Uint8Array` in a log field, or a `bytes()` column in a failure bundle, is written as `[1048576 bytes]`. It was one key per byte, and one megabyte held the process for about five seconds.
- `@ultimat3/core`: a failure bundle keeps a value holding a bigint or an invalid date. The first lost the whole bundle, the second failed the read being recorded.
- `@ultimat3/schema`: checking a long text field is cheap again: 1 MB took 7.5 ms on every parse and takes 0.02 ms.
- `@ultimat3/time`: `formatDuration` builds its formatters once per language. Each call cost 220 µs, so a 500-row table spent a tenth of a second on one column.

### Security

- `@ultimat3/core`: the command in `X_ENV_MISSING` and `env.unusable` prints the file, the line and the name of a variable. It printed the whole line, so running it wrote the secret into the terminal or the CI log.
- `@ultimat3/core`: `impersonate()` inside another `impersonate()` records the person who started it. The audit row, the log and the actor named the identity worn in between. Outside another one the origin is the caller, as before, whomever that caller works for.
- `@ultimat3/i18n`: only the first 50 languages of an `Accept-Language` header are read. A 16 KB header cost 60 ms of processing on every request, before any sign-in or rate limit.
