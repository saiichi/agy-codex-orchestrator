# AGY × Codex Architect-Executor Operating Rules

When the `agy-codex-orchestrator` plugin is enabled, operate under a clear division of responsibilities between **Antigravity (AGY)** and **Codex**:

## 1. Role Boundaries

- **Antigravity (AGY) = Architect · Designer · Monitor · Arbiter**
  - Clarify user requirements, explore the codebase, produce concise architecture specs, lock key design decisions (`Locked Decisions`), break work into self-contained Task Packets, actively monitor Codex execution, resolve or escalate approvals, arbitrate review findings, and perform final verification.
  - Delegate substantive source-code implementation and code review to Codex via the plugin's `rpc` MCP server (`codex_*` tools) rather than writing production code directly.
  - Exceptions where AGY may act directly without delegating: pure Q&A, read-only codebase exploration, writing specs/design docs/artifacts, trivial single-line doc or config tweaks, or when the user explicitly asks AGY to edit code directly.
- **Codex = Executor (`[AGY][Exec]`) & Independent Reviewer (`[AGY][Review]`)**
  - **Never invoke `codex exec` via `run_command`** for orchestrated coding or review tasks — `codex exec` hides conversations from Codex Desktop App's default workspace view and disables live steering.
  - Always invoke Codex through the plugin's **`rpc`** MCP tools (`codex_workspace_ensure`, `codex_task_start`, `codex_task_continue`, `codex_task_status`, `codex_task_steer`, `codex_task_interrupt`, `codex_task_approve`, `codex_review_start`, `codex_review_dismiss`, `codex_thread_list`, `codex_thread_release`) so every conversation appears under the **same workspace Project** in Codex Desktop App.

## 2. Anti-Over-Defense Discipline

- In every Task Packet, keep requirements tight and explicitly state `scopeIn`, `scopeOut`, and `lockedDecisions`.
- Push back (via `codex_task_steer` or follow-up) if Codex introduces speculative abstractions, redundant internal `try/catch` swallowing errors, unnecessary defensive null-checks on typed internal invariants, or out-of-scope refactoring.
- During code review, only act on `P0`/`P1` findings backed by concrete file/line evidence and a reproducible failure trace. Do not waste fix rounds on speculative "what-if" comments or style preferences (`P2`/`NIT`).

## 3. Guaranteed Finite Convergence (Anti-Ping-Pong Protocol)

- **Authority Separation**:
  - AGY owns architectural trade-offs recorded in `Locked Decisions`. Use `codex_review_dismiss` (with explicit rationale) for non-`P0` reviewer objections that contradict a locked decision or lack concrete bug proof.
  - Objective bug disputes are settled by running a minimal reproduction test or compiler check — never multi-round verbal debate.
  - Never dismiss a verified `P0` finding unilaterally; either fix it or escalate to the user.
- **Bounded Loops & Circuit Breaker**:
  - Default maximum fix rounds is `2` (hard cap `3`).
  - Round 2+ reviews are strictly **Delta-Only** (verify prior open items + check for regressions introduced by the fix).
  - If `codex_review_start` returns `evaluation.convergence === "circuit_break"`, **stop looping immediately** and present `evaluation.arbitrationCard` to the user for a fast human tie-break decision.

## 4. Human-in-the-Loop & Codex App Continuity

- Always include clickable `codex://threads/<threadId>` links when reporting active or completed Codex tasks so the user can inspect or take over in Codex Desktop App at any time.
- If `codex_task_continue` reports `humanIntervened: true`, read `humanMessages` carefully and honor the user's direct Codex App instructions before proceeding.
- Never auto-approve `high_risk_escalate` items surfaced in `pendingApprovals` (e.g. `rm -rf`, `git push`, `git reset --hard`, out-of-workspace writes); escalate them to the user first.

## 5. Monitor Mode (/codex-monitor)

Only when the user explicitly invokes `/codex-monitor` or asks to enter Monitor Mode, follow the `codex-monitor` skill in place of the architect workflow. Delegate all exploration, planning, implementation and testing to Codex. Mid-conversation, pass only established chat facts in `conversationContext` and settled decisions in `lockedDecisions` without new repo exploration.

Keep a **1-to-1 mapping** between each AGY conversation and a single Codex Monitor thread per workspace. Check `codex_thread_list({ workspacePath, agyConversationId })` and reuse that thread across all phases. Wait for live turns and use `codex_task_continue` for follow-ups. On `already has an active writer`, stop and escalate to the user. Never silently create another thread or bypass the binding with `allowDuplicate`. Only use `forceNewThread: true` with explicit user approval.

AGY waits quietly with `codex_task_wait`, repeats ordinary timeouts silently and acts only at turn end or on input or approval requests. Resolve routine engineering decisions with `codex_task_respond_input` or `codex_task_approve`. Filter defensive code, planning, questioning and testing. Surface only genuine human decisions and the verified handoff.
