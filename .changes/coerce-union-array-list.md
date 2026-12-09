### Fixed

- A repeated query or form key bound to a union with an array member (`t.union(t.array(t.string), t.string)`) keeps every value and lets the union decide, instead of collapsing to the last value first: a checkbox group posting to such a field no longer keeps only its last ticked box.
