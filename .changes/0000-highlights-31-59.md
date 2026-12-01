### Highlights

- **A row-secure transaction joins again:** since 31.58.0, a statement sent inside an open transaction through a client held from before it (an auth adapter's, say) queued behind that transaction on the embedded database until the request timed out; it joins the transaction again, as in 31.57.0.
- **A native submission's id reaches the handler:** `ctx.submission?.id` in an action's `handle`, and the same id on `native.refusal`, is the one the redirect carries as `?x_answer=`, so an app keys its own per-submission state to it.
- **`x shot --cookie-file`** reads the cookies of `--cookie` from a file or standard input, so a session cookie never sits in the process list.
- **Steadier tooling:** a thrown error's declared `meta` reaches an MCP caller, `pointerClick` handles repeated shifts and clipped panes, and `x design research` loads the theme tables only once a page is captured.
