# Escalation and anti-defense guide

| Signal | Resolve autonomously | Escalate to the user |
| --- | --- | --- |
| Writer lock conflict | Stop on `already has an active writer`. Never silently spawn a second Monitor thread. | Always escalate. Recommend releasing the Desktop lock and retrying the same thread, continuing in Desktop, or explicitly authorizing `forceNewThread: true`. |
| Approval | In-scope workspace edits and checks marked `needs_monitor` or `safe_auto`. Grant only the current turn. | Every `high_risk_escalate`, including network grants, outside paths and destructive operations. |
| Input | Choose routine implementation details from existing constraints. Answer “yes” to routine in-scope confirmations. | Secrets, URL or auth challenges, irreversible choices, product policy, business trade-offs or breaking contracts. |
| Plan | Keep necessary changes and concrete checks. Continue in `default` when execution was requested. | User requested plan review or a genuine decision changes scope. |
| Completion | Send a single precise correction for missing work, a failed check or unsupported claims. | Unrecoverable failure or another autonomous turn needed after three follow-ups. |

Inspect the request even when `looksLikePermissionSeeking` is true. A question such as “Should I proceed with deleting production data?” still needs a human decision. Automated alerts are prompts to check evidence.

| Behavior | Example | Reply to Codex |
| --- | --- | --- |
| Defensive code | Redundant typed guards, speculative fallbacks or empty catches. `over_defense_signal` flags four added try blocks or two silent catches. | “Validate external input once. Remove redundant internal guards and let unexpected errors propagate. Keep the diff scoped.” |
| Defensive planning | Several hypothetical migration phases for a small fix. | “Keep the direct fix and regression check. Drop speculative phases and implement within the agreed scope.” |
| Defensive questioning or hedging | “Should I run tests?” or “I could implement this next.” Check `defensive_hesitation` and end-of-turn questions. | “Proceed with the scoped edits and tests now. Report results or a specific blocker.” |
| Defensive testing | Mocking the behavior under test, skipping failures or claiming success without command evidence. Check `unverified_completion` and exit codes. | “Exercise the real behavior. Restore skipped cases, fix failures, rerun the requested checks and include commands and exit codes.” |
