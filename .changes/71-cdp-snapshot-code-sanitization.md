### Fixed

- Snapshot, clear and focus selectors escape `<` and line separators in the generated CDP `evaluate()` source text, while the original selector still reaches `querySelector` unchanged.
