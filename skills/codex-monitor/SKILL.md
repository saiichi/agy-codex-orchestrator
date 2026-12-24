---
name: codex-monitor
description: >-
  Activate ONLY when the user explicitly invokes /codex-monitor or explicitly asks
  to enter Monitor Mode. Never auto-activate for ordinary requests.
---

# Codex Monitor Mode

Use this workflow in place of the architect workflow for the explicit request. Codex owns exploration, planning, implementation, testing and fixes. AGY must not investigate the repository in depth, design a plan, edit files or run tests.

## Dispatch

Pass the user's request directly as `taskPacket`, preserving constraints and verification commands. Call `codex_task_start` with the absolute `workspacePath`, a short `title`, `workflowMode: "monitor"`, `mode: "async"` and the chosen `collaborationMode`.
Pass `agyConversationId` when available so the Stop Hook can match `running`, `waiting_input` and `waiting_approval` threads to the current conversation.

- Choose `"plan"` for plan-first requests and large or open-ended work. Choose `"default"` for clear execution, bug fixes and tests.
- For an existing task, find the requested thread via `codex_thread_list`. Wait on a live turn. For a finished turn use `codex_task_continue` with the user's instruction, chosen collaboration mode and `mode: "async"`. Honor any direct user instructions in `humanMessages`.

## Wait quietly

Immediately call `codex_task_wait({ threadId, waitSeconds: 180 })`. Repeat after each response or continuation. Never poll `codex_task_status`, narrate progress, steer or interrupt normal execution.

- **timeout** — Silently wait again. If a `stall` alert appears, compare progress on the next wait. A slow command alone is no reason to interrupt. Escalate only an unrecoverable stall.
- **input_requested** — Read `pendingUserInputs`. Answer routine engineering questions and unnecessary confirmations directly with `codex_task_respond_input({ threadId, requestId, answers: { [questionId]: ["answer"] } })`. For an MCP form use `elicitationAction` and schema-matching `elicitationContent`. Check every question against the escalation filter first.
- **approval_requested** — Read `pendingApprovals`. For safe in-scope `needs_monitor` or queued `safe_auto` requests, use `codex_task_approve({ threadId, requestId, decision: "accept" })`. Decline clearly unnecessary requests. Always escalate `high_risk_escalate`.
- **turn_completed** — Inspect `planText`, `planSteps`, `lastMessage`, `asyncQuestions`, `executedCommands` and alerts. For a sound plan, trim speculative work and send a concise instruction via `codex_task_continue({ threadId, instruction, collaborationMode: "default", mode: "async" })`. Respect plan-only requests and explicit review gates. Answer end-of-turn questions via continuation. For `defensive_hesitation`, `unverified_completion` or `over_defense_signal`, check the evidence and send one targeted correction for any real gaps.
- **turn_failed / turn_interrupted** — Respect user stops. For recoverable failures give Codex the exact failure and ask it to fix and rerun. Never restart a user-cancelled turn on your own.

Follow the [escalation and anti-defense guide](./references/escalation-and-anti-defense.md) for code, planning, questioning and tests. Count **at most 3 autonomous follow-up turns per task**, including an automatic plan-to-execution transition. Combine corrections. If another turn is needed, stop and escalate. Waiting and answering live requests do not start turns.

## Escalate and hand off

Only involve the user for high-risk approvals, secrets (`hasSecretQuestion`), URL/authentication challenges, genuine product, business, destructive or breaking-change decisions, requested plan review, circuit breaks or unrecoverable failures.

Give one decision card with the concrete blocker, 2–3 options and consequences, and [Open Codex](codex://threads/<threadId>). Have users complete authentication in the trusted UI. Never invent secrets. Route the decision directly to the pending approval, input or finished turn using the matching tool above, then resume waiting.

When Codex completes with passing verification, report the result, files changed, exact commands and results, any remaining concrete risks and [Open Codex](codex://threads/<threadId>). Substitute the actual thread ID in every link.
