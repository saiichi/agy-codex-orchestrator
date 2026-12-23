import { describe, expect, it } from "vitest";
import {
  computeFindingFingerprint,
  evaluateReviewRound,
  parseReviewOutput,
  type RawReviewPayload,
} from "../src/workflow/convergence-guard.js";

function basePayload(overrides: Partial<RawReviewPayload> = {}): RawReviewPayload {
  return {
    verdict: "REQUEST_CHANGES",
    summary: "Found potential issues",
    spec_compliance: { passed: true, gaps: [] },
    findings: [],
    verification_notes: "Tests pass",
    ...overrides,
  };
}

describe("convergence-guard (anti-over-defense & finite convergence)", () => {
  it("auto-demotes P1 findings lacking concrete evidence or using speculative phrasing", () => {
    const raw = basePayload({
      findings: [
        {
          id: "F-01",
          severity: "P1",
          category: "correctness",
          file: "src/foo.ts",
          line: 12,
          evidence_type: "observation",
          repro_or_trace: "Might be nice to guard this",
          introduced_by_fix: false,
          description: "Consider adding try/catch just in case input is unexpected",
          recommendation: "Wrap in try/catch",
        },
        {
          id: "F-02",
          severity: "P1",
          category: "correctness",
          file: "src/foo.ts",
          line: 20,
          evidence_type: "concrete_bug_trace",
          repro_or_trace: "What if in the future someone passes undefined internally?",
          introduced_by_fix: false,
          description: "Add defensive check just in case caller passes null",
          recommendation: "Check null",
        },
      ],
    });

    const result = evaluateReviewRound({
      taskTitle: "Add parser",
      reviewThreadId: "rev-1",
      codexDeepLink: "codex://threads/rev-1",
      raw,
      round: 1,
      fixRoundsCompleted: 0,
      maxFixRounds: 2,
      maxDisputeRounds: 1,
      maxDismissedP1: 2,
      dismissedP1Count: 0,
      priorLedger: {},
      changedFiles: ["src/foo.ts"],
    });

    expect(result.verdict).toBe("APPROVE");
    expect(result.convergence).toBe("approved");
    expect(result.confirmedFindings).toHaveLength(0);
    expect(result.demotedFindings).toHaveLength(2);
    expect(result.demotedFindings[0]?.demotionReason).toBe("auto_demoted_no_evidence");
  });

  it("auto-demotes P1 findings targeting untouched files outside changed diff", () => {
    const raw = basePayload({
      findings: [
        {
          id: "F-01",
          severity: "P1",
          category: "correctness",
          file: "src/legacy.ts",
          line: 99,
          evidence_type: "concrete_bug_trace",
          repro_or_trace: "Calling legacyRun(0) divides by zero at line 99",
          introduced_by_fix: false,
          description: "Legacy helper does not guard zero divisor",
          recommendation: "Guard zero divisor",
        },
      ],
    });

    const result = evaluateReviewRound({
      taskTitle: "Update new module",
      reviewThreadId: "rev-1",
      codexDeepLink: "codex://threads/rev-1",
      raw,
      round: 1,
      fixRoundsCompleted: 0,
      maxFixRounds: 2,
      maxDisputeRounds: 1,
      maxDismissedP1: 2,
      dismissedP1Count: 0,
      priorLedger: {},
      changedFiles: ["src/new-module.ts"],
    });

    expect(result.verdict).toBe("APPROVE");
    expect(result.demotedFindings[0]?.demotionReason).toBe("auto_demoted_out_of_diff");
  });

  it("enforces delta-only re-review on Round 2+ and blocks moving goalposts", () => {
    const round1Finding = {
      id: "F-01",
      severity: "P1" as const,
      category: "correctness",
      file: "src/rate.ts",
      line: 42,
      evidence_type: "concrete_bug_trace" as const,
      repro_or_trace: "When bucket.tokens is 0 and refillRate is 0, waitMs becomes Infinity",
      introduced_by_fix: false,
      description: "Zero refillRate causes Infinity wait time",
      recommendation: "Reject refillRate <= 0 at config boundary",
    };

    const r1 = evaluateReviewRound({
      taskTitle: "Rate limiter",
      reviewThreadId: "rev-1",
      codexDeepLink: "codex://threads/rev-1",
      raw: basePayload({ findings: [round1Finding] }),
      round: 1,
      fixRoundsCompleted: 0,
      maxFixRounds: 2,
      maxDisputeRounds: 1,
      maxDismissedP1: 2,
      dismissedP1Count: 0,
      priorLedger: {},
      changedFiles: ["src/rate.ts"],
    });

    expect(r1.verdict).toBe("REQUEST_CHANGES");
    expect(r1.convergence).toBe("continue");

    // Round 2: F-01 is fixed, reviewer invents brand new P1 with introduced_by_fix=false
    const r2 = evaluateReviewRound({
      taskTitle: "Rate limiter",
      reviewThreadId: "rev-2",
      codexDeepLink: "codex://threads/rev-2",
      raw: basePayload({
        findings: [
          {
            id: "F-02",
            severity: "P1",
            category: "performance",
            file: "src/rate.ts",
            line: 10,
            evidence_type: "concrete_bug_trace",
            repro_or_trace: "Allocates array on every check() call under 10k rps",
            introduced_by_fix: false,
            description: "Minor allocation overhead in untouched helper",
            recommendation: "Reuse ring buffer",
          },
        ],
      }),
      round: 2,
      fixRoundsCompleted: 1,
      maxFixRounds: 2,
      maxDisputeRounds: 1,
      maxDismissedP1: 2,
      dismissedP1Count: 0,
      priorLedger: r1.updatedLedger,
      changedFiles: ["src/rate.ts"],
    });

    expect(r2.verdict).toBe("APPROVE");
    expect(r2.convergence).toBe("approved");
    expect(r2.demotedFindings[0]?.demotionReason).toBe("auto_demoted_moving_goalpost");
    const fp1 = computeFindingFingerprint(round1Finding);
    expect(r2.updatedLedger[fp1]?.status).toBe("fixed");
  });

  it("circuit-breaks immediately when Reviewer re-raises an Architect-dismissed finding", () => {
    const finding = {
      id: "F-01",
      severity: "P1" as const,
      category: "architecture",
      file: "src/store.ts",
      line: 15,
      evidence_type: "concrete_bug_trace" as const,
      repro_or_trace: "Synchronous JSON write blocks event loop on large registry",
      introduced_by_fix: false,
      description: "Registry uses synchronous fs.writeFileSync",
      recommendation: "Switch to SQLite",
    };
    const fp = computeFindingFingerprint(finding);

    const r2 = evaluateReviewRound({
      taskTitle: "Session Registry",
      reviewThreadId: "rev-2",
      codexDeepLink: "codex://threads/rev-2",
      raw: basePayload({ findings: [finding] }),
      round: 2,
      fixRoundsCompleted: 1,
      maxFixRounds: 2,
      maxDisputeRounds: 1,
      maxDismissedP1: 2,
      dismissedP1Count: 1,
      priorLedger: {
        [fp]: {
          fingerprint: fp,
          id: "F-01",
          severity: "P1",
          category: "architecture",
          file: "src/store.ts",
          line: 15,
          description: finding.description,
          status: "dismissed_by_architect",
          firstRound: 1,
          lastRound: 1,
          occurrences: 1,
          dismissRationale: "Locked Decision D-3: registry has <100 rows, atomic JSON is sufficient",
        },
      },
      changedFiles: ["src/store.ts"],
    });

    expect(r2.verdict).toBe("BLOCKED");
    expect(r2.convergence).toBe("circuit_break");
    expect(r2.circuitBreakReason).toBe("dismissed_finding_reraised");
    expect(r2.arbitrationCard).toContain("协同分歧熔断");
    expect(r2.arbitrationCard).toContain("codex://threads/rev-2");
  });

  it("circuit-breaks on A->B->A diff oscillation or max_fix_rounds_exceeded", () => {
    const realBug = {
      id: "F-01",
      severity: "P1" as const,
      category: "correctness",
      file: "src/calc.ts",
      line: 7,
      evidence_type: "failing_test" as const,
      repro_or_trace: "vitest calc.test.ts fails: expected 4 got 3 on boundary input",
      introduced_by_fix: true,
      description: "Off-by-one boundary error",
      recommendation: "Use <= instead of <",
    };

    const osc = evaluateReviewRound({
      taskTitle: "Calc",
      reviewThreadId: "rev-3",
      codexDeepLink: "codex://threads/rev-3",
      raw: basePayload({ findings: [realBug] }),
      round: 3,
      fixRoundsCompleted: 1,
      maxFixRounds: 3,
      maxDisputeRounds: 2,
      maxDismissedP1: 2,
      dismissedP1Count: 0,
      priorLedger: {},
      changedFiles: ["src/calc.ts"],
      diffHashes: ["hash-A", "hash-B"],
      currentDiffHash: "hash-A",
    });

    expect(osc.convergence).toBe("circuit_break");
    expect(osc.circuitBreakReason).toBe("diff_oscillation");

    const maxCap = evaluateReviewRound({
      taskTitle: "Calc",
      reviewThreadId: "rev-3",
      codexDeepLink: "codex://threads/rev-3",
      raw: basePayload({ findings: [realBug] }),
      round: 3,
      fixRoundsCompleted: 2,
      maxFixRounds: 2,
      maxDisputeRounds: 2,
      maxDismissedP1: 2,
      dismissedP1Count: 0,
      priorLedger: {},
      changedFiles: ["src/calc.ts"],
    });

    expect(maxCap.convergence).toBe("circuit_break");
    expect(maxCap.circuitBreakReason).toBe("max_fix_rounds_exceeded");
  });

  it("parses fenced markdown JSON review output cleanly", () => {
    const parsed = parseReviewOutput(
      'Here is my review:\n```json\n{"verdict":"APPROVE","summary":"Looks clean","spec_compliance":{"passed":true,"gaps":[]},"findings":[],"verification_notes":"All tests pass"}\n```',
    );
    expect(parsed.verdict).toBe("APPROVE");
    expect(parsed.summary).toBe("Looks clean");
    expect(parsed.findings).toEqual([]);
  });
});
