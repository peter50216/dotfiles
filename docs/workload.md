# Shared workload queue on fw-dev

Run `bin/workload` with Bun on Linux. The command needs util-linux and glibc.
All clients must share the same user ID and the same `/tmp` directory.

- For a full build or test suite, use `workload heavy -- mise run check`.
- For a focused test, use `workload medium -- bun test tests/workload`.
- For the queue order and the reason for a pause, use `workload status`.
- To cancel a request, interrupt the original command. Do not submit a duplicate.
- Run editors, searches and long-lived servers outside the queue.

One heavy job or two medium jobs can run at once. Each tier keeps its arrival order.
If one medium job runs, the oldest medium job can pass a heavy job at the front once.
The heavy job then has priority until it starts or leaves the queue.
A heavy command inherits at most six CPUs. Existing daemons can keep their original CPU set.
Nested commands reuse the outer slot. Use the heavy tier for the outermost command if any step needs it.

New jobs wait under any of these conditions.

- The host has less than 4 GiB of available memory.
- The 10-second average of full memory pressure reaches 5 percent.
- The T3 agent slice uses at least 95 percent of its soft limit after the deduction of inactive file cache.

The queue uses advisory locks. Commands outside the queue do not observe these limits.
The supervisor holds the slot until the foreground command exits, even if the CLI dies.
The private directory `/tmp/workload-<uid>` holds the locks and the status file.
The status file records a sanitized, truncated command line. T3 ignores samples older than 20 seconds.

If a runner controls all process groups in its session, set `WORKLOAD_KEEP_SESSION=1`.
The runner must signal the whole session on cancellation.
