# Shared workload queue on fw-dev

Run `bin/workload` with Bun on Linux. The command needs util-linux and glibc.
All clients must share the same user ID and the same `/tmp` directory.

- Run a queued build or test with `workload -- mise run check`. You can also use `workload run -- ...`.
- The deprecated `heavy` and `medium` aliases still work and have no effect. All forms record `tier: "auto"` in `queue.json`.
- `workload status` omits the tier.
- For the queue order and the reason for a pause, use `workload status`.
- To cancel a request, interrupt the original command. Do not submit a duplicate.
- Run editors, searches and long-lived servers outside the queue.

## Dynamic admission, CPU priority, and memory learning

Queued jobs run at lowered CPU priority (`nice -n 10`) without a static 6-core affinity cap, so a single job on an idle machine can use all cores and finish quickly while interactive sessions and T3 Code stay responsive under load.

Jobs are admitted in FIFO order:

- When no jobs are running, the head job starts immediately unless memory safety checks pause admission (`memory_pressure`).
- When one or more jobs are already running, the next job starts only when all of the following hold:
  - Active jobs are below `WORKLOAD_MAX_CONCURRENT` (default `3`, `concurrency_limit`).
  - At least `WORKLOAD_RAMP_UP_MS` (default `6000` ms) have elapsed since the most recently started job began (`ramp_up`), staggering cold-start memory spikes.
  - Memory pressure is clear (`memory_pressure`): at least 4 GiB `MemAvailable`, memory PSI `full avg10 < 5%`, and the T3 agent slice is below 95% of `memory.high` after deducting inactive file cache.
  - CPU headroom is available (`cpu_pressure`): 1-minute load average is below `max(2, floor(nproc * 0.70))` and CPU PSI `some avg10 < 20%`, preserving thermal and interactive headroom on `fw-dev`.
  - Learned memory budget fits (`memory_budget`): `MemAvailable` minus the candidate job's learned `estimatedMemoryBytes` and any unmaterialized budget of recently started running jobs stays at or above the 4 GiB floor (and within 95% of the agent slice `memory.high`).

### Memory and duration estimates

The queue stores command history in `~/.cache/workload/stats.json`. To change the path, set `WORKLOAD_STATS_PATH`.
Each key has the form `<project>::<command signature>`. The signature excludes temporary file paths and secrets.
The project label in the key and in `queue.json` comes from the current directory name, with two exceptions.

- In `/.t3/worktrees/<repo>/<worktree>` and its subdirectories, the label is `<repo>`.
- In `<repo>/.workspaces/<workspace>` and its subdirectories, the label is the directory name before `.workspaces`.

Each run with a positive peak RSS updates `peakBytes`, `samples`, and `updatedAt`, even if the command exits with a nonzero code.
The queue measures peak RSS from the process tree and `getrusage` `maxRSS`. If a signal interrupts the run, the queue skips the sample.
Only successful runs update `avgDurationMs`. The first success sets the average. Each subsequent success contributes 30% of the new average.

When a job enters the queue, `queue.json` can include two estimates from the same history entry.

- `estimatedMemoryBytes` comes from `peakBytes`. Without history, admission uses the ramp-up window and live memory and CPU pressure checks.
- `estimatedDurationMs` comes from `avgDurationMs`, rounded to the nearest millisecond with a minimum of 1 ms.
  The queue omits this field if the average is missing, non-finite, zero, or negative. Duration does not affect admission.

Nested commands reuse the outer slot.

The queue uses advisory locks. Commands outside the queue do not observe these limits.
The supervisor holds the slot until the foreground command exits, even if the CLI dies.
The private directory `/tmp/workload-<uid>` holds the locks and the status file.
The status file also records a sanitized, truncated command line and `waitReason` for jobs that wait. T3 ignores samples older than 20 seconds.

If a runner controls all process groups in its session, set `WORKLOAD_KEEP_SESSION=1`.
The runner must signal the whole session on cancellation.

## Memory limits and teardown

Use `workload -- command args...`. With a systemd user manager, each outer
job gets a transient `workload-<id>.scope` with `MemoryMax=6G` by default.

- Use `workload --mem 4G -- command` or `workload --mem 10G -- command` to change the limit.
  Use a positive integer in bytes or add K, M, G or T.
- Use `workload --mem none -- command` or `workload --no-mem-limit -- command`
  to omit the limit on the scope.
- Set the limit on the outer job. Nested commands share its scope and limit.

The scope inherits the caller's slice. In T3, the limits of
`app-t3code-agents.slice` and its child slices still apply to all their jobs.
A larger scope limit cannot increase the parent budget. Memory estimates
control admission independently of the kernel limit.

On normal exit, SIGINT, SIGTERM or SIGHUP, the CLI stops the scope before
it releases the slot. This includes background processes in that scope,
even in other sessions. SIGKILL prevents CLI cleanup. Processes that move
to other units are outside the scope. See `fw guide catches` for Chrome.

Without the user manager or systemd tools, the CLI warns and uses its
process group without a scope limit. Check `fw doctor` outside the sandbox.
If scope creation fails after the probe, the CLI does not retry the command.
