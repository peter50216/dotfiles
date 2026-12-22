#!/usr/bin/env bun
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";

type Tier = "heavy" | "medium";
type Job = {
  id: string;
  tier: Tier;
  agent: string;
  project: string;
  command: string;
  cwd: string;
  threadId?: string;
  queued: number;
  started?: number;
  bypassed?: boolean;
};
type Queue = { jobs: Job[]; pressure: string; updated: number };

const flock = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
}).symbols.flock;

function read(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export function pressure(
  mem: string,
  psi: string,
  current: number,
  high: number,
) {
  const available = Number(/MemAvailable:\s+(\d+)/.exec(mem)?.[1]);
  if (available < 4 * 1024 ** 2) return "memory";
  if (Number(/full avg10=([\d.]+)/.exec(psi)?.[1]) >= 5) return "psi";
  if (high > 0 && current >= high * 0.95) return "agents";
  return "";
}

const slice =
  "/sys/fs/cgroup/user.slice/user-" +
  process.getuid!() +
  ".slice/user@" +
  process.getuid!() +
  ".service/app.slice/app-t3code.slice/app-t3code-agents.slice";
function sample() {
  // Discount inactive file cache that Linux can reclaim.
  const inactive = Number(
    /^inactive_file (\d+)/m.exec(read(slice + "/memory.stat"))?.[1] ?? 0,
  );
  return pressure(
    read("/proc/meminfo"),
    read("/proc/pressure/memory"),
    Number(read(slice + "/memory.current")) - inactive,
    Number(read(slice + "/memory.high")),
  );
}

export function admit(active: Tier[], next: Tier) {
  return (
    !active.length ||
    (next === "medium" && active.length === 1 && active[0] === "medium")
  );
}

function label(value: string) {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64) || "unknown";
}

