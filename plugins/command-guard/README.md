# command-guard

`PreToolUse` hook plugin for `run_command` with zero runtime dependencies.

## Built-in Rules

1. **`maven`** (`deny`): Blocks direct `mvn`, `mvnw`, `mvnDebug`, `mvnd`, and `maven` calls (allows pure version checks: `-v`, `-version`, `--version`).
2. **`node`** (`deny`): Blocks direct `node`, `npm`, `pnpm`, `yarn`, `npx`, `corepack`, `nvm`, and common frontend CLI tools (`tsc`, `vite`, `eslint`, `vitest`, etc.). Allows version checks and inline `node -e` / `node -p` snippets.
3. **`danger`**:
   - `deny`: `cat` redirection writing files, `sed -i` in-place edits (exempts simple `s///` under `/tmp` or `/private`), direct searches on `~` or `/` root.
   - `force_ask`: `chown`, `dd` writing to real targets/devices (exempts `/dev/null` and `/tmp`), `mkfs*`, fork bomb.
4. **Priority**: Any `deny` match strictly overrides `force_ask`.

## Local Configuration (Optional)

Copy [config.example.json](./config.example.json) to `~/.gemini/config/command-guard.json` (or set `AGY_COMMAND_GUARD_CONFIG`):

- `disabledRules`: e.g. `["maven", "node"]` to disable built-in rules.
- `reasons`: override default messages (`maven`, `node`, `catWrite`, `sedInPlace`, `homeSearch`, `rootSearch`).
- `extraRules`: append custom regex rules (`decision`: `"deny"` or `"force_ask"`). `matchSanitized` defaults to `true` (quotes/heredocs/comments blanked).

## Unit Tests

```bash
node --no-warnings --test ./tests/guard.test.ts
```
