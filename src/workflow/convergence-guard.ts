import crypto from "node:crypto";
import type { FindingSeverity, LedgerEntry } from "../storage/registry.js";

export type EvidenceType =
  | "failing_test"
  | "concrete_bug_trace"
  | "security_exploit"
  | "spec_violation"
  | "observation";

export interface RawReviewFinding {
  id: string;
  severity: FindingSeverity;
  category: string;
  file: string;
  line: number;
  evidence_type: EvidenceType;
  repro_or_trace: string;
  introduced_by_fix: boolean;
  description: string;
  recommendation: string;
}

export interface RawReviewPayload {
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED";
  summary: string;
  spec_compliance: {
    passed: boolean;
    gaps: string[];
  };
  findings: RawReviewFinding[];
  verification_notes: string;
}

export interface NormalizedFinding extends RawReviewFinding {
  fingerprint: string;
  originalSeverity: FindingSeverity;
  demotionReason?: string;
}

export type ConvergenceOutcome = "approved" | "continue" | "circuit_break";

export interface ConvergenceEvaluation {
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCKED";
  convergence: ConvergenceOutcome;
  circuitBreakReason?: string;
  arbitrationCard?: string;
  confirmedFindings: NormalizedFinding[];
  demotedFindings: NormalizedFinding[];
  disputeRepeats: NormalizedFinding[];
  updatedLedger: Record<string, LedgerEntry>;
  summary: string;
}

export interface EvaluateReviewInput {
  taskTitle: string;
  reviewThreadId: string;
  codexDeepLink: string;
  raw: RawReviewPayload;
  round: number;
  fixRoundsCompleted: number;
  maxFixRounds: number;
  maxDisputeRounds: number;
  maxDismissedP1: number;
  dismissedP1Count: number;
  priorLedger: Record<string, LedgerEntry>;
  changedFiles?: string[];
  diffHashes?: string[];
  currentDiffHash?: string;
}

const SPECULATIVE_PHRASES = [
  /\bwhat if\b/i,
  /\bin the future\b/i,
  /\bjust in case\b/i,
  /\bcould potentially\b/i,
  /\bmight theoretically\b/i,
  /\bconsider adding try\/?catch\b/i,
  /\bdefensive check\b/i,
  /以防万一|将来可能|建议加上\s*try/i,
];

const CONCRETE_EVIDENCE_TYPES = new Set<EvidenceType>([
  "failing_test",
  "concrete_bug_trace",
  "security_exploit",
  "spec_violation",
]);

function normalizeTextForFingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/`[^`]+`/g, (m) => m.toLowerCase())
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ")
    .trim()
    .slice(0, 120);
}

export function computeFindingFingerprint(
  finding: Pick<RawReviewFinding, "file" | "category" | "description">,
): string {
  const normalizedFile = finding.file.replace(/^\.\//, "").trim().toLowerCase();
  const key = `${normalizedFile}|${finding.category.toLowerCase()}|${normalizeTextForFingerprint(finding.description)}`;
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function isBlockingSeverity(sev: FindingSeverity): boolean {
  return sev === "P0" || sev === "P1";
}

function hasSufficientEvidence(f: RawReviewFinding): boolean {
  if (!f.file || !f.file.trim()) return false;
  if (f.line <= 0 && f.evidence_type !== "spec_violation") return false;
  if (!CONCRETE_EVIDENCE_TYPES.has(f.evidence_type)) return false;

  const trace = (f.repro_or_trace ?? "").trim();
  if (trace.length < 15) return false;

  // Reject purely speculative P1 without failing_test / security_exploit / spec_violation
  if (
    f.severity === "P1" &&
    f.evidence_type === "concrete_bug_trace" &&
    SPECULATIVE_PHRASES.some((re) => re.test(f.description) || re.test(trace))
  ) {
    return false;
  }

  return true;
}

function isFileInChangedSet(file: string, changedFiles: Set<string>): boolean {
  const clean = file.replace(/^\.\//, "").trim();
  if (changedFiles.has(clean)) return true;
  for (const changed of changedFiles) {
    if (changed.endsWith(`/${clean}`) || clean.endsWith(`/${changed}`)) {
      return true;
    }
  }
  return false;
}

function detectDiffOscillation(diffHashes: string[], currentDiffHash?: string): boolean {
  if (!currentDiffHash || diffHashes.length < 2) return false;
  // A -> B -> A oscillation: current diff matches a previous non-adjacent round
  const priorExcludingImmediate = diffHashes.slice(0, -1);
  return priorExcludingImmediate.includes(currentDiffHash);
}

function buildArbitrationCard(params: {
  taskTitle: string;
  reason: string;
  codexDeepLink: string;
  blockingFindings: NormalizedFinding[];
  disputeRepeats: NormalizedFinding[];
}): string {
  const focusList = [...params.disputeRepeats, ...params.blockingFindings]
    .slice(0, 5)
    .map(
      (f) =>
        `- **[${f.severity}]** \`${f.file}:${f.line}\` (${f.category}): ${f.description}\n  - 举证: ${f.repro_or_trace}`,
    );

  return [
    `### ⚖️ 协同分歧熔断 — 请拍板（Task: ${params.taskTitle}）`,
    `- **触发原因**: \`${params.reason}\``,
    `- **Codex 审查对话直达**: \`${params.codexDeepLink}\``,
    "",
    "**未收敛焦点**:",
    ...(focusList.length > 0 ? focusList : ["- 审查与架构前提存在结构性分歧，详见 Codex 审查线程。"]),
    "",
    "**建议选项**:",
    "1. **采用 AGY（架构师）立场**：保留当前实现，记录为已知权衡并完成交付",
    "2. **采用 Codex（审查者）意见**：按上述焦点执行定向修改并做最后一次验证",
    "3. **人工接管**：点击上方链接在 Codex App 中直接补充指示",
  ].join("\n");
}

