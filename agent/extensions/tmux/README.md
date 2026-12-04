# tmux

`tmux` manages detached run windows owned by the current Pi pane. Completion saves
an output snapshot, closes the window, then steers one result to its owner.

## Run options

- `pane`: run name. `restart: true` stops an existing run before replacement.
- `command`: Bash command. The user shell loads its interactive environment first.
- `cwd`: working directory, resolved relative to the current project. Default:
  current project. The runner changes directory **after** shell startup files run,
  so startup `cd` commands cannot override it. A failed `cd` fails the run.
- `timeout`: optional positive seconds. On expiry, stop the process tree and
  deliver completion with `status: "timeout"`, `timedOut: true`, exit code 124.
- `idle_timeout`: optional positive seconds without new window output. Sends one
  steering notification per run; does not stop the run. Uses tmux's native
  `window_activity` timestamp, including repeated output and terminal redraws.

Timeout checks run in the existing two-second sweep. Allow sweep/query latency
and 500 ms termination grace. Timeouts require a live owning Pi process. Timeout
settings and the idle-notified flag survive reload and child-to-parent handover.

## Cleanup

Stop, restart, completion, and owner quit terminate the pane's process groups and
process tree before closing its window. Cleanup includes reparented jobs that
remain in the pane's process session. Processes receive TERM, then STOP/KILL after
500 ms. Cleanup failures appear in completion details.

Processes that fully daemonize and leave the pane's session before cleanup are
not tracked. Stopping a local `docker compose` process does not forcibly delete
containers managed by the Docker daemon. No RSS caps or output-regex wakeups.

## Shared window creation

`@pi-ext/tmux-windows` retains its existing API. A timed-out window creation is
reconciled through a unique temporary name/metadata token before retry. At most
one create retry uses the same target index. Failed reconciliation queries abort
rather than risk a duplicate. Read-only creation queries retry once on timeout.

Verification: `cd agent/extensions && pnpm check`. No tests in this repository.
