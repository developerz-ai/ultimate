### Fixed

- `@ultimat3/i18n`: an app in `pt` or `pt-PT` shows the framework's strings in Portuguese, where every one was `⟦ui.dismiss⟧`. A locale stands on the shipped catalog of its language and script, whatever the region, and your own catalog still wins. The shipped wording is Brazil's.
- `@ultimat3/mail`: an inbound message whose `Date:` names no zone is read as UTC on every server. The standard asks for a zone and says nothing about a missing one; it was read in the server's own. So is one with a date alone (`2026/08/09`) or a 12-hour clock. A comment between two parts of the date separates them, where it joined them and the date was lost, and a header whose comment never ends names no date.
