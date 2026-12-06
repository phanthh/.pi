# pi extensions monorepo (`~/.pi/agent/extensions`)

Personal, global pi extensions. Part of the `phanthh/.pi` dotfiles repo. Everything here loads into
**every** pi session on this machine — a broken extension breaks all sessions.

## Layout

```
extensions/
├── package.json        pnpm workspace root (private, ESM). devDeps: @earendil-works/pi-{ai,coding-agent,tui} (link: ~/dev/pi/packages/*), typebox, typescript
├── pnpm-workspace.yaml packages: ["*"]  → each subdir is a workspace package
├── tsconfig.json       strict, noEmit, ESNext + bundler resolution, allowImportingTsExtensions, include: */src/**/*.ts
└── <ext>/package.json  { "pi": { "extensions": ["./src/index.ts"] } }  ← how pi picks it up
```

- TS runs **unbundled, from source** (`src/index.ts`); no build step. Imports of local files use
  explicit `.ts` extensions.
- `pnpm check` (= `tsc --noEmit`) is the only gate. Run it after every edit.
- No tests. Do not add test files, test scripts, test frameworks, or test-only deps.
- `/reload` in a live session hot-reloads these (auto-discovered location).
- New extension = new dir + `package.json` with `pi.extensions` + `src/index.ts`; then `pnpm install`.
- Shared code goes in a plain library package (see `@pi-ext/tmux-windows`), consumed via
  `"@pi-ext/x": "workspace:*"`.

## Extensions

