---
name: native-modal-dismissal
description: Preserve owner notification timing and focus when changing the shared native Dialog and Drawer dismissal handlers.
---

In `packages/ui/src/components/modal-dialog.ts`, the owner's `open` state is authoritative. Treat a noncancelable native `cancel` as a notice that the browser will close the dialog, not as an event you can prevent or defer handling until `close`. Chrome can send this notice on the first Escape after load. Waiting for the later `close` task delays focus handoff and can lose keystrokes.

1. Before handling either kind of `cancel`, ignore disposed components and events whose target is not the dialog. A nested file input can bubble its own `cancel` when its picker is dismissed.
2. For a noncancelable notice, capture the active element. If the owner still wants the dialog open, mark the dismissal as reported before calling `input.close()` synchronously. For a cancelable event, preserve the prevent-default path and ask the owner during `cancel`.
3. In `onClose`, preserve the guards for disposal, foreign targets, already reopened dialogs, and owner-driven closes. Suppress only the duplicate owner request for a reported dismissal. Still advance the native close signal so that a dialog the owner wants open is shown again. Reset the marker when showing the dialog and restore the captured focus if it still belongs to the dialog.
4. In `modal-dialog.test.ts`, dispatch `cancel` and native `close` separately. Assert that the owner has already been asked before `close`, that `close` does not ask again, that refusal reopens and restores focus, and that a subsequent standalone native close asks normally. Cover both cancelability values for disposed components and nested file input events.
