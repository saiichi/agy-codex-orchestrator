# Review Severity & Convergence Rubric

## Severity Tiers
| Level | Blocks Merge? | Required Proof |
| :--- | :---: | :--- |
| **P0** | Yes | Provable crash, data loss/corruption, security exploit, or direct Spec contract breakage (`file:line` + concrete trace). Cannot be dismissed unilaterally by Architect. |
| **P1** | Yes | Concrete logic bug, race condition, resource leak, or missing critical-path test (`file:line` + concrete trace in changed diff). |
| **P2** | No | Readability, minor optimization, secondary edge case, or `over_defense` bloat notice. |
| **NIT** | No | Naming, comments, formatting preferences. |

## Authority & Circuit-Breaker Rules
1. **Locked Decisions**: Owned by AGY Architect; use `codex_review_dismiss` with rationale if Reviewer challenges a locked design choice without a `P0` counterexample.
2. **Objective Bug Disputes**: Settle with a minimal failing test or runtime probe, never multi-round verbal debate.
3. **Hard Circuit Breakers** (enforced deterministically by `agy-codex-bridge`):
   - `dismissed_finding_reraised`
   - `diff_oscillation` (A → B → A)
   - `architect_reviewer_divergence` (`dismissedP1Count >= maxDismissedP1`)
   - `repeated_finding_deadlock`
   - `max_fix_rounds_exceeded` (default `2`, hard max `3`)
   When triggered, present `arbitrationCard` to the user immediately.
