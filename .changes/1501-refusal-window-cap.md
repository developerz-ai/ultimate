### Fixed

- The once-a-minute `info` line per route and code (`@ultimat3/http`) drops expired windows first when its 4,096-pair table is full: a new pair first drops the windows already past their minute, and only when all 4,096 are live does it drop the oldest one. Before, the whole table was cleared at the cap, so every route and code could log at `info` again inside its minute.
