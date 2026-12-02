> [!WARNING]
> Generative AI was heavily used for code-related tasks.

# ez-luau-utility

ez-luau-utility is a VS Code extension for scripting runtimes that can execute Luau but cannot access a filesystem. It uses [darklua](https://darklua.com/) to turn an entry file and its requires into one self-contained `.bundle.luau` file.
It also features remote development features for NT Scripting.

## Installation

In VS Code, run **Extensions: Install from VSIX...** and select `ez-luau-utility-0.5.2.vsix`. You can also install it from a terminal:

```text
code --install-extension ez-luau-utility-0.5.2.vsix
```

## Usage

Write ordinary Luau modules that return a value:

```luau
-- utils/collision.luau
local Collision = {}

function Collision.isInside(value: number): boolean
	return value >= 0
end

return Collision
```

Require them from an entry script:

```luau
-- main.luau
local Collision = require("./utils/collision")

function tick()
	log(tostring(Collision.isInside(server.tick)))
end
```

Open `main.luau`, then run **ez-luau-utility: Compile Active File** from the Command Palette. The extension writes `main.bundle.luau` beside the entry file.

darklua is bundled with the extension for Windows x64, Linux x64/ARM64, and macOS x64/ARM64. `ezLuauUtility.darklua.path` remains available as an optional executable override. Open source buffers are staged before darklua runs, so unsaved edits in the entry file or an imported module are included. `.bundle.luau` files are owned by the extension and are overwritten by later compilations unless they have unsaved changes.

## Build-time macros

Macros are user code that runs while the bundle is being built. Create `ez-luau.macros.luau` at the workspace root, or point `ezLuauUtility.macros.file` at another workspace-relative `.lua`/`.luau` file. The file must return a table of global-call names to functions:

```luau
-- ez-luau.macros.luau
return {
	_mread = function(ctx, relativePath: string)
		return ctx.read(relativePath)
	end,
}
```

Then use it in source:

```luau
local a = _mread("./text.txt")
```

The bundle receives a Luau literal such as `local a = "Hello,\n\n\n\nWorld!"`.

Macro calls are expanded by bundled [Lute](https://lute.luau.org/) before darklua runs. Arguments must be compile-time values: literals, tables, expressions using Luau standard libraries, or nested macro calls. Macro return values can be `nil`, booleans, numbers, strings, buffers, or tables made from those values. Return `ctx.code("...")` to insert raw Luau instead of a literal. A macro used as a statement must return `nil` or `ctx.code(...)`.

The first argument, `ctx`, contains:

- `read(path)`, `exists(path)`, and `resolve(path)`, relative to the calling file.
- `file`, `absoluteFile`, `directory`, `workspaceRoot`, `line`, `column`, and `macro`.
- `code(source)` for raw Luau replacements.

Macro modules may also require Lute libraries such as `@std/fs`, `@std/json`, and `@std/process`. Because macros execute workspace code with the extension user's permissions, they are disabled in untrusted workspaces. Lute is bundled for Windows x64, Linux x64/ARM64, and macOS ARM64; use `ezLuauUtility.lute.path` elsewhere.

## Module behavior

- Bundling uses darklua's path require mode with `.luaurc` alias support enabled.
- Relative Lua/Luau modules, `init` modules, and darklua-supported JSON, JSON5, YAML, TOML, and text data requires can be bundled.
- Source and data files are staged inside a temporary workspace so open editor buffers remain authoritative.
- Generated `.bundle.luau` files are excluded from the staging input.
- The bundle is printed with darklua's `readable` format: code is re-indented with four spaces and comments are dropped. No minifying rules are applied, so names and structure stay as written.
- Type annotations, casts, and type declarations are stripped from the bundle with darklua's `remove_types` rule.
- Bundled modules live in a local table named `__modules`. If any bundled source already uses that name, a numbered variant such as `__modules2` is used instead.

The generated artifact starts with `--!nocheck`. Keep type checking enabled on the original source files; the bundle carries no type information.

## Remote scripting sidebar

- Script-list loads first validate the stored session through `/api/users/me`, so expired authentication is refreshed before private scripts are requested.
- **Start Battle** uses the saved advanced battle parameters. It opens the battle deeplink on the first authorized Android device found through ADB. If there isn't one, it uses whichever local application is registered for `nullsbrawl://` links, so nothing has to be configured. If neither is available, the deeplink is copied to the clipboard.
- **Configure Battle Settings** is available from the Script Explorer overflow menu and the Command Palette. Settings are grouped in compact quick-pick menus rather than adding another persistent sidebar panel.

## Development

```text
npm install
npm test
npm run build
npm run package:vsix
```

Open this extension folder in VS Code and run the **Run Extension** debug configuration to launch an Extension Development Host.

