# Bug

**Title:** `<observed failure> when <condition>`
Example: `CSV export fails when a name contains a comma`.
Describe the symptom, not the fix.

```markdown
## Impact
<Who is affected, how often, how bad. Workaround, or "none known".>

## Environment
<Version/build, platform, config, account. "unknown" if not known.>

## Steps to reproduce
1. <Minimal setup>
2. <Action>
<Intermittent? Give attempts, frequency, timestamps instead. Never invent steps.>

## Expected
<Observable expected result.>

## Actual
<Observed result. Facts only.>

## Evidence
<Redacted logs, screenshots, traces, error IDs, report links.>

## Hypothesis
<Optional. Suspected cause, marked as unverified.>

## Acceptance criteria
- [ ] The original scenario gives the expected result.
- [ ] A regression test covers the scenario, or the ticket records why not.
```

**Avoid:** "doesn't work", hypothesis written as fact, several unrelated bugs in one ticket, unredacted secrets.
