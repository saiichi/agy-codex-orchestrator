# Task Packet Template (AGY → Codex Executor)

Keep Task Packets crisp, human-readable (users read this as turn 1 in Codex Desktop App), and free of machine noise.

```markdown
## 1. Objective
<1-2 sentences stating the exact behavioral outcome.>

## 2. Design & Interfaces
- <Key module/function signatures, data shapes, and integration points.>
- <Explicit invariants guaranteed by callers so Codex does not add redundant internal checks.>

## 3. Implementation Plan
1. <Step 1>
2. <Step 2>
3. <Tests covering critical paths and edge cases>

## 4. Acceptance Criteria & Verification Commands
- [ ] <Observable requirement 1>
- [ ] <Observable requirement 2>
- [ ] Run `<typecheck / lint / test command>` and confirm all pass

## 5. Deliverable Summary
Finish with: changed files, exact verification commands & outputs, and any concrete deviations or risks.
```
