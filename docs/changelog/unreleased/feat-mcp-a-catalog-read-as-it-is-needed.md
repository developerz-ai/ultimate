### Added

- `@ultimat3/mcp`: `runtimeTool({ inputSchema: () => schema })`. The function, async where it has to read, is asked when the tool is first described, called or listed with its parameters, and once. A per-caller catalog had every schema checked and copied on its first request, whatever the request needed: with 2,820 tools that request takes 20 ms and not 100. What it answers is held to the same rules, and a failure refuses the call that needed it (`X_MCP_CATALOG_UNRESOLVED`, naming the tool) and not the catalog.
- `@ultimat3/mcp`: `defineAppMcp({ describeMaxChars })`. A `describe_resource` that would answer more, and names no `actions`, answers every action by name, tags and first line, and how to read the schemas of some. Without the lines where those are too long too, and with a mere count where the names are. One resource of 200 actions was 314,600 characters, and no agent could know before it asked. Without the option nothing changes.
- `@ultimat3/mcp`: `groups: { x: { description, note, tools } }`. `describe_resource` answers the note with the resource, also where only some of its actions were asked for; `list_resources` never shows it. It is the place for what an agent must know of all the descriptions in it, which until now stood in one of them and was lost to a filtered call.

### Fixed

- `@ultimat3/mcp`: `list_resources` with `catalogDetail: 'compact'` works out no parameter hints, since it shows none: 30 ms and not 220 for the first listing of 2,820 tools.
