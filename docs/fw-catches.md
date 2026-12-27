# Common problems on fw-dev

Run `fw info` for a snapshot. Run `fw doctor` for health checks.
Both commands accept `--json`. A failed check sets exit code 1.

## Chrome leaves its resource group

- You see an escaped `app-com.google.Chrome-*.scope` or Chromium scope.
- Check the browser PID and its group with `fw info` and `cat /proc/PID/cgroup`.
- Do use the launcher in `fw guide chromium`. Chrome can ask the desktop
  session bus to move it. If necessary, set `DBUS_SESSION_BUS_ADDRESS=disabled:`
  only for the browser process inside its unit. Keep the bus available to systemd.

## A dev server keeps its port

- You see an occupied port after the task ends.
- Check the PID and age with `fw info`. Check whether the server inherited
  `T3CODE_THREAD_ID`. T3 can retain a server that belongs to a thread.
- Do stop only your own server through its launcher. For an independent
  server, use `env -u T3CODE_THREAD_ID command args...` and track its PID.

## Temporary files accumulate

- You see a warning at 10,000 top-level items or 20 GiB in `/tmp`.
- Check `fw info`. The item count is live. The size counts readable files on
  the same filesystem. The scan can take two minutes. Its cache lasts five minutes.
- Do check ownership and active users of each directory. Use the tool that
  created the files to remove only its idle data.

## A shell cannot find a tool

- You see different commands or paths in zsh and a task.
- Check `zsh -ic 'command -v bun'` and `bash -c 'command -v bun'`.
- Do set PATH in the task environment. Noninteractive Bash reads `BASH_ENV`.
  Zsh ignores it. A noninteractive zsh also skips `.zshrc`.

## A job waits in the queue

- You see a wait reason or a queue position.
- Check `workload status` and `fw guide workload`.
- Do keep the original session alive. Queue the outer command once.
  Keep long-lived servers outside the queue.
