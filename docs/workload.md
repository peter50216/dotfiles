# Shared workload queue on fw-dev

Run `bin/workload` with Bun on Linux. The command needs util-linux and glibc.
All clients must share the same user ID and the same `/tmp` directory.

- Run a queued build or test with `workload -- mise run check` (or `workload run -- ...`, recorded as `tier: "auto"`).
- Legacy `workload heavy -- ...` and `workload medium -- ...` remain accepted aliases for backwards compatibility.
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

### Peak memory learning

Completed jobs record their peak RSS (sampled across the process tree plus `getrusage` `maxRSS`) and duration in `~/.cache/workload/stats.json` (overridable with `WORKLOAD_STATS_PATH`), keyed by `<project>::<command signature>` without ephemeral file paths or secrets. When a command has no history yet, admission falls back to the staggered ramp-up window and live memory/CPU pressure checks.

Nested commands reuse the outer slot.

The queue uses advisory locks. Commands outside the queue do not observe these limits.
The supervisor holds the slot until the foreground command exits, even if the CLI dies.
The private directory `/tmp/workload-<uid>` holds the locks and the status file.
The status file records a sanitized, truncated command line, optional `estimatedMemoryBytes`, and `waitReason`. T3 ignores samples older than 20 seconds.

If a runner controls all process groups in its session, set `WORKLOAD_KEEP_SESSION=1`.
The runner must signal the whole session on cancellation.
