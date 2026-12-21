### Fixed

- The shipped `motion-reduced` guard no longer reads a quoted argument of a call in an `animation` value, such as `tokens.easing('in-out')`, as a keyframes name. An opacity-only pulse is no longer reported (#1817).
- `@ultimat3/ui`'s `role($name, $alpha)` hands `rgb()` its alpha as a number. The interpolated `/ #{$alpha}` was a string channel, which Sass 2 refuses (`$channels: 1 is not a number`), so any build that compiles the tokens with Sass 2 failed.
