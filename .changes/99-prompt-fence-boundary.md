### Fixed

- `@ultimat3/ai`: prompt fence neutralisation now escapes fence names completely before building the closer pattern, so a fenced slot value containing backslashes stays literal inside its boundary and cannot forge a closer (#99).
