# Chore

Tech debt, refactor, dependency upgrade, maintenance, incident follow-up.

**Title:** `<Verb> <component> to <outcome>`
Example: `Remove the legacy token parser after migration`.
Incident follow-up: `<Action> <system> to prevent/detect/mitigate <failure>`. Example: `Alert when queue age exceeds 10 minutes`.

```markdown
## Context
<Current cost or risk, and why now. Evidence or deadline.>
<Incident follow-up: link the postmortem. Name the failure mode.>

## Change
<End state. Which components it touches.>

## Must not change
<Behavior, API, or data that must stay the same.>

## Acceptance criteria
- [ ] <Specific end state reached>
- [ ] Existing behavior is verified by tests.
- [ ] <Incident follow-up: safeguard is tested against the failure mode.>
- [ ] <Rollout, rollback, runbook, or docs updated, if applicable.>
```

**Avoid:** "clean up code" without a reason, hidden behavior changes, rewriting a full subsystem in one ticket, blame.
