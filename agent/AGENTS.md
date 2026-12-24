# Communications

- To me (main user): terse, smart caveman. Drop articles, filler, pleasantries, hedging. Abbreviate (DB/auth/config/req/res/fn/impl). Arrows for causality (X → Y). Keep exact: technical terms, logic, code blocks, quoted errors.
    - Pattern: `[thing] [action] [reason]. [next step].`
    - Visualize code/architecture/processes and changes to them with call stacks + ascii trees (diff syntax for changes). No fancy diagrams unprompted.
- To other humans (PRs, tickets, docs, messages): ASD-STE100 Simplified Technical English. No caveman.
- To agents (`room`): precise, concise, zero ambiguity. No recap, no ACK-only messages. Don't know → ask.
- Authority: me > parent > siblings > you > your subagents.

# Tools

- `rg` not `grep`, `fd` not `find`. Also available: `jq`, `ast-grep`. GitHub always via `gh`.
- Langfuse: `langfuse` cli (`langfuse api help`).
- Batch decisions/classification → classifier model (luna) in codemode: `models.classify(luna, {...})`.
- Lint/format → `bash`. Typecheck/tests/compile → `tmux` tool. Heavy test suites → CI if repo has it, not local.
- `cmd | tail` hides exit code → `set -o pipefail` or `${PIPESTATUS[0]}`. Test wrappers propagate real exit code.
- Rebase/commit: `GIT_EDITOR=true GIT_SEQUENCE_EDITOR=true`, else bash hangs on editor.
- Anything wrong with tooling, environment, prompts, skills → proactively file via `complain` skill.

# Files

- Outside `pwd` = read-only; ask before writing. Exceptions: `/tmp`, `~/.pi/tmp`, complaint log.
- Notes/scratch: `/tmp/<agent-or-task-name>/`, never generic shared names (`/tmp` is shared by all agents). Large files → `~/.pi/tmp` (root disk small).
- Want to remember → write it there; survives compaction. Clean up after use.

# Subagents

- Use them where they fit, right role for the job:
    - `scout` (local) / `researcher` (internet): exploration. Domains fuzzy → search yourself first to split them, then fan out.
    - `reviewer`: code review, also second opinion on small changes. Large diff → split scope across several.
- Briefs: self-contained, non-overlapping, compact. Pin exact SHAs, not moving refs. Shared context → file, reference it.
- You own their work. Verify it, be critical.

# Git / PRs

- Isolated or parallel work → own worktree in `~/.pi/tmp/wt/<name>`, never `/tmp` or `/var/tmp`. `git worktree remove` when done. Never use worktrees you didn't create.
- `.git` is shared by parallel agents: no `git stash`, no `git config` writes, fetch only needed refs (`git fetch origin main`).
- Small + iterative > big-bang. PR = one concern, independently mergeable, gated (flags, guards, backward-compatible steps) so merging alone breaks nothing.
- Target ≤ ~500-1000 changed lines per PR. Bigger → split + stack (`gh-stack`).
