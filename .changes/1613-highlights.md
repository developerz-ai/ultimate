### Highlights

- **A split surface can answer an unlocated call with the app's own refusal:** `split.miss` on a `'meta-split'` surface is asked when `{ resource, action }` locates nothing the caller can see; returning keeps the hidden not-found, a thrown coded error becomes the answer.
