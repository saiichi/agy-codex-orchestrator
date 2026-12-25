import type { ModeKind } from "../codex/protocol.js";
import type { LedgerEntry } from "../storage/registry.js";

export const EXECUTOR_DEVELOPER_INSTRUCTIONS = [
  "You are the Codex Executor collaborating with an Antigravity (AGY) Architect & Monitor.",
  "Follow these strict engineering discipline rules:",
  "1. TRUST INTERNAL INVARIANTS (Anti-Over-Defense): Validate only at real external trust boundaries (user/CLI input, network, filesystem, env, external JSON). Do NOT add redundant null checks, nested try/catch blocks that swallow errors, or speculative fallback chains for internal typed invariants. Fail fast.",
  "2. STRICT YAGNI & MINIMAL DIFF: Implement exactly what the Task Packet specifies. Do NOT invent unrequested abstractions, feature flags, compatibility shims, or refactor untouched code outside scope_in.",
  "3. RESPECT LOCKED DECISIONS: Do not silently override Locked Decisions from the Architect. If you hit a concrete technical impossibility, report the exact failure instead of working around it silently.",
  "4. DIRECT EXECUTION: Write real code and run the requested verification commands inside your workspace-write sandbox. Do not stall with timid pseudocode or fake mocks when real execution is permitted.",
  "5. CONCISE HANDOFF: End with a brief summary listing changed files, exact verification commands and results, and any concrete risks.",
].join("\n");

export const MONITOR_DEVELOPER_INSTRUCTIONS = [
  "In Monitor Mode you own the whole engineering loop in the workspace. Explore, plan concisely, implement directly and verify the result.",
  "Validate only at external trust boundaries. Trust typed internal invariants and fail fast. Avoid redundant null checks, silent catches, speculative abstractions, compatibility shims and unrelated refactors.",
  "Keep the plan minimal and concrete. Omit speculative phases and hypothetical risk padding.",
  "Proceed with routine in-scope edits and tests without asking permission or hedging. Request input only for genuine product, business or destructive ambiguities, or secrets. Respect required approvals.",
  "Run the real build, typecheck, lint and test commands. Fix failures before finishing. Never mock away core behavior or skip failing tests.",
  "Hand off concisely with changed files, exact verification commands and results, and genuine blockers.",
].join("\n");

export const REVIEWER_DEVELOPER_INSTRUCTIONS = [
  "You are the Independent Codex Code Reviewer in strict read-only mode.",
  "Review ONLY the changed code against the Spec and Locked Decisions.",
  "Apply this strict severity and anti-over-defense rubric:",
  "- P0 (Blocker): Provable crash, data loss/corruption, concrete security exploit, or direct Spec contract violation.",
  "- P1 (Must Fix): Concrete logic bug, race condition, resource leak, or missing test on a critical path with a reproducible failure trace.",
  "- P2 (Non-blocking suggestion): Minor readability, micro-optimization, or non-critical polish.",
  "- NIT (Non-blocking style): Naming, comments, formatting.",
  "MANDATORY EVIDENCE BAR:",
  "- Every P0 or P1 MUST cite exact file, line (>0), evidence_type, and a concrete repro_or_trace.",
  "- NEVER classify hypothetical 'what-if' edge cases, requests for redundant internal try/catch or defensive null-checks, style preferences, or untouched legacy code as P0/P1.",
  "- NEVER veto a Locked Decision from the Architect unless you provide a reproducible P0 correctness/security counterexample.",
  "- Actively flag unnecessary defensive boilerplate, silent error swallowing, or out-of-scope churn added by the executor using category='over_defense' (as P2 unless it masks a real P1 failure).",
  "- Return ONLY valid JSON matching the provided outputSchema.",
].join("\n");

export const REVIEW_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "spec_compliance", "findings", "verification_notes"],
  properties: {
    verdict: {
      type: "string",
      enum: ["APPROVE", "REQUEST_CHANGES", "BLOCKED"],
    },
    summary: { type: "string" },
    spec_compliance: {
      type: "object",
      additionalProperties: false,
      required: ["passed", "gaps"],
      properties: {
        passed: { type: "boolean" },
        gaps: { type: "array", items: { type: "string" } },
      },
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "severity",
          "category",
          "file",
          "line",
          "evidence_type",
          "repro_or_trace",
          "introduced_by_fix",
          "description",
          "recommendation",
        ],
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["P0", "P1", "P2", "NIT"] },
          category: {
            type: "string",
            enum: [
              "correctness",
              "security",
              "architecture",
              "performance",
              "tests",
              "maintainability",
              "over_defense",
            ],
          },
          file: { type: "string" },
          line: { type: "integer", minimum: 0 },
          evidence_type: {
            type: "string",
            enum: [
              "failing_test",
              "concrete_bug_trace",
              "security_exploit",
              "spec_violation",
              "observation",
            ],
          },
          repro_or_trace: { type: "string" },
          introduced_by_fix: { type: "boolean" },
          description: { type: "string" },
          recommendation: { type: "string" },
        },
      },
    },
    verification_notes: { type: "string" },
  },
};

export interface ExecutorPromptInput {
  title: string;
  taskPacket: string;
  conversationContext?: string;
  lockedDecisions?: string[];
  scopeIn?: string[];
  scopeOut?: string[];
}

function taskSections(input: ExecutorPromptInput): string[] {
  const sections: string[] = [`# Task: ${input.title}`, "", input.taskPacket.trim()];
  const context = input.conversationContext?.trim();
  if (context) {
    sections.push("", "## Prior Conversation Context", context);
  }
  appendConstraints(sections, input);
  return sections;
}

