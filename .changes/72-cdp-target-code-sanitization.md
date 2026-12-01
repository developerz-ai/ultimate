### Fixed

- `cdpTarget`: restored `localStorage` values containing line separators (U+2028 or U+2029) or `<` no longer corrupt the generated `page.evaluate()` expression, so they round-trip into the page unchanged instead of breaking the restore or injecting a `</script` sequence.
