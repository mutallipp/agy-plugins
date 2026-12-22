# agy-plugins

A zero-dependency TypeScript monorepo of [Google Antigravity](https://antigravity.google) plugins backed by a shared, decoupled model provider registry.

零第三方运行时依赖的 Antigravity 插件仓库（原生 Node.js 22+/24+ 执行 `.ts`），将模型 Provider 注册表与各插件解耦，支持 `git pull` 热更新或单插件独立安装。

## Architecture / 架构说明

```text
agy-plugins/
├── shared/model-client/          # Shared zero-dep model client (source of truth)
├── examples/
│   └── agy-models.example.json   # Template for ~/.gemini/config/agy-models.json
├── scripts/
│   ├── setup.sh                  # Registers ./plugins in ~/.gemini/config/plugins.json
│   └── sync-shared.mjs           # Syncs shared modules into plugins for standalone installs
└── plugins/
    ├── command-guard/            # PreToolUse guard for run_command (maven, node, danger, extraRules)
    └── tool-supervisor/          # Post-edit AI code review via PostToolUse overwriteResult
```

## Quick Start / 快速开始

### 1. Register the plugins / 注册插件目录

```bash
git clone https://github.com/mutallipp/agy-plugins.git
cd agy-plugins
chmod +x scripts/setup.sh
./scripts/setup.sh
```

This adds `<repo>/plugins` to `~/.gemini/config/plugins.json` (it does **not** modify `config.json`). Pull updates anytime with `git pull`.

Alternatively, install a single self-contained plugin directly via CLI:

```bash
agy plugin install ./plugins/command-guard
agy plugin install ./plugins/tool-supervisor
```

### 2. Configure shared model providers / 配置全局模型 Provider

All model-powered plugins (`tool-supervisor`, and future plugins like `distill`) share `~/.gemini/config/agy-models.json` (override with `AGY_MODELS_PATH`):

```bash
cp examples/agy-models.example.json ~/.gemini/config/agy-models.json
chmod 600 ~/.gemini/config/agy-models.json
```

Supported `api` protocols:
- `openai-responses` (`POST <baseUrl>/responses`)
- `openai-completions` / `openai-chat` (`POST <baseUrl>/chat/completions`)
- `anthropic-messages` (`POST <baseUrl>/messages`)

Credentials support inline `apiKey` or `apiKeyEnv` (environment variable name). Non-loopback `http://` URLs are rejected for security; loopback (`localhost`, `127.0.0.1`, `[::1]`) allows `http://` for local models (Ollama, LM Studio, vLLM, MLX Server, etc.).

### 3. Configure plugins / 配置各插件

- **`command-guard`**: works out of the box. Optional overrides live in `~/.gemini/config/command-guard.json` (`AGY_COMMAND_GUARD_CONFIG`). See [plugins/command-guard/README.md](./plugins/command-guard/README.md).
- **`tool-supervisor`**: reads `~/.gemini/config/tool-supervisor.json` (`AGY_TOOL_SUPERVISOR_CONFIG`). Supports `extends` to reuse reviewer lists from another JSON config file without hardcoding external tools. See [plugins/tool-supervisor/README.md](./plugins/tool-supervisor/README.md).

## Development / 开发与测试

```bash
npm run sync        # Sync shared/model-client into self-contained plugins
npm run sync:check  # Verify no drift (enforced in CI)
npm test            # Run all node:test unit tests
npm run validate    # Run `agy plugin validate --strict` on each plugin
```

## License

MIT
