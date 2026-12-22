# tool-supervisor

Post-edit AI code review hook plugin for Antigravity with zero runtime dependencies.

## How It Works

1. **`PreToolUse`** (`edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content`, `write_to_file`): snapshots the target file contents to a temp directory and **always** returns `{"decision": "allow"}` so edits are never blocked by hook bugs.
2. **`PostToolUse`**: computes a unified diff between the snapshot and the updated file on disk, filters Markdown rule files by `filePatterns` / `excludePatterns` frontmatter, calls matched reviewers concurrently via `agy-models.json`, and appends structured review findings via `overwriteResult`.
3. **`PreInvocation`**: drains queued review statuses and renders inline user-only notices via `metadata.user_markdown` (with empty `systemMessage: ""`, so zero context tokens are consumed). Disable with `"showUiStatus": false`.
4. **Fail-open**: Missing config, disabled plugin, empty diff, timeouts, HTTP errors, or malformed model outputs all return `{}` cleanly and log errors without leaking API keys.

## Configuration

1. Configure model providers in `~/.gemini/config/agy-models.json` (see `examples/agy-models.example.json` in the repo root).
2. Copy [config.example.json](./config.example.json) to `~/.gemini/config/tool-supervisor.json` (or set `AGY_TOOL_SUPERVISOR_CONFIG`).

Key options:
- `showUiStatus`: render inline user-only review status banners in chat via `PreInvocation` `metadata.user_markdown` (default `true`).
- `defaultModel`: fallback `"provider/modelId"` when a reviewer omits `model`.
- `modelOverride`: force every reviewer to use one `"provider/modelId"` (useful for quick local-model testing).
- `extends`: string or string[] of external JSON config files whose `reviewers` entries are inherited (local entries with the same `name` override extended ones).
- `maxConcurrency`: maximum parallel reviewer requests (default `6`).
- `maxRuleLines`: truncate individual rule files to this many lines (default `100`).
- `maxFileContextChars`: maximum numbered post-edit file context sent to reviewers (default `16000`).
- `reviewers`: each supports `name`, `enabled`, `backend` (`"model"` only; other backends are skipped safely), `model`, `filePatterns`, `excludePatterns`, `rulesFile`, or `rulesFiles`.

## Unit Tests

```bash
node --no-warnings --test ./tests/supervisor.test.ts
```
