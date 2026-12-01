### Fixed

- `useHotkeys` (`@ultimat3/ui`): a modal dialog inside a CLOSED shadow root is out of reach of the page's modal rule (neither the document nor the key's path can see it); such a component stops its own keys in its dialog. Documented in [UI components](https://github.com/developerz-ai/ultimate/wiki/UI-Components).
