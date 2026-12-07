### Fixed

- E2E selection and page-read data can no longer alter generated in-page expression syntax (code-scanning alerts #86/#61).
- Role, mark and post ID selectors escape CSS strings before JavaScript encoding, while ordinary selection expressions retain their original bytes.
