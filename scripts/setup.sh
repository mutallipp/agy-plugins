#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PLUGINS_DIR="${REPO_ROOT}/plugins"
CONFIG_DIR="${HOME}/.gemini/config"
PLUGINS_JSON="${CONFIG_DIR}/plugins.json"

mkdir -p "${CONFIG_DIR}"

node --input-type=module -e '
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [pluginsJsonPath, pluginsDir] = process.argv.slice(1);
let config = {};
if (existsSync(pluginsJsonPath)) {
  const raw = readFileSync(pluginsJsonPath, "utf8").trim();
  if (raw) {
    config = JSON.parse(raw);
  }
}
if (!config || typeof config !== "object" || Array.isArray(config)) {
  throw new Error(`${pluginsJsonPath} must contain a JSON object`);
}

const entries = Array.isArray(config.entries) ? config.entries : [];
const alreadyRegistered = entries.some(
  (entry) => entry && typeof entry === "object" && entry.path === pluginsDir,
);

if (!alreadyRegistered) {
  entries.push({ path: pluginsDir });
  config.entries = entries;
  writeFileSync(pluginsJsonPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  console.log(`[setup] Registered ${pluginsDir} in ${pluginsJsonPath}`);
} else {
  console.log(`[setup] Already registered ${pluginsDir} in ${pluginsJsonPath}`);
}
' "${PLUGINS_JSON}" "${PLUGINS_DIR}"

echo ""
echo "[setup] Done. Next steps (if not already configured):"
echo "  1. Model registry: copy ${REPO_ROOT}/examples/agy-models.example.json -> ${CONFIG_DIR}/agy-models.json (chmod 600)"
echo "  2. Tool supervisor: copy ${PLUGINS_DIR}/tool-supervisor/config.example.json -> ${CONFIG_DIR}/tool-supervisor.json"
echo "  3. Command guard (optional): copy ${PLUGINS_DIR}/command-guard/config.example.json -> ${CONFIG_DIR}/command-guard.json"
echo "  4. Verify: agy plugin list"
