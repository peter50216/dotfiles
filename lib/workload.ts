#!/usr/bin/env bun
import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export type Tier = "auto";
export type WaitReason =
  | "ramp_up"
  | "memory_budget"
  | "memory_pressure"
  | "cpu_pressure"
  | "concurrency_limit";
type Job = {
  id: string;
  tier: Tier;
  agent: string;
  project: string;
  command: string;
  commandLine?: string;
  cwd: string;
  threadId?: string;
  queued: number;
  started?: number;
  estimatedMemoryBytes?: number;
  estimatedDurationMs?: number;
  waitReason?: WaitReason;
};
type Queue = { jobs: Job[]; pressure: string; updated: number };
export type SampleResult = {
  memory: string;
  cpu: string;
  memAvailableBytes?: number;
  sliceCurrentBytes?: number;
  sliceHighBytes?: number;
};
export type CommandStat = {
  peakBytes: number;
  avgDurationMs: number;
  samples: number;
  updatedAt: number;
};
export type StatsStore = Record<string, CommandStat>;
export type AdmissionOptions = {
  running: Array<{ started?: number; estimatedMemoryBytes?: number }>;
  candidateEstimatedMemoryBytes?: number;
  now: number;
  memoryPressure: string;
  cpuPressure: string;
  memAvailableBytes?: number;
  sliceCurrentBytes?: number;
  sliceHighBytes?: number;
  maxConcurrent: number;
  rampUpMs: number;
};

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

export const MEM_FLOOR_BYTES = 4 * 1024 ** 3;
export const DEFAULT_MAX_CONCURRENT = 3;
export const DEFAULT_RAMP_UP_MS = 6000;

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

export function cpuPressure(loadavg: string, cpuPsi: string, ncpu: number) {
  const load1 = Number(/^([\d.]+)/.exec(loadavg.trim())?.[1]);
  const loadLimit = Math.max(2, Math.floor(ncpu * 0.7));
  if (Number.isFinite(load1) && load1 >= loadLimit) return "cpu-load";
  const someAvg10 = Number(/some avg10=([\d.]+)/.exec(cpuPsi)?.[1]);
  if (Number.isFinite(someAvg10) && someAvg10 >= 20) return "cpu-psi";
  return "";
}

const slice =
  "/sys/fs/cgroup/user.slice/user-" +
  process.getuid!() +
  ".slice/user@" +
  process.getuid!() +
  ".service/app.slice/app-t3code.slice/app-t3code-agents.slice";
function sample(): SampleResult {
  const meminfo = read("/proc/meminfo");
  const memAvailableKb = Number(/MemAvailable:\s+(\d+)/.exec(meminfo)?.[1]);
  const memAvailableBytes = Number.isFinite(memAvailableKb)
    ? memAvailableKb * 1024
    : undefined;
  // Discount inactive file cache that Linux can reclaim.
  const inactive = Number(
    /^inactive_file (\d+)/m.exec(read(slice + "/memory.stat"))?.[1] ?? 0,
  );
  const rawCurrent = Number(read(slice + "/memory.current"));
  const sliceCurrentBytes = Number.isFinite(rawCurrent)
    ? Math.max(0, rawCurrent - inactive)
    : undefined;
  const rawHigh = Number(read(slice + "/memory.high"));
  const sliceHighBytes =
    Number.isFinite(rawHigh) && rawHigh > 0 ? rawHigh : undefined;
  return {
    memory: pressure(
      meminfo,
      read("/proc/pressure/memory"),
      sliceCurrentBytes ?? 0,
      sliceHighBytes ?? 0,
    ),
    cpu: cpuPressure(
      read("/proc/loadavg"),
      read("/proc/pressure/cpu"),
      cpus().length,
    ),
    memAvailableBytes,
    sliceCurrentBytes,
    sliceHighBytes,
  };
}

function parseEnvInt(
  value: string | undefined,
  fallback: number,
  min: number,
) {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
}

