---
name: codex-review-gate
description: >-
  Run an independent read-only Codex code review on uncommitted changes, a branch diff,
  or a commit inside the same Codex Desktop App workspace, with anti-over-defense
  evidence filtering and structured P0/P1 findings.
---

# Independent Codex Review Gate

Use this skill when the user asks to review existing changes, audit a branch/PR, or run a final quality gate without starting a full new coding session.

## Steps

1. Inspect `git status` / `git diff --stat` (read-only) to confirm what is being reviewed and gather concise context (intent, Spec constraints, any locked decisions).
2. Call `codex_review_start` with:
   - `workspacePath`: absolute path of the current workspace
   - `title`: descriptive review title (appears in Codex App as `[AGY][Review] <title> (R1)`)
   - `target`: `"uncommitted"`, `"baseBranch"` (with `baseBranch`), `"commit"` (with `commitSha`), or `"custom"`
   - `specContext`: summary of what the change is supposed to achieve and any constraints
   - `lockedDecisions`: known settled design choices (if any)
3. Inspect the returned `evaluation`:
   - Summarize `confirmedFindings` grouped by `P0`, `P1`, `P2`, `NIT`.
   - Transparently note any findings auto-demoted by the anti-over-defense evidence bar (`demotedFindings`).
   - Provide the clickable `codex://threads/<reviewThreadId>` link so the user can inspect the full read-only review in Codex Desktop App.
4. If confirmed `P0`/`P1` findings exist and the user wants them fixed, transition into `codex-architect-workflow` to delegate targeted fixes to a Codex Executor thread.