export function evaluateReviewRound(input: EvaluateReviewInput): ConvergenceEvaluation {
  const updatedLedger: Record<string, LedgerEntry> = {};
  for (const [fp, entry] of Object.entries(input.priorLedger)) {
    updatedLedger[fp] = { ...entry };
  }

  const changedSet =
    input.changedFiles && input.changedFiles.length > 0
      ? new Set(input.changedFiles.map((f) => f.replace(/^\.\//, "").trim()))
      : null;

  const confirmedFindings: NormalizedFinding[] = [];
  const demotedFindings: NormalizedFinding[] = [];
  const disputeRepeats: NormalizedFinding[] = [];
  const seenInThisRound = new Set<string>();

  for (const rawFinding of input.raw.findings) {
    const fingerprint = computeFindingFingerprint(rawFinding);
    seenInThisRound.add(fingerprint);
    const prior = updatedLedger[fingerprint];

    const normalized: NormalizedFinding = {
      ...rawFinding,
      fingerprint,
      originalSeverity: rawFinding.severity,
    };

    // 1. Check if already dismissed by Architect
    if (prior && prior.status === "dismissed_by_architect") {
      if (isBlockingSeverity(normalized.severity)) {
        disputeRepeats.push(normalized);
        prior.lastRound = input.round;
        prior.occurrences += 1;
        continue;
      }
    }

    // 2. Evidence bar enforcement for P0/P1
    if (isBlockingSeverity(normalized.severity) && !hasSufficientEvidence(rawFinding)) {
      normalized.severity = "P2";
      normalized.demotionReason = "auto_demoted_no_evidence";
      demotedFindings.push(normalized);
      continue;
    }

    // 3. Out-of-diff enforcement for P1 (allow P0 spec_violation even if missing file)
    if (
      normalized.severity === "P1" &&
      changedSet &&
      rawFinding.evidence_type !== "spec_violation" &&
      !isFileInChangedSet(rawFinding.file, changedSet)
    ) {
      normalized.severity = "P2";
      normalized.demotionReason = "auto_demoted_out_of_diff";
      demotedFindings.push(normalized);
      continue;
    }

    // 4. Anti-moving-goalposts on Round 2+
    if (
      input.round > 1 &&
      normalized.severity === "P1" &&
      !prior &&
      !rawFinding.introduced_by_fix
    ) {
      normalized.severity = "P2";
      normalized.demotionReason = "auto_demoted_moving_goalpost";
      demotedFindings.push(normalized);
      continue;
    }

    // Confirmed finding
    confirmedFindings.push(normalized);

    if (isBlockingSeverity(normalized.severity)) {
      if (prior) {
        prior.lastRound = input.round;
        prior.occurrences += 1;
        prior.status = "open";
      } else {
        updatedLedger[fingerprint] = {
          fingerprint,
          id: normalized.id,
          severity: normalized.severity,
          category: normalized.category,
          file: normalized.file,
          line: normalized.line || null,
          description: normalized.description,
          status: "open",
          firstRound: input.round,
          lastRound: input.round,
          occurrences: 1,
        };
      }
    }
  }

  // Mark previously open findings absent in this round as fixed
  for (const [fp, entry] of Object.entries(updatedLedger)) {
    if (entry.status === "open" && !seenInThisRound.has(fp)) {
      entry.status = "fixed";
      entry.lastRound = input.round;
    }
  }

  const blockingFindings = confirmedFindings.filter((f) => isBlockingSeverity(f.severity));

  // Evaluate circuit breakers in priority order
  const repeatedDeadlock = blockingFindings.some((f) => {
    const entry = updatedLedger[f.fingerprint];
    return entry && entry.occurrences > input.maxDisputeRounds + 1;
  });

  const oscillation = detectDiffOscillation(input.diffHashes ?? [], input.currentDiffHash);

  let circuitBreakReason: string | undefined;
  if (disputeRepeats.length > 0) {
    circuitBreakReason = "dismissed_finding_reraised";
  } else if (oscillation) {
    circuitBreakReason = "diff_oscillation";
  } else if (input.dismissedP1Count >= input.maxDismissedP1 && blockingFindings.length > 0) {
    circuitBreakReason = "architect_reviewer_divergence";
  } else if (repeatedDeadlock) {
    circuitBreakReason = "repeated_finding_deadlock";
  } else if (blockingFindings.length > 0 && input.fixRoundsCompleted >= input.maxFixRounds) {
    circuitBreakReason = "max_fix_rounds_exceeded";
  } else if (input.raw.verdict === "BLOCKED") {
    circuitBreakReason = "reviewer_reported_blocked";
  }

  if (circuitBreakReason) {
    return {
      verdict: "BLOCKED",
      convergence: "circuit_break",
      circuitBreakReason,
      arbitrationCard: buildArbitrationCard({
        taskTitle: input.taskTitle,
        reason: circuitBreakReason,
        codexDeepLink: input.codexDeepLink,
        blockingFindings,
        disputeRepeats,
      }),
      confirmedFindings,
      demotedFindings,
      disputeRepeats,
      updatedLedger,
      summary: input.raw.summary,
    };
  }

  if (blockingFindings.length === 0) {
    return {
      verdict: "APPROVE",
      convergence: "approved",
      confirmedFindings,
      demotedFindings,
      disputeRepeats,
      updatedLedger,
      summary: input.raw.summary,
    };
  }

  return {
    verdict: "REQUEST_CHANGES",
    convergence: "continue",
    confirmedFindings,
    demotedFindings,
    disputeRepeats,
    updatedLedger,
    summary: input.raw.summary,
  };
}

export function parseReviewOutput(rawText: string): RawReviewPayload {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch?.[1]?.trim() ?? trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  const jsonText =
    firstBrace >= 0 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate;

  const parsed = JSON.parse(jsonText) as Partial<RawReviewPayload>;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Review output is not a JSON object");
  }

  const verdict =
    parsed.verdict === "APPROVE" ||
    parsed.verdict === "REQUEST_CHANGES" ||
    parsed.verdict === "BLOCKED"
      ? parsed.verdict
      : "REQUEST_CHANGES";

  const findings: RawReviewFinding[] = Array.isArray(parsed.findings)
    ? parsed.findings.map((f, idx) => ({
        id: typeof f?.id === "string" && f.id ? f.id : `F-${String(idx + 1).padStart(2, "0")}`,
        severity:
          f?.severity === "P0" || f?.severity === "P1" || f?.severity === "P2" || f?.severity === "NIT"
            ? f.severity
            : "P2",
        category: typeof f?.category === "string" ? f.category : "correctness",
        file: typeof f?.file === "string" ? f.file : "",
        line: typeof f?.line === "number" && Number.isFinite(f.line) ? Math.max(0, Math.floor(f.line)) : 0,
        evidence_type:
          f?.evidence_type === "failing_test" ||
          f?.evidence_type === "concrete_bug_trace" ||
          f?.evidence_type === "security_exploit" ||
          f?.evidence_type === "spec_violation" ||
          f?.evidence_type === "observation"
            ? f.evidence_type
            : "observation",
        repro_or_trace: typeof f?.repro_or_trace === "string" ? f.repro_or_trace : "",
        introduced_by_fix: Boolean(f?.introduced_by_fix),
        description: typeof f?.description === "string" ? f.description : "",
        recommendation: typeof f?.recommendation === "string" ? f.recommendation : "",
      }))
    : [];

  return {
    verdict,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    spec_compliance: {
      passed: Boolean(parsed.spec_compliance?.passed ?? verdict === "APPROVE"),
      gaps: Array.isArray(parsed.spec_compliance?.gaps)
        ? parsed.spec_compliance.gaps.filter((g): g is string => typeof g === "string")
        : [],
    },
    findings,
    verification_notes: typeof parsed.verification_notes === "string" ? parsed.verification_notes : "",
  };
}