export async function main(
  root = "/tmp/workload-" + process.getuid!(),
  measure = sample,
) {
  const [tier, sep, ...args] = process.argv.slice(2);
  if (
    tier !== "status" &&
    ((tier !== "heavy" && tier !== "medium") || sep !== "--" || !args.length)
  ) {
    console.error(
      "usage: workload status | workload (heavy|medium) -- command [args...]",
    );
    return 2;
  }
  // Sandboxes have separate PID namespaces. A kernel lock identifies a live job across them.
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid!() ||
    stat.mode & 0o077
  )
    throw Error("Unsafe queue directory");
  const file = root + "/queue.json";
  const mutex = openSync(root + "/mutex", "a");
  const id = crypto.randomUUID();
  function update<T>(fn: (q: Queue) => T) {
    if (flock(mutex, 2) !== 0) throw Error("Cannot lock queue");
    try {
      const q: Queue = JSON.parse(read(file) || '{"jobs":[]}');
      q.jobs = q.jobs.filter((job) => {
        if (!/^[a-f0-9-]{36}$/.test(job.id)) throw Error("Invalid job ID");
        const path = root + "/" + job.id;
        const fd = openSync(path, "a");
        const live = flock(fd, 6) !== 0;
        closeSync(fd);
        if (!live) rmSync(path, { force: true });
        return live;
      });
      q.pressure = measure();
      q.updated = Date.now();
      const result = fn(q);
      writeFileSync(file + ".new", JSON.stringify(q));
      renameSync(file + ".new", file);
      return result;
    } finally {
      flock(mutex, 8);
    }
  }
  if (tier === "status") {
    const q = update((q) => q);
    if (!q.jobs.length) console.log("Idle");
    let position = 0;
    for (const j of q.jobs)
      console.log(
        j.started ? "RUNNING" : "WAIT #" + ++position,
        j.tier,
        j.agent,
        j.project,
        j.command,
        Math.floor((Date.now() - (j.started ?? j.queued)) / 1000) + "s",
      );
    if (q.pressure) console.log("Admission paused:", q.pressure);
    return 0;
  }
  const parent = process.env.WORKLOAD_JOB;
  if (parent) {
    const owner = update((q) =>
      q.jobs.find((j) => j.id === parent && j.started),
    );
    if (owner) {
      if (owner.tier === "medium" && tier === "heavy")
        throw Error("Run the outer command as heavy");
      process.execve!(
        Bun.which(args[0]!) ?? args[0]!,
        args,
        process.env as Record<string, string>,
      );
      throw Error("Cannot execute nested command");
    }
  }
  const lease = openSync(root + "/" + id, "wx");
  if (flock(lease, 6) !== 0) throw Error("Cannot lock job");
  const agent =
    /t3code-(claude|codex|acp|agy)-/.exec(read("/proc/self/cgroup"))?.[1] ??
    "shell";
  const cwd = process.cwd();
  const threadId = process.env.T3_THREAD_ID?.trim();
  const entry: Job = {
    id,
    tier,
    agent,
    project: label(
      cwd.split("/.workspaces/")[0]!.split("/").pop() || basename(cwd),
    ),
    command: label(basename(args[0]!)),
    cwd,
    ...(threadId ? { threadId } : {}),
    queued: Date.now(),
  };
  let signal = 0;
  // Session owners such as full-run send cancellation to all groups in their session.
  const supervised = process.env.WORKLOAD_KEEP_SESSION === "1";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  for (const [name, num] of [
    ["SIGTERM", 15],
    ["SIGINT", 2],
    ["SIGHUP", 1],
  ] as const) {
    process.on(name, () => {
      signal = num;
      if (child)
        try {
          if (!supervised) process.kill(-child.pid, name);
        } catch {
          child.kill(name);
        }
    });
  }
  try {
    let message = "";
    while (!signal) {
      const reason = update((q) => {
        let job = q.jobs.find((j) => j.id === id);
        if (!job) {
          job = entry;
          q.jobs.push(job);
        }
        const waiting = q.jobs.filter((j) => !j.started);
        const head = waiting[0]!;
        const active = q.jobs.filter((j) => j.started).map((j) => j.tier);
        if (q.pressure) return q.pressure;
        if (job !== head) {
          // Only the oldest medium can fill a spare slot. Reserve the next turn for the head.
          if (
            head.tier !== "heavy" ||
            head.bypassed ||
            active.length !== 1 ||
            active[0] !== "medium" ||
            waiting.find((j) => j.tier === "medium") !== job
          )
            return "queue #" + (waiting.indexOf(job) + 1);
          head.bypassed = true;
        } else if (!admit(active, tier)) {
          return "capacity";
        }
        job.started = Date.now();
        return "";
      });
      if (!reason) break;
      if (reason !== message)
        console.error("workload: waiting for " + reason + " (workload status)");
      message = reason;
      await Bun.sleep(500);
    }
    if (signal) return 128 + signal;
    const cpus = read("/proc/self/status")
      .match(/Cpus_allowed_list:\s*([\d,-]+)/)?.[1]
      ?.split(",")
      .flatMap((range) => {
        const [a, b = a] = range.split("-").map(Number);
        return Array.from({ length: b! - a! + 1 }, (_, i) => a! + i);
      });
    const cmd =
      tier === "heavy" && cpus && cpus.length > 6
        ? ["taskset", "-c", cpus.slice(0, 6).join(","), ...args]
        : args;
    // A supervisor keeps the lease if the CLI dies. Close it before a daemon can inherit it.
    child = Bun.spawn(
      [
        "sh",
        "-c",
        'trap "exit 143" TERM; trap "exit 129" HUP; trap "exit 130" INT; "$@" 3>&-; exit $?',
        "workload",
        ...cmd,
      ],
      {
        detached: !supervised,
        stdio: ["inherit", "inherit", "inherit", lease],
        env: { ...process.env, WORKLOAD_JOB: id },
      },
    );
    const heartbeat = setInterval(() => update(() => {}), 5000);
    const code = await child.exited;
    clearInterval(heartbeat);
    return signal ? 128 + signal : code;
  } finally {
    closeSync(lease);
    update(() => {});
  }
}
if (import.meta.main) process.exit(await main());
