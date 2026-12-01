### Fixed

- Build ids are escaped before they enter the generated service worker header, so a value containing a line terminator or control character can no longer break out of the comment and alter `sw.js` syntax (#1545, GitHub code-scanning alert #69).
