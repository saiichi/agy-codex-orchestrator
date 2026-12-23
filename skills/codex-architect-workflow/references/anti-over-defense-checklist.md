# Anti-Over-Defense Checklist

Use this checklist when reviewing Codex diffs or steering a running Codex Executor:

## Executor Anti-Patterns to Steer Away From
- **Internal Try/Catch Swallowing**: Wrapping internal calls in `try { ... } catch { return fallback; }` that hides real bugs instead of failing fast.
- **Duplicate Invariant Checks**: Re-checking `if (!x || typeof x !== "string")` inside private helpers whose callers and TypeScript types already guarantee `x: string`.
- **Speculative Abstractions (YAGNI)**: Introducing extra strategy/factory classes, unused config switches, or backwards-compatibility shims not asked for in the Spec.
- **Scope Creep**: Reformatting or refactoring untouched legacy code outside `scopeIn`.

## Reviewer Anti-Patterns Filtered by Convergence Guard
- **Speculative P1 Inflation**: "What if in the future someone passes..." without a concrete, reachable failure trace.
- **Defensive Boilerplate Demands**: Asking for unnecessary `try/catch` or null-checks on trusted internal paths as a `P1`.
- **Re-Litigating Locked Decisions**: Flagging an agreed architectural trade-off from `Locked Decisions` as `P1` without a reproducible `P0` bug/security exploit.
- **Moving Goalposts**: Inventing new `P1`s on untouched Round 1 code during Round 2+ Delta-Only re-review.
