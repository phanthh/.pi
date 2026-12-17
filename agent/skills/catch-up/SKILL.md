---
name: catch-up
description: Get the user back into an old session's work, or clear it out when no longer needed. Trigger when the user says "catch up" or "catch me up".
---

# Catch Up

Get the user back into flow on this session's old work with minimal cognitive
load, or clear it out if the work is no longer needed.

"Catch up" authorizes, for this session's own work only: closing its PRs and
issues, one handoff comment on a teammate's PR, rebasing with a lease, and
cleaning up resources this session started. Never merge. Never close or push to
a teammate's PR. Any GitHub text → `pr-etiquette`.

## 0. Recover context

Use `recall` (incl. compacted parts) and `/tmp` notes to find this session's
goal, PRs, issues, branches, worktrees, tmux windows, subagents, and other
resources it started. Record handles in `/tmp/catch-up-<name>.md`; delete it
after the report.

## 1. Still needed?

Fetch only the refs you need (`git fetch origin <base> <branch>`). Check live
GitHub and the current default branch:

- Our PR already merged or closed?
- Problem still on the default branch (not fixed, removed, or obsoleted by
  newer architecture)?
- Teammate further along (merged fix or more advanced open PR)?
- Still worth the user's attention?

**DROP** only on clear evidence. Borderline → **CONTINUE**.

## 2A. DROP: close, notify, clean up

1. **Close** this session's open PRs and the obsolete issues it opened, each
   with a one-line reason. Closing in favor of a teammate's open PR → leave the
   shared issue open for their PR to close.
2. **Notify** (teammate's open PR only): comment on their PR that ours (link)
   was closed in favor of theirs; ask them to tell the user directly if theirs
   will not merge.
3. **Clean up** strictly by recorded handle, never by port, name, or pattern:
   - `tmux` tool `stop` on windows this session started; `tmux_subagent stop`
     on its running children.
   - `git worktree remove` on worktrees this session created in `~/.pi/tmp/wt/`.
   - Other resources (PIDs after checking the command line, temp DBs/branches)
     by exact handle.
   - Leave shared data, unrecorded items, and the user's dirty files untouched;
     list them in the report.
4. **Report** a short receipt: what was closed, commented, and cleaned. Any
   failure → report the blocker; do not claim done.

## 2B. CONTINUE: modernize, then ELI5

1. **Modernize:** with a PR or pushed branch, run `modernize` against its base.
   CLOSE verdict → go to DROP if the evidence is clear, else report it as the
   open decision. REWORK → stop before pushing; put the smallest credible
   rewrite in the ELI5. No PR yet → rebase a clean local branch onto the fresh
   base; leave dirty edits untouched.
2. **ELI5:** plain English, scannable in 15 seconds. No commit logs or diff
   play-by-play.
   - **What this is:** one sentence: the problem and why it still matters.
   - **Where it's at:** PR/issue link, what is built, rebase/rework status,
     live CI and review state.
   - **What's left:** 1–3 bullets of real blockers or remaining work.
   - **Next step:** one concrete action or single decision, recommendation
     first.
