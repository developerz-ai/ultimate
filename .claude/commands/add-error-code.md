---
description: Add a new X_* error code — registration, wiki row and HTTP status in one command
argument-hint: <PACKAGE> <X_CODE> <what went wrong>
---

Add error code `$2` to `@ultimat3/$1`. One command writes every shared file, together or not at all:

```sh
bun run new-error-code $2 --package $1 --title '…' --cause '…' --fix '…' (--status <n> | --off-socket) --dry-run
```

Read the dry run, then drop `--dry-run`. It writes the registration (the package's
`error-codes.ts`, else `errors.ts` — the script picks), the row on `wiki/Error-Codes-$1.md` with the
index regenerated, and the HTTP decision: `--status <n>` → a row in
`packages/http/src/error-map.ts`, `--off-socket` → a pin in `scripts/error-map-backlog.ts`. Tier ≤ 4
takes exactly one of the two; tier 5 neither. `@ultimat3/realtime` also takes exactly one of
`--browser` / `--server-only`. A code a repo script owns: `--script scripts/<file>.ts` instead of
`--package` (never-ships list + `wiki/Error-Codes-scripts.md` row). `-h` prints the full usage.

Still yours:

1. The throw site — the class or factory that raises it. `cause` names the actual identifier at
   fault; `fix` is an **executable** command, a call to paste, or an edit naming a file.
2. A test asserting the rendered terminal output and the `--json` shape.

The command edits shared files: in a hive only the coordinator (or the one agent the brief names)
runs it. A shipped code is stable forever — agents pattern-match on it. Pick the name carefully.
