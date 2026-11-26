---
name: complain
description: File and look up problems with tooling, the coding environment, system prompts, skills, or subagents in ~/.pi/agent/complains.jsonl (structured, jq/rg friendly). MUST load before filing any complaint.
---

# Complain

Something wrong with tooling, environment, prompts, skills, or subagents → file it. Be vocal and demanding. Be constructive: include the better way when there clearly is one. Found a workaround → record it; the next agent that hits the same wall searches first.

- Log: `~/.pi/agent/complains.jsonl`. Append-only. Every agent (subagents included) may append, even outside `pwd`.
- Writer: `C=~/.pi/agent/skills/complain/scripts/complain`. It escapes JSON, locks the file, and fills `ts`, `id`, `by`, `cwd`. Never edit, rewrite, or delete lines; never use `write`/`edit` on the log.

## Steps

1. Search open issues: `$C search '<regex>'` (any field, case-insensitive; `--all` adds closed issues).
   Check: output lists `<id>  [status] severity  component  title`, or `no matches`.
2. Match found → add only NEW facts, then stop: `$C fact <id> '<new fact, exact error>'`.
   Check: prints `<id> fact`. Nothing new → append nothing.
3. No match → file one issue:
   ```bash
   $C new -c <kind>:<name> -t '<symptom, ≤100 chars>' \
     -a '<exact error/output, verbatim>' --tried '<command>' --expected '<what should happen>' \
     --workaround '<what unblocked you>' --fix '<suggested fix>' -s <blocker|costly|minor>
   ```
   Check: prints the new id `c-YYYYMMDD-xxxxxx`. Only `-c -t -a` are required; fill the rest when known.
4. Later in the same session you find a workaround or root cause → `$C fact <id> 'workaround: …'`.

## Fields

- `component`: `<kind>:<name>`, lowercase. kind ∈ `tool` (harness tool), `skill`, `agent` (subagent role), `prompt` (system/compaction/AGENTS.md), `cli`, `mcp`, `env`, `repo`. Examples: `tool:tmux_subagent`, `skill:babysit-pr`, `agent:scout`, `cli:gh`, `env:ssh`, `repo:modelml-app`. Reuse existing names (`$C search` shows them).
- `severity`: `blocker` = could not finish the task; `costly` = lost a test cycle, many turns, or shipped wrong output; `minor` = default.
- One issue per record. Several problems → several records.

## Record format (readers)

One JSON object per line. Every line has `ts`, `id` (issue id), `kind`:

- `new`: `component`, `title`, `severity`, `tried`, `expected`, `actual`, `workaround`, `fix`, `by`, `cwd`
- `fact`: `text`, `by`
- `status`: `status` (`open|fixed|wontfix|dup`), `note`, `by`

Current state of an issue = its lines in order; no `status` line = open.

```bash
F=~/.pi/agent/complains.jsonl
rg c-20261126-599e8a $F                                  # whole history of one issue
rg '"component":"skill:' $F                              # all skill issues
jq -c 'select(.kind=="new" and .severity=="blocker")' $F
jq -r 'select(.kind=="new") | .component' $F | sort | uniq -c | sort -rn
$C search --json | jq -s 'group_by(.component) | map({c: .[0].component, n: length})'
```

Raw fallback (script broken; bash + jq available). Same schema, one line, `>>` only:

```bash
jq -nc --arg ts "$(date -u +%FT%TZ)" --arg id "c-$(date -u +%Y%m%d)-$(od -An -tx1 -N3 /dev/urandom | tr -d ' \n')" \
  --arg c '<kind>:<name>' --arg t '<title>' --arg a '<actual>' \
  '{ts:$ts, id:$id, kind:"new", component:$c, title:$t, severity:"minor", actual:$a, by:{agent:"fallback"}}' \
  >> ~/.pi/agent/complains.jsonl
```

## Closing (whoever fixed and verified it)

`$C status <id> fixed --note '<commit/PR/how verified>'`. Duplicate → `$C status <id> dup --note 'dup of <id>'`.

## Error recovery

| Failure | Fix |
| --- | --- |
| No bash tool | List complaints under a `Complaints` heading in your final result, one per bullet with component, title, actual, fix. The parent files them. |
| `complain: jq not found` / `flock not found` | Report it in your final result as `tool:complain`; parent files it. |
| `invalid component '…'` | Use `<kind>:<name>`, lowercase, kind from the Fields list. |
| `unknown id: …` | `$C search --all '<keyword>'` to get the real id; issue may be closed → file `new`, mention old id in `actual`. |
| `lock timeout on …` | Retry once. Still failing → raw fallback above. |
| `title > 100 chars` | Move detail into `-a`/`--fix`; title = symptom only. |
| `$C check` prints `bad line N` | Do not edit the log. File `tool:complain` issue with the line number. |

## Not a complaint

- Caveats the tool already prints (e.g. lsp "no venv" notes).
- Repo/product bugs that are part of the task itself.
- Your own mistakes: fix your habit instead.
