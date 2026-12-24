#!/usr/bin/env node
/**
 * Lightweight local-only Stop hook (<20ms, zero RPCs).
 * NEVER launches Codex or auto-triggers reviews (prevents infinite loops).
 * Only reminds AGY once if a Codex thread started in this conversation is still running.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const raw = readStdin();
let payload = {};
try {
  payload = raw ? JSON.parse(raw) : {};
} catch {
  process.stdout.write("{}\n");
  process.exit(0);
}

// Guard against continuation loops and non-normal terminations
if (
  payload.fullyIdle === false ||
  payload.continuationActive === true ||
  payload.terminationReason !== "NO_TOOL_CALL"
) {
  process.stdout.write("{}\n");
  process.exit(0);
}

const dataDir =
  process.env.PLUGIN_DATA ||
  process.env.AGY_CODEX_DATA_DIR ||
  path.join(os.homedir(), ".gemini", "antigravity", "agy-codex-orchestrator");
const registryPath = path.join(dataDir, "registry.json");

if (!fs.existsSync(registryPath)) {
  process.stdout.write("{}\n");
  process.exit(0);
}

try {
  const reg = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const convId = payload.conversationId;
  const active = Object.values(reg.threads || {}).filter(
    (t) =>
      (t.status === "running" || t.status === "waiting_approval" || t.status === "waiting_input") &&
      convId &&
      t.agyConversationId === convId,
  );
  if (active.length > 0) {
    const summary = active
      .map((t) => `${t.title} (${t.status}, codex://threads/${t.threadId})`)
      .join("; ");
    process.stdout.write(
      JSON.stringify({
        decision: "continue",
        reason: `Active Codex task(s) from this conversation are still open: ${summary}. In Monitor Mode resume codex_task_wait silently. Otherwise check codex_task_status or report their live status and deep links to the user.`,
      }) + "\n",
    );
    process.exit(0);
  }
} catch {
  // Fail open cleanly
}

process.stdout.write("{}\n");
