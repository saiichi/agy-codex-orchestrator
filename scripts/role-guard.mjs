#!/usr/bin/env node
/**
 * Optional PreToolUse write guard for agy-codex-orchestrator.
 * Default mode is `advisory` (zero friction fast-path `{}`).
 * Set AGY_ROLE_GUARD_MODE=strict to block direct AGY edits to source files
 * while allowing specs, markdown docs, artifacts, and `.agents/` config.
 */
import fs from "node:fs";
import path from "node:path";

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function isAllowedDirectWrite(targetPath, artifactDir) {
  if (!targetPath) return true;
  const normalized = path.resolve(targetPath);
  if (artifactDir && normalized.startsWith(path.resolve(artifactDir))) {
    return true;
  }
  const lower = normalized.toLowerCase();
  if (
    lower.endsWith(".md") ||
    lower.endsWith(".mdx") ||
    lower.endsWith(".txt") ||
    lower.includes("/.agents/") ||
    lower.includes("/docs/") ||
    lower.includes("/scratch/")
  ) {
    return true;
  }
  return false;
}

const mode = process.env.AGY_ROLE_GUARD_MODE || "advisory";
if (mode !== "strict") {
  process.stdout.write("{}\n");
  process.exit(0);
}

const raw = readStdin();
let payload = {};
try {
  payload = raw ? JSON.parse(raw) : {};
} catch {
  process.stdout.write("{}\n");
  process.exit(0);
}

const args = payload?.toolCall?.args ?? {};
const targetPath = args.Path || args.path || "";
if (isAllowedDirectWrite(targetPath, payload?.artifactDirectoryPath)) {
  process.stdout.write("{}\n");
  process.exit(0);
}

process.stdout.write(
  JSON.stringify({
    decision: "deny",
    reason:
      "AGY strict architect mode is active: delegate source-code edits to Codex via agy-codex-bridge (codex_task_start / codex_task_continue), or switch AGY_ROLE_GUARD_MODE=advisory.",
  }) + "\n",
);
