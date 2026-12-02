### Fixed

- Build ids are escaped before they enter the generated service worker header, so line terminators cannot break out of the comment and alter `sw.js` syntax, and terminal controls cannot disrupt the header's readability (#1545, GitHub code-scanning alert #69).
