import path from "node:path";

export type ApprovalRiskLevel = "safe_auto" | "needs_monitor" | "high_risk_escalate";

export interface ApprovalClassification {
  level: ApprovalRiskLevel;
  reason: string;
}

const HIGH_RISK_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b/, reason: "Destructive recursive delete (rm -rf)" },
  { pattern: /\bgit\s+reset\s+--hard\b/, reason: "Destructive git reset --hard" },
  { pattern: /\bgit\s+clean\s+-[a-zA-Z]*f/, reason: "Destructive git clean" },
  { pattern: /\bgit\s+push\b.*(--force|-f\b|--force-with-lease)/, reason: "Force git push" },
  { pattern: /\bgit\s+push\b/, reason: "Remote git push requires explicit user confirmation" },
  { pattern: /\bsudo\b/, reason: "Privileged sudo execution" },
  { pattern: /\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, reason: "Piping remote script into shell" },
  { pattern: /~\/\.ssh|\/\.ssh\/|~\/\.codex\/auth\.json|\/etc\//, reason: "Access to sensitive host/credential paths" },
  { pattern: /\b(mkfs|dd\s+if=|shutdown|reboot|launchctl)\b/, reason: "System-level administrative command" },
];

const SAFE_COMMAND_PREFIXES: RegExp[] = [
  /^(ls|pwd|cat|head|tail|wc|find|rg|grep|tree|stat|file|which)\b/,
  /^git\s+(status|diff|log|show|branch|rev-parse|ls-files)\b/,
  /^(npm|pnpm|yarn)\s+(test|run\s+(test|lint|typecheck|build|check|format:check))\b/,
  /^npx\s+(vitest|jest|tsc|eslint|prettier\s+--check)\b/,
  /^(pytest|python3?\s+-m\s+pytest|go\s+test|cargo\s+(test|check|clippy)|swift\s+test)\b/,
];

function isPathInsideWorkspace(targetPath: string, workspacePath: string): boolean {
  const rel = path.relative(workspacePath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function classifyCommandApproval(
  command: string | null | undefined,
  cwd: string | null | undefined,
  workspacePath: string,
): ApprovalClassification {
  const trimmed = (command ?? "").trim();
  if (!trimmed) {
    return { level: "needs_monitor", reason: "Empty or unspecified command" };
  }

  for (const rule of HIGH_RISK_COMMAND_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      return { level: "high_risk_escalate", reason: rule.reason };
    }
  }

  if (cwd && !isPathInsideWorkspace(path.resolve(cwd), workspacePath)) {
    return {
      level: "high_risk_escalate",
      reason: `Command cwd (${cwd}) is outside target workspace (${workspacePath})`,
    };
  }

  // Reject compound shell operators for blind auto-approval
  const hasShellChaining = /[;&|`$()]|\|\||&&|>/.test(trimmed);
  if (!hasShellChaining) {
    for (const safePrefix of SAFE_COMMAND_PREFIXES) {
      if (safePrefix.test(trimmed)) {
        return {
          level: "safe_auto",
          reason: "Matches safe in-workspace read/test/build command whitelist",
        };
      }
    }
  }

  return {
    level: "needs_monitor",
    reason: "Non-whitelisted command requires AGY monitor or user approval",
  };
}

export function classifyFileChangeApproval(
  grantRoot: string | null | undefined,
  workspacePath: string,
): ApprovalClassification {
  if (grantRoot && !isPathInsideWorkspace(path.resolve(grantRoot), workspacePath)) {
    return {
      level: "high_risk_escalate",
      reason: `File write grantRoot (${grantRoot}) is outside target workspace (${workspacePath})`,
    };
  }
  return {
    level: "needs_monitor",
    reason: "File change approval requested inside workspace",
  };
}