export function admissionReason(opts: AdmissionOptions): WaitReason | "" {
  if (opts.memoryPressure) return "memory_pressure";
  if (opts.running.length === 0) return "";
  if (opts.running.length >= opts.maxConcurrent) return "concurrency_limit";
  if (opts.cpuPressure) return "cpu_pressure";

  const lastStartedAt = opts.running.reduce<number | undefined>(
    (latest, j) =>
      j.started !== undefined && (latest === undefined || j.started > latest)
        ? j.started
        : latest,
    undefined,
  );
  if (
    opts.rampUpMs > 0 &&
    lastStartedAt !== undefined &&
    opts.now - lastStartedAt < opts.rampUpMs
  ) {
    return "ramp_up";
  }

  const warmWindowMs = Math.max(opts.rampUpMs * 2, 12_000);
  let reservedRunningBytes = 0;
  for (const job of opts.running) {
    if (!job.estimatedMemoryBytes || job.started === undefined) continue;
    const elapsed = Math.max(0, opts.now - job.started);
    if (elapsed < warmWindowMs) {
      reservedRunningBytes +=
        job.estimatedMemoryBytes * (1 - elapsed / warmWindowMs);
    }
  }
  const neededBytes =
    reservedRunningBytes + (opts.candidateEstimatedMemoryBytes ?? 0);
  if (neededBytes > 0) {
    if (
      opts.memAvailableBytes !== undefined &&
      opts.memAvailableBytes - neededBytes < MEM_FLOOR_BYTES
    ) {
      return "memory_budget";
    }
    if (
      opts.sliceHighBytes !== undefined &&
      opts.sliceHighBytes > 0 &&
      opts.sliceCurrentBytes !== undefined &&
      opts.sliceCurrentBytes + neededBytes >= opts.sliceHighBytes * 0.95
    ) {
      return "memory_budget";
    }
  }
  return "";
}

export function parseCli(
  argv: string[],
):
  | { kind: "status" }
  | { kind: "run"; tier: Tier; memory: string | null; args: string[] }
  | { kind: "usage" } {
  const first = argv[0];
  if (first === "status" && argv.length === 1) {
    return { kind: "status" };
  }
  let separator =
    first === "run" || first === "heavy" || first === "medium" ? 1 : 0;
  let memory: string | null = "6G";
  if (argv[separator] === "--no-mem-limit") {
    memory = null;
    separator++;
  } else if (argv[separator] === "--mem") {
    const value = argv[separator + 1] ?? "";
    if (value !== "none" && !/^[1-9][0-9]*[KMGT]?$/.test(value))
      return { kind: "usage" };
    memory = value === "none" ? null : value;
    separator += 2;
  }
  if (argv[separator] !== "--" || argv.length <= separator + 1) {
    return { kind: "usage" };
  }
  return { kind: "run", tier: "auto", memory, args: argv.slice(separator + 1) };
}

const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
const RUN_SUBCOMMANDS = new Set(["run", "exec", "x", "task", "script"]);

function isSignatureToken(token: string) {
  if (!token || token.startsWith("-")) return false;
  if (token.includes("/") || token.includes("=") || token.includes("://")) {
    return false;
  }
  // Avoid ephemeral file names (e.g. foo.test.ts) while allowing script names like check:changed
  if (/\.[a-z0-9]{1,5}$/i.test(token)) return false;
  return true;
}

export function deriveProjectLabel(cwd: string) {
  const repo = /\/\.t3\/worktrees\/([^/]+)\/[^/]+/.exec(cwd)?.[1];
  return label(repo ?? basename(cwd.split("/.workspaces/")[0]!));
}

export function commandSignature(project: string, args: string[]) {
  const exe = label(basename(args[0] ?? ""));
  if (SHELL_COMMANDS.has(exe)) return `${project}::${exe}`;
  const parts = [exe];
  for (let i = 1; i < args.length; i++) {
    const tok = args[i]!;
    if (tok.startsWith("-")) continue;
    if (!isSignatureToken(tok)) break;
    parts.push(tok.slice(0, 48));
    if (parts.length === 2 && RUN_SUBCOMMANDS.has(tok)) continue;
    break;
  }
  return `${project}::${parts.join(" ")}`;
}

export function defaultStatsPath() {
  const override = process.env.WORKLOAD_STATS_PATH?.trim();
  if (override) return override;
  const cacheHome =
    process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(cacheHome, "workload", "stats.json");
}