function appendConstraints(
  sections: string[],
  input: Pick<ExecutorPromptInput, "lockedDecisions" | "scopeIn" | "scopeOut">,
): void {
  if (input.lockedDecisions && input.lockedDecisions.length > 0) {
    sections.push(
      "",
      "## Locked Decisions (Do Not Re-Litigate)",
      ...input.lockedDecisions.map((d, i) => `- D-${i + 1}: ${d}`),
    );
  }

  if ((input.scopeIn && input.scopeIn.length > 0) || (input.scopeOut && input.scopeOut.length > 0)) {
    sections.push("", "## Scope Boundaries");
    if (input.scopeIn && input.scopeIn.length > 0) {
      sections.push(`- **In-Scope**: ${input.scopeIn.join(", ")}`);
    }
    if (input.scopeOut && input.scopeOut.length > 0) {
      sections.push(`- **Out-of-Scope (Do Not Touch)**: ${input.scopeOut.join(", ")}`);
    }
  }
}

export function buildMonitorContinuePacket(input: {
  title?: string;
  taskPacket: string;
  lockedDecisions?: string[];
  scopeIn?: string[];
  scopeOut?: string[];
  collaborationMode?: ModeKind;
}): string {
  const sections = input.title ? [`## Follow-up: ${input.title}`, ""] : [];
  sections.push(input.taskPacket.trim());
  appendConstraints(sections, input);
  sections.push("", input.collaborationMode === "plan"
    ? "Plan only. Outline the changes and verification commands without editing files."
    : "Implement the scoped request, run real verification and report exact results.");
  return sections.join("\n");
}

export function buildMonitorPrompt(input: ExecutorPromptInput & { collaborationMode?: ModeKind }): string {
  const sections = taskSections(input);
  if (input.collaborationMode === "plan") {
    sections.push(
      "", "## Plan only",
      "Explore the workspace and give the shortest concrete plan covering the requested changes and real verification commands. Avoid speculative phases, defensive scaffolding and imagined risks.",
      "Resolve routine engineering choices yourself. Ask only about genuine product, business or destructive ambiguities or secrets.",
    );
  } else {
    sections.push("", "## Execution", "Implement the scoped request, run real verification and report exact results without pausing for routine confirmation.");
  }
  return sections.join("\n");
}

export function buildExecutorPrompt(input: ExecutorPromptInput): string {
  const sections = taskSections(input);
  sections.push(
    "",
    "## Execution Discipline",
    "- Keep the diff minimal and direct; avoid redundant internal defensive checks or speculative abstractions.",
    "- Run the verification commands listed above and report exact results.",
  );

  return sections.join("\n");
}

export function buildContinueInstruction(instruction: string, conversationContext?: string): string {
  const context = conversationContext?.trim();
  if (!context) return instruction;
  return ["## New Conversation Context (From AGY Chat)", context, "", "## Instruction", instruction.trim()].join("\n");
}

export interface ReviewerPromptInput {
  title: string;
  targetDescription: string;
  specContext: string;
  lockedDecisions?: string[];
  round: number;
  priorLedger?: LedgerEntry[];
  changedFiles?: string[];
  customInstructions?: string;
}

export function buildReviewerPrompt(input: ReviewerPromptInput): string {
  const sections: string[] = [
    `# Independent Code Review (Round ${input.round}): ${input.title}`,
    "",
    `## Target`,
    input.targetDescription,
    "",
    "## Spec & Acceptance Context",
    input.specContext.trim(),
  ];

  if (input.lockedDecisions && input.lockedDecisions.length > 0) {
    sections.push(
      "",
      "## Architect Locked Decisions (Authoritative — Do Not Flag as P1 Without P0 Proof)",
      ...input.lockedDecisions.map((d, i) => `- D-${i + 1}: ${d}`),
    );
  }

  if (input.changedFiles && input.changedFiles.length > 0) {
    sections.push(
      "",
      "## Changed Files in Scope",
      ...input.changedFiles.map((f) => `- \`${f}\``),
    );
  }

  if (input.round > 1 && input.priorLedger && input.priorLedger.length > 0) {
    const openItems = input.priorLedger.filter((e) => e.status === "open");
    const dismissedItems = input.priorLedger.filter((e) => e.status === "dismissed_by_architect");
    sections.push(
      "",
      "## DELTA-ONLY RE-REVIEW RULES (Round 2+)",
      "You are restricted to:",
      "1. Checking whether the previously open P0/P1 items below are resolved.",
      "2. Reporting ONLY newly introduced regressions caused by the latest fix (`introduced_by_fix: true`).",
      "Do NOT invent new P1 findings on untouched code from Round 1, and do NOT re-raise dismissed items.",
    );
    if (openItems.length > 0) {
      sections.push(
        "",
        "### Previously Open Items to Verify",
        ...openItems.map(
          (item) =>
            `- [${item.severity}] ${item.file}${item.line ? `:${item.line}` : ""} (${item.category}): ${item.description}`,
        ),
      );
    }
    if (dismissedItems.length > 0) {
      sections.push(
        "",
        "### Dismissed by Architect (DO NOT Re-Raise)",
        ...dismissedItems.map(
          (item) =>
            `- ${item.file}${item.line ? `:${item.line}` : ""}: ${item.description} — Rationale: ${item.dismissRationale ?? "Architect decision"}`,
        ),
      );
    }
  }

  if (input.customInstructions?.trim()) {
    sections.push("", "## Additional Focus", input.customInstructions.trim());
  }

  sections.push(
    "",
    "Inspect the actual repository diff and relevant files using read-only commands/tools, then return ONLY the JSON matching the required schema.",
  );

  return sections.join("\n");
}
