### Fixed

- `x merge-driver`: a merge of two word catalogs keeps the spelling of every string. It wrote each
  one anew, so a `\u00a0` or an escaped emoji somebody typed on purpose became the character itself,
  an invisible one, on lines neither branch had changed. `x g`, which adds its keys to a catalog on
  disk, did the same and no longer does. A key is the same key however a side escapes it.
