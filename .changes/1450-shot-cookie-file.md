### Added

- `x shot --cookie-file <path|->`: the cookies of `--cookie`, one `name=value` per line, from a file or standard input, so a session cookie never sits in the process list or shell history. A file readable by group or other is refused with `chmod 600 <path>` before anything boots; a bad line is `X_CLI_BAD_FLAG` naming its line number, never its value. `--cookie` is unchanged, and its row now points a session at the file (#1450). [CLI reference](https://github.com/developerz-ai/ultimate/wiki/CLI-Reference-Tools#x-shot).
