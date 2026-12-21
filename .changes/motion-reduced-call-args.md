### Fixed

- The shipped `motion-reduced` guard no longer reads a quoted argument of a call in an `animation` value, such as `tokens.easing('in-out')`, as a keyframes name. An opacity-only pulse is no longer reported (#1817).
