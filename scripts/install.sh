#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLUGIN_NAME="agy-codex-orchestrator"
TARGET_DIR="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/$PLUGIN_NAME"
NODE_BIN="$(command -v node)"
DIST_INDEX_JS="$REPO_ROOT/dist/index.js"

if [[ ! -f "$DIST_INDEX_JS" ]]; then
  echo "[install] dist/index.js not found. Run 'npm run build' first." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"

# Sync plugin bundle files cleanly without touching ~/.gemini/config/config.json
rm -rf "$TARGET_DIR/hooks" "$TARGET_DIR/rules" "$TARGET_DIR/skills"
cp "$REPO_ROOT/plugin/plugin.json" "$TARGET_DIR/plugin.json"
cp "$REPO_ROOT/plugin/hooks.json" "$TARGET_DIR/hooks.json"
cp -R "$REPO_ROOT/plugin/hooks" "$TARGET_DIR/hooks"
cp -R "$REPO_ROOT/plugin/rules" "$TARGET_DIR/rules"
cp -R "$REPO_ROOT/plugin/skills" "$TARGET_DIR/skills"
chmod +x "$TARGET_DIR/hooks/"*.mjs "$DIST_INDEX_JS"

# Render machine-local mcp_config.json without hardcoding paths in git
NODE_BIN="$NODE_BIN" DIST_INDEX_JS="$DIST_INDEX_JS" \
  node -e '
    const fs = require("node:fs");
    const tpl = fs.readFileSync(process.argv[1], "utf8");
    const rendered = tpl
      .replaceAll("__NODE_BIN__", process.env.NODE_BIN)
      .replaceAll("__DIST_INDEX_JS__", process.env.DIST_INDEX_JS);
    fs.writeFileSync(process.argv[2], rendered, "utf8");
  ' "$REPO_ROOT/plugin/mcp_config.template.json" "$TARGET_DIR/mcp_config.json"

echo "[install] Installed global AGY plugin '$PLUGIN_NAME' -> $TARGET_DIR"
echo "[install] MCP bridge command: $NODE_BIN $DIST_INDEX_JS"
echo "[install] Manage/toggle plugin in Antigravity Customizations (customization://$PLUGIN_NAME)."
