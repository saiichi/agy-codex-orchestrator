---
name: codex-monitor
description: >-
  Activate ONLY when the user explicitly invokes /codex-monitor or explicitly asks
  to enter Monitor Mode. Never auto-activate for ordinary requests.
---

# Codex Monitor Mode

Use this workflow in place of the architect workflow for the explicit request. Codex owns exploration, planning, implementation, testing and fixes. AGY must not explore the repository, design a plan, edit files or run tests.

## Dispatch

When the user invokes `/codex-monitor` mid-conversation, use only facts already established in the current AGY chat. Never explore the repo, plan, edit or test in AGY before dispatch.

Keep a **1-to-1 binding between the AGY conversation and a single Codex Monitor thread** in each workspace. Reuse it across every phase, including retrospective → adoption → implementation → code review. A change of phase, title or sub-task never justifies a second Monitor thread. Never set `forceNewThread: true` on your own or use `allowDuplicate: true` as a workaround.

1. Always check `codex_thread_list({ workspacePath, agyConversationId })` before dispatch, including every follow-up. Select the most recently updated thread with `role: "monitor"`. Without the ID, use `codex_thread_list` to locate the known or explicitly requested thread.
2. If the Monitor exists, wait on any live turn. Once it ends, use `codex_task_continue` for all follow-up work with the user's new `instruction`, any newly established AGY chat facts in `conversationContext`, the chosen `collaborationMode` and `mode: "async"`. Honor direct user instructions in `humanMessages`.
3. Only if no Monitor exists or the user explicitly approves a new one, call `codex_task_start` with the absolute `workspacePath`, a short `title`, `workflowMode: "monitor"`, `mode: "async"` and the chosen `collaborationMode`. Pass the user's request as `taskPacket`, preserving constraints and verification commands. Include `agyConversationId` when available for thread lookup and Stop Hook matching.
   - Mid-conversation, include a `conversationContext` summary of the original goal, clarified requirements and constraints, rejected approaches, and user-provided errors, logs, repros and file paths. Put settled decisions in `lockedDecisions` and known path boundaries in `scopeIn` and `scopeOut`. Never forward a bare follow-up like "proceed" without prior context.

Choose `"plan"` for plan-first requests and large or open-ended work. Choose `"default"` for clear execution, bug fixes and tests.

## Wait quietly

Immediately call `codex_task_wait({ threadId, waitSeconds: 180 })`. Repeat after each response or continuation. Never poll `codex_task_status`, narrate progress, steer or interrupt normal execution.

- **timeout** — Silently wait again. If a `stall` alert appears, compare progress on the next wait. A slow command alone is no reason to interrupt. Escalate only an unrecoverable stall.
- **input_requested** — Read `pendingUserInputs`. Answer routine engineering questions and unnecessary confirmations directly with `codex_task_respond_input({ threadId, requestId, answers: { [questionId]: ["answer"] } })`. For an MCP form use `elicitationAction` and schema-matching `elicitationContent`. Check every question against the escalation filter first.
- **approval_requested** — Read `pendingApprovals`. For safe in-scope `needs_monitor` or queued `safe_auto` requests, use `codex_task_approve({ threadId, requestId, decision: "accept" })`. Decline clearly unnecessary requests. Always escalate `high_risk_escalate`.
- **turn_completed** — Inspect `planText`, `planSteps`, `lastMessage`, `asyncQuestions`, `executedCommands` and alerts. For a sound plan, trim speculative work and send a concise instruction via `codex_task_continue({ threadId, instruction, collaborationMode: "default", mode: "async" })`. Respect plan-only requests and explicit review gates. Answer end-of-turn questions via continuation. For `defensive_hesitation`, `unverified_completion` or `over_defense_signal`, check the evidence and send one targeted correction for any real gaps.
- **turn_failed / turn_interrupted** — Respect user stops. For recoverable failures give Codex the exact failure and ask it to fix and rerun. Never restart a user-cancelled turn on your own.

Follow the [escalation and anti-defense guide](./references/escalation-and-anti-defense.md) for code, planning, questioning and tests. Count **at most 3 autonomous follow-up turns per task**, including an automatic plan-to-execution transition. Combine corrections. If another turn is needed, stop and escalate. Waiting and answering live requests do not start turns.

## Escalate and hand off

Only involve the user for writer lock conflicts, high-risk approvals, secrets (`hasSecretQuestion`), URL/authentication challenges, genuine product, business, destructive or breaking-change decisions, requested plan review, circuit breaks or unrecoverable failures.

Monitor threads retain their writer lock for AGY by default. If the user explicitly asks to type in Codex Desktop App, call `codex_thread_release({ threadId })` for manual handoff. Viewing the thread requires no release.

If `codex_task_continue` or automatic reuse reports `already has an active writer`, **stop**. Never silently start another thread. Show a short decision card with the thread link and these options.

1. Close or unload the thread in Codex Desktop App, or restart the app, then retry the same thread (recommended to preserve the 1-to-1 binding).
2. Continue directly in Codex Desktop App.
3. Explicitly authorize a separate Monitor thread with `forceNewThread: true`.

Give one decision card with the concrete blocker, 2–3 options and consequences, and [Open Codex](codex://threads/<threadId>). Have users complete authentication in the trusted UI. Never invent secrets. Route the decision directly to the pending approval, input or finished turn using the matching tool above, then resume waiting.

When Codex completes with passing verification, report the result, files changed, exact commands and results, any remaining concrete risks and [Open Codex](codex://threads/<threadId>). Substitute the actual thread ID in every link.
