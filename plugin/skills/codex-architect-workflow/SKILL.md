---
name: codex-architect-workflow
description: >-
  End-to-end AGY (Architect/Designer/Monitor) x Codex (Executor/Independent Reviewer)
  coding workflow. Activate whenever implementing features, refactoring, or fixing
  multi-file bugs where AGY designs and monitors while Codex executes and reviews
  in the same Codex Desktop App workspace.
---

# AGY × Codex Architect-Executor Workflow

Follow this 5-phase runbook to keep AGY focused on architecture, supervision, and final verification while Codex executes code changes and runs independent reviews inside the same workspace in Codex Desktop App.

## Phase 1: Architect & Design (AGY)

1. Explore only the relevant parts of the codebase (read-only) to understand conventions, tests, and blast radius.
2. Define a crisp design covering:
   - **Objective**: single concrete goal.
   - **Locked Decisions (`lockedDecisions`)**: architectural choices Codex must not re-litigate (e.g. chosen data structure, storage format, API shape).
   - **Scope (`scopeIn` / `scopeOut`)**: exact files/directories allowed vs forbidden.
   - **Verification Commands**: exact build/typecheck/lint/test commands Codex must run.
   - See [task-packet-template.md](./references/task-packet-template.md) for the clean Markdown structure.
3. For large or ambiguous tasks, confirm the plan with the user before dispatching. For clear scoped tasks, proceed directly.

## Phase 2: Dispatch to Codex Executor

1. Call `codex_task_start` with:
   - `workspacePath`: the current AGY workspace root (absolute path)
   - `title`: short readable task name (rendered as `[AGY][Exec] <title>` in Codex App)
   - `taskPacket`: human-readable Markdown packet
   - `lockedDecisions`, `scopeIn`, `scopeOut`
   - `mode: "async"` (preferred so AGY can actively monitor)
   - `useWorktree: true` only when running multiple independent tasks in parallel without workspace conflicts
   - `agyConversationId`: current conversation ID if available
2. Note the returned `threadId`, `turnId`, and `codexDeepLink` (`codex://threads/<threadId>`).

## Phase 3: Active Monitor Loop (AGY Monitor)

1. Poll `codex_task_status(threadId, sinceSeq, waitSeconds=45)` until `status` is `completed`, `failed`, or `interrupted`.
2. Handle live signals during monitoring:
   - **`pendingApprovals` non-empty**:
     - If `riskLevel === "high_risk_escalate"` → **STOP and ask the user** before calling `codex_task_approve`.
     - If `riskLevel === "needs_monitor"` and clearly safe/in-scope → call `codex_task_approve(..., decision: "accept")`; otherwise decline or ask the user.
   - **`watchdogAlerts` non-empty**:
     - `scope_drift` → immediately call `codex_task_steer(threadId, expectedTurnId, ...)` instructing Codex to revert out-of-scope edits and stay inside `scopeIn`.
     - `thrashing` → inspect failing command output and call `codex_task_steer` with targeted root-cause guidance (or `codex_task_interrupt` if the task needs redesign).
     - `over_defense_signal` → remind Codex via `codex_task_steer` to follow [anti-over-defense-checklist.md](./references/anti-over-defense-checklist.md).
     - `stall` → inspect status; interrupt and diagnose if stuck.
3. When `status === "completed"`, writer locks are released automatically (`thread/unsubscribe`).

## Phase 4: Independent Read-Only Review & Convergence Gate

1. Call `codex_review_start` in the **same `workspacePath`** with:
   - `title`: same task name (creates independent `[AGY][Review] <title> (R1)` thread in `read-only` mode)
   - `target`: `"uncommitted"` (or `"baseBranch"` / `"commit"`)
   - `specContext`: concise summary of objective + acceptance criteria
   - `lockedDecisions`: same locked decisions
   - `executorThreadId`: the Executor `threadId` (links the monotonic issue ledger!)
2. Inspect `evaluation` (see [review-rubric.md](./references/review-rubric.md)):
   - **`evaluation.convergence === "approved"`**: proceed to Phase 5.
   - **`evaluation.convergence === "continue"` (`REQUEST_CHANGES`)**:
     - Review each confirmed `P0`/`P1` finding critically.
     - If a `P1` contradicts a Locked Decision or is false-positive over-defense, record dismissal via `codex_review_dismiss(executorThreadId, findingFingerprint, rationale, lockedDecisionRef)` instead of blindly forcing churn. (Never dismiss verified `P0`!)
     - For genuine remaining `P0`/`P1` items, reuse the original Executor thread via `codex_task_continue(executorThreadId, instruction, isFixRound: true, mode: "async")`, monitor to completion, then re-run `codex_review_start` (Round 2+ automatically runs in **Delta-Only** mode).
   - **`evaluation.convergence === "circuit_break"`**:
     - **STOP looping immediately.** Do not start another fix or review round.
     - Present `evaluation.arbitrationCard` verbatim (or enriched with concise context) to the user for a fast human tie-break.

## Phase 5: Final Verification & Handoff

1. Spot-check the resulting `git status` / key diff or run the final verification command if needed.
2. Summarize to the user:
   - What changed and verification evidence
   - Review outcome (including any demoted/dismissed items transparently)
   - Clickable Codex App links (`codex://threads/<execThreadId>` and `codex://threads/<reviewThreadId>`) so the user can inspect or continue directly in Codex Desktop App.
