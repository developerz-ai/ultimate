### Highlights

- `x upgrade` run from an app in a subfolder edits only that app's own Bun pins. Pins it inherits are listed, never written, and a symlink pointing outside the checkout is never opened.
- `x upgrade codemods --decline <id> --why <reason>` records a codemod change the app keeps out on purpose.
- Three Solid 2 and testing codemods: `solid-2-attribute-case`, `solid-2-effect-split` and `testing-kits-out-of-app`.
- `smtpMailDriver({ ca })` trusts a private root, and the mail conformance suite now runs live against a real SMTP server.
- The dev OIDC issuer refuses a relayed or non-loopback caller, and `islands.vendorSolid` builds on Solid 2.