| Dir | Surface | Notes |
|---|---|---|
| `ask` | `ask` tool + `/questions` | interactive question UI (text / single / multi select), built on pi-tui; prompt options take `confidence` 0-100 (rendered badge); `(Recommended)` in labels rejected. Deferred by default: queue in `ask-deferred` session entries (branch-scoped replay, ids `D<n>` unique per session), footer `❓ N`, `/questions` modal (partial submit, Dismiss row, works mid-run, no `blocked` status) → `ask-answers` custom message, steer + triggerTurn (answered = that message on branch; submitted-not-landed ids hidden until `agent_settled`, so Esc-dropped answers return to pending); `blocking: true` → blocking modal; `withdraw: [ids]`; pending list → `pending_questions` system prompt section |
| `ask` | `quiz` tool | always-blocking tabbed batches (1–8); per-question choice/recall. Choice: shuffled single/multi options, exclusive IDK, confidence stops 0/30/50/70/90/100 (default 50; IDK clears/disables), optional Thinking editor, exact-match grade + explanation + choice-only score. Recall: answer editor + IDK, committed full model answer revealed after submit, agent grades next, no score/confidence/thinking. Shared modal height cap/body scrolling, rows/editors, shuffle, renderers, UI mutex with ask. |
| `anthropic-auth` | provider | Anthropic Pro/Max OAuth, Claude model catalog, request conversion, quota-aware routing, cache controls; internal auth/account/quota/cache/relay/routing code lives in `src/core` |
| `context` | `/context`, `/compact`, `/recall`; `recall` tool | monolithic context management: usage/injection views, deterministic compaction/searchable history, Observer → Reflector → Dropper memory (`~/.pi/agent/om.json`), idle-aware compaction, optional agent-editable live context (`/context live on`, disabled by default). Has its own `README.md` |
| `goal` | `/goal` + `goal` tool | pins objective in system prompt, nudges until complete/drop, token budget |
| `idle-timer` | footer status | `💤 <dur>` while waiting on user (agent settled, or blocking UI prompt mid-run; prompts opened while `globalThis.__piNonBlockingUi > 0` ignored); resumed sessions count from last branch entry |
| `lsp` | `lsp` tool | explicit `root` required; outside-root files use that server/config/venv. `restart` reopens documents + clears failed starts (no filePath needed); worktree-aware git-dir HEAD watcher → debounced root-wide restart. Async pruned recursive disk watching (5k watchers/client incl. git, ~200ms batches), dynamic globs, open-doc resync + diagnostics invalidation; watcher failure → one-time warning. Pyright interpreter changes → transparent restart; diagnostics header shows selected interpreter/root, borrowed main-checkout venv supported; no venv → warning. Missing report ≠ clean. Has `README.md` |
| `tmux` | `tmux` tool + `tool_call` guard | named detached windows in pi's own tmux session, scoped to their owner (`@pi_owner` = pi's `TMUX_PANE`, `@pi_name`); window runs `command.sh` as its own shell-command (no send-keys); run state lives on `globalThis` so results survive `/reload`; 2s sweep delivers runs whose wait-for was lost or whose window was closed externally, adopts child handovers from `@pi_run` metadata; `cwd` enforced after user-shell rc, defaults to project; optional `timeout` (seconds → process-tree stop + exit 124) / `idle_timeout` (seconds of no output → one steer, no kill), persisted across handover; stop/restart/quit terminate process groups + tree; has `README.md`;  capture/write failures still close finished windows and steer one completion (bounded placeholder snapshot attempt); `subagent_done({ keepWindows: true })` moves live runs to parent session/owner (collision names suffixed), transfers widget/control/completion delivery; quit closes only still-owned run windows; `tmux-windows` widget above the editor lists running run windows (elapsed, name › command), same box as subagents; `src/guard.ts` blocks `bash`/`tmux`-tool commands that create/kill/move tmux windows or sessions (`-L`/`-S` isolated servers allowed) |
| `tmux-indicator` | tmux tab color | per-pane `@pi_indicator` state (running/waiting/error/idle) → window `window-status-style`; multi-pi window: waiting > error > running > idle (UI prompts opened while `globalThis.__piNonBlockingUi > 0`, i.e. ask `/questions`, do not count), tie → lowest pane index; non-lead subagent children add `dim` (via `PI_SUBAGENT_LEAD`); idle + live tmux runs/subagents (`tmux-windows/activity` registry, 1s poll) → running; current-style untouched; colors override `~/.pi/agent/tmux-indicator.json`; quit unsets, reload keeps. Has `README.md` |
| `tmux-windows` | library | create/close owner-tagged windows (own session) and sessions, list owned ones; bounded create timeout retry reconciles unique name/token, reuses target index;  `./activity` = globalThis background-activity counters (tmux runs, subagents) read by `tmux-indicator`; `./widget` = shared bordered list box (`renderBox`, `formatElapsedMMSS`) + one shared above-editor slot (`setStackSection`, fixed `SECTION_ORDER`: tmux above subagents); shared by `tmux` + `tmux-subagents` |
| `tmux-subagents` | `tmux_subagent` + `room` tools | async child pi sessions + live widget; child = window in spawner's session, `lead: true` def = own new tmux session; live children survive `/reload` (globalThis handoff); bundled agent defs in `agents/*.md` are the only policy source (no agent names in code). Every pi process hosts a file-backed room for its direct children (`~/.pi/agent/rooms/<session id>`): roster + inboxes. `room` tool (every process) is the only agent-to-agent channel: parent, siblings, own children; `caller_ping` = flagged room message; no `tmux_subagent` send action. Credential-only auth/refresh preflight; bounded stderr + last-work crash diagnostics; dead adopted jobs → `lost` + one resume-hint steer. Optional def `fallbackModel` resumes same session once on provider refusal (reviewer/delegate only). Room mail batches into native steer at tool/turn boundaries (never aborts running tools), durable consumption ack + reload reconciliation; sender/time/sequence/id tags, explicit undelivered receipts, `room wait` suppresses idle nags. Retry temporary model-access verification once on same session/model; recovered real/legacy UUID session paths remain resumable. Crash status/signal/stderr retained; live crash-owned run inventory reported, manual recovery only. Finished members in `status`, re-watch after host restart. Run end → child usage recorded in parent via `pi.appendUsage({ kind: "subagent" })` (`src/usage.ts`, idempotent per run) |
| `ttsr` | stream watcher | Time-Traveling Stream Rules: aborts mid-stream on rule violation, injects rule, retries. Rules = md+frontmatter in `rules/`, shadowed by `~/.pi/agent/ttsr` then `.pi/ttsr` |
| `up-history` | native editor Up/Down history | seeds latest 30 unique saved user prompts for current cwd; preserves custom editor, honors custom session dirs, TUI-only. No settings/commands/history files |
| `usage` | footer status + `/usage` | Claude (main + anthropic-auth fallbacks), Codex, OpenCode Go subscription windows; polls TTL-gated via shared `~/.pi/agent/cache/usage.json`, live updates from `after_provider_response` headers + Codex `codex.rate_limits` stream events. Has `README.md` |
| `web-fetch` | `web_fetch` tool | wreq-js TLS impersonation + defuddle extraction; JSON sniffing requires a parseable body (TOML `[section]` stays text); 429/502/503/504 retried twice (1s, 3s); any textual non-HTML MIME (text/typescript, application/xml, ...) returned raw; 401/403 → retry latest firefox/safari profiles → Wayback `web/2id_/` snapshot (finalUrl shows archive) → error lists what was tried |
| `web-search` | `web_search` tool | SearXNG; base URL from `~/.pi/agent/web-search.json` → `SEARXNG_URL` → localhost:8888; cross-process request spacing (`minIntervalMs`, default 1500) via `$TMPDIR/pi-web-search.next`; `site` param / `site:` operator → `siteEngines` (default `google cse,duckduckgo web`) + domain post-filter (x.com≡twitter.com); `engines` override; default-engine failures or zero results → one retry on `fallbackEngines` (default `google cse`), results interleaved; connect/timeout/HTTP errors say "Search backend down … NOT no results" |

## Conventions

- Tool schemas via `typebox` `Type.*`; renderers via `@earendil-works/pi-tui` (`Text`, etc.).
- Per-extension runtime config lives in `~/.pi/agent/<name>.json` (read with `getAgentDir()`), not here.
- Env signal available: `PI_SUBAGENT_ID` (set by tmux-subagents for every child) — used to change
  behaviour between the manual (0-depth) session and children.
- Nontrivial extensions carry their own `README.md` (`tmux-subagents`, `ttsr`, `usage`) — read it
  before touching them; keep it in sync with behaviour changes.
- pi runs from source (`~/dev/pi`, `~/.local/bin/pi` → `packages/coding-agent/dist/cli.js`); pi packages are `link:`ed to
  it, so types track the local build. Rebuild pi (`npm run build` in `~/dev/pi`) before `pnpm check` after pulling.
- pi API docs: `~/dev/pi/packages/coding-agent/docs/` (`extensions.md`, `tui.md`) and `examples/`.