export function loadStats(statsPath: string): StatsStore {
  try {
    const raw = read(statsPath);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as StatsStore)
      : {};
  } catch {
    return {};
  }
}

function hasDuration(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

export function recordCommandStat(
  statsPath: string,
  signature: string,
  peakBytes: number,
  durationMs: number | undefined,
  now = Date.now(),
): CommandStat | undefined {
  if (!(peakBytes > 0) || !Number.isFinite(peakBytes)) return undefined;
  try {
    mkdirSync(dirname(statsPath), { recursive: true, mode: 0o700 });
    const store = loadStats(statsPath);
    const prev = store[signature];
    const previousDuration = prev?.avgDurationMs;
    let avgDurationMs = hasDuration(previousDuration) ? previousDuration : 0;
    if (hasDuration(durationMs)) {
      avgDurationMs = Math.round(
        avgDurationMs ? avgDurationMs * 0.7 + durationMs * 0.3 : durationMs,
      );
    }
    const next: CommandStat = {
      // Adopt higher peaks immediately and decay slowly on lighter runs.
      peakBytes: Math.round(
        prev
          ? Math.max(peakBytes, prev.peakBytes * 0.9 + peakBytes * 0.1)
          : peakBytes,
      ),
      avgDurationMs,
      samples: (prev?.samples ?? 0) + 1,
      updatedAt: now,
    };
    store[signature] = next;
    const tmp = `${statsPath}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
    renameSync(tmp, statsPath);
    return next;
  } catch {
    return undefined;
  }
}

function readTreeRssBytes(rootPid: number): number {
  const seen = new Set<number>();
  const stack = [rootPid];
  let totalKb = 0;
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const status = read(`/proc/${pid}/status`);
    if (!status) continue;
    const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
    if (rss) totalKb += Number(rss);
    try {
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        const children = read(`/proc/${pid}/task/${tid}/children`).trim();
        if (!children) continue;
        for (const childStr of children.split(/\s+/)) {
          const childPid = Number(childStr);
          if (Number.isInteger(childPid) && childPid > 0) stack.push(childPid);
        }
      }
    } catch {
      // Process may have exited between reads.
    }
  }
  return totalKb * 1024;
}

function label(value: string) {
  return value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64) || "unknown";
}

const REDACTED = "[REDACTED]";
const MAX_COMMAND_LINE_LENGTH = 512;

const SENSITIVE_KEY_RE =
  /(?:^|_)(?:key|token|secret|pass(?:word|wd|phrase)?|auth(?:orization)?|api_?key|credentials?|cookie)$|(?:token|secret|password|passwd|passphrase|api_?key|private_?key|access_?key|signing_?key|authorization)/i;

const SENSITIVE_FLAG_RE =
  /^--(?!no-)(?:.*[-_])?(?:token|pass(?:word|wd|phrase)?|secret|api[-_]?key|private[-_]?key|access[-_]?key|signing[-_]?key|auth(?:orization)?|credentials?|bearer)$/i;

const PASSWORD_DASH_P_COMMANDS = new Set([
  "mysql",
  "mariadb",
  "mysqldump",
  "mysqladmin",
  "sshpass",
  "unzip",
  "zip",
  "7z",
  "7za",
  "7zz",
  "gpg",
  "gpg2",
  "htpasswd",
  "mosquitto_pub",
  "mosquitto_sub",
  "smbclient",
]);

const LOGIN_SUBCOMMAND_TOOLS = new Set([
  "docker",
  "podman",
  "nerdctl",
  "helm",
  "oras",
  "skopeo",
]);

function usesPasswordDashP(args: string[], index: number) {
  const cmd = basename(args[0] ?? "");
  if (PASSWORD_DASH_P_COMMANDS.has(cmd)) return true;
  if (LOGIN_SUBCOMMAND_TOOLS.has(cmd)) {
    return args.slice(1, index).includes("login");
  }
  return false;
}

function redactInlineSecrets(value: string) {
  let out = value;
  // URL credentials: scheme://user:pass@host -> scheme://[REDACTED]@host
  out = out.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@'"]+:[^/\s@'"]*(@)/g,
    `$1${REDACTED}$2`,
  );
  // HTTP auth/API key headers (e.g. Authorization: Bearer ..., X-API-Key: ...)
  out = out.replace(
    /(\b(?:proxy-)?authorization|\bx-(?:api-key|auth-token|access-token)|\bcookie)(\s*:\s*)(?:(Bearer|Basic)(\s+))?([^\r\n'"]+)/gi,
    (_m, header, colon, scheme, ws) =>
      scheme
        ? `${header}${colon}${scheme}${ws}${REDACTED}`
        : `${header}${colon}${REDACTED}`,
  );
  // Bearer / Basic tokens
  out = out.replace(/\b(Bearer|Basic)(\s+)([^\s'"]+)/gi, `$1$2${REDACTED}`);
  // Inline --flag=value or --flag value inside shell strings
  out = out.replace(
    /(--[A-Za-z0-9_-]+)=("[^"]*"|'[^']*'|[^\s;|&]+)/g,
    (m, flag) => (SENSITIVE_FLAG_RE.test(flag) ? `${flag}=${REDACTED}` : m),
  );
  out = out.replace(
    /(--[A-Za-z0-9_-]+)(\s+)("[^"]*"|'[^']*'|[^\s;|&]+)/g,
    (m, flag, ws) =>
      SENSITIVE_FLAG_RE.test(flag) ? `${flag}${ws}${REDACTED}` : m,
  );
  // Inline ENV=VALUE assignments
  out = out.replace(
    /(^|[\s;|&])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;|&]+)/g,
    (m, prefix, key) =>
      SENSITIVE_KEY_RE.test(key) ? `${prefix}${key}=${REDACTED}` : m,
  );
  return out;
}

function quoteShellArg(arg: string) {
  const singleLine = arg.replace(/\r?\n/g, " ");
  if (singleLine === "") return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(singleLine.replaceAll(REDACTED, "R"))) {
    return singleLine;
  }
  return "'" + singleLine.replace(/'/g, "'\\''") + "'";
}

export function formatCommandLine(
  args: string[],
  maxLength = MAX_COMMAND_LINE_LENGTH,
) {
  const cmd = basename(args[0] ?? "");
  const sanitized: string[] = [];
  let redactNext = false;
  let redactNextUserPass = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (redactNext) {
      sanitized.push(REDACTED);
      redactNext = false;
      continue;
    }
    if (redactNextUserPass) {
      const colon = arg.indexOf(":");
      sanitized.push(
        colon >= 0
          ? `${arg.slice(0, colon)}:${REDACTED}`
          : redactInlineSecrets(arg),
      );
      redactNextUserPass = false;
      continue;
    }

    // Standalone "Bearer <token>" across two args
    if (/^bearer$/i.test(arg) && i + 1 < args.length) {
      sanitized.push(arg);
      redactNext = true;
      continue;
    }

    // Password-taking -p / -p<value> for applicable tools
    if (usesPasswordDashP(args, i)) {
      if (arg === "-p") {
        sanitized.push(arg);
        redactNext = true;
        continue;
      }
      if (arg.startsWith("-p") && arg.length > 2) {
        sanitized.push(`-p${REDACTED}`);
        continue;
      }
    }

    // redis-cli -a <password>
    if (cmd === "redis-cli" && arg === "-a") {
      sanitized.push(arg);
      redactNext = true;
      continue;
    }

    // -u / --user / --proxy-user user:pass
    if (arg === "-u" || arg === "--user" || arg === "--proxy-user") {
      sanitized.push(arg);
      redactNextUserPass = true;
      continue;
    }
    const userEq = /^(--(?:proxy-)?user)=([^:]+):(.*)$/.exec(arg);
    if (userEq) {
      sanitized.push(`${userEq[1]}=${userEq[2]}:${REDACTED}`);
      continue;
    }

    // Long sensitive flags: --token=val or --token val
    const flagEq = /^(--[A-Za-z0-9_-]+)=(.*)$/.exec(arg);
    if (flagEq && SENSITIVE_FLAG_RE.test(flagEq[1]!)) {
      sanitized.push(`${flagEq[1]}=${REDACTED}`);
      continue;
    }
    if (SENSITIVE_FLAG_RE.test(arg)) {
      sanitized.push(arg);
      redactNext = true;
      continue;
    }

    // Top-level KEY=VALUE assignment (skip full-arg redaction for shell -c scripts)
    const isShellScriptArg = i > 0 && /^-[A-Za-z]*c$/.test(args[i - 1]!);
    const envEq = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(arg);
    if (!isShellScriptArg && envEq && SENSITIVE_KEY_RE.test(envEq[1]!)) {
      sanitized.push(`${envEq[1]}=${REDACTED}`);
      continue;
    }

    sanitized.push(redactInlineSecrets(arg));
  }

  const line = sanitized.map(quoteShellArg).join(" ");
  if (maxLength > 0 && line.length > maxLength) {
    return line.slice(0, maxLength - 1) + "…";
  }
  return line;
}

function normalizeSample(result: string | SampleResult): SampleResult {
  return typeof result === "string" ? { memory: result, cpu: "" } : result;
}

export function scopePrefix(unit: string, memory: string | null) {
  return [
    "systemd-run", "--user", "--scope", "--slice-inherit", "--quiet",
    "--unit=" + unit,
    ...(memory ? ["-p", "MemoryMax=" + memory] : []),
    "--",
  ];
}

export function userManagerAvailable() {
  return !!Bun.which("systemd-run") && !!Bun.which("systemctl") &&
    Bun.spawnSync(["systemctl", "--user", "show", "-p", "Version"], {
      timeout: 2000,
    }).success;
}

export async function main(
  root = "/tmp/workload-" + process.getuid!(),
  measure: () => string | SampleResult = sample,
) {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed.kind === "usage") {
    console.error("usage: workload status | workload [run] [--mem SIZE|none | --no-mem-limit] -- command [args...]");
    return 2;
  }
  const maxConcurrent = parseEnvInt(
    process.env.WORKLOAD_MAX_CONCURRENT,
    DEFAULT_MAX_CONCURRENT,
    1,
  );
  const rampUpMs = parseEnvInt(
    process.env.WORKLOAD_RAMP_UP_MS,
    DEFAULT_RAMP_UP_MS,
    0,
  );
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
  function update<T>(fn: (q: Queue, sampled: SampleResult) => T) {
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
      const sampled = normalizeSample(measure());
      const activeCount = q.jobs.filter((j) => j.started).length;
      q.pressure = sampled.memory || (activeCount > 0 ? sampled.cpu : "");
      q.updated = Date.now();
      const result = fn(q, sampled);
      writeFileSync(file + ".new", JSON.stringify(q));
      renameSync(file + ".new", file);
      return result;
    } finally {
      flock(mutex, 8);
    }
  }
  if (parsed.kind === "status") {
    const q = update((q) => q);
    if (!q.jobs.length) console.log("Idle");
    let position = 0;
    for (const j of q.jobs)
      console.log(
        j.started ? "RUNNING" : "WAIT #" + ++position,
        j.agent,
        j.project,
        j.command,
        Math.floor((Date.now() - (j.started ?? j.queued)) / 1000) + "s",
        ...(!j.started && j.waitReason ? [`(${j.waitReason})`] : []),
      );
    if (q.pressure) console.log("Admission paused:", q.pressure);
    return 0;
  }
  const { tier, args } = parsed;
  const parent = process.env.WORKLOAD_JOB;
  if (parent) {
    const owner = update((q) =>
      q.jobs.find((j) => j.id === parent && j.started),
    );
    if (owner) {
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
  const project = deriveProjectLabel(cwd);
  const commandLine = formatCommandLine(args);
  const statsPath = defaultStatsPath();
  const signature = commandSignature(project, args);
  const { peakBytes: estimatedMemoryBytes, avgDurationMs } =
    loadStats(statsPath)[signature] ?? {};
  const entry: Job = {
    id,
    tier,
    agent,
    project,
    command: label(basename(args[0]!)),
    ...(commandLine ? { commandLine } : {}),
    cwd,
    ...(threadId ? { threadId } : {}),
    ...(estimatedMemoryBytes ? { estimatedMemoryBytes } : {}),
    ...(hasDuration(avgDurationMs)
      ? { estimatedDurationMs: Math.max(1, Math.round(avgDurationMs)) }
      : {}),
    queued: Date.now(),
  };
  let unit: string | undefined;
  function stopScope() {
    if (!unit) return false;
    const result = Bun.spawnSync(["systemctl", "--user", "stop", unit], {
      env: { ...process.env, LC_ALL: "C" },
    });
    if (!result.success && !result.stderr.toString().includes("not loaded"))
      console.error("workload: cannot stop", unit, result.stderr.toString().trim());
    return result.success;
  }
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
      if (stopScope()) return;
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
      const waitDisplay = update((q, sampled) => {
        let job = q.jobs.find((j) => j.id === id);
        if (!job) {
          job = entry;
          q.jobs.push(job);
        }
        const waiting = q.jobs.filter((j) => !j.started);
        const head = waiting[0]!;
        if (job !== head) {
          job.waitReason = head.waitReason ?? "concurrency_limit";
          return "queue #" + (waiting.indexOf(job) + 1);
        }
        const running = q.jobs.filter((j) => j.started);
        const waitReason = admissionReason({
          running,
          candidateEstimatedMemoryBytes: job.estimatedMemoryBytes,
          now: Date.now(),
          memoryPressure: sampled.memory,
          cpuPressure: sampled.cpu,
          memAvailableBytes: sampled.memAvailableBytes,
          sliceCurrentBytes: sampled.sliceCurrentBytes,
          sliceHighBytes: sampled.sliceHighBytes,
          maxConcurrent,
          rampUpMs,
        });
        if (waitReason) {
          job.waitReason = waitReason;
          return waitReason;
        }
        job.started = Date.now();
        delete job.waitReason;
        return "";
      });
      if (!waitDisplay) break;
      if (waitDisplay !== message)
        console.error(
          "workload: waiting for " + waitDisplay + " (workload status)",
        );
      message = waitDisplay;
      const pollMs =
        waitDisplay === "ramp_up" && rampUpMs > 0
          ? Math.min(500, Math.max(50, Math.floor(rampUpMs / 2)))
          : 500;
      await Bun.sleep(pollMs);
    }
    if (signal) return 128 + signal;
    if (userManagerAvailable()) {
      unit = "workload-" + id + ".scope";
      process.once("exit", stopScope);
    } else {
      console.error("workload: user manager unavailable, running without a scope or memory limit");
    }
    const niceBin = Bun.which("nice");
    const startedAt = Date.now();
    // A supervisor keeps the lease if the CLI dies. Close it before a daemon can inherit it.
    child = Bun.spawn(
      [
        ...(niceBin ? [niceBin, "-n", "10"] : []),
        "sh",
        "-c",
        'trap "exit 143" TERM; trap "exit 129" HUP; trap "exit 130" INT; "$@" 3>&-; exit $?',
        "workload",
        ...(unit ? scopePrefix(unit, parsed.memory) : []),
        ...args,
      ],
      {
        detached: !supervised,
        stdio: ["inherit", "inherit", "inherit", lease],
        env: { ...process.env, WORKLOAD_JOB: id },
      },
    );
    let peakBytes = 0;
    const rssSampler = setInterval(() => {
      if (child?.pid) {
        const rss = readTreeRssBytes(child.pid);
        if (rss > peakBytes) peakBytes = rss;
      }
    }, 250);
    const heartbeat = setInterval(() => update(() => {}), 5000);
    const code = await child.exited;
    clearInterval(heartbeat);
    clearInterval(rssSampler);
    const rusageMaxRss = child.resourceUsage()?.maxRSS ?? 0;
    if (rusageMaxRss > peakBytes) peakBytes = rusageMaxRss;
    if (!signal && peakBytes > 0) {
      const durationMs = code === 0 ? Date.now() - startedAt : undefined;
      recordCommandStat(statsPath, signature, peakBytes, durationMs);
    }
    return signal ? 128 + signal : code;
  } finally {
    process.off("exit", stopScope);
    stopScope();
    closeSync(lease);
    update(() => {});
  }
}
if (import.meta.main) process.exit(await main());
