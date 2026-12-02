---
name: file-ticket
description: File a clear ticket (bug, feature, chore, spike) in any issue tracker (Linear, Jira, GitHub Issues, ...). MUST use when file, create, open, or write a ticket or issue, report a bug, or split work into tickets.
---

# File ticket

Tracker-neutral. Use the tracker the user names; default to Linear.

## 1. Check duplicates

Search open tickets for the same symptom or outcome. Match found → stop. Show it, offer to comment on it or link to it. Create nothing.

## 2. Gather facts

- Look up facts yourself (code, logs, git history, tracker, docs). Ask the user only for decisions or facts you cannot find. Write `unknown` for the rest. Never invent facts, repro steps, or numbers.
- Bugs: collect cheap evidence. Try to reproduce. Check logs, recent changes, and the code area. Label suspected causes as hypotheses. Do not fix the bug.
- Name file paths only when the path is the point; paths go stale.

## 3. Pick type → load template

| Type | Use for | Template |
|---|---|---|
| Bug | Existing behavior deviates from expected | `templates/bug.md` |
| Feature | New capability, or improvement of an existing one (add baseline) | `templates/feature.md` |
| Chore | Tech debt, refactor, upgrade, maintenance, incident follow-up (add postmortem link) | `templates/chore.md` |
| Spike | Uncertainty blocks a decision; output is findings, not shipped code | `templates/spike.md` |

Too big for one ticket (epic) → see Splitting.

## 4. Write

- **Title:** copy the convention of recent tickets in the same tracker/team. No convention → use the template pattern. No type prefix (`Bug:`) when a label shows type.
- **Order:** problem → outcome → constraints. Give the approach only when a decision or constraint forces it.
- **No user-story boilerplate** ("As a user, I want..."). State concrete problem and outcome.
- **Acceptance criteria:** checkboxes. Each one is an outcome that a person can see or test. Given/When/Then is optional, for features with several paths.
- **Sections:** drop a section when it does not apply. Small ticket → small body.
- **Links:** link the source (conversation, customer report, design, postmortem, PR). Redact secrets and personal data.
- **Language:** ASD-STE100 Simplified Technical English:
  - One topic per sentence. Max 20 words for instructions, 25 for descriptions.
  - Active voice. Simple tenses. Imperative for instructions.
  - One term per concept; do not use synonyms. No idioms, slang, or filler.

## 5. Set fields

- Read real values first: teams, projects, labels, statuses, priorities, estimate scale.
- Set team/project, type label, and priority only when evidence clearly supports them.
- Leave assignee, estimate, cycle/sprint, and due date empty unless the user asks.
- Never create new labels. Never guess a value that does not exist in the tracker.
- Dependencies → native relation fields (blocks/blocked by, parent), not only text.

## 6. Create

Create the ticket directly, unless the user asks for a preview. Report the ID and URL.

## Splitting

- One ticket = one verifiable outcome + one owner. Do not make one ticket per micro-step.
- Prefer vertical slices: each child delivers a working end-to-end result.
- Structure: parent ticket (the outcome) → child tickets. Add blocked-by links where order matters. Children may not inherit parent fields (often labels). Set fields on each child.
- Multi-ticket split → show the tree (titles, parent/child, blocked-by) first. Create only after approval. Create blockers first so links can use real IDs. Never invent IDs.
