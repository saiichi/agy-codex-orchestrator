import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCodexHome } from "./codex/desktop-project-sync.js";

export type RoleGuardMode = "advisory" | "strict" | "off";

export interface BridgeConfig {
  codexBin: string;
  codexHome: string;
  syncDesktopIndex: boolean;
  clientName: string;
  clientTitle: string;
  clientVersion: string;
  dataDir: string;
  idleTtlMs: number;
  monitorHoldLock: boolean;
  monitorIdleTtlMs: number;
  rpcTimeoutMs: number;
  maxFixRounds: number;
  hardMaxFixRounds: number;
  maxDisputeRounds: number;
  maxDismissedP1: number;
  stallThresholdMs: number;
  thrashThreshold: number;
  roleGuardMode: RoleGuardMode;
  autoApproveSafeCommands: boolean;
  defaultModel?: string;
  defaultEffort?: string;
}

const MACOS_BUNDLED_CODEX_PATHS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
];

export function resolveCodexBin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AGY_CODEX_BIN?.trim();
  if (configured) {
    return configured;
  }
  for (const candidate of MACOS_BUNDLED_CODEX_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "codex";
}

function parseIntEnv(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseRoleGuardMode(value: string | undefined): RoleGuardMode {
  if (value === "strict" || value === "off" || value === "advisory") {
    return value;
  }
  return "advisory";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const dataDir =
    env.PLUGIN_DATA?.trim() ||
    env.AGY_CODEX_DATA_DIR?.trim() ||
    path.join(os.homedir(), ".gemini", "antigravity", "agy-codex-orchestrator");

  const hardMaxFixRounds = 3;
  const maxFixRounds = parseIntEnv(env.AGY_CODEX_MAX_FIX_ROUNDS, 2, 1, hardMaxFixRounds);

  return {
    codexBin: resolveCodexBin(env),
    codexHome: resolveCodexHome(env),
    syncDesktopIndex: env.AGY_CODEX_SYNC_DESKTOP_INDEX !== "false",
    clientName: env.AGY_CODEX_CLIENT_NAME?.trim() || "agy-codex-orchestrator",
    clientTitle: "AGY Codex Orchestrator",
    clientVersion: "0.1.0",
    dataDir,
    idleTtlMs: parseIntEnv(env.AGY_CODEX_IDLE_TTL_MS, 300_000, 10_000, 3_600_000),
    monitorHoldLock: env.AGY_CODEX_MONITOR_HOLD_LOCK !== "false",
    monitorIdleTtlMs: parseIntEnv(env.AGY_CODEX_MONITOR_IDLE_TTL_MS, 14_400_000, 60_000, 86_400_000),
    rpcTimeoutMs: parseIntEnv(env.AGY_CODEX_RPC_TIMEOUT_MS, 60_000, 5_000, 300_000),
    maxFixRounds,
    hardMaxFixRounds,
    maxDisputeRounds: parseIntEnv(env.AGY_CODEX_MAX_DISPUTE_ROUNDS, 1, 1, 2),
    maxDismissedP1: parseIntEnv(env.AGY_CODEX_MAX_DISMISSED_P1, 2, 1, 5),
    stallThresholdMs: parseIntEnv(env.AGY_CODEX_STALL_MS, 120_000, 15_000, 900_000),
    thrashThreshold: parseIntEnv(env.AGY_CODEX_THRASH_THRESHOLD, 3, 2, 10),
    roleGuardMode: parseRoleGuardMode(env.AGY_ROLE_GUARD_MODE),
    autoApproveSafeCommands: env.AGY_CODEX_AUTO_APPROVE_SAFE !== "false",
    defaultModel: env.AGY_CODEX_DEFAULT_MODEL?.trim() || undefined,
    defaultEffort: env.AGY_CODEX_DEFAULT_EFFORT?.trim() || undefined,
  };
}
