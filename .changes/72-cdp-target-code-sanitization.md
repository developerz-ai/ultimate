### Fixed

- `cdpTarget`: restored `localStorage` keys and values escape `<` and line separators (U+2028 and U+2029) in the generated `page.evaluate()` source while preserving the original characters on round-trip.
