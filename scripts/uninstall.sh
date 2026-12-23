#!/usr/bin/env bash
set -euo pipefail

PLUGIN_NAME="agy-codex-orchestrator"
TARGET_DIR="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}/$PLUGIN_NAME"

if [[ -d "$TARGET_DIR" ]]; then
  rm -rf "$TARGET_DIR"
  echo "[uninstall] Removed global AGY plugin directory: $TARGET_DIR"
else
  echo "[uninstall] Plugin directory not found (already uninstalled): $TARGET_DIR"
fi
