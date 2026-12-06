# Pi extensions

Personal TypeScript extension workspace for [pi](https://pi.dev). Extensions run directly from source and are auto-discovered from `~/.pi/agent/extensions`.

> Extensions execute with full user permissions. Read code and dependencies before installing this setup.

## Extensions

| Directory | Surface | Purpose |
|---|---|---|
| `ask` | `ask` tool | Structured text, single-choice, and multi-choice questions; prompt options carry a 0-100 recommendation `confidence` (shown as `▰▰▰▱▱ 62` badge) instead of `(Recommended)` labels. Deferred by default: questions queue (ids `D1`…, session entries, branch-scoped), footer `❓ N`, user answers/dismisses via `/questions` anytime → one steer message (wakes idle agent); `blocking: true` = modal that pauses agent; `withdraw: [ids]` drops moot ones; pending list injected as `pending_questions` system prompt section |
| `ask` | `quiz` tool | Blocking batches of 1–8 choice/recall questions. Choices shuffle, exact-match grade, collect learner confidence + optional thinking, reveal explanation + score. Recall reveals committed answer; agent grades next. Both include exclusive “I don't know”. |
| [`anthropic-auth`](anthropic-auth/README.md) | Provider | Anthropic Pro/Max OAuth, Claude models, quota-aware routing, and cache controls |
| [`context`](context/README.md) | Commands and tools | Context views, compaction, recall, memory, and idle-aware compaction |
| `cursor-auth` | Provider | Cursor OAuth and model access |
| `goal` | `goal` tool | Keeps long-running objectives active until completion or drop |
| `idle-timer` | Footer status | `💤 3m12s` since agent settled or a blocking prompt opened |
| `lsp` | `lsp` tool | Language-server navigation, diagnostics, and refactors |
| [`project-skill-rules`](project-skill-rules/README.md) | Prompt hook | Filters project skills by working directory |
| [`reload`](reload/README.md) | `reload_pi` tool | Reloads extensions and resources, then resumes work |
| `tmux` | `tmux` tool + widget | Manages named windows for long-running processes; lists running ones above the editor |
| [`tmux-indicator`](tmux-indicator/README.md) | tmux tab color | Colors the tmux window tab by agent state (running/waiting/error/idle) |
| `tmux-windows` | Library | Owner-tagged tmux window/session helpers; shared bordered list widget + stacked slot (tmux box above subagents box) (`/widget`) |
| [`tmux-subagents`](tmux-subagents/README.md) | `tmux_subagent` tool | Runs asynchronous pi subagents in tmux windows (lead agents: own session) |
| [`ttsr`](ttsr/README.md) | Stream hook | Interrupts and retries responses that violate markdown rules |
| [`usage`](usage/README.md) | Footer status, `/usage` | Claude, Codex, and OpenCode Go subscription usage |
| `web-fetch` | `web_fetch` tool | Fetches and extracts readable web content |
| `web-search` | `web_search` tool | Searches a configurable SearXNG instance |

## Development

```bash
pnpm install --frozen-lockfile
pnpm check
```

`@earendil-works/pi-*` dev dependencies link to a pi source checkout at `~/dev/pi`; build it first (`npm run build`). Workspace uses strict TypeScript with source entry points—no normal build step. No tests: `pnpm check` is the only gate.

Contributor conventions and architecture notes live in [`AGENTS.md`](AGENTS.md).
