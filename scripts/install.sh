#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_NAME="agy-codex-orchestrator"
TARGET_DIR="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/$PLUGIN_NAME"

if [[ ! -f "$REPO_ROOT/scripts/bridge.mjs" ]]; then
  echo "[install] scripts/bridge.mjs not found. Run 'npm run build' first." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"

# Sync self-contained plugin bundle without touching ~/.gemini/config/config.json
rm -rf "$TARGET_DIR/assets" "$TARGET_DIR/hooks" "$TARGET_DIR/rules" "$TARGET_DIR/skills" "$TARGET_DIR/scripts"
cp "$REPO_ROOT/plugin.json" "$TARGET_DIR/plugin.json"
cp "$REPO_ROOT/mcp_config.json" "$TARGET_DIR/mcp_config.json"
cp "$REPO_ROOT/hooks.json" "$TARGET_DIR/hooks.json"
cp "$REPO_ROOT/README.md" "$TARGET_DIR/README.md"
cp -R "$REPO_ROOT/assets" "$TARGET_DIR/assets"
cp -R "$REPO_ROOT/rules" "$TARGET_DIR/rules"
cp -R "$REPO_ROOT/skills" "$TARGET_DIR/skills"
mkdir -p "$TARGET_DIR/scripts"
cp "$REPO_ROOT/scripts/bridge.mjs" "$TARGET_DIR/scripts/bridge.mjs"
cp "$REPO_ROOT/scripts/role-guard.mjs" "$TARGET_DIR/scripts/role-guard.mjs"
cp "$REPO_ROOT/scripts/stop-check.mjs" "$TARGET_DIR/scripts/stop-check.mjs"
cp "$REPO_ROOT/scripts/probe-codex-visibility.mjs" "$TARGET_DIR/scripts/probe-codex-visibility.mjs"
chmod +x "$TARGET_DIR/scripts/"*.mjs

echo "[install] Installed self-contained AGY plugin '$PLUGIN_NAME' -> $TARGET_DIR"
echo "[install] Manage/toggle plugin in Antigravity Customizations (customization://$PLUGIN_NAME)."
